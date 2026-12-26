/** The shared agent time vocabulary must be accepted by the core registry. */
import { expect, it } from 'vitest';
import { MeterRegistry } from '@usage-accounting/core';
import { dimensions, meters } from '../src/index.js';

// agent-events.md section 5: published IDs, units and dimensions are contracts.
it('declares the agent time vocabulary', () => {
  expect(meters).toEqual([
    { id: 'agent-time:wall-seconds', unit: 'seconds', maxScale: 3 },
  ]);
  expect(dimensions).toEqual({ agent: 'agent' });
  const registry = new MeterRegistry();
  for (const meter of meters) {
    registry.register(meter);
    expect(registry.get(meter.id)).toEqual(meter);
  }
});
