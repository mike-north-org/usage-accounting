/** Conservation of report partitions across effective histories. */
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
import type { BreakdownBucket, Totals } from '../src/reporting.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';
import { FixtureDirectory } from './fixture-directory.js';

/** Compare complete keyed sums, including keys whose exact sum is zero. */
function checkPartition(total: Totals, buckets: BreakdownBucket[]): void {
  for (const key of ['lines', 'unknownCost', 'unknownFunding'] as const)
    expect(buckets.reduce((n, b) => n + b.totals[key], 0)).toBe(total[key]);
  for (const category of ['quantities', 'money', 'draws'] as const) {
    const collect = (totals: Totals[]) => {
      const sums = new Map<string, Decimal>();
      for (const t of totals) {
        for (const item of t[category]) {
          const key =
            'meter' in item
              ? JSON.stringify([item.meter])
              : 'currency' in item
                ? JSON.stringify([item.currency, item.basis])
                : JSON.stringify([item.pool, item.unit]);
          const value = 'value' in item ? item.value : item.amount;
          sums.set(key, (sums.get(key) ?? Decimal.parse('0')).add(value));
        }
      }
      return [...sums].map(([key, value]) => [key, value.toString()]).sort();
    };
    expect(collect(buckets.map((b) => b.totals))).toEqual(collect([total]));
  }
}

// Every requested partition conserves each accounting key at every destination.
it('conserves totals through arbitrary trees, effective revisions and partitions', async () => {
  const line = fc.record({
    destination: fc.integer({ min: -1, max: 5 }),
    value: fc.integer({ min: 0, max: 999 }),
    group: fc.integer({ min: 0, max: 3 }),
    revise: fc.boolean(),
    unknownCost: fc.boolean(),
    unknownFunding: fc.boolean(),
  });
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 0, max: 5 }), { minLength: 1, maxLength: 6 }),
      fc.array(line, { minLength: 1, maxLength: 18 }),
      async (parents, records) => {
        const directory = new FixtureDirectory();
        const ids = parents.map((_, i) =>
          costObjectId(`project:node-${String(i)}`),
        );
        for (const [i, id] of ids.entries()) {
          await directory.create(id);
          if (i > 0) await directory.setParent(id, ids[(parents[i] ?? 0) % i]);
        }
        const meter = meterId('source-a:units');
        const meters = new MeterRegistry();
        meters.register({ id: meter, unit: 'units', maxScale: 2 });
        const ledger = new MemoryLedger(ledgerId('ledger-a'));
        const now = instant('2024-01-01T00:00:00Z');
        const books = createBooks({
          ledgers: [ledger],
          index: new MemoryIdentityIndex(),
          directory,
          routes: { entries: [], default: ledger.id },
          meters,
          clock: { now: () => now },
        });
        const source = books.source({
          sources: [sourceId('source-a:log')],
          namespaces: ['source-a'],
        });
        for (const [i, record] of records.entries()) {
          const id = activityId(`source-a:item-${String(i)}`);
          const makeFacts = (revision: number) => ({
            occurredAt: now,
            evidence: [{ source: sourceId('source-a:log'), ref: 'entry' }],
            measurements: [
              {
                meter,
                value: Decimal.parse(
                  `${String(record.value)}.${String(revision + 1)}`,
                ),
              },
            ],
            dimensions:
              record.group === 0
                ? {}
                : {
                    category:
                      record.group === 1
                        ? ''
                        : record.group === 2
                          ? 'absent'
                          : 'other',
                    extra: String(revision),
                  },
            cost: record.unknownCost
              ? { kind: 'unknown' as const, reason: 'unknown' }
              : {
                  kind: 'priced' as const,
                  amounts: [
                    {
                      currency: i % 2 ? 'ABC' : 'DEF',
                      basis:
                        i % 2 ? ('reported' as const) : ('estimate' as const),
                      amount: Decimal.parse(
                        `${String(record.value)}.${String(revision + 1)}`,
                      ),
                    },
                  ],
                },
            funding: record.unknownFunding
              ? { kind: 'unknown' as const, reason: 'unknown' }
              : {
                  kind: 'drawn' as const,
                  draws: [
                    {
                      pool: poolId(i % 2 ? 'project:a' : 'project:b'),
                      unit: i % 3 ? 'a' : 'b',
                      amount: Decimal.parse(
                        `${String(record.value + 1)}.${String(revision + 1)}`,
                      ),
                    },
                  ],
                },
            evidenceRank: 0,
          });
          const target =
            record.destination < 0
              ? undefined
              : ids[record.destination % ids.length];
          await source.record({
            id,
            hints: target
              ? [{ kind: 'source-a:cost-object', value: target, at: now }]
              : [],
            facts: makeFacts(0),
          });
          if (record.revise)
            await source.correct({
              lineId: id,
              revision: 1,
              correctionKey: 'revision-1',
              facts: makeFacts(1),
            });
        }
        const report = await books.report(await books.cut(), {
          asOf: now,
          breakdown: ['category', 'extra', 'missing'],
        });
        for (const object of report.objects) {
          expect(object.breakdown).toHaveLength(3);
          for (const part of object.breakdown ?? []) {
            checkPartition(object.direct, part.direct);
            checkPartition(object.rolledUp, part.rolledUp);
          }
        }
        expect(report.suspense.breakdown).toHaveLength(3);
        for (const part of report.suspense.breakdown ?? [])
          checkPartition(report.suspense, part.buckets);
      },
    ),
    { numRuns: 100 },
  );
});
