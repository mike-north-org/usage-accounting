/** Replay configured evidence into fresh books and display its known and unknown costs. */
import { readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '@usage-accounting/core';
import * as testing from '@usage-accounting/core/testing';
import * as pricing from '@usage-accounting/core/pricing';
import * as transcripts from '@usage-accounting/source-claude-code';
import * as jobs from '@usage-accounting/source-github-actions';
import { cards as anthropicCards } from '@usage-accounting/vendor-anthropic';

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
const base = dirname(configPath);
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

/** A session is more specific than a branch or pull request. */
class Directory extends testing.MemoryCostObjectDirectory {
  override async resolve(
    hints: Parameters<testing.MemoryCostObjectDirectory['resolve']>[0],
    ...rest: Parameters<testing.MemoryCostObjectDirectory['resolve']> extends [
      unknown,
      ...infer R,
    ]
      ? R
      : never
  ) {
    for (const group of [
      hints.filter((h) => h.kind.endsWith(':session')),
      hints.filter((h) => !h.kind.endsWith(':session')),
    ]) {
      const matches = new Set(
        (
          await Promise.all(group.map((hint) => super.resolve([hint], ...rest)))
        ).filter((id) => id !== undefined),
      );
      if (matches.size > 1) return undefined;
      if (matches.size === 1) return matches.values().next().value;
    }
    return undefined;
  }
}
const directory = new Directory();
const from = core.instant('0001-01-01T00:00:00Z');
const to = core.instant('9999-12-31T00:00:00Z');
for (const task of config.tasks) {
  const parent = core.costObjectId(`task:${task.id}`);
  await directory.create(parent);
  for (const phase of ['planning', 'execution']) {
    const child = core.costObjectId(`task:${task.id}/${phase}`);
    await directory.create(child);
    await directory.setParent(child, parent);
  }
  const planning = core.costObjectId(`task:${task.id}/planning`);
  const execution = core.costObjectId(`task:${task.id}/execution`);
  for (const session of task.planningSessions)
    await directory.mapHint('claude-code:session', session, planning, from, to);
  for (const branch of task.branches)
    for (const kind of ['claude-code:branch', 'github-actions:branch'])
      await directory.mapHint(kind, branch, execution, from, to);
  for (const pr of task.pullRequests)
    await directory.mapHint(
      'github-actions:pull-request',
      String(pr),
      execution,
      from,
      to,
    );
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
  // TODO: OpenAI card.
  // TODO: GitHub card and its conversions.
];
function priced(facts: core.ActivityFacts, name: string): core.ActivityFacts {
  const card = cardWiring
    .find((entry) => entry.source === name)
    ?.cards.find(
      (item) =>
        item.effectiveFrom <= facts.occurredAt &&
        (!item.effectiveTo || facts.occurredAt < item.effectiveTo),
    );
  return card ? { ...facts, cost: pricing.price(facts, card) } : facts;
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
      for (const path of (
        await Promise.all(
          config.transcriptRoots.map((root) =>
            transcriptPaths(resolve(base, root)),
          ),
        )
      ).flat())
        result.push(await transcripts.readFile(path, source));
      return result;
    },
  },
  {
    register: jobs.registerMeters,
    read: async () => {
      const observations = JSON.parse(
        await readFile(resolve(base, config.jobs), 'utf8'),
      ) as {
        job: unknown;
        runId: number;
        attempt: number;
        pullRequests?: number[];
      }[];
      return jobs.readObservations(
        observations.map(({ job, runId, attempt, pullRequests }) => ({
          job,
          context: {
            ...config.repository,
            runId,
            attempt,
            ...(pullRequests === undefined ? {} : { pullRequests }),
          },
        })),
        sink('github-actions', 'github-actions:workflow-jobs'),
      );
    },
  },
  // TODO: Codex reader.
];
for (const source of sourceWiring) source.register(meters);
const reads = [];
for (const source of sourceWiring) reads.push(await source.read());
const breakdownKeys = ['model', 'tool', 'runner-vendor', 'runner-class'];
const report = await books.report(await books.cut(), {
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
const result = {
  tasks: config.tasks.map((task) => {
    const object = objects.get(core.costObjectId(`task:${task.id}`));
    return {
      id: task.id,
      total: totals(object?.rolledUp),
      planning: totals(
        objects.get(core.costObjectId(`task:${task.id}/planning`))?.rolledUp,
      ),
      execution: totals(
        objects.get(core.costObjectId(`task:${task.id}/execution`))?.rolledUp,
      ),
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
