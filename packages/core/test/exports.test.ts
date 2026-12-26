/** Packaged entry points and source capabilities. @see ../../../docs/spec/core.md */
import { expect, expectTypeOf, it } from 'vitest';
import type { Books, SourceContext } from '../src/index.js';
import {
  activityId,
  correctionRevision,
  instant,
  sourceId,
  Decimal,
  type LedgerRecord,
} from '@usage-accounting/core';

// core.md 6.1 and 10.1: packaged clients can construct validated corrections.
it('constructs a positive revision using the package entry point', () => {
  const record: LedgerRecord = {
    kind: 'revision',
    lineId: activityId('source-a:one'),
    revision: correctionRevision(1),
    correctionKey: 'fix',
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [
          { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
        ],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  };
  expectTypeOf(record).toExtend<LedgerRecord>();
  expect(record.revision).toBe(1);
  expect(() => correctionRevision(0)).toThrow(
    expect.objectContaining({ code: 'InvalidRecord' }),
  );
});

// core.md 1, 9, and 12: built package entry points expose only supported capabilities.
it('resolves the built package surface without draft capabilities', async () => {
  // Built before the tests run (`pnpm check`). Building here would rewrite the
  // files that other test processes are importing at the same moment.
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
      'correctionRevision',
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
  expect(Object.keys(pricing as object).sort()).toEqual(
    [
      'capturePricing',
      'derive',
      'formatAmount',
      'price',
      'selectCard',
      'validateRateCard',
      'validateRateCards',
    ].sort(),
  );
  expect(Object.keys(funding as object)).toEqual([]);
});

// core.md 12: source handles cannot assign and reports require an asOf argument.
it('keeps the public handle capabilities separate', () => {
  expectTypeOf<'assign'>().not.toExtend<keyof SourceContext>();
  expectTypeOf<'record'>().toExtend<keyof SourceContext>();
  expectTypeOf<Parameters<Books['report']>['length']>().toEqualTypeOf<2>();
});
