/** The shared CI vocabulary must be accepted by the core registry. */
import { expect, it } from 'vitest';
import { MeterRegistry } from '@usage-accounting/core';
import { dimensions, meters } from '../src/index.js';

// sources.md shared vocabulary: published IDs, units and dimensions are contracts.
it('declares the specified CI vocabulary', () => {
  expect(meters).toEqual([
    { id: 'ci:wall-seconds', unit: 'seconds', maxScale: 0 },
  ]);
  expect(dimensions).toEqual({
    runnerVendor: 'runner-vendor',
    runnerClass: 'runner-class',
    repositoryVisibility: 'repository-visibility',
    os: 'os',
    repository: 'repository',
  });
});

// sources.md: each declared meter is a valid, idempotent registry definition.
it('registers every shared CI meter', () => {
  const registry = new MeterRegistry();
  for (const meter of meters) {
    registry.register(meter);
    registry.register(meter);
    expect(registry.get(meter.id)).toEqual(meter);
  }
  expect(meters.length).toBeGreaterThan(0);
});
