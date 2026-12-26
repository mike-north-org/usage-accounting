/** Immutable accounting facts and append-only ledger record forms. */
/* eslint-disable @typescript-eslint/no-unnecessary-condition -- Decoding validates untrusted JSON despite its temporary structural cast. */
import { Decimal } from './decimal.js';
import { AccountingError } from './errors.js';
import { activityId, costObjectId, ledgerId, sourceId } from './ids.js';
import { instant } from './instant.js';
import { MeterRegistry } from './meters.js';
import { validateFacts } from './facts.js';
import { parseLedgerRecord } from './parse-record.js';
import type {
  ActivityId,
  CostObjectId,
  LedgerId,
  PoolId,
  RateCardId,
  SourceId,
} from './ids.js';
import type { Instant } from './instant.js';
import type { Quantity, UnknownQuantity } from './meters.js';

/** A reference to evidence retained outside the accounting books. */
export interface EvidenceRef {
  readonly source: SourceId;
  readonly ref: string;
}
/** A priced amount distinguished by currency and valuation basis. */
export interface PricedAmount {
  readonly amount: Decimal;
  readonly currency: string;
  readonly basis: 'reported' | 'estimate' | 'list' | 'included';
  readonly rateCard?: { readonly id: RateCardId; readonly version: string };
}
/** A draw in a pool's own unit. */
export interface Draw {
  readonly pool: PoolId;
  readonly amount: Decimal;
  readonly unit: string;
}
/** Known prices or an explicit unknown. */
export type Cost =
  | { readonly kind: 'priced'; readonly amounts: readonly PricedAmount[] }
  | { readonly kind: 'unknown'; readonly reason: string };
/** Known funding draws or an explicit unknown. */
export type Funding =
  | { readonly kind: 'drawn'; readonly draws: readonly Draw[] }
  | { readonly kind: 'unknown'; readonly reason: string };
/** A complete revision of the observed facts of an activity. */
export interface ActivityFacts {
  readonly occurredAt: Instant;
  readonly evidence: readonly EvidenceRef[];
  readonly measurements: readonly Quantity[];
  /** Meters that apply but could not be observed. Absent when there are none. */
  readonly unknownMeasurements?: readonly UnknownQuantity[];
  readonly dimensions: Readonly<Record<string, string>>;
  readonly cost: Cost;
  readonly funding: Funding;
  readonly evidenceRank: number;
}
/** Source-supplied attribution evidence with event time. */
export interface AttributionHint {
  readonly kind: string;
  readonly value: string;
  readonly at: Instant;
}
/** Original destination selected when a line was recorded. */
export type Posting =
  | { readonly kind: 'cost-object'; readonly id: CostObjectId }
  | { readonly kind: 'suspense' };
/** A revision or a destination change; later slices can add record kinds. */
/** A positive safe integer revision validated at a record boundary. */
export type CorrectionRevision = number & {
  readonly __correctionRevision: unique symbol;
};

/** Validate a correction revision before constructing a ledger record. */
export function correctionRevision(value: number): CorrectionRevision {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new AccountingError('InvalidRecord');
  return value as CorrectionRevision;
}

export type LedgerRecord =
  | {
      readonly kind: 'revision';
      readonly lineId: ActivityId;
      readonly revision: 0;
      readonly directoryVersion: number;
      readonly facts: ActivityFacts;
      readonly correctionKey?: never;
      readonly aliases: readonly ActivityId[];
      readonly posting: Posting;
      readonly hints: readonly AttributionHint[];
      readonly homeLedger: LedgerId;
      readonly recordedAt: Instant;
      readonly source: SourceId;
    }
  | {
      readonly kind: 'revision';
      readonly lineId: ActivityId;
      readonly revision: CorrectionRevision;
      readonly facts: ActivityFacts;
      readonly correctionKey: string;
      readonly directoryVersion?: never;
      readonly aliases?: never;
      readonly posting?: never;
      readonly hints?: never;
      readonly homeLedger?: never;
      readonly recordedAt?: never;
      readonly source?: never;
    }
  | {
      readonly kind: 'assignment';
      readonly lineId: ActivityId;
      readonly assignmentId: string;
      readonly costObject: CostObjectId;
      readonly directoryVersion: number;
    };

/** JSON-safe representation of a ledger record with decimals as strings. */
export type EncodedRecord =
  | Exclude<LedgerRecord, { kind: 'revision' }>
  | (RevisionWithoutFacts<Extract<LedgerRecord, { kind: 'revision' }>> & {
      facts: Omit<ActivityFacts, 'measurements' | 'cost' | 'funding'> & {
        measurements: readonly { meter: Quantity['meter']; value: string }[];
        cost:
          | { kind: 'unknown'; reason: string }
          | {
              kind: 'priced';
              amounts: readonly (Omit<PricedAmount, 'amount'> & {
                amount: string;
              })[];
            };
        funding:
          | { kind: 'unknown'; reason: string }
          | {
              kind: 'drawn';
              draws: readonly (Omit<Draw, 'amount'> & { amount: string })[];
            };
      };
    });

type RevisionWithoutFacts<T> = T extends unknown ? Omit<T, 'facts'> : never;

function rejectExtra(value: unknown, keys: readonly string[]): void {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype &&
      Object.getPrototypeOf(value) !== null) ||
    Reflect.ownKeys(value).some((key) => {
      if (typeof key !== 'string' || !keys.includes(key)) return true;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return !descriptor || !descriptor.enumerable || !('value' in descriptor);
    })
  )
    throw new Error('Invalid shape');
}

function rejectMalformedArray(value: unknown): void {
  if (
    !Array.isArray(value) ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    throw new Error('Invalid array');
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
      throw new Error('Invalid array');
  }
}

/** Encode exact amounts as canonical strings for JSON storage. */
export function encodeRecord(record: LedgerRecord): EncodedRecord {
  return encodeCapturedRecord(parseLedgerRecord(record));
}

/** Encode a validated snapshot for the internal record parser. */
export function encodeCapturedRecord(record: LedgerRecord): EncodedRecord {
  if (record.kind !== 'revision') return { ...record };
  const facts = record.facts;
  // Never coerce a caller's numeric value into apparently exact wire data.
  if (
    facts.measurements.some((item) => !(item.value instanceof Decimal)) ||
    (facts.cost.kind === 'priced' &&
      facts.cost.amounts.some((item) => !(item.amount instanceof Decimal))) ||
    (facts.funding.kind === 'drawn' &&
      facts.funding.draws.some((item) => !(item.amount instanceof Decimal)))
  )
    throw new AccountingError('InvalidRecord');
  return {
    ...record,
    facts: {
      ...facts,
      measurements: facts.measurements.map((item) => ({
        ...item,
        value: item.value.toString(),
      })),
      cost:
        facts.cost.kind === 'unknown'
          ? facts.cost
          : {
              kind: 'priced',
              amounts: facts.cost.amounts.map((item) => ({
                ...(Object.fromEntries(
                  Object.entries(item).filter(
                    ([key, value]) => key !== 'rateCard' || value !== undefined,
                  ),
                ) as Omit<PricedAmount, 'amount'>),
                amount: item.amount.toString(),
              })),
            },
      funding:
        facts.funding.kind === 'unknown'
          ? facts.funding
          : {
              kind: 'drawn',
              draws: facts.funding.draws.map((item) => ({
                ...item,
                amount: item.amount.toString(),
              })),
            },
    },
  };
}

/** Decode a JSON-safe record into its exact decimal representation. */
export function decodeRecord(input: unknown): LedgerRecord {
  try {
    input = (
      globalThis as unknown as { structuredClone(value: unknown): unknown }
    ).structuredClone(input);
    if (!input || typeof input !== 'object') throw new Error('record');
    rejectExtra(input, [
      'kind',
      'lineId',
      'revision',
      'directoryVersion',
      'facts',
      'aliases',
      'posting',
      'hints',
      'homeLedger',
      'recordedAt',
      'source',
      'correctionKey',
      'assignmentId',
      'costObject',
    ]);
    const record = input as EncodedRecord;
    const allowed =
      record.kind === 'assignment'
        ? ['kind', 'lineId', 'assignmentId', 'costObject', 'directoryVersion']
        : record.kind === 'revision' && record.revision === 0
          ? [
              'kind',
              'lineId',
              'revision',
              'directoryVersion',
              'facts',
              'aliases',
              'posting',
              'hints',
              'homeLedger',
              'recordedAt',
              'source',
            ]
          : ['kind', 'lineId', 'revision', 'facts', 'correctionKey'];
    if (
      Array.isArray(input) ||
      (Object.getPrototypeOf(input) !== Object.prototype &&
        Object.getPrototypeOf(input) !== null) ||
      Reflect.ownKeys(input).some(
        (key) => typeof key !== 'string' || !allowed.includes(key),
      )
    )
      throw new Error('record shape');
    activityId(record.lineId);
    if (
      (record.kind === 'assignment' ||
        (record.kind === 'revision' && record.revision === 0)) &&
      (typeof record.directoryVersion !== 'number' ||
        !Number.isSafeInteger(record.directoryVersion) ||
        record.directoryVersion < 0)
    )
      throw new Error('directory version');
    if (record.kind === 'assignment') {
      if (typeof record.assignmentId !== 'string' || !record.assignmentId)
        throw new Error('assignment id');
      costObjectId(record.costObject);
      return { ...record };
    }
    if (
      record.kind !== 'revision' ||
      !Number.isSafeInteger(record.revision) ||
      record.revision < 0 ||
      !record.facts
    )
      throw new Error('revision');
    if (record.revision === 0) {
      if (
        record.correctionKey !== undefined ||
        !Array.isArray(record.aliases) ||
        !Array.isArray(record.hints) ||
        !record.posting ||
        !record.homeLedger ||
        !record.recordedAt ||
        !record.source
      )
        throw new Error('initial revision');
      rejectMalformedArray(record.aliases);
      rejectMalformedArray(record.hints);
      record.aliases.forEach(activityId);
      ledgerId(record.homeLedger);
      sourceId(record.source);
      if (instant(record.recordedAt) !== record.recordedAt)
        throw new Error('recorded time');
      if (record.posting.kind === 'cost-object')
        costObjectId(record.posting.id);
      else if (record.posting.kind !== 'suspense') throw new Error('posting');
      rejectExtra(
        record.posting,
        record.posting.kind === 'suspense' ? ['kind'] : ['kind', 'id'],
      );
      for (const hint of record.hints as readonly AttributionHint[]) {
        rejectExtra(hint, ['kind', 'value', 'at']);
        activityId(hint.kind);
        if (typeof hint.value !== 'string' || instant(hint.at) !== hint.at)
          throw new Error('hint');
      }
    } else if (
      typeof record.correctionKey !== 'string' ||
      !record.correctionKey ||
      record.directoryVersion !== undefined ||
      record.source !== undefined
    )
      throw new Error('correction key');
    const facts = record.facts;
    rejectMalformedArray(facts.evidence);
    rejectMalformedArray(facts.measurements);
    rejectExtra(facts, [
      'occurredAt',
      'evidence',
      'measurements',
      'unknownMeasurements',
      'dimensions',
      'cost',
      'funding',
      'evidenceRank',
    ]);
    for (const evidence of facts.evidence)
      rejectExtra(evidence, ['source', 'ref']);
    for (const quantity of facts.measurements)
      rejectExtra(quantity, ['meter', 'value']);
    if (facts.unknownMeasurements !== undefined) {
      rejectMalformedArray(facts.unknownMeasurements);
      for (const quantity of facts.unknownMeasurements)
        rejectExtra(quantity, ['meter', 'reason']);
    }
    rejectExtra(
      facts.cost,
      facts.cost.kind === 'priced' ? ['kind', 'amounts'] : ['kind', 'reason'],
    );
    if (facts.cost.kind === 'priced') {
      rejectMalformedArray(facts.cost.amounts);
      for (const amount of facts.cost.amounts) {
        rejectExtra(amount, ['amount', 'currency', 'basis', 'rateCard']);
        if (amount.rateCard !== undefined)
          rejectExtra(amount.rateCard, ['id', 'version']);
      }
    }
    rejectExtra(
      facts.funding,
      facts.funding.kind === 'drawn' ? ['kind', 'draws'] : ['kind', 'reason'],
    );
    if (facts.funding.kind === 'drawn') {
      rejectMalformedArray(facts.funding.draws);
      for (const draw of facts.funding.draws)
        rejectExtra(draw, ['pool', 'unit', 'amount']);
    }
    if (
      instant(facts.occurredAt) !== facts.occurredAt ||
      !['unknown', 'priced'].includes(facts.cost.kind) ||
      !['unknown', 'drawn'].includes(facts.funding.kind)
    )
      throw new Error('facts');
    const result = {
      ...record,
      facts: {
        ...facts,
        measurements: facts.measurements.map((item) => ({
          ...item,
          value: Decimal.parse(item.value),
        })),
        cost:
          facts.cost.kind === 'unknown'
            ? facts.cost
            : {
                kind: 'priced',
                amounts: facts.cost.amounts.map((item) => ({
                  ...item,
                  amount: Decimal.parse(item.amount),
                })),
              },
        funding:
          facts.funding.kind === 'unknown'
            ? facts.funding
            : {
                kind: 'drawn',
                draws: facts.funding.draws.map((item) => ({
                  ...item,
                  amount: Decimal.parse(item.amount),
                })),
              },
      },
    } as unknown as Extract<LedgerRecord, { kind: 'revision' }>;
    const meters = new MeterRegistry();
    for (const quantity of result.facts.measurements) {
      if (!meters.get(quantity.meter))
        meters.register({
          id: quantity.meter,
          unit: '',
          maxScale: quantity.value.scale,
        });
    }
    for (const { meter } of result.facts.unknownMeasurements ?? [])
      if (!meters.get(meter))
        meters.register({ id: meter, unit: '', maxScale: 0 });
    validateFacts(result.facts, meters);
    if (
      result.revision === 0 &&
      result.source !== result.facts.evidence[0]?.source
    )
      throw new Error('source stamp');
    return result;
  } catch {
    throw new AccountingError('InvalidRecord');
  }
}
