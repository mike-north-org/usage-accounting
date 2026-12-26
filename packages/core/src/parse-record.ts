/** Capture ledger records from typed or untyped adapters before storage. */
import { Decimal } from './decimal.js';
import { AccountingError } from './errors.js';
import {
  decodeRecord,
  encodeCapturedRecord,
  type LedgerRecord,
} from './records.js';
import { validateFacts } from './facts.js';
import { MeterRegistry } from './meters.js';

type Shape = {
  readonly [key: string]:
    Shape | 'value' | 'dimensions' | readonly [Shape | 'value'];
};
const evidence = { source: 'value', ref: 'value' } as const;
const quantity = { meter: 'value', value: 'value' } as const;
const unknownQuantity = { meter: 'value', reason: 'value' } as const;
const price = {
  amount: 'value',
  currency: 'value',
  basis: 'value',
  rateCard: { id: 'value', version: 'value' },
} as const;
const draw = { pool: 'value', amount: 'value', unit: 'value' } as const;
const facts = {
  occurredAt: 'value',
  evidence: [evidence],
  measurements: [quantity],
  unknownMeasurements: [unknownQuantity],
  dimensions: 'dimensions',
  cost: { kind: 'value', reason: 'value', amounts: [price] },
  funding: { kind: 'value', reason: 'value', draws: [draw] },
  evidenceRank: 'value',
} as const;
const shape = {
  kind: 'value',
  lineId: 'value',
  revision: 'value',
  directoryVersion: 'value',
  facts,
  correctionKey: 'value',
  aliases: ['value'],
  posting: { kind: 'value', id: 'value' },
  hints: [{ kind: 'value', value: 'value', at: 'value' }],
  homeLedger: 'value',
  recordedAt: 'value',
  source: 'value',
  assignmentId: 'value',
  costObject: 'value',
} as const;
const hint = { kind: 'value', value: 'value', at: 'value' } as const;
const recordInput = {
  id: 'value',
  aliases: ['value'],
  hints: [hint],
  facts,
} as const;
const correctInput = {
  lineId: 'value',
  revision: 'value',
  correctionKey: 'value',
  facts,
} as const;
const assignInput = {
  lineId: 'value',
  assignmentId: 'value',
  costObject: 'value',
} as const;

// Read each declared field once; retain undeclared own keys for strict decoding.
function capture(
  value: unknown,
  schema: Shape | 'value' | 'dimensions' | readonly [Shape | 'value'],
): unknown {
  if (schema === 'value')
    return value instanceof Decimal ? Decimal.parse(value.toString()) : value;
  if (schema === 'dimensions') {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error();
    const entries: Array<[string, string]> = [];
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string') throw new Error();
      const item: unknown = (value as Record<string, unknown>)[key];
      if (typeof item !== 'string') throw new Error();
      entries.push([key, item]);
    }
    return Object.freeze(Object.fromEntries(entries));
  }
  if (Array.isArray(schema)) {
    if (!Array.isArray(value)) throw new Error();
    if (Reflect.ownKeys(value).length !== value.length + 1) throw new Error();
    const result: unknown[] = [];
    for (let index = 0; index < value.length; index++) {
      if (!Object.hasOwn(value, index)) throw new Error();
      const item: unknown = value[index];
      result.push(capture(item, schema[0] as Shape | 'value'));
    }
    return Object.freeze(result);
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error();
  const object = value as Record<string, unknown>;
  const fields = schema as Shape;
  for (const key of Reflect.ownKeys(value))
    if (typeof key !== 'string' || !Object.hasOwn(fields, key))
      throw new Error();
  const result: Record<string, unknown> = {};
  for (const [key, field] of Object.entries(fields)) {
    const item = object[key];
    if (item !== undefined) result[key] = capture(item, field);
  }
  return Object.freeze(result);
}

/** Capture declared write-command fields before validation or port access. */
export function parseCommand<T>(
  value: T,
  kind: 'record' | 'correct' | 'assign',
): T {
  try {
    const parsed = capture(
      value,
      kind === 'record'
        ? recordInput
        : kind === 'correct'
          ? correctInput
          : assignInput,
    ) as T;
    if (
      kind === 'correct' &&
      typeof (parsed as { revision?: unknown }).revision !== 'number'
    )
      throw new Error();
    return parsed;
  } catch {
    throw new AccountingError('InvalidActivity', { rule: 'command data' });
  }
}

/** Parse a record into validated, detached storage data without numeric coercion. */
export function captureLedgerRecord(value: unknown): LedgerRecord {
  try {
    return capture(value, shape) as LedgerRecord;
  } catch {
    throw new AccountingError('InvalidRecord');
  }
}

export function parseLedgerRecord(value: unknown): LedgerRecord {
  try {
    const input = captureLedgerRecord(value);
    if (input.kind === 'revision') {
      const meters = new MeterRegistry();
      for (const quantity of input.facts.measurements) {
        if (!(quantity.value instanceof Decimal)) throw new Error();
        if (!meters.get(quantity.meter))
          meters.register({
            id: quantity.meter,
            unit: '',
            maxScale: quantity.value.scale,
          });
      }
      for (const { meter } of input.facts.unknownMeasurements ?? [])
        if (!meters.get(meter))
          meters.register({ id: meter, unit: '', maxScale: 0 });
      validateFacts(input.facts, meters);
    }
    const record = decodeRecord(encodeCapturedRecord(input));
    freeze(record);
    return record;
  } catch {
    throw new AccountingError('InvalidRecord');
  }
}

// Parsed records own their complete object graph, which is immutable in storage.
function freeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  for (const item of Object.values(value)) freeze(item);
  Object.freeze(value);
}
