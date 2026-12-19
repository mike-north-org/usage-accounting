/** Pricing contracts from pricing.md sections 2 through 5. */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  Decimal,
  instant,
  meterId,
  rateCardId,
  MeterRegistry,
} from '../src/index.js';
import {
  derive,
  formatAmount,
  price,
  selectCard,
  validateRateCard,
  validateRateCards,
  type RateCard,
} from '../src/pricing/index.js';

const input = meterId('vendor-a:input');
const output = meterId('vendor-a:output');
const card: RateCard = {
  id: rateCardId('vendor-a:card'),
  version: '1',
  effectiveFrom: instant('2026-01-01T00:00:00Z'),
  currency: 'USD',
  basis: 'list',
  entries: [
    {
      meter: input,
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
  required: [input, output],
};

describe('pricing.md section 3', () => {
  it('does not waive an unrelated missing prerequisite when a subset equals its parent', () => {
    const child = meterId('vendor-a:part');
    const companion = meterId('vendor-a:companion');
    const activity = {
      occurredAt: instant('2026-02-01T00:00:00Z'),
      dimensions: { model: 'model-a' },
      measurements: [
        { meter: input, value: Decimal.parse('10') },
        { meter: output, value: Decimal.parse('0') },
        { meter: child, value: Decimal.parse('10') },
      ],
    };
    const constrained = {
      ...card,
      entries: [
        ...card.entries,
        {
          meter: companion,
          match: {},
          unitPrice: Decimal.parse('1'),
          per: Decimal.parse('1'),
        },
      ],
      subsets: [{ child, parent: input, requires: companion }],
    };
    expect(price(activity, constrained).kind).toBe('unknown');
  });
  it('renders dimension keys in lexical order including numeric-looking keys', () => {
    const occurredAt = instant('2026-02-01T00:00:00Z');
    const dimensions = { '2': 'two', '10': 'ten', model: 'unknown' };
    const measurements = [
      { meter: input, value: Decimal.parse('1') },
      { meter: output, value: Decimal.parse('1') },
    ];
    const cost = price({ occurredAt, dimensions, measurements }, card);
    expect(cost.kind).toBe('unknown');
    if (cost.kind === 'unknown')
      expect(cost.reason).toContain('10=ten, 2=two, model=unknown');
  });
  it('renders identical unknown reasons regardless of dimension order', () => {
    const measurements = [
      { meter: input, value: Decimal.parse('1') },
      { meter: output, value: Decimal.parse('1') },
    ];
    const occurredAt = instant('2026-02-01T00:00:00Z');
    const first = price(
      {
        occurredAt,
        measurements,
        dimensions: { model: 'unknown', vendor: 'example' },
      },
      card,
    );
    const second = price(
      {
        occurredAt,
        measurements,
        dimensions: { vendor: 'example', model: 'unknown' },
      },
      card,
    );
    expect(first).toEqual(second);
  });
  it('enforces disjoint subset totals without requiring an absent breakdown', () => {
    const first = meterId('vendor-a:first');
    const second = meterId('vendor-a:second');
    const constrained = {
      ...card,
      subsets: [
        { parent: input, child: first, disjointGroup: 'parts' },
        { parent: input, child: second, disjointGroup: 'parts' },
      ],
    };
    const activity = {
      occurredAt: instant('2026-02-01T00:00:00Z'),
      dimensions: { model: 'model-a' },
      measurements: [
        { meter: input, value: Decimal.parse('10') },
        { meter: output, value: Decimal.parse('0') },
      ],
    };
    expect(price(activity, constrained).kind).toBe('priced');
    expect(
      price(
        {
          ...activity,
          measurements: [
            ...activity.measurements,
            { meter: first, value: Decimal.parse('6') },
            { meter: second, value: Decimal.parse('4') },
          ],
        },
        constrained,
      ).kind,
    ).toBe('priced');
    expect(
      price(
        {
          ...activity,
          measurements: [
            ...activity.measurements,
            { meter: first, value: Decimal.parse('6') },
            { meter: second, value: Decimal.parse('5') },
          ],
        },
        constrained,
      ).kind,
    ).toBe('unknown');
    expect(
      price(
        {
          ...activity,
          measurements: [
            ...activity.measurements,
            { meter: first, value: Decimal.parse('6') },
            { meter: second, value: Decimal.parse('3') },
          ],
        },
        constrained,
      ).kind,
    ).toBe('unknown');
  });
  it('does not treat inherited properties as present constrained dimensions', () => {
    const cost = price(
      {
        occurredAt: instant('2026-02-01T00:00:00Z'),
        dimensions: { model: 'model-a' },
        measurements: [
          { meter: input, value: Decimal.parse('1') },
          { meter: output, value: Decimal.parse('1') },
        ],
      },
      { ...card, dimensionValues: { toString: ['allowed'] } },
    );
    expect(cost.kind).toBe('priced');
  });
  it('identifies the dimensions of an unpriced measurement', () => {
    const cost = price(
      {
        occurredAt: instant('2026-02-01T00:00:00Z'),
        dimensions: { model: 'example-unknown' },
        measurements: [
          { meter: input, value: Decimal.parse('1') },
          { meter: output, value: Decimal.parse('1') },
        ],
      },
      card,
    );
    expect(cost.kind).toBe('unknown');
    if (cost.kind === 'unknown') {
      expect(cost.reason).toContain(input);
      expect(cost.reason).toContain('model=example-unknown');
    }
  });
  it('reports the observed dimensions of an unmatched rate', () => {
    const cost = price(
      {
        occurredAt: instant('2026-02-01T00:00:00Z'),
        dimensions: { model: 'made-up-class' },
        measurements: [{ meter: input, value: Decimal.parse('1') }],
      },
      { ...card, required: [input] },
    );
    expect(cost.kind).toBe('unknown');
    if (cost.kind === 'unknown')
      expect(cost.reason).toContain('model=made-up-class');
  });
  it('ignores unbilled meters, treats absent optional meters as zero, and chooses the most specific rate', () => {
    const activity = {
      occurredAt: instant('2026-02-01T00:00:00Z'),
      dimensions: { model: 'model-a' },
      measurements: [
        { meter: input, value: Decimal.parse('1000000') },
        { meter: meterId('vendor-a:wall'), value: Decimal.parse('9') },
      ],
    };
    const custom = {
      ...card,
      required: [input],
      entries: [
        {
          meter: input,
          match: {},
          unitPrice: Decimal.parse('2'),
          per: Decimal.parse('1000000'),
        },
        ...card.entries,
      ],
    };
    const cost = price(activity, custom);
    expect(cost.kind).toBe('priced');
    if (cost.kind === 'priced')
      expect(cost.amounts[0]?.amount.toString()).toBe('3');
  });
  it('returns unknown for an unmatched billed measurement and rejects an ineffective card', () => {
    const activity = {
      occurredAt: instant('2026-02-01T00:00:00Z'),
      dimensions: {},
      measurements: [
        { meter: input, value: Decimal.parse('1') },
        { meter: output, value: Decimal.parse('1') },
      ],
    };
    const cost = price(activity, card);
    expect(cost.kind).toBe('unknown');
    if (cost.kind === 'unknown') {
      expect(cost.reason).toContain(input);
      expect(cost.reason).toContain(output);
    }
    expect(() =>
      price(activity, { ...card, effectiveTo: activity.occurredAt }),
    ).toThrow(/RateCardNotEffective/);
  });
  it('prices the worked example exactly', () => {
    const cost = price(
      {
        occurredAt: instant('2026-02-01T00:00:00Z'),
        dimensions: { model: 'model-a' },
        measurements: [
          { meter: input, value: Decimal.parse('1200') },
          { meter: output, value: Decimal.parse('300') },
        ],
      },
      card,
    );
    expect(cost.kind).toBe('priced');
    if (cost.kind === 'priced')
      expect(cost.amounts[0]?.amount.toString()).toBe('0.0081');
  });
  it('names the absent required meter rather than returning a partial price', () => {
    const cost = price(
      {
        occurredAt: instant('2026-02-01T00:00:00Z'),
        dimensions: { model: 'model-a' },
        measurements: [{ meter: input, value: Decimal.parse('1200') }],
      },
      card,
    );
    expect(cost.kind).toBe('unknown');
    if (cost.kind === 'unknown') expect(cost.reason).toContain(output);
  });
  it('does not price an activity with no billed measurements even if all meters are optional', () => {
    const cost = price(
      {
        occurredAt: instant('2026-02-01T00:00:00Z'),
        dimensions: {},
        measurements: [],
      },
      { ...card, required: [] },
    );
    expect(cost.kind).toBe('unknown');
  });
});

describe('pricing.md section 2', () => {
  it('rejects repeated membership in a disjoint group', () => {
    const rule = { child: output, parent: input, disjointGroup: 'parts' };
    expect(() => {
      validateRateCard({ ...card, subsets: [rule, { ...rule }] });
    }).toThrow();
  });
  it('validates constraints and includes them in card identity', () => {
    const constrained = { ...card, dimensionValues: { tier: ['standard'] } };
    expect(() => {
      validateRateCard(constrained);
    }).not.toThrow();
    expect(() => {
      validateRateCard({ ...card, dimensionValues: { tier: [] } });
    }).toThrow();
    expect(() => {
      validateRateCards([
        constrained,
        { ...constrained, dimensionValues: { tier: ['other'] } },
      ]);
    }).toThrow(/RateCardConflict/);
  });
  it('rejects an empty dimensional match that conflicts with a rate', () => {
    expect(() => {
      validateRateCard({
        ...card,
        unpriced: [{ meter: input, reason: 'unavailable', match: {} }],
      });
    }).toThrow();
  });

  it('does not treat inherited properties as supplied dimensions', () => {
    const result = price(
      {
        occurredAt: instant('2026-02-01T00:00:00Z'),
        dimensions: { model: 'model-a' },
        measurements: [
          { meter: input, value: Decimal.parse('1') },
          { meter: output, value: Decimal.parse('1') },
        ],
      },
      { ...card, dimensionValues: { constructor: ['example'] } },
    );
    expect(result.kind).toBe('priced');
  });
  it('applies a conditional unpriced rule only when its dimensions match', () => {
    const limited = {
      ...card,
      unpriced: [
        { meter: input, reason: 'tier unavailable', match: { tier: 'long' } },
      ],
    };
    const activity = {
      occurredAt: instant('2026-02-01T00:00:00Z'),
      dimensions: { model: 'model-a', tier: 'short' },
      measurements: [
        { meter: input, value: Decimal.parse('1') },
        { meter: output, value: Decimal.parse('1') },
      ],
    };
    expect(price(activity, limited).kind).toBe('priced');
    const result = price(
      { ...activity, dimensions: { ...activity.dimensions, tier: 'long' } },
      limited,
    );
    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown')
      expect(result.reason).toContain('tier unavailable');
  });
  it('treats an unpriced rule as part of immutable card identity', () => {
    const first = {
      ...card,
      unpriced: [
        { meter: meterId('vendor-a:unsupported'), reason: 'no published rate' },
      ],
    };
    const changed = {
      ...first,
      unpriced: [
        { meter: meterId('vendor-a:unsupported'), reason: 'missing details' },
      ],
    };
    expect(() => {
      validateRateCards([first, changed]);
    }).toThrow(/RateCardConflict/);
  });

  it('rejects an unconditional unpriced rule that also has a rate', () => {
    expect(() => {
      validateRateCard({
        ...card,
        unpriced: [{ meter: input, reason: 'not offered' }],
      });
    }).toThrow();
  });
  it('rejects changes to the same card identity', () => {
    expect(() => {
      validateRateCards([card, { ...card, currency: 'EUR' }]);
    }).toThrow(/RateCardConflict/);
    expect(() => {
      validateRateCards([card, { ...card }]);
    }).not.toThrow();
  });
  it('rejects duplicate and incomparable overlapping rates', () => {
    const first = card.entries[0];
    if (!first) throw new Error('fixture requires a rate');
    expect(() => {
      validateRateCard({ ...card, entries: [...card.entries, first] });
    }).toThrow(/AmbiguousRate/);
    expect(() => {
      validateRateCard({
        ...card,
        entries: [...card.entries, { ...first, match: { region: 'a' } }],
      });
    }).toThrow(/AmbiguousRate/);
  });
  it('selects the latest effective card and rejects ties', () => {
    const later = {
      ...card,
      version: '2',
      effectiveFrom: instant('2026-02-01T00:00:00Z'),
    };
    expect(selectCard([card, later], instant('2026-02-01T00:00:00Z'))).toEqual(
      later,
    );
    expect(() =>
      selectCard(
        [card, { ...card, version: '2' }],
        instant('2026-02-01T00:00:00Z'),
      ),
    ).toThrow(/AmbiguousRate/);
  });
  it('enforces the exclusive end and rejects invalid rates and missing required meters', () => {
    const ended = { ...card, effectiveTo: instant('2026-02-01T00:00:00Z') };
    expect(selectCard([ended], ended.effectiveTo)).toBeUndefined();
    expect(() => {
      validateRateCard({ ...card, effectiveTo: card.effectiveFrom });
    }).toThrow();
    expect(() => {
      validateRateCard({ ...card, required: [meterId('vendor-a:missing')] });
    }).toThrow();
    expect(() => {
      validateRateCard({
        ...card,
        required: [input],
        entries: [
          {
            ...card.entries[0],
            meter: input,
            match: {},
            unitPrice: Decimal.parse('3'),
            per: Decimal.parse('3'),
          },
        ],
      });
    }).toThrow();
    expect(() => {
      validateRateCard({
        ...card,
        required: [input],
        entries: [
          {
            meter: input,
            match: {},
            per: Decimal.parse('1'),
            unitPrice: Decimal.parse('-1'),
          },
        ],
      });
    }).toThrow();
  });
});

describe('pricing.md sections 4 and 5', () => {
  it('returns exact integral conversions even with extreme requested result precision', () => {
    const meters = new MeterRegistry();
    meters.register({ id: output, unit: 'minutes', maxScale: 0 });
    const conversion = {
      from: input,
      to: output,
      factor: Decimal.parse('1'),
      divisor: Decimal.parse('60'),
      roundResult: { scale: 1000000000, mode: 'ceil' as const },
    };
    const result = derive(
      [{ meter: input, value: Decimal.parse('60') }],
      {},
      [conversion],
      meters,
    );
    expect(result[1]?.value.toString()).toBe('1');
    expect(() =>
      derive(
        [{ meter: input, value: Decimal.parse('1') }],
        {},
        [conversion],
        meters,
      ),
    ).toThrow(/precision/i);
  });
  it('rejects a negative derived amount even if rounding would erase its sign', () => {
    const meters = new MeterRegistry();
    meters.register({ id: output, unit: 'minutes', maxScale: 0 });
    expect(() =>
      derive(
        [{ meter: input, value: Decimal.parse('1') }],
        {},
        [
          {
            from: input,
            to: output,
            factor: Decimal.parse('-0.1'),
            divisor: Decimal.parse('60'),
            roundResult: { scale: 0, mode: 'ceil' },
          },
        ],
        meters,
      ),
    ).toThrow(/NegativeQuantity/);
  });
  it('divides exactly before result rounding at minute boundaries', () => {
    const meters = new MeterRegistry();
    meters.register({ id: output, unit: 'minutes', maxScale: 0 });
    const conversion = {
      from: input,
      to: output,
      factor: Decimal.parse('1'),
      divisor: Decimal.parse('60'),
      roundResult: { scale: 0, mode: 'ceil' as const },
    };
    for (const [seconds, minutes] of [
      ['60', '1'],
      ['61', '2'],
      ['192', '4'],
    ] as const) {
      const result = derive(
        [{ meter: input, value: Decimal.parse(seconds) }],
        {},
        [conversion],
        meters,
      );
      expect(result[1]?.value.toString()).toBe(minutes);
    }
  });
  it('rounds the derived result after multiplying the source', () => {
    const wall = meterId('vendor-a:wall');
    const billable = meterId('vendor-a:billable');
    const meters = new MeterRegistry();
    meters.register({ id: billable, unit: 'minutes', maxScale: 0 });
    const result = derive(
      [{ meter: wall, value: Decimal.parse('3.2') }],
      {},
      [
        {
          from: wall,
          to: billable,
          factor: Decimal.parse('1'),
          roundResult: { scale: 0, mode: 'ceil' },
        },
      ],
      meters,
    );
    expect(result[1]?.value.toString()).toBe('4');
  });
  it('rounds the source before multiplying in the conversion example', () => {
    const wall = meterId('vendor-a:wall');
    const billable = meterId('vendor-a:billable');
    const meters = new MeterRegistry();
    meters.register({ id: billable, unit: 'minutes', maxScale: 0 });
    const result = derive(
      [{ meter: wall, value: Decimal.parse('3.2') }],
      {},
      [
        {
          from: wall,
          to: billable,
          round: { scale: 0, mode: 'ceil' },
          factor: Decimal.parse('2'),
        },
      ],
      meters,
    );
    expect(
      result.find((quantity) => quantity.meter === billable)?.value.toString(),
    ).toBe('8');
    expect(result[0]?.value.toString()).toBe('3.2');
  });
  it('only derives when source and dimensional constraints are present', () => {
    const meters = new MeterRegistry();
    const conversion = {
      from: input,
      to: output,
      factor: Decimal.parse('2'),
      match: { model: 'model-a' },
    };
    const measured = [{ meter: input, value: Decimal.parse('1') }];
    expect(
      derive(measured, { model: 'model-b' }, [conversion], meters),
    ).toEqual(measured);
    expect(derive([], { model: 'model-a' }, [conversion], meters)).toEqual([]);
  });
  it('rejects unknown targets, excessive precision, and target collisions', () => {
    const source = meterId('vendor-a:source');
    const target = meterId('vendor-a:target');
    const meters = new MeterRegistry();
    const measurements = [{ meter: source, value: Decimal.parse('1.2') }];
    const conversion = { from: source, to: target, factor: Decimal.parse('1') };
    expect(() => derive(measurements, {}, [conversion], meters)).toThrow(
      /UnknownMeter/,
    );
    meters.register({ id: target, unit: 'minutes', maxScale: 0 });
    expect(() => derive(measurements, {}, [conversion], meters)).toThrow(
      /ScaleExceeded/,
    );
    const whole = [{ meter: source, value: Decimal.parse('1') }];
    expect(() => derive(whole, {}, [conversion, conversion], meters)).toThrow(
      /ConversionConflict/,
    );
    expect(() =>
      derive(
        [...whole, { meter: target, value: Decimal.parse('1') }],
        {},
        [conversion],
        meters,
      ),
    ).toThrow(/ConversionConflict/);
  });
  it('uses half-even at the currency minor unit', () => {
    expect(formatAmount(Decimal.parse('1.005'), 'USD')).toBe('1.00');
    expect(formatAmount(Decimal.parse('1.015'), 'USD')).toBe('1.02');
    expect(formatAmount(Decimal.parse('1.5'), 'JPY')).toBe('2');
    expect(formatAmount(Decimal.parse('1.2345'), 'KWD')).toBe('1.234');
    expect(
      formatAmount(Decimal.parse('1.235'), 'vendor-a:credits', {
        minorUnits: 2,
        mode: 'half-up',
      }),
    ).toBe('1.24');
    expect(() =>
      formatAmount(Decimal.parse('1'), 'vendor-a:credits'),
    ).toThrow();
  });
  it('bounds per-line rounding drift from the once-rounded exact sum', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 100000 }), { maxLength: 30 }),
        (values) => {
          const amounts = values.map((value) =>
            Decimal.parse((value / 1000).toFixed(3)),
          );
          const sum = amounts.reduce((a, b) => a.add(b), Decimal.parse('0'));
          const rounded = Decimal.parse(formatAmount(sum, 'USD'));
          const thousandths = values.reduce((a, b) => a + b, 0);
          const cents = Math.floor(thousandths / 10);
          const rem = thousandths % 10;
          const expected =
            cents + (rem > 5 || (rem === 5 && cents % 2 === 1) ? 1 : 0);
          expect(
            rounded.compare(
              Decimal.parse(
                `${String(Math.floor(expected / 100))}.${String(expected % 100).padStart(2, '0')}`,
              ),
            ),
          ).toBe(0);
          const lines = amounts.reduce(
            (a, b) => a.add(Decimal.parse(formatAmount(b, 'USD'))),
            Decimal.parse('0'),
          );
          const difference = rounded.subtract(lines);
          const bound = Decimal.parse((0.005 * (values.length + 1)).toFixed(3));
          expect(difference.compare(bound)).toBeLessThanOrEqual(0);
          expect(
            difference.compare(Decimal.parse('-' + bound.toString())),
          ).toBeGreaterThanOrEqual(0);
        },
      ),
    );
  });
});
