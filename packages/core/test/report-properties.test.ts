/** Reporting invariants across storage topologies. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import fc from 'fast-check';
import { createBooks } from '../src/books.js';
import { Decimal } from '../src/decimal.js';
import { activityId, costObjectId, ledgerId, sourceId } from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import { FixtureDirectory } from './fixture-directory.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';

// core.md 13.3: identical histories produce identical totals under all three ledger topologies.
it('is independent of topology and replay', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 0, max: 1000 }), {
        minLength: 3,
        maxLength: 10,
      }),
      async (values) => {
        const run = async (topology: number) => {
          const directory = new FixtureDirectory();
          const target = costObjectId('project:one');
          await directory.create(target);
          const a = new MemoryLedger(ledgerId('ledger-a'));
          const b = new MemoryLedger(ledgerId('ledger-b'));
          const c = new MemoryLedger(ledgerId('ledger-c'));
          const ledgers =
            topology === 0 ? [a] : topology === 1 ? [a, b] : [a, b, c];
          const entries =
            topology === 0
              ? []
              : topology === 1
                ? [['source-b', b.id] as const]
                : [['source-b', b.id] as const, ['source-c', c.id] as const];
          const books = createBooks({
            ledgers,
            index: new MemoryIdentityIndex(),
            directory,
            routes: { entries, default: a.id },
            meters: new MeterRegistry(),
            clock: { now: () => instant('2024-01-01T00:00:00Z') },
          });
          const source = books.source({
            sources: [
              sourceId('source-a:log'),
              sourceId('source-b:log'),
              sourceId('source-c:log'),
            ],
            namespaces: ['source-a', 'source-b', 'source-c'],
          });
          const inputs: Array<Parameters<typeof source.record>[0]> = [];
          const expectedByLedger = new Map(
            ledgers.map((ledger) => [ledger.id, [] as string[]]),
          );
          const expectedMoney = new Map<string, number>();
          for (const [i, value] of values.entries()) {
            const ns =
              ['source-a', 'source-b', 'source-c'][i % 3] ?? 'source-a';
            const input = {
              id: activityId(`${ns}:item-${String(i)}`),
              hints: [
                {
                  kind: 'source-a:cost-object',
                  value: target,
                  at: instant('2024-01-01T00:00:00Z'),
                },
              ],
              facts: {
                occurredAt: instant('2024-01-01T00:00:00Z'),
                evidence: [{ source: sourceId(`${ns}:log`), ref: 'entry' }],
                measurements: [],
                dimensions: i % 3 === 0 ? {} : { model: i % 2 ? 'absent' : '' },
                cost: {
                  kind: 'priced' as const,
                  amounts: [
                    {
                      amount: Decimal.parse(String(value)),
                      currency:
                        i % 4 === 3 ? 'GHI' : i % 4 === 1 ? 'DEF' : 'ABC',
                      basis: 'reported' as const,
                    },
                  ],
                },
                funding: { kind: 'unknown' as const, reason: 'unknown' },
                evidenceRank: 0,
              },
            };
            inputs.push(input);
            const destination =
              topology === 0
                ? a.id
                : ns === 'source-b'
                  ? b.id
                  : topology === 2 && ns === 'source-c'
                    ? c.id
                    : a.id;
            expectedByLedger.get(destination)?.push(input.id);
            const currency = input.facts.cost.amounts[0]?.currency;
            if (!currency) throw new Error('Missing currency');
            expectedMoney.set(
              currency,
              (expectedMoney.get(currency) ?? 0) + value,
            );
            await source.record(input);
          }
          const options = {
            asOf: instant('2024-01-01T00:00:00Z'),
            breakdown: ['model', 'tool'],
          };
          const before = await books.report(await books.cut(), options);
          for (const input of inputs)
            expect((await source.record(input)).status).toBe('existing');
          const after = await books.report(await books.cut(), options);
          expect(after).toEqual(before);
          for (const ledger of ledgers) {
            const actual: string[] = [];
            for await (const { record } of ledger.read(0, await ledger.head()))
              actual.push(record.lineId);
            expect(actual).toEqual(expectedByLedger.get(ledger.id));
            expect(actual.length).toBeGreaterThan(0);
          }
          expect(after.objects[0]?.direct.lines).toBe(values.length);
          expect(after.suspense.lines).toBe(0);
          for (const object of after.objects) {
            for (const part of object.breakdown ?? []) {
              for (const side of ['direct', 'rolledUp'] as const) {
                expect(
                  part[side].reduce(
                    (sum, bucket) => sum + bucket.totals.lines,
                    0,
                  ),
                ).toBe(object[side].lines);
                for (const money of object[side].money) {
                  const sum = part[side].reduce(
                    (total, bucket) =>
                      total.add(
                        bucket.totals.money.find(
                          (item) =>
                            item.currency === money.currency &&
                            item.basis === money.basis,
                        )?.amount ?? Decimal.parse('0'),
                      ),
                    Decimal.parse('0'),
                  );
                  expect(sum.toString()).toBe(money.amount.toString());
                }
              }
            }
            expect(object.breakdown).toHaveLength(2);
          }
          expect(
            after.objects[0]?.direct.money.map((money) => [
              money.currency,
              money.amount.toString(),
            ]),
          ).toEqual(
            [...expectedMoney]
              .sort(([left], [right]) =>
                left < right ? -1 : left > right ? 1 : 0,
              )
              .map(([currency, amount]) => [currency, String(amount)]),
          );
          return after;
        };
        expect(await run(1)).toEqual(await run(0));
        expect(await run(2)).toEqual(await run(0));
      },
    ),
    { seed: 73, numRuns: 30 },
  );
});

// core.md 13.3: the same cut is deterministic and a new directory version restates ancestry.
it('restates the same positions according to the directory version', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 0, max: 10000 }), async (amount) => {
      const directory = new FixtureDirectory();
      const a = costObjectId('project:a');
      const b = costObjectId('project:b');
      const child = costObjectId('project:child');
      await directory.create(a);
      await directory.create(b);
      await directory.create(child);
      await directory.setParent(child, a);
      const ledger = new MemoryLedger(ledgerId('ledger-a'));
      const books = createBooks({
        ledgers: [ledger],
        index: new MemoryIdentityIndex(),
        directory,
        routes: { entries: [], default: ledger.id },
        meters: new MeterRegistry(),
        clock: { now: () => instant('2024-01-01T00:00:00Z') },
      });
      await books
        .source({
          sources: [
            sourceId('source-a:log'),
            sourceId('source-b:log'),
            sourceId('source-c:log'),
          ],
          namespaces: ['source-a', 'source-b', 'source-c'],
        })
        .record({
          id: activityId('source-a:one'),
          hints: [
            {
              kind: 'source-a:cost-object',
              value: child,
              at: instant('2024-01-01T00:00:00Z'),
            },
          ],
          facts: {
            occurredAt: instant('2024-01-01T00:00:00Z'),
            evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
            measurements: [],
            dimensions: {},
            cost: {
              kind: 'priced',
              amounts: [
                {
                  amount: Decimal.parse(String(amount)),
                  currency: 'ABC',
                  basis: 'reported',
                },
              ],
            },
            funding: { kind: 'unknown', reason: 'unknown' },
            evidenceRank: 0,
          },
        });
      const before = await books.cut();
      await directory.setParent(child, b);
      const after = await books.cut();
      const options = { asOf: instant('2024-01-01T00:00:00Z') };
      const first = await books.report(before, options);
      expect(await books.report(before, options)).toEqual(first);
      expect(before.positions).toEqual(after.positions);
      expect(first.objects.map((object) => object.id)).toEqual([a, child]);
      expect(
        (await books.report(after, options)).objects.map((object) => object.id),
      ).toEqual([b, child]);
    }),
    { seed: 100, numRuns: 30 },
  );
});

// core.md 13.1 and 13.3: any cut including a record before its directory version is incoherent.
it('rejects incoherent cuts for arbitrary directory versions', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 8 }), async (changes) => {
      const ledger = new MemoryLedger(ledgerId('ledger-a'));
      const directory = new FixtureDirectory();
      for (let i = 0; i < changes; i++)
        await directory.create(costObjectId(`project:object-${String(i)}`));
      const books = createBooks({
        ledgers: [ledger],
        index: new MemoryIdentityIndex(),
        directory,
        routes: { entries: [], default: ledger.id },
        meters: new MeterRegistry(),
        clock: { now: () => instant('2024-01-01T00:00:00Z') },
      });
      await books
        .source({
          sources: [
            sourceId('source-a:log'),
            sourceId('source-b:log'),
            sourceId('source-c:log'),
          ],
          namespaces: ['source-a', 'source-b', 'source-c'],
        })
        .record({
          id: activityId('source-a:one'),
          hints: [],
          facts: {
            occurredAt: instant('2024-01-01T00:00:00Z'),
            evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
            measurements: [],
            dimensions: {},
            cost: {
              kind: 'priced',
              amounts: [
                {
                  amount: Decimal.parse('1'),
                  currency: 'ABC',
                  basis: 'reported',
                },
              ],
            },
            funding: { kind: 'unknown', reason: 'unknown' },
            evidenceRank: 0,
          },
        });
      const cut = await books.cut();
      await expect(
        books.report(
          { ...cut, directoryVersion: changes - 1 },
          { asOf: instant('2024-01-01T00:00:00Z') },
        ),
      ).rejects.toMatchObject({ code: 'IncoherentCut' });
    }),
    { seed: 99, numRuns: 20 },
  );
});

// core.md 13.2 and 13.3: each line contributes once per ancestor and suspense contributes to none.
it('counts each line once along an ancestor chain and excludes suspense', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 6 }),
      fc.integer({ min: 1, max: 5 }),
      async (depth, count) => {
        const directory = new FixtureDirectory();
        const ids = Array.from({ length: depth }, (_, i) =>
          costObjectId(`project:node-${String(i)}`),
        );
        for (const [i, id] of ids.entries()) {
          await directory.create(id);
          const parent = ids[i - 1];
          if (parent) await directory.setParent(id, parent);
        }
        const ledger = new MemoryLedger(ledgerId('ledger-a'));
        const books = createBooks({
          ledgers: [ledger],
          index: new MemoryIdentityIndex(),
          directory,
          routes: { entries: [], default: ledger.id },
          meters: new MeterRegistry(),
          clock: { now: () => instant('2024-01-01T00:00:00Z') },
        });
        const target = ids.at(-1);
        if (!target) throw new Error('Missing leaf');
        const facts = {
          occurredAt: instant('2024-01-01T00:00:00Z'),
          evidence: [{ source: sourceId('source-a:log'), ref: 'entry' }],
          measurements: [],
          dimensions: {},
          cost: {
            kind: 'priced' as const,
            amounts: [
              {
                amount: Decimal.parse('1'),
                currency: 'ABC',
                basis: 'reported' as const,
              },
            ],
          },
          funding: { kind: 'unknown' as const, reason: 'unknown' },
          evidenceRank: 0,
        };
        for (let i = 0; i < count; i++)
          await books
            .source({
              sources: [
                sourceId('source-a:log'),
                sourceId('source-b:log'),
                sourceId('source-c:log'),
              ],
              namespaces: ['source-a', 'source-b', 'source-c'],
            })
            .record({
              id: activityId(`source-a:item-${String(i)}`),
              hints: [
                {
                  kind: 'source-a:cost-object',
                  value: target,
                  at: instant('2024-01-01T00:00:00Z'),
                },
              ],
              facts,
            });
        await books
          .source({
            sources: [
              sourceId('source-a:log'),
              sourceId('source-b:log'),
              sourceId('source-c:log'),
            ],
            namespaces: ['source-a', 'source-b', 'source-c'],
          })
          .record({ id: activityId('source-a:suspense'), hints: [], facts });
        const report = await books.report(await books.cut(), {
          asOf: instant('2024-01-01T00:00:00Z'),
          breakdown: ['missing'],
        });
        expect(report.objects).toHaveLength(depth);
        for (const object of report.objects) {
          expect(object.rolledUp.lines).toBe(count);
          expect(object.direct.lines).toBe(object.id === target ? count : 0);
          for (const part of object.breakdown ?? []) {
            for (const side of ['direct', 'rolledUp'] as const) {
              expect(
                part[side].reduce((n, bucket) => n + bucket.totals.lines, 0),
              ).toBe(object[side].lines);
              expect(
                part[side].reduce(
                  (n, bucket) => n + bucket.totals.unknownFunding,
                  0,
                ),
              ).toBe(object[side].unknownFunding);
            }
          }
        }
        expect(report.suspense.lines).toBe(1);
        expect(report.suspense.breakdown?.[0]?.buckets[0]?.value).toEqual({
          kind: 'absent',
        });
        expect(report.suspense.breakdown?.[0]?.buckets[0]?.totals.lines).toBe(
          report.suspense.lines,
        );
        expect(
          report.suspense.breakdown?.[0]?.buckets[0]?.totals.money,
        ).toEqual(report.suspense.money);
      },
    ),
    { seed: 95, numRuns: 30 },
  );
});
