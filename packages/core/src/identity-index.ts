/** Atomic identity ownership and fixed home ledgers for accounting storage. */
import type { ActivityId, LedgerId } from './ids.js';
import type { LedgerRecord } from './records.js';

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
