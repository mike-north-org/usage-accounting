/** Current runner list prices and derived usage. */
import { expect, it } from 'vitest';
import { Decimal, instant, MeterRegistry } from '@usage-accounting/core';
import { derive, price, selectCard } from '@usage-accounting/core/pricing';
import {
  dimensions,
  meters as ciMeters,
} from '@usage-accounting/vocabulary-ci';
import { parseJob } from '../../source-github-actions/src/index.js';

it('prices public standard usage at zero and does not guess visibility', () => {
  for (const [visibility, expected] of [
    ['public', '0'],
    ['private', '0.024'],
    ['unknown', 'unknown'],
  ] as const) {
    const result = price(
      {
        measurements: [{ meter: billableMinutes, value: Decimal.parse('4') }],
        dimensions: {
          [dimensions.runnerVendor]: 'github-hosted',
          [dimensions.runnerClass]: 'actions_linux',
          'repository-visibility': visibility,
        },
        occurredAt: card.effectiveFrom,
      },
      card,
    );
    if (expected === 'unknown') expect(result.kind).toBe('unknown');
    else {
      expect(result.kind).toBe('priced');
      if (result.kind === 'priced')
        expect(result.amounts[0]?.amount.toString()).toBe(expected);
    }
  }
});
import { billableMinutes, conversion, card, meters } from '../src/index.js';

it('selects the current card only from its checked date', () => {
  expect(selectCard([card], instant('2026-12-18T23:59:59Z'))).toBeUndefined();
  expect(selectCard([card], instant('2026-12-19T00:00:00Z'))).toEqual(card);
});

it('prices a documented Linux job after deriving whole minutes', () => {
  const job = {
    id: 2,
    run_id: 1,
    status: 'completed',
    conclusion: 'success',
    started_at: '2026-12-19T00:00:00Z',
    completed_at: '2026-12-19T00:03:12Z',
    labels: ['ubuntu-latest'],
  };
  const context = {
    owner: 'example',
    repository: 'sample',
    repositoryId: 3,
    runId: 1,
    attempt: 1,
    repositoryVisibility: 'private' as const,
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
  expect(
    measurements.find((q) => q.meter === billableMinutes)?.value.toString(),
  ).toBe('4');
  const result = price({ ...facts, measurements }, card);
  expect(result.kind).toBe('priced');
  if (result.kind === 'priced')
    expect(result.amounts[0]?.amount.toString()).toBe('0.024');
});

it('leaves mixed or self-hosted jobs unpriced through derivation', () => {
  const registry = new MeterRegistry();
  for (const meter of meters) registry.register(meter);
  for (const labels of [
    ['Self-Hosted', 'ubuntu-latest'],
    ['ubuntu-latest', 'on-prem'],
  ]) {
    const parsed = parseJob(
      {
        id: 2,
        run_id: 1,
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-12-19T00:00:00Z',
        completed_at: '2026-12-19T00:03:12Z',
        labels,
      },
      {
        owner: 'example',
        repository: 'sample',
        repositoryId: 3,
        runId: 1,
        attempt: 1,
        repositoryVisibility: 'private',
      },
    );
    if (parsed.kind !== 'record') throw new Error('expected job');
    const facts = parsed.input.facts;
    const measurements = derive(
      facts.measurements,
      facts.dimensions,
      [conversion],
      registry,
    );
    expect(price({ ...facts, measurements }, card).kind).toBe('unknown');
  }
});

it('covers the vocabulary via its billed conversion', () => {
  for (const meter of ciMeters)
    expect(
      meter.id === conversion.from &&
        card.entries.some((entry) => entry.meter === conversion.to),
    ).toBe(true);
});

it('does not price an unknown class or another vendor', () => {
  for (const [vendor, runner] of [
    ['github-hosted', 'unknown'],
    ['other', 'actions_linux'],
  ] as const) {
    const result = price(
      {
        measurements: [{ meter: billableMinutes, value: Decimal.parse('4') }],
        dimensions: {
          [dimensions.runnerVendor]: vendor,
          [dimensions.runnerClass]: runner,
        },
        occurredAt: card.effectiveFrom,
      },
      card,
    );
    expect(result.kind).toBe('unknown');
  }
});
