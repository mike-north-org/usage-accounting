/** Ledger JSON serialization. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import { Decimal } from '../src/decimal.js';
import { activityId, ledgerId, meterId, poolId, sourceId } from '../src/ids.js';
import { instant } from '../src/instant.js';
import {
  correctionRevision,
  decodeRecord,
  encodeRecord,
  type LedgerRecord,
} from '../src/records.js';

// core.md 10.1: the encoder serializes one captured amount and the decoder owns its result.
it('rejects an invalid cost variant before encoding', () => {
  const record = {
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
        kind: 'invalid',
        amounts: [
          { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
        ],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  } as unknown as LedgerRecord;
  expect(() => encodeRecord(record)).toThrow(
    expect.objectContaining({ code: 'InvalidRecord' }),
  );
});

it('captures a changing price getter and detaches decoded evidence', () => {
  let reads = 0;
  const amount = {
    get amount() {
      return ++reads === 1 ? Decimal.parse('1') : 42;
    },
    currency: 'ABC',
    basis: 'reported',
  };
  const record = {
    kind: 'revision',
    lineId: activityId('source-a:one'),
    revision: correctionRevision(1),
    correctionKey: 'fix',
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: { label: 'before' },
      cost: { kind: 'priced', amounts: [amount] },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  } as unknown as LedgerRecord;
  const encoded = encodeRecord(record);
  expect(reads).toBe(1);
  expect(JSON.stringify(encoded)).toContain('"amount":"1"');
  const wire = structuredClone(encoded);
  const decoded = decodeRecord(wire);
  if (wire.kind !== 'revision' || decoded.kind !== 'revision')
    throw new Error('Expected revision');
  (wire.facts.evidence[0] as { ref: string }).ref = 'changed';
  (wire.facts.dimensions as Record<string, string>).label = 'changed';
  expect(decoded.facts.evidence[0]?.ref).toBe('one');
  expect(decoded.facts.dimensions.label).toBe('before');
});

// core.md 10.1: records round trip through JSON with canonical decimal and instant strings.
it('round trips nested exact values through JSON', () => {
  const record: LedgerRecord = {
    kind: 'revision',
    lineId: activityId('source-a:one'),
    revision: correctionRevision(1),
    correctionKey: 'fix-1',
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [
        { meter: meterId('source-a:usage'), value: Decimal.parse('1.50') },
      ],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [
          { amount: Decimal.parse('2.30'), currency: 'ABC', basis: 'estimate' },
        ],
      },
      funding: {
        kind: 'drawn',
        draws: [
          {
            pool: poolId('project:pool'),
            amount: Decimal.parse('0.50'),
            unit: 'units',
          },
        ],
      },
      evidenceRank: 1,
    },
  };
  const encoded = encodeRecord(record);
  expect(JSON.stringify(encoded)).toContain('"1.5"');
  const decoded = decodeRecord(JSON.parse(JSON.stringify(encoded)));
  expect(decoded).toEqual(record);
});

// core.md 10.1: decoded records capture accessor-backed fields as plain data.
it('captures accessor-backed record fields', () => {
  const assignment = {
    kind: 'assignment',
    lineId: 'source-a:one',
    assignmentId: 'assign',
    costObject: 'project:one',
    directoryVersion: 0,
  };
  Object.defineProperty(assignment, 'lineId', {
    enumerable: true,
    get: () => 'source-a:one',
  });
  expect(decodeRecord(assignment)).toEqual({ ...assignment });
});

// core.md 10.1: nested arrays cannot hide extra fields in encoded records.
it('rejects extra properties on nested arrays', () => {
  const evidence = [{ source: 'source-a:log', ref: 'one' }];
  Object.assign(evidence, { extra: true });
  const correction = {
    kind: 'revision',
    lineId: 'source-a:one',
    revision: 1,
    correctionKey: 'fix',
    facts: {
      occurredAt: '2024-01-01T00:00:00.000Z',
      evidence,
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [{ amount: '1', currency: 'ABC', basis: 'reported' }],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  };
  expect(() => decodeRecord(correction)).toThrow(
    expect.objectContaining({ code: 'InvalidRecord' }),
  );
});

// core.md 10.1: malformed JSON records are rejected with InvalidRecord.
it.each([
  null,
  {},
  { kind: 'revision', lineId: 'bad', revision: 0 },
  { kind: 'unknown' },
])('rejects malformed record %s', (input) => {
  expect(() => decodeRecord(input)).toThrow(
    expect.objectContaining({ code: 'InvalidRecord' }),
  );
});

// core.md 10.1: nested shapes and the revision-zero fields must be valid records.
it('rejects malformed nested facts and incomplete revision zero', () => {
  const base = {
    kind: 'revision',
    lineId: 'source-a:one',
    revision: 1,
    correctionKey: 'fix',
    facts: {
      occurredAt: '2024-01-01T00:00:00.000Z',
      evidence: [{ source: 'source-a:log', ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [{ amount: '1', currency: 'ABC', basis: 'reported' }],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 1,
    },
  };
  expect(() => decodeRecord(base)).not.toThrow();
  for (const input of [
    { ...base, directoryVersion: 0 },
    { ...base, posting: { kind: 'suspense' } },
    { ...base, extra: 'unexpected' },
    { ...base, revision: 0, correctionKey: undefined },
    { ...base, facts: { ...base.facts, occurredAt: 'bad' } },
    { ...base, facts: { ...base.facts, evidence: [] } },
    {
      ...base,
      facts: {
        ...base.facts,
        evidence: [{ source: 'source-a:log', ref: 'one', extra: true }],
      },
    },
    {
      ...base,
      facts: { ...base.facts, cost: { ...base.facts.cost, extra: true } },
    },
    {
      ...base,
      facts: { ...base.facts, funding: { ...base.facts.funding, extra: true } },
    },
    { ...base, facts: { ...base.facts, funding: { kind: 'bad' } } },
    {
      ...base,
      facts: { ...base.facts, cost: { kind: 'priced', amounts: [] } },
    },
  ])
    expect(() => decodeRecord(input)).toThrow(
      expect.objectContaining({ code: 'InvalidRecord' }),
    );
});

// core.md 2 and 10.1: JSON identifiers must be strings and malformed records use InvalidRecord.
it('rejects non-string assignment identifiers at the codec boundary', () => {
  const assignment = {
    kind: 'assignment',
    lineId: 'source-a:one',
    assignmentId: 'assign',
    costObject: 'project:one',
    directoryVersion: 0,
  };
  expect(() => decodeRecord(assignment)).not.toThrow();
  for (const input of [
    { ...assignment, lineId: ['source-a:one'] },
    { ...assignment, costObject: ['project:one'] },
  ])
    expect(() => decodeRecord(input)).toThrow(
      expect.objectContaining({ code: 'InvalidRecord' }),
    );
});

// core.md 10.1: assignment records reject fields belonging to other record kinds.
it('rejects extra assignment fields', () => {
  const assignment = {
    kind: 'assignment',
    lineId: 'source-a:one',
    assignmentId: 'assign',
    costObject: 'project:one',
    directoryVersion: 0,
  };
  expect(() => decodeRecord(assignment)).not.toThrow();
  expect(() => decodeRecord({ ...assignment, revision: 1 })).toThrow(
    expect.objectContaining({ code: 'InvalidRecord' }),
  );
});

// core.md 10.1: a revision-zero record retains posting and identity across JSON.
it('round trips the original posting and metadata', () => {
  const record: LedgerRecord = {
    kind: 'revision',
    lineId: activityId('source-a:one'),
    revision: 0,
    directoryVersion: 1,
    aliases: [activityId('source-a:alias')],
    posting: { kind: 'suspense' },
    hints: [],
    homeLedger: ledgerId('ledger-a'),
    recordedAt: instant('2024-01-01T00:00:00Z'),
    source: sourceId('source-a:log'),
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'entry' }],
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
  expect(
    decodeRecord(JSON.parse(JSON.stringify(encodeRecord(record)))),
  ).toEqual(record);
  const encoded = encodeRecord(record);
  if (encoded.kind !== 'revision') throw new Error('Expected a revision');
  const { source: omitted, ...withoutSource } = encoded;
  expect(omitted).toBe(sourceId('source-a:log'));
  expect(() => decodeRecord(withoutSource)).toThrow(
    expect.objectContaining({ code: 'InvalidRecord' }),
  );
  expect(() => decodeRecord({ ...encoded, source: 'source-b:log' })).toThrow(
    expect.objectContaining({ code: 'InvalidRecord' }),
  );
});
