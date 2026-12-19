/** Shared model-usage measurement names; no vendor or source behavior. */
import { meterId } from '@usage-accounting/core';
/** Stable names shared by readers and rate cards. Cache-lifetime values are subsets of cache creation. */
export const names = {
  input: meterId('model-usage:input-tokens'),
  output: meterId('model-usage:output-tokens'),
  cacheRead: meterId('model-usage:cache-read-input-tokens'),
  cacheWrite: meterId('model-usage:cache-creation-input-tokens'),
  cacheWrite5m: meterId('model-usage:cache-creation-5m-input-tokens'),
  cacheWrite1h: meterId('model-usage:cache-creation-1h-input-tokens'),
  reasoning: meterId('model-usage:reasoning-output-tokens'),
  webSearch: meterId('model-usage:web-search-requests'),
  webFetch: meterId('model-usage:web-fetch-requests'),
} as const;
/** Integral token classes and paid tool requests, each separately aggregatable. */
export const meters = [
  ...[
    names.input,
    names.output,
    names.cacheRead,
    names.cacheWrite,
    names.cacheWrite5m,
    names.cacheWrite1h,
    names.reasoning,
  ].map((id) => ({
    id,
    unit: 'tokens',
    maxScale: 0,
  })),
  ...[names.webSearch, names.webFetch].map((id) => ({
    id,
    unit: 'requests',
    maxScale: 0,
  })),
];
/** Dimension keys describe provider, model and the price-applicable tier. */
export const dimensions = {
  vendor: 'vendor',
  model: 'model',
  pricingTier: 'pricing-tier',
  tool: 'tool',
} as const;
