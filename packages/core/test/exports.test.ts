/** Packaged entry points and source capabilities. @see ../../../docs/spec/core.md */
import { execFileSync } from 'node:child_process';
import { expect, expectTypeOf, it } from 'vitest';
import type { Books, SourceContext } from '../src/index.js';

// core.md 1, 9, and 12: built package entry points expose only supported capabilities.
it('resolves the built package surface without draft capabilities', async () => {
  execFileSync('pnpm', ['--filter', '@usage-accounting/core', 'build'], {
    stdio: 'pipe',
  });
  const rootName = '@usage-accounting/core';
  const testingName = '@usage-accounting/core/testing';
  const pricingName = '@usage-accounting/core/pricing';
  const fundingName = '@usage-accounting/core/funding';
  const root: unknown = await import(rootName);
  const testing: unknown = await import(testingName);
  const pricing: unknown = await import(pricingName);
  const funding: unknown = await import(fundingName);
  expect(Object.keys(root as object).sort()).toEqual(
    [
      'AccountingError',
      'Decimal',
      'MeterRegistry',
      'activityId',
      'costObjectId',
      'createBooks',
      'decodeRecord',
      'divideToScale',
      'encodeRecord',
      'instant',
      'ledgerId',
      'meterId',
      'namespaceOf',
      'poolId',
      'rateCardId',
      'sourceId',
    ].sort(),
  );
  expect(Object.keys(testing as object).sort()).toEqual(
    [
      'FakeClock',
      'MemoryCostObjectDirectory',
      'MemoryIdentityIndex',
      'MemoryLedger',
    ].sort(),
  );
  expect(Object.keys(pricing as object)).toEqual([]);
  expect(Object.keys(funding as object)).toEqual([]);
});

// core.md 12: source handles cannot assign and reports require an asOf argument.
it('keeps the public handle capabilities separate', () => {
  expectTypeOf<'assign'>().not.toExtend<keyof SourceContext>();
  expectTypeOf<'record'>().toExtend<keyof SourceContext>();
  expectTypeOf<Parameters<Books['report']>['length']>().toEqualTypeOf<2>();
});
