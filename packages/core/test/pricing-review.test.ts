/** Regression cases from the adversarial pricing review. */
import { expect, it } from 'vitest';
import {
  Decimal,
  instant,
  meterId,
  rateCardId,
  AccountingError,
  MeterRegistry,
  sourceId,
  type ActivityFacts,
} from '../src/index.js';
import {
  formatAmount,
  price,
  selectCard,
  validateRateCard,
  validateRateCards,
  derive,
  type RateCard,
} from '../src/pricing/index.js';

const meter = meterId('vendor-a:unit');
const card: RateCard = {
  id: rateCardId('vendor-a:card'),
  version: '1',
  effectiveFrom: instant('2026-01-01T00:00:00Z'),
  currency: 'USD',
  basis: 'list',
  entries: [
    {
      meter,
      match: {},
      unitPrice: Decimal.parse('1'),
      per: Decimal.parse('1'),
    },
  ],
  required: [meter],
};
const activity = {
  occurredAt: instant('2026-02-01T00:00:00Z'),
  dimensions: {},
  measurements: [{ meter, value: Decimal.parse('1') }],
};

it('prices complete activity facts identically to their pricing projection', () => {
  const facts: ActivityFacts = {
    ...activity,
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    cost: { kind: 'unknown', reason: 'pending' },
    funding: { kind: 'unknown', reason: 'pending' },
    evidenceRank: 0,
  };
  expect(price(facts, card)).toEqual(price(activity, card));
});

it('requires explicit minor units for withdrawn currencies', () => {
  const oldTime = instant('2025-12-01T00:00:00Z');
  const oldCard = { ...card, effectiveFrom: oldTime, currency: 'BGN' };
  const result = price({ ...activity, occurredAt: oldTime }, oldCard);
  expect(result.kind).toBe('priced');
  if (result.kind !== 'priced' || !result.amounts[0])
    throw new Error('expected price');
  const amount = result.amounts[0].amount;
  for (const currency of ['BGN', 'SLL', 'MRO', 'ZMK']) {
    expect(() => formatAmount(amount, currency)).toThrow(
      expect.objectContaining({
        code: 'UnknownCurrencyMinorUnits',
        details: { currency },
      }),
    );
    expect(formatAmount(amount, currency, { minorUnits: 2 })).toBe('1.00');
  }
});

it('rejects invalid and ambiguous rates even in direct price calls', () => {
  const entry = card.entries[0];
  if (!entry) throw new Error('missing fixture');
  expect(() =>
    price(activity, {
      ...card,
      entries: [{ ...entry, per: Decimal.parse('3') }],
    }),
  ).toThrow();
  expect(() =>
    price(activity, {
      ...card,
      entries: [entry, { ...entry, unitPrice: Decimal.parse('2') }],
    }),
  ).toThrow(/AmbiguousRate/);
  expect(() =>
    price(activity, {
      ...card,
      entries: [{ ...entry, unitPrice: Decimal.parse('2') }, entry],
    }),
  ).toThrow(/AmbiguousRate/);
});

it('rejects malformed dimensions and conversion modes before computing', () => {
  expect(() =>
    price({ ...activity, dimensions: { tier: undefined } as never }, card),
  ).toThrow();
  expect(() =>
    derive(
      [],
      {},
      [
        {
          from: meter,
          to: meter,
          factor: Decimal.parse('1'),
          round: null as never,
        },
      ],
      { get: () => undefined },
    ),
  ).toThrow();
  expect(() =>
    derive(
      [],
      {},
      [
        {
          from: meter,
          to: meter,
          factor: Decimal.parse('1'),
          round: { scale: 0, mode: 'ceill' as never },
        },
      ],
      { get: () => undefined },
    ),
  ).toThrow();
});
it('explains an empty card and rejects an unmatched optional measurement', () => {
  const empty = price(activity, { ...card, entries: [], required: [] });
  expect(empty).toEqual({
    kind: 'unknown',
    reason: 'Rate card bills no meters',
  });
  const optional = meterId('vendor-a:optional');
  const cost = price(
    {
      ...activity,
      measurements: [
        ...activity.measurements,
        { meter: optional, value: Decimal.parse('1') },
      ],
    },
    {
      ...card,
      entries: [
        ...card.entries,
        {
          meter: optional,
          match: { model: 'model-a' },
          unitPrice: Decimal.parse('1'),
          per: Decimal.parse('1'),
        },
      ],
    },
  );
  expect(cost.kind).toBe('unknown');
  if (cost.kind === 'unknown') expect(cost.reason).toContain(optional);
});

it('detaches the selected card from mutable caller data', () => {
  const entry = {
    meter,
    match: {},
    unitPrice: Decimal.parse('1'),
    per: Decimal.parse('1'),
  };
  const selected = selectCard(
    [{ ...card, entries: [entry] }],
    activity.occurredAt,
  );
  expect(selected).toBeDefined();
  entry.unitPrice = Decimal.parse('2');
  expect(selected?.entries[0]?.unitPrice.toString()).toBe('1');
  expect(Object.isFrozen(selected?.entries[0])).toBe(true);
  if (!selected) throw new Error('expected selected card');
  const cost = price(activity, selected);
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('1');
});
it('canonicalizes instants for intervals and equivalent ties', () => {
  const raw = '2026-01-01T00:00:00Z' as typeof card.effectiveFrom;
  const canonical = instant(raw);
  expect(
    selectCard([{ ...card, effectiveFrom: raw }], canonical),
  ).toBeDefined();
  expect(
    price(
      { ...activity, occurredAt: canonical },
      { ...card, effectiveFrom: raw },
    ).kind,
  ).toBe('priced');
  expect(() =>
    selectCard(
      [
        { ...card, effectiveFrom: raw },
        { ...card, version: '2', effectiveFrom: canonical },
      ],
      activity.occurredAt,
    ),
  ).toThrow(/AmbiguousRate/);
  expect(() => {
    validateRateCard({ ...card, effectiveFrom: raw, effectiveTo: canonical });
  }).toThrow();
});
it('rejects malformed match values and accepts an opaque empty version', () => {
  const entry = card.entries[0];
  if (!entry) throw new Error('missing fixture');
  expect(() => {
    validateRateCards([
      card,
      { ...card, entries: [{ ...entry, match: { tier: undefined } as never }] },
    ]);
  }).toThrow();
  expect(() => {
    validateRateCard({ ...card, version: '' });
  }).not.toThrow();
});
it('rejects conflicting identities and masked ties in selection', () => {
  const newer = {
    ...card,
    effectiveFrom: instant('2026-02-01T00:00:00Z'),
    currency: 'EUR',
  };
  expect(() => selectCard([card, newer], activity.occurredAt)).toThrow(
    /RateCardConflict/,
  );
  expect(() =>
    selectCard([card, newer], instant('2026-01-15T00:00:00Z')),
  ).toThrow(/RateCardConflict/);
  expect(() =>
    selectCard(
      [card, { ...card, version: '2' }, { ...newer, version: '3' }],
      activity.occurredAt,
    ),
  ).toThrow(/AmbiguousRate/);
});
it('rejects negative and duplicate measurements and keeps zero valid', () => {
  expect(() =>
    price(
      { ...activity, measurements: [{ meter, value: Decimal.parse('-1') }] },
      card,
    ),
  ).toThrow(/NegativeQuantity/);
  expect(() =>
    price(
      {
        ...activity,
        measurements: [...activity.measurements, ...activity.measurements],
      },
      card,
    ),
  ).toThrow();
  expect(
    price(
      { ...activity, measurements: [{ meter, value: Decimal.parse('0') }] },
      card,
    ).kind,
  ).toBe('priced');
});
it('uses ISO minor units for IQD and rejects invalid rounding modes', () => {
  expect(formatAmount(Decimal.parse('1.234'), 'IQD')).toBe('1.234');
  expect(() =>
    formatAmount(Decimal.parse('1.999'), 'USD', { mode: 'ceill' as never }),
  ).toThrow();
  expect(() =>
    formatAmount(Decimal.parse('1'), 'USD', { mode: null as never }),
  ).toThrow();
});
it('preserves custom adapter error codes', () => {
  expect(new AccountingError('AdapterFailure', { retryable: false }).code).toBe(
    'AdapterFailure',
  );
});
it('applies an exact dimension-matched conversion', () => {
  const target = meterId('vendor-a:derived');
  const meters = new MeterRegistry();
  meters.register({ id: target, unit: 'units', maxScale: 1 });
  const result = derive(
    [{ meter, value: Decimal.parse('1.25') }],
    { model: 'model-a' },
    [
      {
        from: meter,
        to: target,
        match: { model: 'model-a' },
        factor: Decimal.parse('2'),
      },
    ],
    meters,
  );
  expect(result.map((q) => q.value.toString())).toEqual(['1.25', '2.5']);
});
it('returns the complete exact worked cost with its provenance', () => {
  const output = meterId('vendor-a:output');
  const worked = {
    ...card,
    entries: [
      {
        meter,
        match: { model: 'model-a' },
        unitPrice: Decimal.parse('3'),
        per: Decimal.parse('1000000'),
      },
      {
        meter: output,
        match: { model: 'model-a' },
        unitPrice: Decimal.parse('15'),
        per: Decimal.parse('1000000'),
      },
    ],
    required: [meter, output],
  };
  expect(
    price(
      {
        occurredAt: activity.occurredAt,
        dimensions: { model: 'model-a' },
        measurements: [
          { meter, value: Decimal.parse('1200') },
          { meter: output, value: Decimal.parse('300') },
        ],
      },
      worked,
    ),
  ).toEqual({
    kind: 'priced',
    amounts: [
      {
        amount: Decimal.parse('0.0081'),
        currency: 'USD',
        basis: 'list',
        rateCard: { id: card.id, version: card.version },
      },
    ],
  });
});
it('rejects malformed identity and currency values', () => {
  expect(() => {
    validateRateCard({ ...card, version: 1 as never });
  }).toThrow();
  expect(() => {
    validateRateCard({ ...card, currency: ['USD'] as never });
  }).toThrow();
  expect(() => {
    validateRateCard({ ...card, currency: 'vendor..a:credits' });
  }).toThrow();
  expect(() => {
    validateRateCard({ ...card, currency: 'vendor-a:e\u0301' });
  }).toThrow();
  expect(() => {
    validateRateCard({ ...card, effectiveTo: '' as never });
  }).toThrow();
});
