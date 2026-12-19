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
// Keys are billing SKUs; a workflow label alone is not proof of a SKU.
const rates = [
  ['actions_linux_slim', '0.002'],
  ['actions_linux', '0.006'],
  ['actions_linux_arm', '0.005'],
  ['actions_windows', '0.010'],
  ['actions_windows_arm', '0.010'],
  ['actions_macos', '0.062'],
] as const;

/** Standard runner list prices, before funding and allowances. */
export const card: RateCard = {
  id: rateCardId('github:standard-runners'),
  version: '2026-01-01',
  effectiveFrom: instant('2026-01-01T00:00:00Z'),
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
