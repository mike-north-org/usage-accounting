/** A minimal composer: Claude Code transcripts, one illustrative rate card, tasks matched by git branch. */
import { argv } from 'node:process';
import { parseArgs } from 'node:util';
import * as core from '@usage-accounting/core';
import type { ActivityFacts } from '@usage-accounting/core';
import * as testing from '@usage-accounting/core/testing';
import * as pricing from '@usage-accounting/core/pricing';
import * as claudeCode from '@usage-accounting/source-claude-code';
import { names } from '@usage-accounting/vocabulary-model-usage';

const { values, positionals } = parseArgs({
  args: argv.slice(2),
  options: { task: { type: 'string', multiple: true, default: [] } },
  allowPositionals: true,
});
const now = () => core.instant(new Date().toISOString());

// 1. Directory: one cost object per task, matched by the git branch hint.
const directory = new testing.MemoryCostObjectDirectory();
for (const spec of values.task) {
  const at = spec.indexOf('=');
  if (at < 1 || at === spec.length - 1)
    throw new Error(`--task must be <name>=<git branch>, got "${spec}"`);
  const [task, branch] = [spec.slice(0, at), spec.slice(at + 1)];
  const id = core.costObjectId(`task:${task}`);
  await directory.create(id);
  const always = [
    core.instant('0001-01-01T00:00:00Z'),
    core.instant('9999-12-31T00:00:00Z'),
  ] as const;
  await directory.mapHint('claude-code:branch', branch, id, ...always);
}

// 2. Books: meters, in-memory ledger and index, the directory, and a clock.
const meters = new core.MeterRegistry();
claudeCode.registerMeters(meters);
const ledger = new testing.MemoryLedger(core.ledgerId('main'));
const books = core.createBooks({
  ledgers: [ledger],
  index: new testing.MemoryIdentityIndex(),
  directory,
  routes: { entries: [], default: ledger.id },
  meters,
  clock: { now },
});

// 3. Pricing hand-off: price facts before they reach the books. ILLUSTRATIVE prices, not a vendor's.
const rate = (
  meter: core.MeterId,
  usdPerMillion: string,
): pricing.RateEntry => ({
  meter,
  match: {},
  unitPrice: core.Decimal.parse(usdPerMillion),
  per: core.Decimal.parse('1000000'),
});
const card: pricing.RateCard = {
  id: core.rateCardId('example:illustrative'),
  version: '1',
  effectiveFrom: core.instant('2000-01-01T00:00:00Z'),
  currency: 'USD',
  basis: 'list',
  entries: [
    rate(names.input, '1'),
    rate(names.output, '5'),
    rate(names.cacheRead, '0.1'),
    rate(names.cacheWrite, '1.25'),
  ],
  required: [names.input, names.output],
};
const priced = (facts: ActivityFacts): ActivityFacts => ({
  ...facts,
  cost: pricing.price(facts, card),
});

// 4. Source handle: the reader writes through a sink that prices every record and correction.
const source = books.source({
  sources: [core.sourceId('claude-code:session-log')],
  namespaces: ['claude-code'],
});
const sink: claudeCode.RecordSink = {
  record: (input, options) =>
    source.record({ ...input, facts: priced(input.facts) }, options),
  correct: (input) => source.correct({ ...input, facts: priced(input.facts) }),
  line: (id) => source.line(id),
};
// Skipped records are coverage gaps: report them, never drop them silently.
const read = {
  recorded: 0,
  superseded: 0,
  conflicts: 0,
  skipped: {} as Record<string, number>,
  unread: {} as Record<string, number>,
};
for (const path of positionals) {
  const summary = await claudeCode.readFile(path, sink);
  read.recorded += summary.recorded;
  read.superseded += summary.superseded;
  read.conflicts += summary.conflictingHints;
  for (const [reason, count] of Object.entries(summary.skipped))
    read.skipped[reason] = (read.skipped[reason] ?? 0) + count;
  for (const [field, count] of Object.entries(summary.unreadUsage))
    read.unread[field] = (read.unread[field] ?? 0) + count;
}
const unread = Object.entries(read.unread).map(
  ([field, count]) => `${field} ${String(count)}`,
);
const skipped = Object.entries(read.skipped).map(
  ([r, n]) => `${r} ${String(n)}`,
);
console.log(
  `read  ${String(read.recorded)} recorded  ${String(read.superseded)} repeated  skipped: ${skipped.join(', ') || 'none'}${read.conflicts ? `  conflicting hints ${String(read.conflicts)}` : ''}${unread.length ? `  usage not priced: ${unread.join(', ')}` : ''}`,
);

// 5. Report: list-price totals per task, then unattributed suspense.
const report = await books.report(await books.cut(), { asOf: now() });
const usd = (totals: core.Totals) =>
  pricing.formatAmount(
    totals.money.find((m) => m.currency === 'USD')?.amount ??
      core.Decimal.parse('0'),
    'USD',
  );
const row = (name: string, t: core.Totals) =>
  [
    name.padEnd(12),
    `${String(t.lines)} line${t.lines === 1 ? '' : 's'}`,
    `$${usd(t)} list`,
    `${String(t.unknownCost)} unknown`,
  ].join('  ');
for (const object of report.objects)
  console.log(row(object.id, object.rolledUp));
console.log(row('suspense', report.suspense));
