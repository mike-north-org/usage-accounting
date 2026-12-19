/** Append-only ledger storage contract. */
import type { LedgerId } from './ids.js';
import type { LedgerRecord } from './records.js';
/** Atomic append and ordered, position-bounded reads of ledger records. */
export interface LedgerPort {
  /** Composer-selected identity of this ledger. */
  readonly id: LedgerId;
  /** Atomically append a previously unseen key, or return the existing record. */
  appendIfAbsent(
    record: LedgerRecord,
  ): Promise<{ appended: boolean; position: number; record: LedgerRecord }>;
  /** Highest occupied position, or minus one when empty. */
  head(): Promise<number>;
  /** Read the inclusive position range in append order. */
  read(
    from: number,
    to: number,
  ): AsyncIterable<{ position: number; record: LedgerRecord }>;
  /** Read all records for one canonical line in append order. */
  readLine(
    lineId: import('./ids.js').ActivityId,
  ): Promise<readonly { position: number; record: LedgerRecord }[]>;
}
