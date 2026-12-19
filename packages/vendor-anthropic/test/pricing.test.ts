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

it('selects the dated list-price period and not an earlier one', () => {
  expect(selectCard(cards, instant('2025-05-21T23:59:59Z'))).toBeUndefined();
  const card = selectCard(cards, instant('2026-12-01T00:00:00Z'));
  expect(card).toBeDefined();
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt: instant('2026-12-01T00:00:00Z'),
      dimensions: { model: 'claude-opus-5-5' },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('20') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.0008');
});

it('prices the documented 2025 launch', () => {
  const occurredAt = instant('2025-05-22T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  expect(card).toBeDefined();
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-opus-4-20250514' },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('20') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.003');
});

it.each([
  ['2025-08-05', 'claude-opus-4-1-20250805', '15'],
  ['2025-09-29', 'claude-sonnet-4-5', '3'],
  ['2025-10-15', 'claude-haiku-4-5', '1'],
  ['2025-11-24', 'claude-opus-4-5', '5'],
  ['2026-02-05', 'claude-opus-4-6', '5'],
  ['2026-02-17', 'claude-sonnet-4-6', '3'],
  ['2026-04-16', 'claude-opus-4-7', '5'],
])('prices the published launch %s', (day, model, expected) => {
  const occurredAt = instant(`${day}T00:00:00Z`);
  const card = selectCard(cards, occurredAt);
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model },
      measurements: [
        { meter: names.input, value: Decimal.parse('1000000') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe(expected);
});

it('prices the May list sheet in its effective period', () => {
  const occurredAt = instant('2026-06-01T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  expect(card).toBeDefined();
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-opus-4-6' },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('20') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.001');
});

it('uses the October launch prices after their announcement', () => {
  const occurredAt = instant('2026-10-08T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  expect(card).toBeDefined();
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-haiku-5-5' },
      measurements: [
        { meter: names.input, value: Decimal.parse('1000000') },
        { meter: names.output, value: Decimal.parse('1000000') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.6');
});

it('prices the one-hour rate from the October list sheet', () => {
  const occurredAt = instant('2026-10-22T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-opus-5-5' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('1000000') },
        { meter: names.cacheWrite1h, value: Decimal.parse('1000000') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('8');
});

it('prices the September launch from its published date', () => {
  const occurredAt = instant('2026-09-23T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-opus-5-5' },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('20') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.0008');
});

it('prices the September 15 cache-read rate from launch', () => {
  const occurredAt = instant('2026-09-15T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-fable-5-1' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('1000000') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.25');
});

it('prices the July launch at its documented rates', () => {
  const occurredAt = instant('2026-07-24T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-opus-5' },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('20') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.001');
});

it.each([
  ['2026-06-09T00:00:00Z', 'claude-fable-5', '0.002'],
  ['2026-06-30T00:00:00Z', 'claude-sonnet-5', '0.0004'],
])('prices the published launch on %s', (time, model, expected) => {
  const occurredAt = instant(time);
  const card = selectCard(cards, occurredAt);
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('20') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe(expected);
});

it('prices the August list sheet including an hourly cache write', () => {
  const occurredAt = instant('2026-08-31T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-sonnet-5' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('1000000') },
        { meter: names.cacheWrite1h, value: Decimal.parse('1000000') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('4');
});

it('uses the initial cache-read price before the October reduction', () => {
  const occurredAt = instant('2026-10-01T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-sonnet-5-5' },
      measurements: [
        { meter: names.input, value: Decimal.parse('0') },
        { meter: names.output, value: Decimal.parse('0') },
        { meter: names.cacheRead, value: Decimal.parse('1000000') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.2');
});

it('does not price an entry before its documented launch', () => {
  const occurredAt = instant('2026-05-27T12:00:00Z');
  const card = selectCard(cards, occurredAt);
  expect(card).toBeDefined();
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-opus-4-8' },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('20') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
});

it('does not guess an undated historical request charge', () => {
  const occurredAt = instant('2026-12-01T00:00:00Z');
  const card = selectCard(cards, occurredAt);
  expect(card).toBeDefined();
  if (!card) throw new Error('missing card');
  const cost = price(
    {
      occurredAt,
      dimensions: { model: 'claude-opus-5-5' },
      measurements: [
        { meter: names.input, value: Decimal.parse('100') },
        { meter: names.output, value: Decimal.parse('20') },
        { meter: names.cacheRead, value: Decimal.parse('0') },
        { meter: names.cacheWrite, value: Decimal.parse('0') },
        { meter: names.webFetch, value: Decimal.parse('1') },
      ],
    },
    card,
  );
  expect(cost.kind).toBe('unknown');
  if (cost.kind === 'unknown') expect(cost.reason).toContain(names.webFetch);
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
      occurredAt: instant('2026-12-18T00:00:00Z'),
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
