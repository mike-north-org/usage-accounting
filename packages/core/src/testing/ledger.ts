/** Process-local implementation of the append-only ledger contract. */
/* eslint-disable @typescript-eslint/require-await -- Appends complete before yielding so deduplication is atomic. */
import { Decimal } from '../decimal.js';
import type { ActivityId, LedgerId } from '../ids.js';
import type { LedgerPort } from '../ledger.js';
import { decodeRecord, encodeRecord, type LedgerRecord } from '../records.js';
import { AccountingError } from '../errors.js';

function copy<T>(value: T): T {
  if (value instanceof Decimal) return Decimal.parse(value.toString()) as T;
  if (Array.isArray(value)) return value.map(copy) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, copy(item)]),
    ) as T;
  return value;
}

/** An in-memory ledger whose appends complete atomically. */
export class MemoryLedger implements LedgerPort {
  private readonly records: LedgerRecord[] = [];
  private readonly keys = new Map<string, number>();
  constructor(readonly id: LedgerId) {}
  /** Append a record once per logical key. */
  async appendIfAbsent(
    record: LedgerRecord,
  ): Promise<{ appended: boolean; position: number; record: LedgerRecord }> {
    record = copy(record);
    // Reject invalid variants before a logical key can be reserved.
    try {
      record = decodeRecord(encodeRecord(record));
    } catch {
      throw new AccountingError('InvalidRecord');
    }
    const key =
      record.kind === 'revision'
        ? JSON.stringify([record.kind, record.lineId, record.revision])
        : JSON.stringify([record.kind, record.lineId, record.assignmentId]);
    const existing = this.keys.get(key);
    if (existing !== undefined) {
      const stored = this.records[existing];
      if (!stored) throw new Error('Ledger key has no record');
      return {
        appended: false,
        position: existing,
        record: copy(stored),
      };
    }
    const position = this.records.length;
    this.records.push(record);
    this.keys.set(key, position);
    return { appended: true, position, record: copy(record) };
  }
  /** Return the last position, or minus one for an empty ledger. */
  async head(): Promise<number> {
    return this.records.length - 1;
  }
  /** Read an inclusive position range in append order. */
  async *read(
    from: number,
    to: number,
  ): AsyncIterable<{ position: number; record: LedgerRecord }> {
    if (Number.isNaN(from) || Number.isNaN(to) || to < 0 || from > to) return;
    const start = Math.max(0, Math.ceil(from));
    const end = Math.min(this.records.length - 1, Math.floor(to));
    const records = this.records.slice(start, end + 1).map(copy);
    for (const [offset, record] of records.entries())
      yield { position: start + offset, record };
  }
  /** Read a line's records in ledger order. */
  async readLine(
    lineId: ActivityId,
  ): Promise<readonly { position: number; record: LedgerRecord }[]> {
    return this.records.flatMap((record, position) =>
      record.lineId === lineId ? [{ position, record: copy(record) }] : [],
    );
  }
}
