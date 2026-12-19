/** Regression cases for report partition membership and option validation. */
import { expect, it, vi } from 'vitest';
import fc from 'fast-check';
import { createBooks } from '../src/books.js';
import { Decimal } from '../src/decimal.js';
import { activityId, ledgerId, sourceId } from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import { aggregate } from '../src/reporting.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';
import { FixtureDirectory } from './fixture-directory.js';

const now = instant('2024-01-01T00:00:00Z');

/** Effective lines with independently chosen dimension values. */
function line(i: number, dimensions: Record<string, string>) {
  return {
    id: activityId(`source-a:${String(i)}`),
    aliases: [],
    hints: [],
    revision: 0,
    posting: { kind: 'suspense' as const },
    destination: { kind: 'suspense' as const },
    facts: {
      occurredAt: now,
      evidence: [{ source: sourceId('source-a:log'), ref: 'entry' }],
      measurements: [],
      dimensions,
      cost: {
        kind: 'priced' as const,
        amounts: [
          {
            currency: 'ABC',
            basis: 'reported' as const,
            amount: Decimal.parse(String(i + 1)),
          },
        ],
      },
      funding: { kind: 'unknown' as const, reason: 'unknown' },
      evidenceRank: 0,
    },
  };
}

it('keeps absent, empty and literal values in distinct exact buckets', async () => {
  const report = await aggregate(
    [line(0, {}), line(1, { model: '' }), line(2, { model: 'absent' })],
    new FixtureDirectory(),
    0,
    now,
    ['model'],
  );
  expect(
    report.suspense.breakdown?.[0]?.buckets.map((b) => [
      b.value,
      b.totals.money[0]?.amount.toString(),
    ]),
  ).toEqual([
    [{ kind: 'absent' }, '1'],
    [{ kind: 'present', value: '' }, '2'],
    [{ kind: 'present', value: 'absent' }, '3'],
  ]);
});

it('assigns generated values to their own buckets', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(
        fc.option(fc.constantFrom('', 'absent', 'other'), { nil: undefined }),
        { maxLength: 40 },
      ),
      async (values) => {
        const expected = new Map<string | undefined, number>();
        const lines = values.map((value, i) => {
          expected.set(value, (expected.get(value) ?? 0) + i + 1);
          return line(i, value === undefined ? {} : { model: value });
        });
        const report = await aggregate(lines, new FixtureDirectory(), 0, now, [
          'model',
        ]);
        const buckets = report.suspense.breakdown?.[0]?.buckets ?? [];
        expect(buckets).toHaveLength(expected.size);
        for (const bucket of buckets) {
          const key =
            bucket.value.kind === 'absent' ? undefined : bucket.value.value;
          expect(bucket.totals.money[0]?.amount.toString()).toBe(
            String(expected.get(key)),
          );
          expected.delete(key);
        }
        expect(expected.size).toBe(0);
      },
    ),
  );
});

it('does not scan existing buckets for each new value', async () => {
  const original = Array.prototype.find;
  let comparisons = 0;
  const spy = vi.spyOn(Array.prototype, 'find').mockImplementation(function (
    this: unknown[],
    predicate,
    thisArg,
  ) {
    // The native generic method is typed as any through the spy overload.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-return
    return original.call(
      this,
      (value: unknown, index: number, array: unknown[]) => {
        comparisons++;
        return predicate.call(thisArg, value, index, array);
      },
    );
  });
  try {
    await aggregate(
      Array.from({ length: 300 }, (_, i) => line(i, { run: String(i) })),
      new FixtureDirectory(),
      0,
      now,
      ['run'],
    );
    expect(comparisons).toBeLessThan(3000);
  } finally {
    spy.mockRestore();
  }
});

// Returned bucket arrays must not keep an internal index reachable after reporting.
it('does not associate returned buckets with a persistent weak index', async () => {
  const indexed = new WeakSet<object>();
  // Preserve the native method to invoke with the spy's receiver.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const original = WeakMap.prototype.set;
  const spy = vi.spyOn(WeakMap.prototype, 'set').mockImplementation(function (
    this: WeakMap<WeakKey, unknown>,
    key: WeakKey,
    value: unknown,
  ) {
    if (Array.isArray(key) && value instanceof Map) indexed.add(key);
    return original.call(this, key, value);
  });
  try {
    const report = await aggregate(
      [line(0, { run: 'a' }), line(1, { run: 'b' })],
      new FixtureDirectory(),
      0,
      now,
      ['run'],
    );
    const buckets = report.suspense.breakdown?.[0]?.buckets;
    expect(buckets).toBeDefined();
    expect(indexed.has(buckets as object)).toBe(false);
  } finally {
    spy.mockRestore();
  }
});

it('rejects malformed breakdowns with a stable code', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => now },
  });
  const cut = await books.cut();
  const sparse = new Array<unknown>(2);
  sparse[0] = 'model';
  for (const breakdown of [null, sparse, [42]]) {
    await expect(
      books.report(cut, { asOf: now, breakdown } as never),
    ).rejects.toMatchObject({ code: 'InvalidReportOptions' });
  }
});
