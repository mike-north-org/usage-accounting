/** Concurrent correction invariants. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import fc from 'fast-check';
import { createBooks } from '../src/books.js';
import { Decimal } from '../src/decimal.js';
import { AccountingError } from '../src/errors.js';
import { activityId, ledgerId, sourceId } from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import { MemoryCostObjectDirectory } from '../src/testing/directory.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';

// core.md 6.1 and 6.3: racing writers retry with fresh keys, producing contiguous revisions.
it('preserves revisions and highest revision facts under concurrent retries', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 0, max: 100 }), {
        minLength: 1,
        maxLength: 8,
      }),
      async (values) => {
        const ledger = new MemoryLedger(ledgerId('ledger-a'));
        const books = createBooks({
          ledgers: [ledger],
          index: new MemoryIdentityIndex(),
          directory: new MemoryCostObjectDirectory(),
          routes: { entries: [], default: ledger.id },
          meters: new MeterRegistry(),
          clock: { now: () => instant('2024-01-01T00:00:00Z') },
        });
        const id = activityId('source-a:line');
        const facts = (value: number) => ({
          occurredAt: instant('2024-01-01T00:00:00Z'),
          evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
          measurements: [],
          dimensions: { value: String(value) },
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
        });
        const source = books.source({
          sources: [
            sourceId('source-a:log'),
            sourceId('source-b:log'),
            sourceId('source-c:log'),
          ],
          namespaces: ['source-a', 'source-b', 'source-c'],
        });
        await source.record({ id, hints: [], facts: facts(0) });
        const accepted = new Map<
          string,
          { revision: number; facts: ReturnType<typeof facts> }
        >();
        await Promise.all(
          values.map(async (value, writer) => {
            let attempt = 0;
            for (;;) {
              const current = await source.line(id);
              if (!current) throw new Error('Missing line');
              const revision = current.revision + 1;
              const command = {
                lineId: id,
                revision,
                correctionKey: `${String(writer)}-${String(attempt++)}`,
                facts: facts(value),
              };
              const outcomes = await Promise.allSettled([
                source.correct(command),
                source.correct(command),
              ]);
              if (outcomes.every((result) => result.status === 'fulfilled')) {
                accepted.set(command.correctionKey, {
                  revision,
                  facts: command.facts,
                });
                return;
              }
              for (const outcome of outcomes) {
                if (
                  outcome.status !== 'rejected' ||
                  !(outcome.reason instanceof AccountingError) ||
                  outcome.reason.code !== 'RevisionConflict'
                )
                  throw new Error('Unexpected correction outcome');
              }
            }
          }),
        );
        const records = await ledger.readLine(id);
        const revisions = records
          .map(({ record }) => record)
          .filter((record) => record.kind === 'revision');
        expect(revisions.map((record) => record.revision)).toEqual(
          Array.from({ length: values.length + 1 }, (_, i) => i),
        );
        const keys = revisions.slice(1).map((record) => {
          if (!record.correctionKey) throw new Error('Missing correction key');
          const expected = accepted.get(record.correctionKey);
          expect(expected).toBeDefined();
          expect(record.revision).toBe(expected?.revision);
          expect(record.facts).toEqual(expected?.facts);
          return record.correctionKey;
        });
        expect(new Set(keys).size).toBe(keys.length);
        const lastKey = keys.at(-1);
        expect((await source.line(id))?.facts).toEqual(
          lastKey ? accepted.get(lastKey)?.facts : facts(0),
        );
      },
    ),
    { seed: 91, numRuns: 30 },
  );
});
