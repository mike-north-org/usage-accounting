/** Standard list prices for measured model usage. */
import {
  AccountingError,
  Decimal,
  instant,
  rateCardId,
} from '@usage-accounting/core';
import type { Cost, MeterId } from '@usage-accounting/core';
import {
  capturePricing,
  price as corePrice,
} from '@usage-accounting/core/pricing';
import type {
  PriceableActivity,
  RateCard,
  RateEntry,
} from '@usage-accounting/core/pricing';
import { meters, names } from '@usage-accounting/vocabulary-model-usage';

/** Reasoning is included in the output quantity and must not be added again.
 * https://help.openai.com/en/articles/4936856-understanding-and-counting-tokens
 * Checked 2026-12-19. */
export const includedIn = {
  [names.reasoning]: names.output,
};

/** Meter definitions use the shared vocabulary. */
export { meters };

// USD per million tokens, standard short and long context respectively.
// https://developers.openai.com/api/docs/pricing checked 2026-12-19.
// Fast, batch and regional processing are assumed to use standard rates.
const rates = [
  ['gpt-6.3-astra', '8', '0.4', '40', '16', '0.8', '60'],
  ['gpt-6.2-sol', '2', '0.1', '10', '4', '0.2', '15'],
  ['gpt-6.1-terra', '1', '0.05', '5', '2', '0.1', '7.5'],
  ['gpt-6-luna', '0.1', '0.01', '0.5', '0.2', '0.02', '0.75'],
  ['gpt-6.2-astra', '8', '0.4', '40', '16', '0.8', '60'],
  ['gpt-6-astra', '10', '1', '50', '20', '2', '75'],
  ['gpt-6.1-sol', '2', '0.1', '10', '4', '0.2', '15'],
  ['gpt-6-sol', '2', '0.2', '10', '4', '0.4', '15'],
  ['gpt-5.6-sol', '5', '0.5', '30', '10', '1', '45'],
  ['gpt-5.6-terra', '2', '0.2', '12', '4', '0.4', '18'],
  ['gpt-5.6-luna', '0.2', '0.02', '1.2', '0.4', '0.04', '1.8'],
] as const;

/** A 30-minute cache write costs 1.25 times ordinary input on GPT-5.6 and later.
 * https://developers.openai.com/api/docs/guides/prompt-caching and
 * https://developers.openai.com/api/docs/pricing, checked 2026-12-26. */
const writeMultiplier = Decimal.parse('1.25');

/** Earlier models charge written tokens as the ordinary input they are.
 * https://developers.openai.com/api/docs/guides/prompt-caching, checked 2026-12-26. */
const withWritesAsInput = (entries: readonly RateEntry[]): RateEntry[] =>
  entries.flatMap((entry) =>
    entry.meter === names.input
      ? [entry, { ...entry, meter: names.cacheWrite }]
      : [entry],
  );

/** The card's entries constrain prices to known models and context tiers. */
export const card: RateCard = {
  id: rateCardId('openai:list'),
  version: '2026-12-26',
  effectiveFrom: instant('2026-12-19T00:00:00Z'),
  currency: 'USD',
  basis: 'list',
  required: [names.input, names.output],
  dimensionValues: { 'pricing-tier': ['short', 'long'] },
  unpriced: [
    ...(
      [
        'gpt-5.4-mini',
        'gpt-5.4-nano',
        'gpt-5.2',
        'gpt-5.2-pro',
        'gpt-5.1',
        'gpt-5.3-codex',
      ] as const
    ).flatMap((model) =>
      [names.input, names.output, names.cacheRead, names.cacheWrite].map(
        (meter) => ({
          meter,
          match: { vendor: 'openai', model, 'pricing-tier': 'long' },
          reason: 'No long-context rate is published.',
        }),
      ),
    ),
    { meter: names.webFetch, reason: 'No separate fetch charge is published.' },
    {
      meter: names.cacheWrite5m,
      reason: 'Only the total of cache writes has a rate on this card.',
    },
    {
      meter: names.cacheWrite1h,
      reason: 'Only the total of cache writes has a rate on this card.',
    },
  ],
  entries: [
    ...rates.flatMap(
      ([model, input, cached, output, longInput, longCached, longOutput]) =>
        (
          [
            [names.input, input, longInput],
            [names.cacheRead, cached, longCached],
            [names.output, output, longOutput],
          ] as const
        ).flatMap(([meter, normal, long]) => [
          {
            meter,
            match: { vendor: 'openai', model },
            unitPrice: Decimal.parse(normal),
            per: Decimal.parse('1000000'),
          },
          {
            meter,
            match: { vendor: 'openai', model, 'pricing-tier': 'long' },
            unitPrice: Decimal.parse(long),
            per: Decimal.parse('1000000'),
          },
        ]),
    ),
    ...rates.flatMap(([model, input, , , longInput]) =>
      [
        { match: { vendor: 'openai', model }, price: input },
        {
          match: { vendor: 'openai', model, 'pricing-tier': 'long' },
          price: longInput,
        },
      ].map(({ match, price }) => ({
        meter: names.cacheWrite,
        match,
        unitPrice: Decimal.parse(price).multiply(writeMultiplier),
        per: Decimal.parse('1000000'),
      })),
    ),
    ...withWritesAsInput([
      // https://developers.openai.com/api/docs/pricing?latest-pricing-expanded=true checked 2026-12-19.
      ...(
        [
          [names.input, '21'],
          [names.output, '168'],
        ] as const
      ).map(([meter, value]) => ({
        meter,
        match: { vendor: 'openai', model: 'gpt-5.2-pro' },
        unitPrice: Decimal.parse(value),
        per: Decimal.parse('1000000'),
      })),
      ...(['gpt-5.4-pro', 'gpt-5.5-pro'] as const).flatMap((model) =>
        (
          [
            [names.input, '30', '60'],
            [names.output, '180', '270'],
          ] as const
        ).flatMap(([meter, short, long]) => [
          {
            meter,
            match: { vendor: 'openai', model },
            unitPrice: Decimal.parse(short),
            per: Decimal.parse('1000000'),
          },
          {
            meter,
            match: { vendor: 'openai', model, 'pricing-tier': 'long' },
            unitPrice: Decimal.parse(long),
            per: Decimal.parse('1000000'),
          },
        ]),
      ),
      // https://developers.openai.com/api/docs/pricing.md#specialized-models, checked 2026-12-19.
      ...(
        [
          ['gpt-5.4-mini', '0.75', '0.075', '4.50'],
          ['gpt-5.4-nano', '0.20', '0.02', '1.25'],
          ['gpt-5.2', '1.75', '0.175', '14'],
          ['gpt-5.1', '1.25', '0.125', '10'],
          ['gpt-5.3-codex', '1.75', '0.175', '14'],
        ] as const
      ).flatMap(([model, input, cached, output]) =>
        (
          [
            [names.input, input],
            [names.cacheRead, cached],
            [names.output, output],
          ] as const
        ).map(([meter, value]) => ({
          meter,
          match: { vendor: 'openai', model },
          unitPrice: Decimal.parse(value),
          per: Decimal.parse('1000000'),
        })),
      ),
      ...(
        [
          [names.input, '5', '10'],
          [names.cacheRead, '0.50', '1'],
          [names.output, '30', '45'],
        ] as const
      ).flatMap(([meter, short, long]) => [
        {
          meter,
          match: { vendor: 'openai', model: 'gpt-5.5' },
          unitPrice: Decimal.parse(short),
          per: Decimal.parse('1000000'),
        },
        {
          meter,
          match: { vendor: 'openai', model: 'gpt-5.5', 'pricing-tier': 'long' },
          unitPrice: Decimal.parse(long),
          per: Decimal.parse('1000000'),
        },
      ]),
      ...(
        [
          [names.input, '2.50', '5'],
          [names.cacheRead, '0.25', '0.50'],
          [names.output, '15', '22.50'],
        ] as const
      ).flatMap(([meter, short, long]) => [
        {
          meter,
          match: { vendor: 'openai', model: 'gpt-5.4' },
          unitPrice: Decimal.parse(short),
          per: Decimal.parse('1000000'),
        },
        {
          meter,
          match: { vendor: 'openai', model: 'gpt-5.4', 'pricing-tier': 'long' },
          unitPrice: Decimal.parse(long),
          per: Decimal.parse('1000000'),
        },
      ]),
    ]),
    // https://developers.openai.com/api/docs/pricing, checked 2026-12-19.
    {
      meter: names.webSearch,
      match: { vendor: 'openai', tool: 'web-search' },
      unitPrice: Decimal.parse('10'),
      per: Decimal.parse('1000'),
    },
  ],
};

/** Standalone call charges have no token-measurement requirements.
 * https://developers.openai.com/api/docs/pricing.md#built-in-tools, checked 2026-12-19. */
export const toolCard: RateCard = {
  ...card,
  id: rateCardId('openai:tool-list'),
  version: '2026-12-26',
  required: [names.webSearch],
  entries: card.entries.filter((entry) => entry.meter === names.webSearch),
  unpriced: [
    ...(card.unpriced ?? []).filter((item) => !item.match),
    ...[
      names.input,
      names.output,
      names.cacheRead,
      names.cacheWrite,
      names.reasoning,
    ].map((meter) => ({
      meter,
      reason: 'Token measurements require the token pricing card.',
    })),
  ],
};

/** Refuse a partial total when a measured quantity has no rule in this card. */
export function price(activity: PriceableActivity, selected?: RateCard): Cost {
  const explicit = selected !== undefined;
  try {
    ({ activity, card: selected } = capturePricing(
      activity,
      selected === undefined ? card : selected,
    ));
    if (
      !explicit &&
      !Object.hasOwn(activity.dimensions, 'model') &&
      activity.measurements.length === 1 &&
      activity.measurements[0]?.meter === names.webSearch
    )
      ({ activity, card: selected } = capturePricing(activity, toolCard));
  } catch (error) {
    if (error instanceof AccountingError && error.code === 'AmbiguousRate')
      throw new AccountingError('InvalidRateCard', {
        causeCode: error.code,
        causeDetails: error.details,
      });
    if (
      error instanceof AccountingError &&
      error.code === 'RateCardNotEffective'
    )
      return {
        kind: 'unknown',
        reason: 'No price card effective at the activity time',
      };
    throw error;
  }
  const reasoning = activity.measurements.find(
    (q) => q.meter === names.reasoning,
  );
  const output = activity.measurements.find((q) => q.meter === names.output);
  if (reasoning && output && reasoning.value.compare(output.value) > 0)
    return {
      kind: 'unknown',
      reason: `${names.reasoning} exceeds ${names.output}`,
    };
  const billed = selected.entries;
  const outsideCard = ({ meter }: { readonly meter: MeterId }) =>
    !billed.some((entry) => entry.meter === meter) &&
    !Object.hasOwn(includedIn, meter);
  const unknown = activity.measurements.findLast(outsideCard);
  if (unknown)
    return {
      kind: 'unknown',
      reason: `No rate for ${unknown.meter}; model=${activity.dimensions.model ?? 'missing'}`,
    };
  const result = corePrice(activity, selected);
  const unseen = activity.unknownMeasurements?.find(outsideCard);
  if (result.kind === 'priced' && unseen)
    return {
      kind: 'unknown',
      reason: `Unknown quantity of ${unseen.meter} (${unseen.reason}); model=${activity.dimensions.model ?? 'missing'}`,
    };
  return result.kind === 'unknown'
    ? {
        kind: 'unknown',
        reason: `${result.reason}; model=${activity.dimensions.model ?? 'missing'}`,
      }
    : result;
}
