/** The shared model vocabulary must be accepted by the core registry. */
import { expect, it } from 'vitest';
import { MeterRegistry } from '@usage-accounting/core';
import { dimensions, meters } from '../src/index.js';

// sources.md shared vocabulary: each public meter and dimension has a literal oracle.
it('declares the specified model-usage vocabulary', () => {
  expect(meters).toEqual([
    { id: 'model-usage:input-tokens', unit: 'tokens', maxScale: 0 },
    { id: 'model-usage:output-tokens', unit: 'tokens', maxScale: 0 },
    { id: 'model-usage:cache-read-input-tokens', unit: 'tokens', maxScale: 0 },
    {
      id: 'model-usage:cache-creation-input-tokens',
      unit: 'tokens',
      maxScale: 0,
    },
    {
      id: 'model-usage:cache-creation-5m-input-tokens',
      unit: 'tokens',
      maxScale: 0,
    },
    {
      id: 'model-usage:cache-creation-1h-input-tokens',
      unit: 'tokens',
      maxScale: 0,
    },
    { id: 'model-usage:reasoning-output-tokens', unit: 'tokens', maxScale: 0 },
    { id: 'model-usage:web-search-requests', unit: 'requests', maxScale: 0 },
    { id: 'model-usage:web-fetch-requests', unit: 'requests', maxScale: 0 },
  ]);
  expect(dimensions).toEqual({
    vendor: 'vendor',
    model: 'model',
    pricingTier: 'pricing-tier',
    tool: 'tool',
  });
});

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
