/** Runner billing examples and vocabulary coverage. */
import { expect, it } from 'vitest';
import { Decimal, instant, MeterRegistry } from '@usage-accounting/core';
import { derive, price, selectCard } from '@usage-accounting/core/pricing';
import {
  meters as ciMeters,
  names as ciNames,
  dimensions,
} from '@usage-accounting/vocabulary-ci';
import {
  billableMinutes,
  conversion,
  card,
  cards,
  meters,
} from '../src/index.js';
import { parseJob } from '../../source-github-actions/src/index.js';

it('prices a job with confirmed standard runner evidence', () => {
  const job = {
    id: 2,
    run_id: 1,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-02-01T00:00:00Z',
    completed_at: '2026-02-01T00:03:12Z',
    labels: ['ubuntu-latest'],
  };
  const context = {
    owner: 'example',
    repository: 'sample',
    repositoryId: 3,
    runId: 1,
    attempt: 1,
    verifiedRunnerClass: 'actions_linux',
  };
  const parsed = parseJob(job, context);
  if (parsed.kind !== 'record') throw new Error('expected job');
  const registry = new MeterRegistry();
  for (const meter of meters) registry.register(meter);
  const facts = parsed.input.facts;
  const measurements = derive(
    facts.measurements,
    facts.dimensions,
    [conversion],
    registry,
  );
  const result = price({ ...facts, measurements }, card);
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.024');
});

it('uses the larger Linux SKU rate and dates standard arm rates from launch', () => {
  const activity = {
    measurements: [{ meter: billableMinutes, value: Decimal.parse('4') }],
    dimensions: {
      [dimensions.runnerVendor]: 'github-hosted',
      [dimensions.runnerClass]: 'linux_8_core',
    },
    occurredAt: instant('2026-02-01T00:00:00Z'),
  };
  const result = price(activity, card);
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.088');
  const earlier = {
    ...activity,
    occurredAt: instant('2026-01-15T00:00:00Z'),
    dimensions: {
      ...activity.dimensions,
      [dimensions.runnerClass]: 'actions_windows_arm',
    },
  };
  const selected = selectCard(cards, earlier.occurredAt);
  expect(selected).toBeDefined();
  if (selected) expect(price(earlier, selected).kind).toBe('unknown');
});

it('prices 192 seconds as four minutes at the standard Linux rate', () => {
  const registry = new MeterRegistry();
  for (const meter of meters) registry.register(meter);
  const dims = {
    [dimensions.runnerVendor]: 'github-hosted',
    [dimensions.runnerClass]: 'actions_linux',
  };
  const measurements = derive(
    [{ meter: ciNames.wallSeconds, value: Decimal.parse('192') }],
    dims,
    [conversion],
    registry,
  );
  expect(
    measurements.find((q) => q.meter === billableMinutes)?.value.toString(),
  ).toBe('4');
  const result = price(
    {
      measurements,
      dimensions: dims,
      occurredAt: instant('2026-12-18T00:00:00Z'),
    },
    card,
  );
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.024');
});

it('accounts for every consumed vocabulary meter through a billed conversion', () => {
  for (const meter of ciMeters)
    expect(
      meter.id === conversion.from &&
        card.entries.some((entry) => entry.meter === conversion.to),
    ).toBe(true);
});

it('does not price unknown classes or other runner vendors', () => {
  for (const dims of [
    {
      [dimensions.runnerVendor]: 'github-hosted',
      [dimensions.runnerClass]: 'unknown',
    },
    {
      [dimensions.runnerVendor]: 'other',
      [dimensions.runnerClass]: 'actions_linux',
    },
  ]) {
    const result = price(
      {
        measurements: [{ meter: billableMinutes, value: Decimal.parse('4') }],
        dimensions: dims,
        occurredAt: instant('2026-12-18T00:00:00Z'),
      },
      card,
    );
    expect(result.kind).toBe('unknown');
    if (result.kind === 'unknown')
      expect(result.reason).toContain(billableMinutes);
    if (result.kind === 'unknown')
      expect(result.reason).toContain(dimensions.runnerClass);
  }
});

it('prices each standard SKU at its published per-minute amount', () => {
  const examples = [
    ['actions_linux_slim', '0.002'],
    ['actions_linux', '0.006'],
    ['actions_linux_arm', '0.005'],
    ['actions_windows', '0.01'],
    ['actions_windows_arm', '0.01'],
    ['actions_macos', '0.062'],
  ] as const;
  for (const [sku, amount] of examples) {
    const result = price(
      {
        measurements: [{ meter: billableMinutes, value: Decimal.parse('1') }],
        dimensions: {
          [dimensions.runnerVendor]: 'github-hosted',
          [dimensions.runnerClass]: sku,
        },
        occurredAt: instant('2026-12-18T00:00:00Z'),
      },
      card,
    );
    expect(result.kind).toBe('priced');
    if (result.kind === 'priced')
      expect(result.amounts[0]?.amount.toString()).toBe(amount);
  }
});

it('leaves third-party wall time without a derived GitHub meter', () => {
  const registry = new MeterRegistry();
  for (const meter of meters) registry.register(meter);
  const measurements = [
    { meter: ciNames.wallSeconds, value: Decimal.parse('192') },
  ];
  expect(
    derive(
      measurements,
      { [dimensions.runnerVendor]: 'other' },
      [conversion],
      registry,
    ),
  ).toEqual(measurements);
});
