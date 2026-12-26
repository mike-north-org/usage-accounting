/** Reports of resources nobody priced. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import fc from 'fast-check';
import { createBooks } from '../src/books.js';
import { Decimal } from '../src/decimal.js';
import {
  activityId,
  costObjectId,
  ledgerId,
  meterId,
  poolId,
  sourceId,
} from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import type { Cost } from '../src/records.js';
import type { Report } from '../src/reporting.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';
import { FixtureDirectory } from './fixture-directory.js';

const seconds = meterId('source-a:job-seconds');
const tokens = meterId('source-a:tokens');
const parent = costObjectId('project:parent');
const child = costObjectId('project:child');
const asOf = instant('2024-01-10T00:00:00Z');

interface Line {
  target: 'parent' | 'child' | 'suspense';
  seconds: string;
  tokens?: string | undefined;
  kind: string;
  day: number;
  draw?: string | undefined;
}

/** Record the lines in fresh books and report on them, split by kind. */
async function reportOf(
  lines: readonly Line[],
  costOf: (line: Line) => Cost,
): Promise<Report> {
  const directory = new FixtureDirectory();
  await directory.create(parent);
  await directory.create(child);
  await directory.setParent(child, parent);
  const meters = new MeterRegistry();
  meters.register({ id: seconds, unit: 'seconds', maxScale: 3 });
  meters.register({ id: tokens, unit: 'tokens', maxScale: 0 });
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => asOf },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  for (const [i, line] of lines.entries()) {
    const at = instant(`2024-01-0${String(line.day)}T00:00:00Z`);
    await source.record({
      id: activityId(`source-a:line-${String(i)}`),
      hints:
        line.target === 'suspense'
          ? []
          : [
              {
                kind: 'source-a:cost-object',
                value: line.target === 'parent' ? parent : child,
                at,
              },
            ],
      facts: {
        occurredAt: at,
        evidence: [{ source: sourceId('source-a:log'), ref: String(i) }],
        measurements: [
          { meter: seconds, value: Decimal.parse(line.seconds) },
          ...(line.tokens === undefined
            ? []
            : [{ meter: tokens, value: Decimal.parse(line.tokens) }]),
        ],
        dimensions: { kind: line.kind },
        cost: costOf(line),
        funding:
          line.draw === undefined
            ? { kind: 'unknown', reason: 'not observed' }
            : {
                kind: 'drawn',
                draws: [
                  {
                    pool: poolId('source-a:pool'),
                    unit: 'units',
                    amount: Decimal.parse(line.draw),
                  },
                ],
              },
        evidenceRank: 0,
      },
    });
  }
  return books.report(await books.cut(), { asOf, breakdown: ['kind'] });
}

const unknown = (): Cost => ({ kind: 'unknown', reason: 'not priced' });

// core.md 4 and 13.3: simultaneous durations add, at every level, with no price configured.
it('reports time per object, breakdown and suspense without any price', async () => {
  const report = await reportOf(
    [
      { target: 'child', seconds: '60', kind: 'ci', day: 1 },
      { target: 'child', seconds: '60', kind: 'ci', day: 1 },
      { target: 'parent', seconds: '1.5', kind: 'agent', day: 1 },
      { target: 'suspense', seconds: '7', kind: 'agent', day: 9 },
    ],
    unknown,
  );
  const time = (value: string) => [
    { meter: seconds, value: Decimal.parse(value) },
  ];
  const [childRow, parentRow] = report.objects;
  expect(childRow?.direct.quantities).toEqual(time('120'));
  expect(parentRow?.direct.quantities).toEqual(time('1.5'));
  expect(parentRow?.rolledUp.quantities).toEqual(time('121.5'));
  expect(
    parentRow?.breakdown?.[0]?.rolledUp.map((bucket) => [
      bucket.value,
      bucket.totals.quantities,
    ]),
  ).toEqual([
    [{ kind: 'present', value: 'agent' }, time('1.5')],
    [{ kind: 'present', value: 'ci' }, time('120')],
  ]);
  expect(report.suspense.quantities).toEqual(time('7'));
  expect(report.suspense.ages.underWeek).toBe(1);
  expect(parentRow?.rolledUp.money).toEqual([]);
  expect(report.suspense.money).toEqual([]);
});

// core.md 13.3, property 8: price is a view on top of quantities.
it('changes only money and unknown cost when prices are removed', async () => {
  const line = fc.record({
    target: fc.constantFrom('parent', 'child', 'suspense'),
    seconds: fc.integer({ min: 0, max: 99999 }).map((n) => `${String(n)}.125`),
    tokens: fc.option(
      fc.integer({ min: 0, max: 9999 }).map((n) => String(n)),
      { nil: undefined },
    ),
    kind: fc.constantFrom('agent', 'ci'),
    day: fc.integer({ min: 1, max: 9 }),
    draw: fc.option(
      fc.integer({ min: 1, max: 99 }).map((n) => String(n)),
      { nil: undefined },
    ),
  });
  const withoutMoney = (report: Report): unknown =>
    JSON.parse(
      JSON.stringify(report, (key, value: unknown) =>
        key === 'money' || key === 'unknownCost'
          ? undefined
          : value instanceof Decimal
            ? value.toString()
            : value,
      ),
    );
  await fc.assert(
    fc.asyncProperty(
      fc.array(line, { minLength: 1, maxLength: 12 }),
      async (lines) => {
        const priced = await reportOf(lines, (item) => ({
          kind: 'priced',
          amounts: [
            {
              amount: Decimal.parse(item.seconds),
              currency: 'ABC',
              basis: 'list',
            },
          ],
        }));
        const unpriced = await reportOf(lines, unknown);
        expect(withoutMoney(unpriced)).toEqual(withoutMoney(priced));
        const totals = [
          unpriced.suspense,
          ...(unpriced.suspense.breakdown?.[0]?.buckets ?? []).map(
            (bucket) => bucket.totals,
          ),
          ...unpriced.objects.flatMap((object) => [
            object.direct,
            object.rolledUp,
          ]),
        ];
        for (const total of totals) expect(total.unknownCost).toBe(total.lines);
      },
    ),
    { numRuns: 60 },
  );
});
