/** List pricing covers the shared vocabulary without dropping measurements. */
import { expect, it } from 'vitest';
import {
  Decimal,
  instant,
  meterId,
  MeterRegistry,
} from '@usage-accounting/core';
import {
  price as corePrice,
  selectCard,
  validateRateCards,
} from '@usage-accounting/core/pricing';
import { meters, names } from '@usage-accounting/vocabulary-model-usage';
import { card, includedIn, price, toolCard } from '../src/index.js';
import { meters as vendorMeters } from '../src/index.js';

it('distinguishes malformed card metadata from malformed activity timestamps', () => {
  const activity = {
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-6.2-sol' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1') },
      { meter: names.output, value: Decimal.parse('1') },
    ],
  };
  expect(() =>
    price(activity, { ...card, effectiveFrom: 'bad-date' } as never),
  ).toThrow(
    expect.objectContaining({
      code: 'InvalidRateCard',
      details: {
        causeCode: 'InvalidInstant',
        causeDetails: { value: 'bad-date' },
      },
    }),
  );
  expect(() => price(activity, { ...card, id: '' } as never)).toThrow(
    /InvalidRateCard/,
  );
  expect(() =>
    price(activity, { ...card, entries: [...card.entries, ...card.entries] }),
  ).toThrow(/InvalidRateCard/);
  expect(() => price({ ...activity, occurredAt: 'bad-date' } as never)).toThrow(
    expect.objectContaining({ code: 'InvalidInstant' }),
  );
});

it('rejects explicit invalid cards while an omitted card prices normally', () => {
  const activity = {
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-6.2-sol' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.output, value: Decimal.parse('100') },
    ],
  };
  for (const invalid of [null, {}])
    expect(() => price(activity, invalid as never)).toThrow(/InvalidRateCard/);
  const result = price(activity);
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.003');
});

it('does not return a partial total when the call card sees tokens', () => {
  const result = corePrice(
    {
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: {
        vendor: 'openai',
        tool: 'web-search',
        model: 'gpt-6.2-sol',
      },
      measurements: [
        { meter: names.webSearch, value: Decimal.parse('1') },
        { meter: names.input, value: Decimal.parse('1') },
      ],
    },
    toolCard,
  );
  expect(result.kind).toBe('unknown');
});

it('returns unknown before the current price check date', () => {
  const result = price({
    occurredAt: instant('2026-12-18T12:00:00Z'),
    dimensions: {
      vendor: 'openai',
      model: 'gpt-6.2-sol',
      'pricing-tier': 'example-tier',
    },
    measurements: [
      { meter: names.input, value: Decimal.parse('1') },
      { meter: names.output, value: Decimal.parse('1') },
    ],
  });
  expect(result.kind).toBe('unknown');
});

it('returns unknown for an entry absent from the current pricing page', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-5.2-codex' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1') },
      { meter: names.output, value: Decimal.parse('1') },
    ],
  });
  expect(result.kind).toBe('unknown');
});

it('rejects malformed measurements through the accounting contract', () => {
  expect(() =>
    price({
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: {},
      measurements: {},
    } as never),
  ).toThrow(/InvalidActivity/);
});

it('honors a selected card that explicitly supports a new tier', () => {
  const selected = {
    ...card,
    version: 'test-future',
    dimensionValues: { 'pricing-tier': ['future-tier'] },
  };
  const result = price(
    {
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: {
        vendor: 'openai',
        model: 'gpt-6.2-sol',
        'pricing-tier': 'future-tier',
      },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('50') },
      ],
    },
    selected,
  );
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.0007');
});

it('prices a standalone web-search request', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', tool: 'web-search' },
    measurements: [{ meter: names.webSearch, value: Decimal.parse('1') }],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced') {
    expect(result.amounts[0]?.amount.toString()).toBe('0.01');
    expect(result.amounts[0]?.rateCard).toEqual({
      id: toolCard.id,
      version: toolCard.version,
    });
    expect(
      corePrice(
        {
          occurredAt: instant('2026-12-19T12:00:00Z'),
          dimensions: { vendor: 'openai', tool: 'web-search' },
          measurements: [{ meter: names.webSearch, value: Decimal.parse('1') }],
        },
        toolCard,
      ),
    ).toEqual(result);
  }
});

it('prices a standalone call with a detached selected card', () => {
  const activity = {
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', tool: 'web-search' },
    measurements: [{ meter: names.webSearch, value: Decimal.parse('1') }],
  };
  const result = price(activity, selectCard([toolCard], activity.occurredAt));
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.01');
});

it('preserves token requirements on an explicitly selected card', () => {
  const result = price(
    {
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: {
        vendor: 'openai',
        model: 'gpt-6.2-sol',
        tool: 'web-search',
      },
      measurements: [{ meter: names.webSearch, value: Decimal.parse('1') }],
    },
    card,
  );
  expect(result.kind).toBe('unknown');
});

it.each([names.cacheWrite5m, names.cacheWrite1h])(
  'classifies %s as unsupported without an included disposition',
  (meter) => {
    expect(Object.hasOwn(includedIn, meter)).toBe(false);
    expect(
      card.unpriced?.some((rule) => rule.meter === meter && !rule.match),
    ).toBe(true);
    expect(card.entries.some((entry) => entry.meter === meter)).toBe(false);
    expect(card.unpriced?.find((rule) => rule.meter === meter)?.reason).toBe(
      'Only the total of cache writes has a rate on this card.',
    );
  },
);

it('does not guess an unrecognized tier when applying the card directly', () => {
  const result = corePrice(
    {
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: {
        vendor: 'openai',
        model: 'gpt-6.2-sol',
        'pricing-tier': 'example-tier',
      },
      measurements: [
        { meter: names.input, value: Decimal.parse('1') },
        { meter: names.output, value: Decimal.parse('1') },
      ],
    },
    card,
  );
  expect(result.kind).toBe('unknown');
  if (result.kind === 'unknown')
    expect(result.reason).toContain('pricing-tier');
});

it.each([
  'gpt-5.1-codex',
  'gpt-5-codex',
  'gpt-5.1-codex-max',
  'gpt-5.1-codex-mini',
  'codex-mini-latest',
])('returns unknown for an absent current entry %s', (model) => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.cacheRead, value: Decimal.parse('2000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  });
  expect(result.kind).toBe('unknown');
  if (result.kind === 'unknown') expect(result.reason).toContain(model);
});

it('returns unknown for an absent coding-specific entry', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-5.2-codex' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.cacheRead, value: Decimal.parse('2000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  });
  expect(result.kind).toBe('unknown');
  if (result.kind === 'unknown')
    expect(result.reason).toContain('gpt-5.2-codex');
});

it('prices the published token rates for gpt-5.4-nano', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-5.4-nano' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.cacheRead, value: Decimal.parse('2000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.000615');
});

it('names the missing meter and entry for unknown pricing', () => {
  const activity = {
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'example-model' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1') },
      { meter: names.output, value: Decimal.parse('1') },
    ],
  };
  const direct = corePrice(activity, card);
  expect(direct.kind).toBe('unknown');
  if (direct.kind === 'unknown') expect(direct.reason).toContain(names.input);
  const result = price(activity, card);
  expect(result.kind).toBe('unknown');
  if (result.kind === 'unknown')
    expect(result.reason).toContain('example-model');
});

it('prices published input, cached input and output rates for gpt-5.1', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-5.1' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.cacheRead, value: Decimal.parse('2000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.0045');
});

it.each(['gpt-5.4-mini', 'gpt-5.2', 'gpt-5.2-pro', 'gpt-5.3-codex'])(
  'does not apply the short rate directly for long %s',
  (model) => {
    const result = corePrice(
      {
        occurredAt: instant('2026-12-19T12:00:00Z'),
        dimensions: { vendor: 'openai', model, 'pricing-tier': 'long' },
        measurements: [
          { meter: names.input, value: Decimal.parse('1') },
          { meter: names.output, value: Decimal.parse('1') },
        ],
      },
      card,
    );
    expect(result.kind).toBe('unknown');
  },
);

it('prices the published input and output rates for gpt-5.2-pro', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-5.2-pro' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.output, value: Decimal.parse('100') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.0378');
});

it.each(['gpt-5.4-pro', 'gpt-5.5-pro'])(
  'prices published long-context input and output for %s',
  (model) => {
    const result = price({
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: { vendor: 'openai', model, 'pricing-tier': 'long' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1000') },
        { meter: names.output, value: Decimal.parse('100') },
      ],
    });
    expect(result.kind).toBe('priced');
    if (result.kind === 'priced')
      expect(result.amounts[0]?.amount.toString()).toBe('0.087');
  },
);

it.each(['gpt-5.4-mini', 'gpt-5.2', 'gpt-5.2-pro'])(
  'does not guess a long-context rate for %s',
  (model) => {
    const result = price({
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: { vendor: 'openai', model, 'pricing-tier': 'long' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1') },
        { meter: names.output, value: Decimal.parse('1') },
      ],
    });
    expect(result.kind).toBe('unknown');
  },
);

it.each([
  ['gpt-5.4-mini', '5.325'],
  ['gpt-5.2', '15.925'],
])('prices the published token rates for %s', (model, expected) => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000000') },
      { meter: names.cacheRead, value: Decimal.parse('1000000') },
      { meter: names.output, value: Decimal.parse('1000000') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe(expected);
});

it('prices the published short rates for gpt-5.5', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-5.5' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.cacheRead, value: Decimal.parse('2000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.015');
});

it.each([
  ['gpt-6.2-astra', '48.4'],
  ['gpt-6-astra', '61'],
  ['gpt-6.1-sol', '12.1'],
  ['gpt-6-sol', '12.2'],
  ['gpt-5.6-sol', '35.5'],
  ['gpt-5.6-terra', '14.2'],
  ['gpt-5.6-luna', '1.42'],
])('prices the published short rates for %s', (model, expected) => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000000') },
      { meter: names.cacheRead, value: Decimal.parse('1000000') },
      { meter: names.output, value: Decimal.parse('1000000') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe(expected);
});

it('registers the published meter definitions', () => {
  const registry = new MeterRegistry();
  for (const meter of vendorMeters) {
    registry.register(meter);
    expect(registry.get(meter.id)).toEqual(meter);
  }
});

it('accounts for every shared meter as a billed quantity or an included subset', () => {
  for (const meter of meters) {
    const dispositions = [
      card.entries.some((entry) => entry.meter === meter.id),
      Object.hasOwn(includedIn, meter.id),
      card.unpriced?.some(
        (entry) =>
          entry.meter === meter.id &&
          !entry.match &&
          entry.reason.trim().length > 0,
      ) ?? false,
    ];
    expect(dispositions.filter(Boolean), meter.id).toHaveLength(1);
  }
});

it('validates the published card', () => {
  expect(() => {
    validateRateCards([card]);
  }).not.toThrow();
});

it('prices disjoint cached input and output including reasoning exactly', () => {
  const result = price(
    {
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: { vendor: 'openai', model: 'gpt-6.2-sol' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1000') },
        { meter: names.cacheRead, value: Decimal.parse('2000') },
        { meter: names.output, value: Decimal.parse('300') },
        { meter: names.reasoning, value: Decimal.parse('100') },
      ],
    },
    card,
  );
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.0052');
});

it('does not guess an unknown model rate', () => {
  const result = price(
    {
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: { vendor: 'openai', model: 'example-model' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1') },
        { meter: names.output, value: Decimal.parse('1') },
      ],
    },
    card,
  );
  expect(result.kind).toBe('unknown');
  if (result.kind === 'unknown') expect(result.reason).toContain(names.input);
});

it('does not silently discard a measurement without a published rate', () => {
  const result = price(
    {
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: { vendor: 'openai', model: 'gpt-6.2-sol' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1') },
        { meter: names.output, value: Decimal.parse('1') },
        { meter: names.webFetch, value: Decimal.parse('1') },
      ],
    },
    card,
  );
  expect(result.kind).toBe('unknown');
  if (result.kind === 'unknown') {
    expect(result.reason).toContain(names.webFetch);
    expect(result.reason).toContain('gpt-6.2-sol');
  }
});

it('does not discard an uncovered measurement when the card is applied directly', () => {
  const result = corePrice(
    {
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: { vendor: 'openai', model: 'gpt-6.2-sol' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1') },
        { meter: names.output, value: Decimal.parse('1') },
        { meter: names.webFetch, value: Decimal.parse('1') },
      ],
    },
    card,
  );
  expect(result.kind).toBe('unknown');
});

it('requires the output parent when reasoning is present', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-6.2-sol' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1') },
      { meter: names.reasoning, value: Decimal.parse('1') },
    ],
  });
  expect(result.kind).toBe('unknown');
  if (result.kind === 'unknown') expect(result.reason).toContain(names.output);
});

it('does not use the short rate for an unrecognized context tier', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: {
      vendor: 'openai',
      model: 'gpt-6.2-sol',
      'pricing-tier': 'other',
    },
    measurements: [
      { meter: names.input, value: Decimal.parse('1') },
      { meter: names.output, value: Decimal.parse('1') },
    ],
  });
  expect(result.kind).toBe('unknown');
});

it('uses the published long-context rates for every token class', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: {
      vendor: 'openai',
      model: 'gpt-6.2-sol',
      'pricing-tier': 'long',
    },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.cacheRead, value: Decimal.parse('2000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.0089');
});

// Per million tokens, by hand: 1000 input + 2000 cached + 4000 written + 300 output.
it.each([
  // 2(.001) + 0.1(.002) + 2.5(.004) + 10(.0003)
  ['gpt-6.2-sol', undefined, '0.0152'],
  // 4(.001) + 0.2(.002) + 5(.004) + 15(.0003)
  ['gpt-6.2-sol', 'long', '0.0289'],
  // 0.1(.001) + 0.01(.002) + 0.125(.004) + 0.5(.0003)
  ['gpt-6-luna', undefined, '0.00077'],
  // 5(.001) + 0.5(.002) + 6.25(.004) + 30(.0003)
  ['gpt-5.6-sol', undefined, '0.04'],
  // An earlier model charges written tokens as input: 5(.005) + 0.5(.002) + 30(.0003)
  ['gpt-5.5', undefined, '0.035'],
  // 10(.005) + 1(.002) + 45(.0003)
  ['gpt-5.5', 'long', '0.0655'],
  // 1.75(.005) + 0.175(.002) + 14(.0003)
  ['gpt-5.3-codex', undefined, '0.0133'],
])('prices cache writes on %s, tier %s, at %s', (model, tier, expected) => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: {
      vendor: 'openai',
      model,
      ...(tier === undefined ? {} : { 'pricing-tier': tier }),
    },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.cacheRead, value: Decimal.parse('2000') },
      { meter: names.cacheWrite, value: Decimal.parse('4000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  });
  if (result.kind !== 'priced') throw new Error(result.reason);
  expect(result.amounts[0]?.amount.toString()).toBe(expected);
});

// The "30m write" columns of the pricing page, checked 2026-12-26.
it.each([
  ['gpt-6.3-astra', '10', '20'],
  ['gpt-6.2-sol', '2.5', '5'],
  ['gpt-6.1-terra', '1.25', '2.5'],
  ['gpt-6-luna', '0.125', '0.25'],
])('matches the published write rates for %s', (model, short, long) => {
  const rates = card.entries
    .filter((e) => e.meter === names.cacheWrite && e.match.model === model)
    .map((e) => [e.match['pricing-tier'], e.unitPrice.toString()]);
  expect(rates).toEqual([
    [undefined, short],
    ['long', long],
  ]);
});

it('prices cache writes wherever it prices input', () => {
  const rules = (meter: string) =>
    card.entries
      .filter((entry) => entry.meter === meter)
      .map((entry) => JSON.stringify(entry.match))
      .sort();
  expect(rules(names.cacheWrite)).toEqual(rules(names.input));
});

it('leaves cache writes unknown where no long-context rate is published', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: {
      vendor: 'openai',
      model: 'gpt-5.3-codex',
      'pricing-tier': 'long',
    },
    measurements: [
      { meter: names.input, value: Decimal.parse('1') },
      { meter: names.cacheWrite, value: Decimal.parse('1') },
      { meter: names.output, value: Decimal.parse('1') },
    ],
  });
  expect(result.kind).toBe('unknown');
});

it.each([names.cacheWrite5m, names.cacheWrite1h])(
  'returns unknown when %s has no matching published rate',
  (lifetime) => {
    const result = price({
      occurredAt: instant('2026-12-19T12:00:00Z'),
      dimensions: { vendor: 'openai', model: 'gpt-6.2-sol' },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('50') },
        { meter: names.cacheWrite, value: Decimal.parse('100') },
        { meter: lifetime, value: Decimal.parse('100') },
      ],
    });
    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown') expect(result.reason).toContain(lifetime);
  },
);

it('rejects reasoning larger than its output parent', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-6.2-sol' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1') },
      { meter: names.output, value: Decimal.parse('1') },
      { meter: names.reasoning, value: Decimal.parse('2') },
    ],
  });
  expect(result.kind).toBe('unknown');
  if (result.kind === 'unknown')
    expect(result.reason).toContain(names.reasoning);
});

it('prices a web-search request in addition to token usage', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-6.2-sol', tool: 'web-search' },
    measurements: [
      { meter: names.input, value: Decimal.parse('100') },
      { meter: names.output, value: Decimal.parse('50') },
      { meter: names.webSearch, value: Decimal.parse('1') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.0107');
});

it('does not guess a web-search rate without its classification', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-6.2-sol' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1') },
      { meter: names.output, value: Decimal.parse('1') },
      { meter: names.webSearch, value: Decimal.parse('1') },
    ],
  });
  expect(result.kind).toBe('unknown');
  if (result.kind === 'unknown')
    expect(result.reason).toContain(names.webSearch);
});

it('prices the published coding-specific entry', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-5.3-codex' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.cacheRead, value: Decimal.parse('2000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.0063');
});

it('prices the published long-context rates for the general coding entry', () => {
  const result = price({
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-5.4', 'pricing-tier': 'long' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.cacheRead, value: Decimal.parse('2000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  });
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.01275');
});

// pricing.md section 3: an unseen quantity must not yield a lower price.
it('does not price around an unknown quantity', () => {
  const activity = {
    occurredAt: instant('2026-12-19T12:00:00Z'),
    dimensions: { vendor: 'openai', model: 'gpt-5.4' },
    measurements: [
      { meter: names.input, value: Decimal.parse('1000') },
      { meter: names.output, value: Decimal.parse('300') },
    ],
  };
  expect(price(activity).kind).toBe('priced');
  const unmentioned = meterId('source-a:unmentioned');
  for (const meter of [names.cacheRead, names.webFetch, unmentioned]) {
    const result = price({
      ...activity,
      unknownMeasurements: [{ meter, reason: 'not logged' }],
    });
    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown') {
      expect(result.reason).toContain(meter);
      expect(result.reason).toContain('not logged');
    }
  }
});
