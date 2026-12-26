/** Quantities known to exist but not observed. @see ../../../docs/spec/core.md */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { createBooks } from '../src/books.js';
import { Decimal } from '../src/decimal.js';
import { validateFacts } from '../src/facts.js';
import {
  activityId,
  costObjectId,
  ledgerId,
  meterId,
  rateCardId,
  sourceId,
} from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import { derive, price, type RateCard } from '../src/pricing/index.js';
import { decodeRecord, encodeRecord } from '../src/records.js';
import type { ActivityFacts, LedgerRecord } from '../src/records.js';
import type { BreakdownBucket, Totals } from '../src/reporting.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';
import { FixtureDirectory } from './fixture-directory.js';

const seconds = meterId('source-a:seconds');
const tokens = meterId('source-a:tokens');
const now = instant('2024-01-01T00:00:00Z');
const meters = new MeterRegistry();
meters.register({ id: seconds, unit: 'seconds', maxScale: 0 });
meters.register({ id: tokens, unit: 'tokens', maxScale: 0 });

/** Facts whose every quantity was seen. */
const known: ActivityFacts = {
  occurredAt: now,
  evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
  measurements: [{ meter: tokens, value: Decimal.parse('5') }],
  dimensions: {},
  cost: { kind: 'unknown', reason: 'not priced' },
  funding: { kind: 'unknown', reason: 'not observed' },
  evidenceRank: 0,
};
const base: ActivityFacts = {
  ...known,
  unknownMeasurements: [{ meter: seconds, reason: 'no end time' }],
};

/** Fresh books with one parent and child, and a handle that records into them. */
async function setUp() {
  const directory = new FixtureDirectory();
  const parent = costObjectId('project:parent');
  const child = costObjectId('project:child');
  await directory.create(parent);
  await directory.create(child);
  await directory.setParent(child, parent);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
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
  return { books, source, child };
}

describe('core.md 5.1: unknown measurements', () => {
  it('accepts an activity whose only quantity is unknown', () => {
    expect(() => {
      validateFacts({ ...base, measurements: [] }, meters);
    }).not.toThrow();
  });

  it.each([
    ['an empty list', []],
    ['a meter that is also measured', [{ meter: tokens, reason: 'x' }]],
    [
      'a repeated meter',
      [
        { meter: seconds, reason: 'x' },
        { meter: seconds, reason: 'y' },
      ],
    ],
    ['an empty reason', [{ meter: seconds, reason: '' }]],
    ['an extra field', [{ meter: seconds, reason: 'x', value: '1' }]],
  ])('rejects %s', (_, unknownMeasurements) => {
    expect(() => {
      validateFacts({ ...base, unknownMeasurements }, meters);
    }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
  });

  it('rejects an unregistered meter', () => {
    const other = meterId('source-a:other');
    expect(() => {
      validateFacts(
        { ...base, unknownMeasurements: [{ meter: other, reason: 'x' }] },
        meters,
      );
    }).toThrow(expect.objectContaining({ code: 'UnknownMeter' }));
  });

  it('round-trips through the record encoding', () => {
    const record: LedgerRecord = {
      kind: 'revision',
      lineId: activityId('source-a:one'),
      revision: 0,
      directoryVersion: 0,
      facts: base,
      aliases: [],
      posting: { kind: 'suspense' },
      hints: [],
      homeLedger: ledgerId('ledger-a'),
      recordedAt: now,
      source: sourceId('source-a:log'),
    };
    const wire: unknown = JSON.parse(JSON.stringify(encodeRecord(record)));
    expect(decodeRecord(wire)).toEqual(record);
  });
});

describe('core.md 13.3: unknown quantities in reports', () => {
  it('clears the count when a correction supplies the quantity', async () => {
    const { books, source } = await setUp();
    const id = activityId('source-a:one');
    await source.record({ id, hints: [], facts: base });
    const before = await books.report(await books.cut(), { asOf: now });
    expect(before.suspense.unknownQuantities).toEqual([
      { meter: seconds, lines: 1 },
    ]);
    expect(before.suspense.quantities.map((q) => q.meter)).toEqual([tokens]);

    await source.correct({
      lineId: id,
      revision: 1,
      correctionKey: 'end-seen',
      facts: {
        ...known,
        measurements: [
          ...base.measurements,
          { meter: seconds, value: Decimal.parse('9') },
        ],
      },
    });
    const after = await books.report(await books.cut(), { asOf: now });
    expect(after.suspense.unknownQuantities).toEqual([]);
    expect(after.suspense.quantities).toContainEqual({
      meter: seconds,
      value: Decimal.parse('9'),
    });
  });

  it('orders unknown meters independently of evidence order', async () => {
    const { books, source } = await setUp();
    await source.record({
      id: activityId('source-a:one'),
      hints: [],
      facts: {
        ...known,
        measurements: [],
        unknownMeasurements: [
          { meter: tokens, reason: 'x' },
          { meter: seconds, reason: 'x' },
        ],
      },
    });
    const report = await books.report(await books.cut(), { asOf: now });
    expect(report.suspense.unknownQuantities).toEqual([
      { meter: seconds, lines: 1 },
      { meter: tokens, lines: 1 },
    ]);
  });

  it('counts each unknown once per level and never changes a sum', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            value: fc.option(fc.integer({ min: 0, max: 999 })),
            posted: fc.boolean(),
            group: fc.constantFrom('a', 'b'),
          }),
          { minLength: 1, maxLength: 15 },
        ),
        async (lines) => {
          const { books, source, child } = await setUp();
          for (const [i, line] of lines.entries()) {
            await source.record({
              id: activityId(`source-a:line-${String(i)}`),
              hints: line.posted
                ? [{ kind: 'source-a:cost-object', value: child, at: now }]
                : [],
              facts:
                line.value === null
                  ? { ...base, dimensions: { group: line.group } }
                  : {
                      ...known,
                      dimensions: { group: line.group },
                      measurements: [
                        {
                          meter: seconds,
                          value: Decimal.parse(String(line.value)),
                        },
                      ],
                    },
            });
          }
          const report = await books.report(await books.cut(), {
            asOf: now,
            breakdown: ['group'],
          });
          const check = (totals: Totals, expected: typeof lines) => {
            const unseen = expected.filter((l) => l.value === null).length;
            const seen = expected.filter((l) => l.value !== null);
            expect(totals.unknownQuantities).toEqual(
              unseen ? [{ meter: seconds, lines: unseen }] : [],
            );
            const sum = totals.quantities.find((q) => q.meter === seconds);
            expect(sum?.value.toString()).toBe(
              seen.length
                ? String(seen.reduce((n, l) => n + (l.value ?? 0), 0))
                : undefined,
            );
          };
          const posted = lines.filter((l) => l.posted);
          const suspended = lines.filter((l) => !l.posted);
          const checkBuckets = (
            buckets: readonly BreakdownBucket[] | undefined,
            expected: typeof lines,
          ) => {
            expect(buckets?.map((b) => b.value)).toEqual(
              [...new Set(expected.map((l) => l.group))]
                .sort()
                .map((value) => ({ kind: 'present', value })),
            );
            for (const { value, totals } of buckets ?? [])
              check(
                totals,
                expected.filter(
                  (l) => value.kind === 'present' && l.group === value.value,
                ),
              );
          };
          check(report.suspense, suspended);
          checkBuckets(report.suspense.breakdown?.[0]?.buckets, suspended);
          expect(report.objects).toHaveLength(posted.length ? 2 : 0);
          for (const object of report.objects) {
            const direct = object.id === child ? posted : [];
            check(object.direct, direct);
            check(object.rolledUp, posted);
            checkBuckets(object.breakdown?.[0]?.direct, direct);
            checkBuckets(object.breakdown?.[0]?.rolledUp, posted);
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});

describe('pricing.md section 3: unknown quantities', () => {
  const rate = (meter: typeof tokens) => ({
    meter,
    match: {},
    unitPrice: Decimal.parse('2'),
    per: Decimal.parse('1'),
  });
  const card: RateCard = {
    id: rateCardId('vendor-a:card'),
    version: '1',
    effectiveFrom: now,
    currency: 'ABC',
    basis: 'list',
    entries: [rate(tokens), rate(seconds)],
    required: [tokens],
  };

  it('does not price an optional billed meter that is unknown as zero', () => {
    expect(price(base, card)).toEqual({
      kind: 'unknown',
      reason: 'Unknown quantity of source-a:seconds (no end time)',
    });
  });

  it('ignores an unknown quantity of a meter the card does not mention', () => {
    expect(price(base, { ...card, entries: [rate(tokens)] })).toMatchObject({
      kind: 'priced',
      amounts: [{ amount: Decimal.parse('10') }],
    });
  });

  it('treats unknown quantities of known-unpriced meters as unknown cost', () => {
    const only = { ...card, entries: [rate(tokens)] };
    for (const constrained of [
      { ...only, unpricedMeters: [seconds] },
      { ...only, unpriced: [{ meter: seconds, reason: 'no list price' }] },
    ])
      expect(price(base, constrained)).toMatchObject({ kind: 'unknown' });
  });

  it('applies a conditional unpriced rule only where it matches', () => {
    const conditional = {
      ...card,
      entries: [rate(tokens)],
      unpriced: [
        { meter: seconds, reason: 'no list price', match: { mode: 'fast' } },
      ],
    };
    expect(price(base, conditional).kind).toBe('priced');
    const fast = { ...base, dimensions: { mode: 'fast' } };
    expect(price(fast, conditional).kind).toBe('unknown');
  });

  it('accepts an explicitly undefined list as none', () => {
    // The types forbid this; untyped callers can still send it.
    const input = {
      ...known,
      unknownMeasurements: undefined,
    } as unknown as ActivityFacts;
    expect(price(input, card).kind).toBe('priced');
  });

  describe('with a subset whose child is unknown', () => {
    const part = meterId('source-a:part');
    const subsetCard = (requires?: typeof seconds): RateCard => ({
      ...card,
      subsets: [
        { child: part, parent: tokens, ...(requires ? { requires } : {}) },
      ],
    });
    const unseenPart = (...measured: (typeof tokens)[]) => ({
      ...known,
      measurements: measured.map((meter) => ({
        meter,
        value: Decimal.parse('5'),
      })),
      unknownMeasurements: [{ meter: part, reason: 'not split out' }],
    });

    it('prices from a measured parent', () => {
      expect(price(unseenPart(tokens), subsetCard())).toMatchObject({
        kind: 'priced',
        amounts: [{ amount: Decimal.parse('10') }],
      });
    });

    it('is unknown when the billed parent is not measured', () => {
      const optionalParent = { ...subsetCard(), required: [seconds] };
      expect(price(unseenPart(seconds), optionalParent).kind).toBe('unknown');
    });

    it('is unknown when an unmeasured parent is itself part of a billed whole', () => {
      const middle = meterId('source-a:middle');
      const nested = {
        ...card,
        required: [seconds],
        subsets: [
          { child: part, parent: middle },
          { child: middle, parent: tokens },
        ],
      };
      expect(price(unseenPart(seconds), nested).kind).toBe('unknown');
    });

    it('is unknown when the required companion is not measured', () => {
      expect(price(unseenPart(tokens), subsetCard(seconds)).kind).toBe(
        'unknown',
      );
      expect(price(unseenPart(tokens, seconds), subsetCard(seconds)).kind).toBe(
        'priced',
      );
    });
  });

  it('derives nothing from an unknown source quantity', () => {
    const conversion = {
      from: seconds,
      to: tokens,
      factor: Decimal.parse('1'),
    };
    const derived = derive([], {}, [conversion], meters);
    expect(derived).toEqual([]);
    expect(price({ ...base, measurements: derived }, card).kind).toBe(
      'unknown',
    );
  });

  it('rejects a meter that is both measured and unknown', () => {
    expect(() =>
      price(
        { ...base, unknownMeasurements: [{ meter: tokens, reason: 'x' }] },
        card,
      ),
    ).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
  });
});
