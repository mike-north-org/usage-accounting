/** List-price examples and vocabulary coverage. */
import { expect, it } from 'vitest';
import { Decimal, instant } from '@usage-accounting/core';
import {
  price,
  selectCard,
  validateRateCards,
} from '@usage-accounting/core/pricing';
import { meters, names } from '@usage-accounting/vocabulary-model-usage';
import { cards, includedIn } from '../src/index.js';

it('offers only the checked current period', () => {
  expect(cards).toHaveLength(1);
  expect(selectCard(cards, instant('2026-12-18T23:59:59Z'))).toBeUndefined();
  expect(selectCard(cards, instant('2026-12-19T00:00:00Z'))).toBeDefined();
});

it('retains no separate fetch charge', () => {
  const entry = cards[0]?.entries.find((item) => item.meter === names.webFetch);
  expect(entry?.unitPrice.toString()).toBe('0');
});

it('prices all five-minute writes without an hourly count', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'claude-sonnet-4-6' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('100') },
        { meter: names.cacheWrite5m, value: Decimal.parse('100') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.000375');
});

it('accounts for every vocabulary meter', () => {
  validateRateCards(cards);
  for (const meter of meters)
    expect(
      cards[0]?.entries.some((entry) => entry.meter === meter.id) ||
        Object.hasOwn(includedIn, meter.id),
    ).toBe(true);
  for (const parent of Object.values(includedIn))
    expect(cards[0]?.entries.some((entry) => entry.meter === parent)).toBe(
      true,
    );
});

it('keeps the published card identity immutable', () => {
  expect(Object.isFrozen(cards)).toBe(true);
  expect(Object.isFrozen(cards[0])).toBe(true);
  expect(Object.isFrozen(cards[0]?.entries)).toBe(true);
  expect(Object.isFrozen(cards[0]?.entries[0])).toBe(true);
  expect(Object.isFrozen(cards[0]?.entries[0]?.match)).toBe(true);
});

it('does not price a cache lifetime without its aggregate', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'claude-sonnet-4-6' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite1h, value: Decimal.parse('1000000') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
});

it('does not price an inconsistent cache subset', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'claude-sonnet-4-6' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
        { meter: names.cacheWrite1h, value: Decimal.parse('1000000') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
});

it('does not price an overlapping lifetime breakdown', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'claude-sonnet-4-6' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('100') },
        { meter: names.cacheWrite5m, value: Decimal.parse('100') },
        { meter: names.cacheWrite1h, value: Decimal.parse('100') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
});

it('does not price an incomplete supplied lifetime breakdown', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'claude-sonnet-4-6' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('100') },
        { meter: names.cacheWrite5m, value: Decimal.parse('0') },
        { meter: names.cacheWrite1h, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
});

it('does not guess an omitted lifetime from a partial breakdown', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'claude-sonnet-4-6' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('100') },
        { meter: names.cacheWrite5m, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
  if (cost.kind === 'unknown') {
    expect(cost.reason).toContain(names.cacheWrite1h);
    expect(cost.reason).toContain('model=claude-sonnet-4-6');
  }
});

it('does not guess an unrecognized pricing tier', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'claude-haiku-5-5', 'pricing-tier': 'long' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1') },
        { meter: names.output, value: Decimal.parse('1') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
  if (cost.kind === 'unknown') {
    expect(cost.reason).toContain(names.input);
    expect(cost.reason).toContain('model=claude-haiku-5-5');
    expect(cost.reason).toContain('pricing-tier=long');
  }
});

it.each([
  ['claude-sonnet-4-6', '0.0343'],
  ['claude-haiku-4-5', '0.0181'],
])('prices cache and search for %s', (model, expected) => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model },
      measurements: [
        { meter: names.input, value: Decimal.parse('1000') },
        { meter: names.output, value: Decimal.parse('1000') },
        { meter: names.cacheWrite, value: Decimal.parse('1000') },
        { meter: names.cacheWrite1h, value: Decimal.parse('1000') },
        { meter: names.cacheRead, value: Decimal.parse('1000') },
        { meter: names.webSearch, value: Decimal.parse('1') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe(expected);
});

it('names an unknown model', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'example-unknown' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1') },
        { meter: names.output, value: Decimal.parse('1') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
  if (cost.kind === 'unknown') expect(cost.reason).toContain('example-unknown');
});

it('names an unknown model when required meters are missing', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'example-unknown' },
      measurements: [{ meter: names.webSearch, value: Decimal.parse('1') }],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
  if (cost.kind === 'unknown') {
    expect(cost.reason).toContain('example-unknown');
    expect(cost.reason).toContain(names.input);
  }
});

it.each([
  ['claude-opus-4-5-20251101', '5'],
  ['claude-sonnet-4-5-20250929', '3'],
  ['claude-opus-4-20250514', '15'],
  ['claude-sonnet-4-20250514', '3'],
])('prices published identifier %s', (model, expected) => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model },
      measurements: [
        { meter: names.input, value: Decimal.parse('1000000') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe(expected);
});

it('uses the long prompt rates when the tier is known', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: { model: 'claude-haiku-5-5', 'pricing-tier': 'long-context' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1000000') },
        { meter: names.output, value: Decimal.parse('1000000') },
        { meter: names.cacheWrite, value: Decimal.parse('1000000') },
        { meter: names.cacheWrite1h, value: Decimal.parse('1000000') },
        { meter: names.cacheRead, value: Decimal.parse('1000000') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('4.05');
});

it('does not guess a legacy long-context rate', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-19T00:00:00Z'),
      dimensions: {
        model: 'claude-sonnet-4-5',
        'pricing-tier': 'long-context',
        region: 'example-region',
      },
      measurements: [
        { meter: names.input, value: Decimal.parse('1') },
        { meter: names.output, value: Decimal.parse('1') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
  if (cost.kind === 'unknown') {
    expect(cost.reason).toContain(names.input);
    expect(cost.reason).toContain('region=example-region');
  }
});

// pricing.md section 3: the one-hour part costs more, so an unseen split has no known price.
it('does not assume five-minute cache writes when the split is unknown', () => {
  const card = cards[0];
  if (!card) throw new Error('missing card');
  const activity = {
    occurredAt: instant('2026-12-19T00:00:00Z'),
    dimensions: { model: 'claude-opus-5' },
    measurements: [
      { meter: names.input, value: Decimal.parse('0') },
      { meter: names.output, value: Decimal.parse('0') },
      { meter: names.cacheRead, value: Decimal.parse('0') },
      { meter: names.cacheWrite, value: Decimal.parse('1000000') },
    ],
  };
  expect(price(activity, card).kind).toBe('priced');
  for (const meter of [names.cacheWrite5m, names.cacheWrite1h])
    expect(
      price(
        { ...activity, unknownMeasurements: [{ meter, reason: 'not split' }] },
        card,
      ).kind,
    ).toBe('unknown');
});
