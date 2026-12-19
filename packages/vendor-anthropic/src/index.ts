/** List-price rules for measured usage. */
import { Decimal, instant, rateCardId } from '@usage-accounting/core';
import type { RateCard, RateEntry } from '@usage-accounting/core/pricing';
import { meters, names } from '@usage-accounting/vocabulary-model-usage';

/** Measurements registered by this package. */
export { meters };

/** Informational subsets included in their parent quantities. */
export const includedIn = {
  [names.cacheWrite5m]: names.cacheWrite,
  [names.reasoning]: names.output,
} as const;

// https://platform.claude.com/docs/en/about-claude/pricing checked 2026-12-19.
// Cache creation defaults to five minutes; the one-hour subset adds the difference.
// Standard pricing assumes global routing, non-batch requests, and normal speed.
const rates = [
  ['claude-fable-5-2', '8', '40', '10', '6', '0.20'],
  ['claude-mythos-5-2', '8', '40', '10', '6', '0.20'],
  ['claude-fable-5-1', '10', '50', '12.50', '7.50', '0.25'],
  ['claude-mythos-5-1', '10', '50', '12.50', '7.50', '0.25'],
  ['claude-fable-5', '10', '50', '12.50', '7.50', '1'],
  ['claude-mythos-5', '10', '50', '12.50', '7.50', '1'],
  ['claude-opus-5-5', '4', '20', '5', '3', '0.20'],
  ['claude-opus-5', '5', '25', '6.25', '3.75', '0.50'],
  ['claude-opus-4-8', '5', '25', '6.25', '3.75', '0.50'],
  ['claude-opus-4-7', '5', '25', '6.25', '3.75', '0.50'],
  ['claude-opus-4-6', '5', '25', '6.25', '3.75', '0.50'],
  ['claude-opus-4-5', '5', '25', '6.25', '3.75', '0.50'],
  ['claude-opus-4-5-20251101', '5', '25', '6.25', '3.75', '0.50'],
  ['claude-opus-4-1-20250805', '15', '75', '18.75', '11.25', '1.50'],
  ['claude-opus-4-20250514', '15', '75', '18.75', '11.25', '1.50'],
  ['claude-sonnet-5-5', '2', '10', '2.50', '1.50', '0.10'],
  ['claude-sonnet-5', '2', '10', '2.50', '1.50', '0.20'],
  ['claude-sonnet-4-5', '3', '15', '3.75', '2.25', '0.30'],
  ['claude-sonnet-4-5-20250929', '3', '15', '3.75', '2.25', '0.30'],
  ['claude-sonnet-4-20250514', '3', '15', '3.75', '2.25', '0.30'],
  ['claude-haiku-5-5', '0.10', '0.50', '0.125', '0.075', '0.01'],
  ['claude-sonnet-4-6', '3', '15', '3.75', '2.25', '0.30'],
  ['claude-haiku-4-5', '1', '5', '1.25', '0.75', '0.10'],
  ['claude-haiku-4-5-20251001', '1', '5', '1.25', '0.75', '0.10'],
] as const;

/** Rates for disjoint input, output and cache quantities. */
const entries: RateEntry[] = rates.flatMap(
  ([model, input, output, write, extra, read]) =>
    (
      [
        [names.input, input],
        [names.output, output],
        [names.cacheWrite, write],
        [names.cacheWrite1h, extra],
        [names.cacheRead, read],
      ] as const
    ).map(([meter, amount]) => ({
      meter,
      match: { model },
      unitPrice: Decimal.parse(amount),
      per: Decimal.parse('1000000'),
    })),
);
// https://platform.claude.com/docs/en/about-claude/pricing checked 2026-12-19.
// The higher prompt-length tier applies to every token category.
entries.push(
  ...(
    [
      [names.input, '0.50'],
      [names.output, '2.50'],
      [names.cacheWrite, '0.625'],
      [names.cacheWrite1h, '0.375'],
      [names.cacheRead, '0.05'],
    ] as const
  ).map(([meter, amount]) => ({
    meter,
    match: { model: 'claude-haiku-5-5', 'pricing-tier': 'long-context' },
    unitPrice: Decimal.parse(amount),
    per: Decimal.parse('1000000'),
  })),
);
// https://platform.claude.com/docs/en/about-claude/pricing checked 2026-12-19.
entries.push({
  meter: names.webSearch,
  match: {},
  unitPrice: Decimal.parse('10'),
  per: Decimal.parse('1000'),
});
// https://platform.claude.com/docs/en/about-claude/pricing#web-fetch-tool checked 2026-12-19:
// Fetch has no additional charge; fetched content is billed through token usage.
entries.push({
  meter: names.webFetch,
  match: {},
  unitPrice: Decimal.parse('0'),
  per: Decimal.parse('1'),
});

/** The most recently checked pricing rules. */
const current: RateCard = Object.freeze({
  id: rateCardId('anthropic:list'),
  version: '2026-12-19',
  effectiveFrom: instant('2026-12-19T00:00:00Z'),
  currency: 'USD',
  basis: 'list',
  dimensionValues: Object.freeze({
    'pricing-tier': Object.freeze(['standard', 'long-context']),
  }),
  excludedMatches: Object.freeze(
    [
      'claude-opus-4-5',
      'claude-opus-4-5-20251101',
      'claude-opus-4-1-20250805',
      'claude-opus-4-20250514',
      'claude-sonnet-4-5',
      'claude-sonnet-4-5-20250929',
      'claude-sonnet-4-20250514',
      'claude-haiku-4-5',
      'claude-haiku-4-5-20251001',
    ].map((model) => Object.freeze({ model, 'pricing-tier': 'long-context' })),
  ),
  subsets: Object.freeze([
    Object.freeze({
      child: names.cacheWrite1h,
      parent: names.cacheWrite,
      disjointGroup: 'cache-lifetime',
    }),
    Object.freeze({
      child: names.cacheWrite5m,
      parent: names.cacheWrite,
      disjointGroup: 'cache-lifetime',
      requires: names.cacheWrite1h,
    }),
    Object.freeze({ child: names.reasoning, parent: names.output }),
  ]),
  entries: Object.freeze(
    entries.map((entry) =>
      Object.freeze({ ...entry, match: Object.freeze(entry.match) }),
    ),
  ),
  required: Object.freeze([
    names.input,
    names.output,
    names.cacheWrite,
    names.cacheRead,
  ]),
});

/** The current checked list-price period. */
export const cards: readonly RateCard[] = Object.freeze([current]);
