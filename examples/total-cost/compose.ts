/** Replay configured evidence into fresh books and display its known and unknown costs. */
import { readFile, readdir, lstat, realpath } from 'node:fs/promises';
import { dirname, join, resolve, parse, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '@usage-accounting/core';
import * as testing from '@usage-accounting/core/testing';
import * as pricing from '@usage-accounting/core/pricing';
import * as transcripts from '@usage-accounting/source-claude-code';
import * as jobs from '@usage-accounting/source-github-actions';
import { cards as anthropicCards } from '@usage-accounting/vendor-anthropic';
import * as github from '@usage-accounting/vendor-github';

/** Configuration is local to the file, so invocation does not depend on the working directory. */
interface Config {
  asOf: string;
  repository: { owner: string; repository: string; repositoryId: number };
  transcriptRoots: string[];
  jobs: string;
  tasks: {
    id: string;
    branches: string[];
    pullRequests: number[];
    planningSessions: string[];
  }[];
}
const args = process.argv.slice(2);
const configPath = resolve(
  args.find((arg) => arg !== '--json') ??
    fileURLToPath(new URL('./config.json', import.meta.url)),
);
const base = await realpath(dirname(configPath));
const config = JSON.parse(await readFile(configPath, 'utf8')) as Config;
const asOf = core.instant(config.asOf);

/** Enumerate ordinary JSONL files in lexical order without following symlinks. */
async function transcriptPaths(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const paths: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) paths.push(...(await transcriptPaths(path)));
    else if (entry.isFile() && entry.name.endsWith('.jsonl')) paths.push(path);
  }
  return paths;
}
/** Check each component before traversal, including configured roots. */
async function hasSymlink(path: string): Promise<boolean> {
  const absolute = resolve(path);
  let current = parse(absolute).root;
  for (const part of absolute
    .slice(current.length)
    .split(sep)
    .filter(Boolean)) {
    current = join(current, part);
    if ((await lstat(current)).isSymbolicLink()) return true;
  }
  return false;
}

/** A session is more specific than a branch or pull request. */
class Directory extends testing.MemoryCostObjectDirectory {
  private readonly rules = new Map<string, Set<core.CostObjectId>>();
  /** Retain all destinations so shared rules remain ambiguous. */
  addRule(kind: string, value: string, id: core.CostObjectId) {
    const key = JSON.stringify([kind, value]);
    const destinations = this.rules.get(key) ?? new Set<core.CostObjectId>();
    destinations.add(id);
    this.rules.set(key, destinations);
  }
  override resolve(
    hints: Parameters<testing.MemoryCostObjectDirectory['resolve']>[0],
  ) {
    for (const group of [
      hints.filter((h) => h.kind.endsWith(':session')),
      hints.filter((h) => !h.kind.endsWith(':session')),
    ]) {
      const matches = new Set(
        group.flatMap((hint) => [
          ...(this.rules.get(JSON.stringify([hint.kind, hint.value])) ?? []),
        ]),
      );
      if (matches.size > 1) return Promise.resolve(undefined);
      if (matches.size === 1)
        return Promise.resolve(matches.values().next().value);
    }
    return Promise.resolve(undefined);
  }
}
const directory = new Directory();
const taskId = (id: string) => core.costObjectId(`task:${id}`);
const phaseId = (id: string, phase: string) =>
  core.costObjectId(`phase:${encodeURIComponent(id)}/${phase}`);
for (const task of config.tasks) {
  const parent = taskId(task.id);
  await directory.create(parent);
  for (const phase of ['planning', 'execution']) {
    const child = phaseId(task.id, phase);
    await directory.create(child);
    await directory.setParent(child, parent);
  }
  const planning = phaseId(task.id, 'planning');
  const execution = phaseId(task.id, 'execution');
  for (const session of task.planningSessions)
    directory.addRule('claude-code:session', session, planning);
  for (const branch of task.branches)
    for (const kind of ['claude-code:branch', 'github-actions:branch'])
      directory.addRule(kind, branch, execution);
  for (const pr of task.pullRequests)
    directory.addRule('github-actions:pull-request', String(pr), execution);
}
const meters = new core.MeterRegistry();
const ledger = new testing.MemoryLedger(core.ledgerId('main'));
const books = core.createBooks({
  ledgers: [ledger],
  index: new testing.MemoryIdentityIndex(),
  directory,
  routes: { entries: [], default: ledger.id },
  meters,
  clock: { now: () => asOf },
});

/** Cards are selected only for their source and effective interval; absent rates remain unknown. */
const cardWiring = [
  { source: 'claude-code', cards: anthropicCards },
  { source: 'github-actions', cards: [github.card] },
  // TODO: OpenAI card.
];
function priced(facts: core.ActivityFacts, name: string): core.ActivityFacts {
  let pricingFacts = facts;
  if (name === 'claude-code') {
    const prompt = [
      'model-usage:input-tokens',
      'model-usage:cache-read-input-tokens',
      'model-usage:cache-creation-input-tokens',
    ].map((id) => facts.measurements.find((q) => q.meter === id)?.value);
    if (prompt.some((value) => value === undefined))
      return {
        ...facts,
        cost: { kind: 'unknown', reason: 'prompt tier cannot be determined' },
      };
    const sum = prompt.reduce<core.Decimal>(
      (total, value) => total.add(value ?? core.Decimal.parse('0')),
      core.Decimal.parse('0'),
    );
    pricingFacts = {
      ...facts,
      dimensions: {
        ...facts.dimensions,
        'pricing-tier':
          sum.compare(core.Decimal.parse('100000')) > 0
            ? 'long-context'
            : 'standard',
      },
    };
  }
  if (name === 'github-actions')
    pricingFacts = {
      ...facts,
      measurements: pricing.derive(
        facts.measurements,
        facts.dimensions,
        [github.conversion],
        meters,
      ),
    };
  const card = cardWiring
    .find((entry) => entry.source === name)
    ?.cards.find(
      (item) =>
        item.effectiveFrom <= facts.occurredAt &&
        (!item.effectiveTo || facts.occurredAt < item.effectiveTo),
    );
  return card ? { ...facts, cost: pricing.price(pricingFacts, card) } : facts;
}
/** Each source gets only its own authority, with pricing applied before every write. */
function sink(name: string, sourceName: string) {
  const source = books.source({
    sources: [core.sourceId(sourceName)],
    namespaces: [name],
  });
  return {
    ...source,
    record: (
      input: Parameters<typeof source.record>[0],
      options?: Parameters<typeof source.record>[1],
    ) => source.record({ ...input, facts: priced(input.facts, name) }, options),
    correct: (input: Parameters<typeof source.correct>[0]) =>
      source.correct({ ...input, facts: priced(input.facts, name) }),
  };
}
/** One entry per reader keeps its registration and replay together. */
const sourceWiring = [
  {
    register: transcripts.registerMeters,
    read: async () => {
      const result = [];
      const source = sink('claude-code', 'claude-code:session-log');
      let symlink = 0;
      for (const root of config.transcriptRoots) {
        const path = resolve(base, root);
        if (await hasSymlink(path)) {
          symlink++;
          continue;
        }
        for (const file of await transcriptPaths(path))
          result.push(await transcripts.readFile(file, source));
      }
      return { skipped: { symlink }, files: result };
    },
  },
  {
    register: jobs.registerMeters,
    read: async () => {
      const observations: unknown = JSON.parse(
        await readFile(resolve(base, config.jobs), 'utf8'),
      );
      if (!Array.isArray(observations)) throw new Error('Invalid observations');
      const valid: {
        job: unknown;
        runId: number;
        attempt: number;
        pullRequests?: number[];
        repositoryVisibility?: 'public' | 'private' | 'unknown';
      }[] = [];
      let malformed = 0;
      for (const item of observations as unknown[]) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
          malformed++;
          continue;
        }
        const entry = item as Record<string, unknown>;
        if (
          !('job' in entry) ||
          !Number.isSafeInteger(entry.runId) ||
          !Number.isSafeInteger(entry.attempt) ||
          (entry.repositoryVisibility !== undefined &&
            entry.repositoryVisibility !== 'public' &&
            entry.repositoryVisibility !== 'private' &&
            entry.repositoryVisibility !== 'unknown') ||
          (entry.pullRequests !== undefined &&
            (!Array.isArray(entry.pullRequests) ||
              !entry.pullRequests.every(
                (n: unknown) => Number.isSafeInteger(n) && (n as number) > 0,
              )))
        ) {
          malformed++;
          continue;
        }
        valid.push(
          entry as {
            job: unknown;
            runId: number;
            attempt: number;
            pullRequests?: number[];
            repositoryVisibility?: 'public' | 'private' | 'unknown';
          },
        );
      }
      const summary = await jobs.readObservations(
        valid.map(
          ({ job, runId, attempt, pullRequests, repositoryVisibility }) => ({
            job,
            context: {
              owner: config.repository.owner,
              repository: config.repository.repository,
              repositoryId: config.repository.repositoryId,
              runId,
              attempt,
              ...(pullRequests === undefined ? {} : { pullRequests }),
              ...(repositoryVisibility === undefined
                ? {}
                : { repositoryVisibility }),
            },
          }),
        ),
        sink('github-actions', 'github-actions:workflow-jobs'),
      );
      return {
        ...summary,
        skipped: { ...summary.skipped, 'malformed-envelope': malformed },
      };
    },
  },
  // TODO: Codex reader.
];
for (const source of sourceWiring) source.register(meters);
for (const meter of github.meters) meters.register(meter);
const reads = [];
for (const source of sourceWiring) reads.push(await source.read());
const breakdownKeys = ['model', 'tool', 'runner-vendor', 'runner-class'];
const cut = await books.cut();
const lines = await books.lines(cut);
const report = await books.report(cut, {
  asOf,
  breakdown: breakdownKeys,
});
/** Preserve exact totals as well as presentation rounding and unknown counts. */
function totals(value: core.Totals | undefined) {
  return {
    lines: value?.lines ?? 0,
    unknownCost: value?.unknownCost ?? 0,
    money: (value?.money ?? []).map((m) => ({
      currency: m.currency,
      basis: m.basis,
      exact: m.amount.toString(),
      formatted: pricing.formatAmount(m.amount, m.currency),
    })),
  };
}
const objects = new Map(report.objects.map((object) => [object.id, object]));
/** Tool contributions are priced with the same effective card as the line. */
function toolBreakdown(id: string) {
  const buckets = new Map<
    string,
    { lines: number; unknownCost: number; amount: core.Decimal }
  >();
  const add = (name: string, amount: core.Decimal, unknown: number) => {
    const bucket = buckets.get(name) ?? {
      lines: 0,
      unknownCost: 0,
      amount: core.Decimal.parse('0'),
    };
    bucket.lines++;
    bucket.unknownCost += unknown;
    bucket.amount = bucket.amount.add(amount);
    buckets.set(name, bucket);
  };
  for (const line of lines) {
    if (
      line.destination.kind !== 'cost-object' ||
      ![taskId(id), phaseId(id, 'planning'), phaseId(id, 'execution')].includes(
        line.destination.id,
      )
    )
      continue;
    if (line.facts.cost.kind === 'unknown') {
      continue;
    }
    let remainder =
      line.facts.cost.amounts[0]?.amount ?? core.Decimal.parse('0');
    for (const [meter, name] of [
      ['model-usage:web-search-requests', 'web-search'],
      ['model-usage:web-fetch-requests', 'web-fetch'],
    ] as const) {
      const quantity = line.facts.measurements.find((q) => q.meter === meter);
      const rateCard = anthropicCards.find(
        (item) =>
          line.facts.cost.kind === 'priced' &&
          line.facts.cost.amounts.some(
            (amount) =>
              amount.rateCard?.id === item.id &&
              amount.rateCard.version === item.version,
          ),
      );
      const rate = rateCard?.entries.find(
        (entry) =>
          entry.meter === meter && Object.keys(entry.match).length === 0,
      );
      if (!quantity || !rate) continue;
      const product = quantity.value.multiply(rate.unitPrice);
      const amount = core.divideToScale(
        product,
        rate.per,
        product.scale + rate.per.toString().length - 1,
        'down',
      );
      remainder = remainder.subtract(amount);
      add(name, amount, 0);
    }
    add('', remainder, 0);
  }
  return [...buckets]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, bucket]) => ({
      name: name || 'non-tool',
      componentCount: bucket.lines,
      currency: 'USD',
      basis: 'list',
      exact: bucket.amount.toString(),
      formatted: pricing.formatAmount(bucket.amount, 'USD'),
    }));
}
const result = {
  tasks: config.tasks.map((task) => {
    const object = objects.get(taskId(task.id));
    return {
      id: task.id,
      total: totals(object?.rolledUp),
      planning: totals(objects.get(phaseId(task.id, 'planning'))?.rolledUp),
      execution: totals(objects.get(phaseId(task.id, 'execution'))?.rolledUp),
      toolComponents: toolBreakdown(task.id),
      breakdown: breakdownKeys.map((key) => ({
        key,
        buckets: (
          object?.breakdown?.find((part) => part.key === key)?.rolledUp ?? []
        ).map((bucket) => ({
          value: bucket.value,
          ...totals(bucket.totals),
        })),
      })),
    };
  }),
  suspense: {
    ...totals(report.suspense),
    ages: report.suspense.ages,
    oldestOccurredAt: report.suspense.oldestOccurredAt,
  },
  reads,
};
console.log(JSON.stringify(result, null, args.includes('--json') ? 0 : 2));
