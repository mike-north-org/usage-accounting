/** GitHub-hosted runner list prices and per-job billing conversion. */
import { Decimal, instant, meterId, rateCardId } from '@usage-accounting/core';
import type { RateCard, Conversion } from '@usage-accounting/core/pricing';
import { dimensions, names } from '@usage-accounting/vocabulary-ci';

/** Whole minutes charged for one job. */
export const billableMinutes = meterId('github:billable-minutes');
/** Register this meter alongside the shared wall-time meter. */
export const meters = [
  { id: billableMinutes, unit: 'minutes', maxScale: 0 },
] as const;
/** Seconds convert exactly to whole billed minutes per job. */
export const conversion: Conversion = {
  from: names.wallSeconds,
  to: billableMinutes,
  factor: Decimal.parse('1'),
  divisor: Decimal.parse('60'),
  roundResult: { scale: 0, mode: 'ceil' },
  match: { [dimensions.runnerVendor]: 'github-hosted' },
};

// https://docs.github.com/en/billing/reference/actions-runner-pricing checked 2026-12-18.
// https://github.blog/jp/2025-12-18-simpler-pricing-and-a-better-experience-for-github-actions/ checked 2026-12-19: revised hosted rates start 2026-01-01.
// https://github.com/github/docs/blob/260144b4be9758813c339c5d5e3f74733c9a6b19/content/billing/reference/actions-runner-pricing.md checked 2026-12-19: historical larger table.
// Keys are billing SKUs; a workflow label alone is not proof of a SKU.
const rates = [
  ['actions_linux_slim', '0.002'],
  ['actions_linux', '0.006'],
  ['actions_linux_arm', '0.005'],
  ['actions_windows', '0.010'],
  ['actions_windows_arm', '0.010'],
  ['actions_macos', '0.062'],
  ['linux_2_core_advanced', '0.006'],
  ['linux_4_core', '0.012'],
  ['linux_8_core', '0.022'],
  ['linux_16_core', '0.042'],
  ['linux_32_core', '0.082'],
  ['linux_64_core', '0.162'],
  ['linux_96_core', '0.252'],
  ['windows_4_core', '0.022'],
  ['windows_8_core', '0.042'],
  ['windows_16_core', '0.082'],
  ['windows_32_core', '0.162'],
  ['windows_64_core', '0.322'],
  ['windows_96_core', '0.552'],
  ['macos_l', '0.077'],
  ['linux_2_core_arm', '0.005'],
  ['linux_4_core_arm', '0.008'],
  ['linux_8_core_arm', '0.014'],
  ['linux_16_core_arm', '0.026'],
  ['linux_32_core_arm', '0.050'],
  ['linux_64_core_arm', '0.098'],
  ['windows_2_core_arm', '0.008'],
  ['windows_4_core_arm', '0.014'],
  ['windows_8_core_arm', '0.026'],
  ['windows_16_core_arm', '0.050'],
  ['windows_32_core_arm', '0.098'],
  ['windows_64_core_arm', '0.194'],
  ['macos_xl', '0.102'],
  ['linux_4_core_gpu', '0.052'],
  ['windows_4_core_gpu', '0.102'],
] as const;

/** Standard runner list prices, before funding and allowances. */
export const card: RateCard = {
  id: rateCardId('github:standard-runners'),
  version: '2026-01-29',
  effectiveFrom: instant('2026-01-29T00:00:00Z'),
  currency: 'USD',
  basis: 'list',
  required: [billableMinutes],
  entries: rates.map(([runner, rate]) => ({
    meter: billableMinutes,
    match: {
      [dimensions.runnerVendor]: 'github-hosted',
      [dimensions.runnerClass]: runner,
    },
    unitPrice: Decimal.parse(rate),
    per: Decimal.parse('1'),
  })),
};

// https://blog.github.com/changelog/2026-01-29-arm64-standard-runners-are-now-available-in-private-repositories/ checked 2026-12-19.
/** Prior rate rules exclude standard arm runners before their launch. */
export const cards: readonly RateCard[] = [
  {
    ...card,
    version: '2026-01-01',
    effectiveFrom: instant('2026-01-01T00:00:00Z'),
    effectiveTo: card.effectiveFrom,
    entries: card.entries.filter(
      (entry) =>
        !['actions_linux_arm', 'actions_windows_arm'].includes(
          entry.match[dimensions.runnerClass] ?? '',
        ),
    ),
  },
  card,
];
