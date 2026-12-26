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
import { price, type RateCard } from '../src/pricing/index.js';
import { decodeRecord, encodeRecord } from '../src/records.js';
import type { ActivityFacts, LedgerRecord } from '../src/records.js';
import type { Totals } from '../src/reporting.js';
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
          check(
            report.suspense,
            lines.filter((l) => !l.posted),
          );
          expect(report.objects).toHaveLength(posted.length ? 2 : 0);
          for (const object of report.objects) {
            check(object.rolledUp, posted);
            for (const bucket of object.breakdown?.[0]?.rolledUp ?? []) {
              const { value } = bucket;
              check(
                bucket.totals,
                posted.filter(
                  (l) => value.kind === 'present' && l.group === value.value,
                ),
              );
            }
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

  it('rejects a meter that is both measured and unknown', () => {
    expect(() =>
      price(
        { ...base, unknownMeasurements: [{ meter: tokens, reason: 'x' }] },
        card,
      ),
    ).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
  });
});
