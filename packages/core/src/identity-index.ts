/** Atomic identity ownership and fixed home ledgers for accounting storage. */
import { activityId, ledgerId, type ActivityId, type LedgerId } from './ids.js';
import type { LedgerRecord } from './records.js';
import { parseLedgerRecord } from './parse-record.js';
import { AccountingError } from './errors.js';

/** A complete initial revision retained as the claim's immutable intent. */
export type InitialRevision = Extract<
  LedgerRecord,
  { kind: 'revision'; revision: 0 }
>;

/** The canonical line and its ledger as claimed by the first writer. */
export interface IndexEntry {
  readonly lineId: ActivityId;
  readonly home: LedgerId;
  readonly intent: InitialRevision;
}

/** Validate the index's canonical identity, home, and initial intent together. */
export function parseIndexEntry(value: IndexEntry): IndexEntry {
  try {
    const lineId = activityId(value.lineId);
    const home = ledgerId(value.home);
    const intent = parseLedgerRecord(value.intent);
    if (
      intent.kind !== 'revision' ||
      intent.revision !== 0 ||
      intent.correctionKey !== undefined ||
      intent.lineId !== lineId ||
      intent.homeLedger !== home
    )
      throw new Error();
    return Object.freeze({ lineId, home, intent });
  } catch {
    throw new AccountingError('InvalidRecord');
  }
}

/** Result of atomically claiming a set of activity identifiers. */
export type ClaimResult =
  | { readonly kind: 'claimed' | 'existing'; readonly line: IndexEntry }
  | { readonly kind: 'outside'; readonly lineId: ActivityId }
  | { readonly kind: 'ambiguous'; readonly lineIds: readonly ActivityId[] };

/** Atomic identity claims and the home chosen by the first successful claim. */
export interface IdentityIndexPort {
  /** Claim all keys atomically, leaving the index unchanged when keys name different lines. */
  claim(
    keys: readonly ActivityId[],
    proposal: IndexEntry,
    scope: readonly string[],
  ): Promise<ClaimResult>;
  /** Find the current canonical line and its fixed home for one key. */
  lookup(key: ActivityId): Promise<IndexEntry | undefined>;
  /** Enumerate claimed keys, including those whose revision zero is not yet stored. */
  claims(): AsyncIterable<{
    key: ActivityId;
    lineId: ActivityId;
    home: LedgerId;
  }>;
}
