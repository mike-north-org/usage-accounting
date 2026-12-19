/** The shared model vocabulary must be accepted by the core registry. */
import { expect, it } from 'vitest';
import { MeterRegistry } from '@usage-accounting/core';
import { meters } from '../src/index.js';

// sources.md: each declared meter is a valid, idempotent registry definition.
it('registers every shared model-usage meter', () => {
  const registry = new MeterRegistry();
  for (const meter of meters) {
    registry.register(meter);
    registry.register(meter);
    expect(registry.get(meter.id)).toEqual(meter);
  }
  expect(meters.length).toBeGreaterThan(0);
});
