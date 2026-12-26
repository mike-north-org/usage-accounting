/** Replay configured evidence into fresh books and display its known and unknown costs. */
import { existsSync } from 'node:fs';
import { readFile, readdir, lstat, realpath } from 'node:fs/promises';
import { dirname, join, resolve, parse, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as core from '@usage-accounting/core';
import * as testing from '@usage-accounting/core/testing';
import * as pricing from '@usage-accounting/core/pricing';
import * as transcripts from '@usage-accounting/source-claude-code';
import * as codex from '@usage-accounting/source-codex';
import * as jobs from '@usage-accounting/source-github-actions';
import { cards as anthropicCards } from '@usage-accounting/vendor-anthropic';
import * as github from '@usage-accounting/vendor-github';
import * as openai from '@usage-accounting/vendor-openai';

/** Configuration is local to the file, so invocation does not depend on the working directory. */
interface Config {
  /** Omitted means now; fix it to make reruns byte-identical. */
  asOf?: string;
  repository: { owner: string; repository: string; repositoryId: number };
  /** Directories of Claude Code transcripts. */
  transcriptRoots: string[];
  /** Directories of Codex rollouts; omitted means none. */
  codexRoots?: string[];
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
const config = parseConfig(JSON.parse(await readFile(configPath, 'utf8')));
const asOf = core.instant(config.asOf ?? new Date().toISOString());

/** Name the offending field, since a config is written by hand. */
function parseConfig(value: unknown): Config {
  const fail = (field: string, expected: string): never => {
    throw new Error(`Invalid config: ${field} must be ${expected}`);
  };
  const object = (input: unknown, field: string) =>
    input && typeof input === 'object' && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : fail(field, 'an object');
  const list = (
    input: unknown,
    field: string,
    type: 'string' | 'number' | 'object',
  ) => {
    if (!Array.isArray(input) || input.some((item) => typeof item !== type))
      fail(field, `an array of ${type}s`);
    return input as unknown[];
  };
  const root = object(value, 'the file');
  if (root.asOf !== undefined)
    try {
      core.instant(root.asOf as string);
    } catch {
      fail('asOf', 'a UTC timestamp such as 2027-01-01T00:00:00Z');
    }
  const repository = object(root.repository, 'repository');
  if (
    typeof repository.owner !== 'string' ||
    typeof repository.repository !== 'string' ||
    !Number.isSafeInteger(repository.repositoryId)
  )
    fail('repository', 'an owner, a repository and a numeric repositoryId');
  list(root.transcriptRoots, 'transcriptRoots', 'string');
  if (root.codexRoots !== undefined)
    list(root.codexRoots, 'codexRoots', 'string');
  if (typeof root.jobs !== 'string') fail('jobs', 'a path');
  const ids = new Set<unknown>();
  list(root.tasks, 'tasks', 'object').forEach((item, index) => {
    const field = `tasks[${String(index)}]`;
    const task = object(item, field);
    if (typeof task.id !== 'string' || !task.id || ids.has(task.id))
      fail(`${field}.id`, 'a unique, non-empty string');
    ids.add(task.id);
    list(task.branches, `${field}.branches`, 'string');
    list(task.pullRequests, `${field}.pullRequests`, 'number');
    list(task.planningSessions, `${field}.planningSessions`, 'string');
  });
  return value as Config;
}

/**
 * Enumerate ordinary log files in lexical order. Symbolic links are not
 * followed; each is counted, since it may hide evidence.
 */
async function logPaths(
  root: string,
  name: RegExp,
  onSymlink: () => void,
): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const paths: string[] = [];
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) onSymlink();
    else if (entry.isDirectory())
      paths.push(...(await logPaths(path, name, onSymlink)));
    else if (entry.isFile() && name.test(entry.name)) paths.push(path);
  }
  return paths;
}
/** Read every matching file below the configured roots, one summary per file. */
async function readRoots<T>(
  roots: readonly string[],
  name: RegExp,
  read: (path: string) => Promise<T>,
) {
  const files: T[] = [];
  let symlink = 0;
  let missingRoot = 0;
  for (const root of roots) {
    const path = resolve(base, root);
    // Codex creates some directories only when needed, so a missing root is
    // counted rather than fatal.
    if (!existsSync(path)) {
      missingRoot++;
      continue;
    }
    if (await hasSymlink(path)) {
      symlink++;
      continue;
    }
    for (const file of await logPaths(path, name, () => symlink++))
      files.push(await read(file));
  }
  return { skipped: { symlink, 'missing-root': missingRoot }, files };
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
const taskId = (id: string) =>
  core.costObjectId(`task:${encodeURIComponent(id)}`);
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
    for (const kind of ['claude-code:session', 'codex:session'])
      directory.addRule(kind, session, planning);
  for (const branch of task.branches)
    for (const kind of [
      'claude-code:branch',
      'codex:branch',
      'github-actions:branch',
    ])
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
  { source: 'claude-code', cards: anthropicCards, price: pricing.price },
  { source: 'codex', cards: [openai.card], price: openai.price },
  { source: 'github-actions', cards: [github.card], price: pricing.price },
];
/**
 * Models whose published price depends on prompt length: the largest prompt
 * that still pays the standard rate, and the card's name for longer ones.
 * Cached tokens count, and the rate applies to the whole request.
 * https://platform.claude.com/docs/en/about-claude/pricing and
 * https://developers.openai.com/api/docs/pricing checked 2026-12-26.
 */
const promptTiers = new Map([
  [
    'claude-haiku-5-5',
    { upTo: core.Decimal.parse('100000'), longer: 'long-context' },
  ],
  ...openai.card.entries
    .filter((entry) => entry.match['pricing-tier'] === 'long')
    .map(
      (entry) =>
        [
          entry.match.model ?? '',
          { upTo: core.Decimal.parse('272000'), longer: 'long' },
        ] as const,
    ),
]);
const wiringOf = (source: string) =>
  cardWiring.find((entry) => entry.source === source);
/**
 * Selecting a card validates every card, which dominates large replays. The
 * answer only changes where some card starts or ends, so keep one per interval.
 */
const selected = new Map<string, pricing.RateCard | undefined>();
function cardAt(source: string, at: core.Instant) {
  const cards = wiringOf(source)?.cards ?? [];
  const interval = cards
    .flatMap((card) => [card.effectiveFrom, card.effectiveTo])
    .filter((edge) => edge !== undefined && edge <= at).length;
  const key = `${source}/${String(interval)}`;
  if (!selected.has(key)) selected.set(key, pricing.selectCard(cards, at));
  return selected.get(key);
}
const promptMeters: readonly string[] = [
  'model-usage:input-tokens',
  'model-usage:cache-read-input-tokens',
  'model-usage:cache-creation-input-tokens',
];
function priced(facts: core.ActivityFacts, name: string): core.ActivityFacts {
  let pricingFacts = facts;
  const tier = promptTiers.get(facts.dimensions.model ?? '');
  if (tier) {
    // Readers report these as disjoint parts of one prompt; an absent class
    // was not used, and cards decide which classes they require.
    const prompt = facts.measurements
      .filter(({ meter }) => promptMeters.includes(meter))
      .reduce((sum, { value }) => sum.add(value), core.Decimal.parse('0'));
    if (prompt.compare(tier.upTo) > 0)
      pricingFacts = {
        ...facts,
        dimensions: { ...facts.dimensions, 'pricing-tier': tier.longer },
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
  const card = cardAt(name, facts.occurredAt);
  const price = wiringOf(name)?.price;
  return {
    ...facts,
    cost:
      card && price
        ? price(pricingFacts, card)
        : { kind: 'unknown', reason: 'no rate card in effect at event time' },
  };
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
    name: 'claude-code',
    register: transcripts.registerMeters,
    read: () => {
      const source = sink('claude-code', 'claude-code:session-log');
      return readRoots(config.transcriptRoots, /\.jsonl$/, (path) =>
        transcripts.readFile(path, source),
      );
    },
  },
  {
    name: 'codex',
    register: codex.registerMeters,
    read: () => {
      const source = sink('codex', 'codex:session-log');
      return readRoots(config.codexRoots ?? [], /\.jsonl(?:\.zst)?$/, (path) =>
        codex.readFile(path, source),
      );
    },
  },
  {
    name: 'github-actions',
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
];
for (const source of sourceWiring) source.register(meters);
for (const meter of github.meters) meters.register(meter);
const reads = [];
for (const source of sourceWiring)
  reads.push({ source: source.name, ...(await source.read()) });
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
      if (quantity.value.compare(core.Decimal.parse('0')) === 0) continue;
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
    /** Core ages these as new; they mean `asOf` predates the evidence. */
    laterThanAsOf: lines.filter(
      (line) =>
        line.destination.kind === 'suspense' && line.facts.occurredAt > asOf,
    ).length,
  },
  reads,
};

type Totals = ReturnType<typeof totals>;
/** Counts agree with their noun so small reports read naturally. */
const count = (n: number, noun: string) =>
  `${String(n)} ${noun}${n === 1 ? '' : 's'}`;
/** An absent amount is stated as such; it is never shown as zero money. */
const amounts = (money: Totals['money']) =>
  money.length
    ? money.map((m) => `${m.formatted} ${m.currency} ${m.basis}`).join(' + ')
    : 'no known cost';
/** One aligned row; unknown cost appears whenever any line lacks a price. */
const row = (depth: number, label: string, value: Totals) =>
  [
    `${' '.repeat(depth * 2)}${label}`.padEnd(34),
    count(value.lines, 'line').padStart(9),
    value.lines ? amounts(value.money) : '-',
    ...(value.unknownCost ? [`${String(value.unknownCost)} unknown cost`] : []),
  ].join('  ');
/** What every reader reports; only some count labels they left out. */
interface Counts {
  recorded: number;
  superseded: number;
  conflictingHints: number;
  skipped: Record<string, number>;
  omitted?: Record<string, number>;
  unreadUsage?: Record<string, number>;
}
/** Non-zero reader counts, since a skip means the totals may be incomplete. */
function readRow(read: (typeof result.reads)[number]): string {
  const parts: Counts[] = 'files' in read ? read.files : [read];
  const sum = (pick: (part: Counts) => number) =>
    parts.reduce((total, part) => total + pick(part), 0);
  const tally = (groups: Iterable<Record<string, number>>) => {
    const counts = new Map<string, number>();
    for (const group of groups)
      for (const [reason, n] of Object.entries(group))
        if (n) counts.set(reason, (counts.get(reason) ?? 0) + n);
    return [...counts].map(([reason, n]) => `${reason} ${String(n)}`);
  };
  // A single-part read is its own summary; count it once.
  const skipped = tally([
    ...('files' in read ? [read.skipped] : []),
    ...parts.map((part) => part.skipped),
  ]);
  const unread = tally(parts.map((part) => part.unreadUsage ?? {}));
  const omitted = tally(parts.map((part) => part.omitted ?? {}));
  const conflicts = sum((part) => part.conflictingHints);
  return [
    `read ${read.source}`.padEnd(34),
    `${String(sum((part) => part.recorded))} recorded`,
    `${String(sum((part) => part.superseded))} repeated`,
    ...(conflicts ? [`${String(conflicts)} conflicting hints`] : []),
    ...(unread.length ? [`usage not priced: ${unread.join(', ')}`] : []),
    ...(omitted.length ? [`labels omitted: ${omitted.join(', ')}`] : []),
    ...(skipped.length ? [`skipped: ${skipped.join(', ')}`] : []),
  ].join('  ');
}
/** The same result as `--json`, laid out for a terminal. */
function render(): string {
  const out: string[] = [];
  for (const task of result.tasks) {
    out.push(row(0, task.id, task.total));
    out.push(row(1, 'planning', task.planning));
    out.push(row(1, 'execution', task.execution));
    for (const { key, buckets } of task.breakdown) {
      const present = buckets.filter((b) => b.value.kind === 'present');
      if (!present.length) continue;
      out.push(`  by ${key}`);
      for (const { value, ...bucket } of buckets)
        out.push(
          row(
            2,
            value.kind === 'present' ? value.value : `(${key} n/a)`,
            bucket,
          ),
        );
    }
    if (task.toolComponents.some((part) => part.name !== 'non-tool')) {
      out.push('  known cost by tool');
      for (const part of task.toolComponents)
        out.push(
          `${`    ${part.name}`.padEnd(34)}  ${''.padStart(9)}  ${part.formatted} ${part.currency} ${part.basis}`,
        );
    }
    out.push('');
  }
  if (result.suspense.lines) {
    const { ages, oldestOccurredAt, laterThanAsOf } = result.suspense;
    out.push(row(0, 'suspense (no single task)', result.suspense));
    const buckets = [
      ['later than asOf', laterThanAsOf],
      ['under an hour', ages.underHour - laterThanAsOf],
      ['under a day', ages.underDay],
      ['under a week', ages.underWeek],
      ['a week or more', ages.older],
    ] as const;
    out.push(
      `  age: ${buckets
        .filter(([, n]) => n)
        .map(([label, n]) => `${String(n)} ${label}`)
        .join(', ')}; oldest ${oldestOccurredAt ?? 'unknown'}`,
    );
  }
  for (const read of result.reads) out.push(readRow(read));
  return out.join('\n');
}
console.log(args.includes('--json') ? JSON.stringify(result) : render());
