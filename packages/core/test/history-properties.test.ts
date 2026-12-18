/** Full-history replay. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import fc from 'fast-check';
import { createBooks } from '../src/books.js';
import { Decimal } from '../src/decimal.js';
import { activityId, costObjectId, ledgerId, sourceId } from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import { MemoryCostObjectDirectory } from '../src/testing/directory.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';
import { decodeRecord, encodeRecord } from '../src/records.js';

// core.md 13.3: replaying records, corrections and assignments into fresh books preserves reports.
it('replays complete histories with identical effective reports', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 0, max: 1000 }), {
        minLength: 1,
        maxLength: 8,
      }),
      async (amounts) => {
        const run = async () => {
          const directory = new MemoryCostObjectDirectory();
          const target = costObjectId('project:one');
          await directory.create(target);
          const ledger = new MemoryLedger(ledgerId('ledger-a'));
          const books = createBooks({
            ledgers: [ledger],
            index: new MemoryIdentityIndex(),
            directory,
            routes: { entries: [], default: ledger.id },
            meters: new MeterRegistry(),
            clock: { now: () => instant('2024-01-01T00:00:00Z') },
          });
          for (const [i, amount] of amounts.entries()) {
            const id = activityId(`source-a:item-${String(i)}`);
            const facts = {
              occurredAt: instant('2024-01-01T00:00:00Z'),
              evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
              measurements: [],
              dimensions: {},
              cost: {
                kind: 'priced' as const,
                amounts: [
                  {
                    amount: Decimal.parse(String(amount)),
                    currency: 'ABC',
                    basis: 'reported' as const,
                  },
                ],
              },
              funding: { kind: 'unknown' as const, reason: 'unknown' },
              evidenceRank: 0,
            };
            await books
              .source({
                sources: [
                  sourceId('source-a:log'),
                  sourceId('source-b:log'),
                  sourceId('source-c:log'),
                ],
                namespaces: ['source-a', 'source-b', 'source-c'],
              })
              .record({ id, hints: [], facts });
            await books
              .source({
                sources: [
                  sourceId('source-a:log'),
                  sourceId('source-b:log'),
                  sourceId('source-c:log'),
                ],
                namespaces: ['source-a', 'source-b', 'source-c'],
              })
              .correct({
                lineId: id,
                revision: 1,
                correctionKey: 'correct-1',
                facts: {
                  ...facts,
                  evidenceRank: 1,
                  cost: {
                    kind: 'priced',
                    amounts: [
                      {
                        amount: Decimal.parse(String(amount + 1)),
                        currency: 'ABC',
                        basis: 'reported',
                      },
                    ],
                  },
                },
              });
            if (i % 2 === 0)
              await books.assign({
                lineId: id,
                assignmentId: 'assign-1',
                costObject: target,
              });
          }
          const beforeRetirement = await books.report(await books.cut(), {
            asOf: instant('2024-01-01T00:00:00Z'),
          });
          await directory.retire(target);
          const original = await books.report(await books.cut(), {
            asOf: instant('2024-01-01T00:00:00Z'),
          });
          const encoded = [];
          for await (const { record } of ledger.read(0, await ledger.head()))
            encoded.push(
              JSON.parse(JSON.stringify(encodeRecord(record))) as unknown,
            );
          const freshLedger = new MemoryLedger(ledgerId('ledger-a'));
          const freshIndex = new MemoryIdentityIndex();
          const freshDirectory = new MemoryCostObjectDirectory();
          await freshDirectory.create(target);
          await freshDirectory.retire(target);
          for (const item of encoded) {
            const record = decodeRecord(item);
            if (
              record.kind === 'revision' &&
              record.revision === 0 &&
              record.correctionKey === undefined
            )
              await freshIndex.claim(
                [record.lineId],
                { lineId: record.lineId, home: freshLedger.id, intent: record },
                ['source-a'],
              );
            await freshLedger.appendIfAbsent(record);
          }
          const fresh = createBooks({
            ledgers: [freshLedger],
            index: freshIndex,
            directory: freshDirectory,
            routes: { entries: [], default: freshLedger.id },
            meters: new MeterRegistry(),
            clock: { now: () => instant('2024-01-01T00:00:00Z') },
          });
          const replay = await fresh.report(await fresh.cut(), {
            asOf: instant('2024-01-01T00:00:00Z'),
          });
          return { beforeRetirement, original, replay };
        };
        const { beforeRetirement, original, replay } = await run();
        const assigned = amounts.filter((_, i) => i % 2 === 0);
        const suspended = amounts.filter((_, i) => i % 2 !== 0);
        const sum = (values: number[]) =>
          String(values.reduce((total, value) => total + value + 1, 0));
        for (const report of [beforeRetirement, original, replay]) {
          expect(report.objects[0]?.direct.lines).toBe(assigned.length);
          expect(report.objects[0]?.direct.money[0]?.amount.toString()).toBe(
            sum(assigned),
          );
          expect(report.suspense.lines).toBe(suspended.length);
          if (suspended.length)
            expect(report.suspense.money[0]?.amount.toString()).toBe(
              sum(suspended),
            );
        }
        expect(replay).toEqual(original);
      },
    ),
    { seed: 97, numRuns: 30 },
  );
});
