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

// https://docs.github.com/en/billing/reference/actions-runner-pricing checked 2026-12-19.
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
  version: '2026-12-19',
  effectiveFrom: instant('2026-12-19T00:00:00Z'),
  currency: 'USD',
  basis: 'list',
  required: [billableMinutes],
  // https://docs.github.com/en/billing/concepts/product-billing/github-actions checked 2026-12-19: standard public runners are free.
  entries: rates.flatMap(([runner, rate]) =>
    ['private', 'public'].map((visibility) => ({
      meter: billableMinutes,
      match: {
        [dimensions.runnerVendor]: 'github-hosted',
        [dimensions.runnerClass]: runner,
        [dimensions.repositoryVisibility]: visibility,
      },
      unitPrice: Decimal.parse(
        runner.startsWith('actions_') && visibility === 'public' ? '0' : rate,
      ),
      per: Decimal.parse('1'),
    })),
  ),
};
