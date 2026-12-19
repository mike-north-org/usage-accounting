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

// https://platform.claude.com/docs/en/about-claude/pricing checked 2026-12-18.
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
// https://platform.claude.com/docs/en/about-claude/pricing checked 2026-12-18.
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
// https://platform.claude.com/docs/en/about-claude/pricing checked 2026-12-18.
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
  version: '2026-12-18',
  effectiveFrom: instant('2026-12-18T00:00:00Z'),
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

// https://assets.claude.com/a04aca860a54b7323e33f449706e9b43680e1346.pdf
// Effective 2026-11-09; checked 2026-12-19. Only listed model rates are carried back.
// https://claude.com/resources/articles/web-search-api checked 2026-12-19,
// published 2025-05-07, establishes the search charge.
const datedModels = new Set([
  'claude-fable-5-2',
  'claude-mythos-5-2',
  'claude-fable-5-1',
  'claude-mythos-5-1',
  'claude-fable-5',
  'claude-mythos-5',
  'claude-opus-5-5',
  'claude-opus-5',
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-opus-4-5',
  'claude-opus-4-5-20251101',
  'claude-sonnet-5-5',
  'claude-sonnet-5',
  'claude-haiku-5-5',
  'claude-sonnet-4-6',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
]);
const dated: RateCard = Object.freeze({
  ...current,
  version: '2026-11-09',
  effectiveFrom: instant('2026-11-09T00:00:00Z'),
  effectiveTo: instant('2026-12-18T00:00:00Z'),
  unpricedMeters: Object.freeze([names.webFetch]),
  entries: Object.freeze(
    current.entries.filter(
      (entry) =>
        entry.meter !== names.webFetch &&
        (entry.meter === names.webSearch ||
          (entry.match.model !== undefined &&
            datedModels.has(entry.match.model))),
    ),
  ),
});

// https://assets.claude.com/3684c2faafb97418665782cea0001f439f74b1d2.pdf
// Effective 2026-05-27; checked 2026-12-19. Rows not in this sheet remain unpriced.
const mayModels = new Set([
  'claude-opus-4-8',
  'claude-opus-4-7',
  'claude-opus-4-6',
  'claude-opus-4-5',
  'claude-opus-4-5-20251101',
  'claude-opus-4-1-20250805',
  'claude-opus-4-20250514',
  'claude-sonnet-4-6',
  'claude-sonnet-4-5',
  'claude-sonnet-4-5-20250929',
  'claude-sonnet-4-20250514',
  'claude-haiku-4-5',
  'claude-haiku-4-5-20251001',
]);
const may: RateCard = Object.freeze({
  ...dated,
  version: '2026-05-28',
  effectiveFrom: instant('2026-05-28T00:00:00Z'),
  effectiveTo: instant('2026-06-09T00:00:00Z'),
  entries: Object.freeze(
    current.entries.filter(
      (entry) =>
        entry.meter === names.webSearch ||
        (entry.match.model !== undefined && mayModels.has(entry.match.model)),
    ),
  ),
});

// https://www.anthropic.com/news/claude-opus-4-8 checked 2026-12-19;
// availability began 2026-05-28, despite the preceding sheet's date.
const may27: RateCard = Object.freeze({
  ...may,
  version: '2026-05-27',
  effectiveFrom: instant('2026-05-27T00:00:00Z'),
  effectiveTo: instant('2026-05-28T00:00:00Z'),
  entries: Object.freeze(
    may.entries.filter((entry) => entry.match.model !== 'claude-opus-4-8'),
  ),
});

// https://www.anthropic.com/news/claude-4 checked 2026-12-19: launch 2025-05-22,
// with prices unchanged from the preceding releases. Cache rates for those releases:
// https://claude.com/resources/articles/prompt-caching checked 2026-12-19.
// One-hour write prices are left unknown until a dated source establishes them.
const launch: RateCard = Object.freeze({
  ...may27,
  version: '2025-05-22',
  effectiveFrom: instant('2025-05-22T00:00:00Z'),
  effectiveTo: instant('2025-08-05T00:00:00Z'),
  unpricedMeters: Object.freeze([names.webFetch, names.cacheWrite1h]),
  entries: Object.freeze(
    may27.entries.filter(
      (entry) =>
        entry.meter === names.webSearch ||
        entry.match.model === 'claude-opus-4-20250514' ||
        entry.match.model === 'claude-sonnet-4-20250514',
    ),
  ),
});

// Announcements checked 2026-12-19: each date is the published availability date.
// https://www.anthropic.com/news/claude-opus-4-1
// https://www.anthropic.com/news/claude-sonnet-4-5
// https://www.anthropic.com/news/claude-haiku-4-5
// https://www.anthropic.com/news/claude-opus-4-5
// https://www.anthropic.com/news/claude-opus-4-6
// https://www.anthropic.com/news/claude-sonnet-4-6
// https://www.anthropic.com/news/claude-opus-4-7
const earlyLaunches = [
  ['2025-08-05', ['claude-opus-4-1-20250805']],
  ['2025-09-29', ['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929']],
  ['2025-10-15', ['claude-haiku-4-5', 'claude-haiku-4-5-20251001']],
  ['2025-11-24', ['claude-opus-4-5', 'claude-opus-4-5-20251101']],
  ['2026-02-05', ['claude-opus-4-6']],
  ['2026-02-17', ['claude-sonnet-4-6']],
  ['2026-04-16', ['claude-opus-4-7']],
] as const;
const early: readonly RateCard[] = earlyLaunches.map(([day], index) => {
  const available = new Set<string>(
    earlyLaunches.slice(0, index + 1).flatMap(([, ids]) => [...ids]),
  );
  return Object.freeze({
    ...launch,
    version: day,
    effectiveFrom: instant(`${day}T00:00:00Z`),
    effectiveTo: instant(
      `${earlyLaunches[index + 1]?.[0] ?? '2026-05-27'}T00:00:00Z`,
    ),
    excludedMatches: Object.freeze([
      ...(launch.excludedMatches ?? []),
      Object.freeze({
        model: 'claude-opus-4-6',
        'pricing-tier': 'long-context',
      }),
      Object.freeze({
        model: 'claude-sonnet-4-6',
        'pricing-tier': 'long-context',
      }),
    ]),
    entries: Object.freeze([
      ...launch.entries,
      ...may27.entries.filter(
        (entry) =>
          entry.match.model !== undefined && available.has(entry.match.model),
      ),
    ]),
  });
});

// https://www.anthropic.com/news/claude-fable-5-mythos-5 checked 2026-12-19,
// launched 2026-06-09. Standard cache multipliers are documented at
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching (checked 2026-12-19).
const june9: RateCard = Object.freeze({
  ...may,
  version: '2026-06-09',
  effectiveFrom: instant('2026-06-09T00:00:00Z'),
  effectiveTo: instant('2026-06-30T00:00:00Z'),
  unpricedMeters: Object.freeze([names.webFetch, names.cacheWrite1h]),
  entries: Object.freeze([
    ...may.entries,
    ...dated.entries.filter(
      (entry) =>
        entry.match.model === 'claude-fable-5' ||
        entry.match.model === 'claude-mythos-5',
    ),
  ]),
});

// https://www.anthropic.com/news/claude-sonnet-5 checked 2026-12-19,
// launched 2026-06-30 at the introductory price later made permanent.
const june30: RateCard = Object.freeze({
  ...june9,
  version: '2026-06-30',
  effectiveFrom: instant('2026-06-30T00:00:00Z'),
  effectiveTo: instant('2026-07-24T00:00:00Z'),
  entries: Object.freeze([
    ...june9.entries,
    ...dated.entries.filter((entry) => entry.match.model === 'claude-sonnet-5'),
  ]),
});

// https://www.anthropic.com/news/claude-opus-5 checked 2026-12-19;
// launched 2026-07-24 at the same price as its predecessor.
const july: RateCard = Object.freeze({
  ...june30,
  version: '2026-07-24',
  effectiveFrom: instant('2026-07-24T00:00:00Z'),
  effectiveTo: instant('2026-08-31T00:00:00Z'),
  entries: Object.freeze([
    ...june30.entries,
    ...dated.entries.filter((entry) => entry.match.model === 'claude-opus-5'),
  ]),
});

// https://assets.claude.com/9e03129acc36d31970777d336f969bb53dc84355.pdf
// Effective 2026-08-31, checked 2026-12-19.
const august: RateCard = Object.freeze({
  ...july,
  version: '2026-08-31',
  effectiveFrom: instant('2026-08-31T00:00:00Z'),
  effectiveTo: instant('2026-09-15T00:00:00Z'),
  unpricedMeters: Object.freeze([names.webFetch]),
  entries: Object.freeze([...july.entries]),
});

// https://www.anthropic.com/claude-fable-and-mythos-5-1 checked 2026-12-19;
// published 2026-09-15 with the cache-read rate and other pricing unchanged.
const september15: RateCard = Object.freeze({
  ...august,
  version: '2026-09-15',
  effectiveFrom: instant('2026-09-15T00:00:00Z'),
  effectiveTo: instant('2026-09-22T00:00:00Z'),
  unpricedMeters: Object.freeze([names.webFetch, names.cacheWrite1h]),
  entries: Object.freeze([
    ...august.entries,
    ...dated.entries.filter(
      (entry) =>
        entry.match.model === 'claude-fable-5-1' ||
        entry.match.model === 'claude-mythos-5-1',
    ),
  ]),
});

// https://www.anthropic.com/claude-opus-5-5 checked 2026-12-19,
// effective 2026-09-22. The announcement does not date one-hour rates.
const september: RateCard = Object.freeze({
  ...september15,
  version: '2026-09-22',
  effectiveFrom: instant('2026-09-22T00:00:00Z'),
  effectiveTo: instant('2026-09-28T00:00:00Z'),
  unpricedMeters: Object.freeze([names.webFetch, names.cacheWrite1h]),
  entries: Object.freeze([
    ...september15.entries,
    ...dated.entries.filter((entry) => entry.match.model === 'claude-opus-5-5'),
  ]),
});

// https://www.anthropic.com/claude-sonnet-5-5 checked 2026-12-19;
// the announcement's initial 2026-09-28 cache-read rate was 0.20 per million.
const september28: RateCard = Object.freeze({
  ...september,
  version: '2026-09-28',
  effectiveFrom: instant('2026-09-28T00:00:00Z'),
  effectiveTo: instant('2026-10-07T00:00:00Z'),
  entries: Object.freeze([
    ...september.entries,
    ...dated.entries
      .filter((entry) => entry.match.model === 'claude-sonnet-5-5')
      .map((entry) =>
        entry.meter === names.cacheRead
          ? Object.freeze({ ...entry, unitPrice: Decimal.parse('0.20') })
          : entry,
      ),
  ]),
});

// https://www.anthropic.com/claude-haiku-5-5 checked 2026-12-19,
// effective 2026-10-07. The announcement does not date one-hour rates.
const october: RateCard = Object.freeze({
  ...september,
  version: '2026-10-07',
  effectiveFrom: instant('2026-10-07T00:00:00Z'),
  effectiveTo: instant('2026-10-22T00:00:00Z'),
  unpricedMeters: Object.freeze([names.webFetch, names.cacheWrite1h]),
  entries: Object.freeze([
    ...september.entries,
    ...dated.entries.filter(
      (entry) =>
        entry.match.model === 'claude-haiku-5-5' ||
        entry.match.model === 'claude-sonnet-5-5',
    ),
  ]),
});

// https://assets.claude.com/5633dc848caa431115468f31c7085d695bbfb9cc.pdf
// Effective 2026-10-22, checked 2026-12-19. One-hour rows are now documented.
const october22: RateCard = Object.freeze({
  ...october,
  version: '2026-10-22',
  effectiveFrom: instant('2026-10-22T00:00:00Z'),
  effectiveTo: instant('2026-11-09T00:00:00Z'),
  unpricedMeters: Object.freeze([names.webFetch]),
  entries: Object.freeze(
    october.entries.filter(
      (entry) =>
        entry.meter === names.webSearch ||
        (entry.match.model !== undefined && datedModels.has(entry.match.model)),
    ),
  ),
});

/** Independently dated immutable list-price periods. */
export const cards: readonly RateCard[] = Object.freeze([
  current,
  dated,
  october22,
  october,
  september28,
  september,
  september15,
  august,
  july,
  june30,
  june9,
  may,
  may27,
  ...early,
  launch,
]);
