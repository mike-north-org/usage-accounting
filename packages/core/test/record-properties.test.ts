/** Recording replay and recovery properties. @see ../../../docs/spec/core.md */
import { expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { createBooks } from '../src/books.js';
import { Decimal } from '../src/decimal.js';
import { activityId, ledgerId, sourceId } from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import { MemoryCostObjectDirectory } from '../src/testing/directory.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';

// core.md 5.3: any replay count and a crash after claim still produce one line.
it('recovers claims and leaves replay totals unchanged', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 10 }),
      fc.boolean(),
      async (replays, orphan) => {
        const id = activityId('source-a:one');
        const ledger = new MemoryLedger(ledgerId('ledger-a'));
        const index = new MemoryIdentityIndex();
        const books = createBooks({
          ledgers: [ledger],
          index,
          directory: new MemoryCostObjectDirectory(),
          routes: { entries: [], default: ledger.id },
          meters: new MeterRegistry(),
          clock: { now: () => instant('2024-01-01T00:00:00Z') },
        });
        const input = {
          id,
          hints: [],
          facts: {
            occurredAt: instant('2024-01-01T00:00:00Z'),
            evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
            measurements: [],
            dimensions: {},
            cost: {
              kind: 'priced' as const,
              amounts: [
                {
                  amount: Decimal.parse('2.5'),
                  currency: 'ABC',
                  basis: 'reported' as const,
                },
              ],
            },
            funding: { kind: 'unknown' as const, reason: 'unknown' },
            evidenceRank: 0,
          },
        };
        if (orphan) {
          vi.spyOn(ledger, 'appendIfAbsent').mockRejectedValueOnce(
            new Error('interrupted'),
          );
          await expect(
            books
              .source({
                sources: [sourceId('source-a:log')],
                namespaces: ['source-a'],
              })
              .record(input),
          ).rejects.toThrow('interrupted');
        }
        expect(
          (
            await books
              .source({
                sources: [
                  sourceId('source-a:log'),
                  sourceId('source-b:log'),
                  sourceId('source-c:log'),
                ],
                namespaces: ['source-a', 'source-b', 'source-c'],
              })
              .record(input)
          ).status,
        ).toBe('created');
        const cut = await books.cut();
        const options = { asOf: instant('2024-01-01T00:00:00Z') };
        const before = await books.report(cut, options);
        for (let i = 0; i < replays; i++)
          expect(
            (
              await books
                .source({
                  sources: [
                    sourceId('source-a:log'),
                    sourceId('source-b:log'),
                    sourceId('source-c:log'),
                  ],
                  namespaces: ['source-a', 'source-b', 'source-c'],
                })
                .record(input)
            ).status,
          ).toBe('existing');
        expect(await books.report(await books.cut(), options)).toEqual(before);
        expect(await ledger.head()).toBe(0);
        expect(await books.pendingLines()).toEqual([]);
      },
    ),
    { seed: 92, numRuns: 30 },
  );
});
