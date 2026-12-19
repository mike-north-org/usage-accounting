/** Standard list prices for measured model usage. */
import { Decimal, instant, rateCardId } from '@usage-accounting/core';
import type { ActivityFacts, Cost } from '@usage-accounting/core';
import { price as corePrice } from '@usage-accounting/core/pricing';
import type { RateCard } from '@usage-accounting/core/pricing';
import { meters, names } from '@usage-accounting/vocabulary-model-usage';

/** Reasoning is included in the output quantity and must not be added again.
 * https://help.openai.com/en/articles/4936856-understanding-and-counting-tokens
 * Checked 2026-12-18. */
export const includedIn = {
  [names.reasoning]: names.output,
  [names.cacheWrite5m]: names.cacheWrite,
  [names.cacheWrite1h]: names.cacheWrite,
};

/** Meter definitions use the shared vocabulary. */
export { meters };

// USD per million tokens, standard short and long context respectively.
// https://developers.openai.com/api/docs/pricing checked 2026-12-18.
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

/** The card's entries constrain prices to known models and context tiers. */
export const card: RateCard = {
  id: rateCardId('openai:list'),
  version: '2026-12-18',
  effectiveFrom: instant('2026-12-18T00:00:00Z'),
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
        'gpt-5.3-codex',
        'gpt-5.2-codex',
        'gpt-5.1',
        'gpt-5.1-codex',
        'gpt-5-codex',
        'gpt-5.1-codex-max',
        'gpt-5.1-codex-mini',
        'codex-mini-latest',
      ] as const
    ).flatMap((model) =>
      [names.input, names.output, names.cacheRead].map((meter) => ({
        meter,
        match: { vendor: 'openai', model, 'pricing-tier': 'long' },
        reason: 'No long-context rate is published.',
      })),
    ),
    { meter: names.webFetch, reason: 'No separate fetch charge is published.' },
    {
      meter: names.cacheWrite5m,
      reason: 'The corresponding retention rate is not published.',
    },
    {
      meter: names.cacheWrite1h,
      reason: 'The corresponding retention rate is not published.',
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
            [
              names.cacheWrite,
              Decimal.parse(input).multiply(Decimal.parse('1.25')).toString(),
              Decimal.parse(longInput)
                .multiply(Decimal.parse('1.25'))
                .toString(),
            ],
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
    // https://developers.openai.com/api/docs/models/gpt-5.3-codex checked 2026-12-18.
    // https://developers.openai.com/api/docs/models/gpt-5.2-codex checked 2026-12-18.
    // https://developers.openai.com/api/docs/models/gpt-5.1-codex checked 2026-12-18.
    // https://developers.openai.com/api/docs/models/gpt-5-codex checked 2026-12-18.
    // https://developers.openai.com/api/docs/models/gpt-5.1-codex-max checked 2026-12-18.
    // https://developers.openai.com/api/docs/models/gpt-5.1-codex-mini checked 2026-12-18.
    // https://developers.openai.com/api/docs/models/codex-mini-latest checked 2026-12-18.
    ...(
      [
        ['gpt-5.1-codex', '1.25', '0.125', '10'],
        ['gpt-5-codex', '1.25', '0.125', '10'],
        ['gpt-5.1-codex-max', '1.25', '0.125', '10'],
        ['gpt-5.1-codex-mini', '0.25', '0.025', '2'],
        ['codex-mini-latest', '1.5', '0.375', '6'],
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
    ...(['gpt-5.2-codex'] as const).flatMap((model) =>
      (
        [
          [names.input, '1.75'],
          [names.cacheRead, '0.175'],
          [names.output, '14'],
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
        [names.input, '1.75'],
        [names.cacheRead, '0.175'],
        [names.output, '14'],
      ] as const
    ).map(([meter, value]) => ({
      meter,
      match: { vendor: 'openai', model: 'gpt-5.3-codex' },
      unitPrice: Decimal.parse(value),
      per: Decimal.parse('1000000'),
    })),
    // https://developers.openai.com/api/docs/pricing?latest-pricing-expanded=true checked 2026-12-18.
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
    ...(
      [
        ['gpt-5.4-mini', '0.75', '0.075', '4.50'],
        ['gpt-5.4-nano', '0.20', '0.02', '1.25'],
        ['gpt-5.2', '1.75', '0.175', '14'],
        ['gpt-5.1', '1.25', '0.125', '10'],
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
    // https://developers.openai.com/api/docs/pricing, checked 2026-12-18.
    {
      meter: names.webSearch,
      match: { vendor: 'openai', tool: 'web-search' },
      unitPrice: Decimal.parse('10'),
      per: Decimal.parse('1000'),
    },
  ],
};

/** Refuse a partial total when a measured quantity has no rule in this card. */
export function price(
  activity: Pick<ActivityFacts, 'measurements' | 'dimensions' | 'occurredAt'>,
  selected: RateCard = card,
): Cost {
  const lifetime = activity.measurements.find(
    (q) => q.meter === names.cacheWrite5m || q.meter === names.cacheWrite1h,
  );
  if (lifetime)
    return {
      kind: 'unknown',
      reason: `No rate for ${lifetime.meter}; model=${activity.dimensions.model ?? 'missing'}`,
    };
  const tier = activity.dimensions['pricing-tier'];
  if (tier !== undefined && tier !== 'short' && tier !== 'long')
    return { kind: 'unknown', reason: `No rate for pricing-tier=${tier}` };
  if (
    tier === 'long' &&
    [
      'gpt-5.3-codex',
      'gpt-5.2-codex',
      'gpt-5.4-mini',
      'gpt-5.4-nano',
      'gpt-5.2',
      'gpt-5.2-pro',
      'gpt-5.1',
      'gpt-5.1-codex',
      'gpt-5-codex',
      'gpt-5.1-codex-max',
      'gpt-5.1-codex-mini',
      'codex-mini-latest',
    ].includes(activity.dimensions.model ?? '')
  )
    return {
      kind: 'unknown',
      reason: `No rate for pricing-tier=long; model=${activity.dimensions.model ?? 'missing'}`,
    };
  const reasoning = activity.measurements.find(
    (q) => q.meter === names.reasoning,
  );
  const output = activity.measurements.find((q) => q.meter === names.output);
  if (reasoning && output && reasoning.value.compare(output.value) > 0)
    return {
      kind: 'unknown',
      reason: `${names.reasoning} exceeds ${names.output}`,
    };
  const unknown = activity.measurements.find(
    ({ meter }) =>
      !selected.entries.some((entry) => entry.meter === meter) &&
      !Object.hasOwn(includedIn, meter),
  );
  if (unknown)
    return {
      kind: 'unknown',
      reason: `No rate for ${unknown.meter}; model=${activity.dimensions.model ?? 'missing'}`,
    };
  const result = corePrice(activity, selected);
  return result.kind === 'unknown'
    ? {
        kind: 'unknown',
        reason: `${result.reason}; model=${activity.dimensions.model ?? 'missing'}`,
      }
    : result;
}
