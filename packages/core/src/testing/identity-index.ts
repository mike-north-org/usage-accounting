/** In-memory atomic identity claims for tests. */
/* eslint-disable @typescript-eslint/require-await -- Claims complete before yielding so key sets are atomic. */
import { namespaceOf, type ActivityId, type LedgerId } from '../ids.js';
import { Decimal } from '../decimal.js';
import { AccountingError } from '../errors.js';
import { decodeRecord, encodeRecord } from '../records.js';
import { validateFacts } from '../facts.js';
import { MeterRegistry } from '../meters.js';
import type {
  ClaimResult,
  IdentityIndexPort,
  IndexEntry,
} from '../identity-index.js';

function copy<T>(value: T): T {
  if (value instanceof Decimal) return Decimal.parse(value.toString()) as T;
  if (Array.isArray(value)) return value.map(copy) as T;
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, copy(item)]),
    ) as T;
  return value;
}

/** A process-local index whose mutations complete before yielding to other callers. */
export class MemoryIdentityIndex implements IdentityIndexPort {
  private readonly mappings = new Map<ActivityId, IndexEntry>();

  /** Claim all keys together, or leave them untouched when they disagree. */
  async claim(
    keys: readonly ActivityId[],
    proposal: IndexEntry,
    scope: readonly string[],
  ): Promise<ClaimResult> {
    const existing = new Map<ActivityId, IndexEntry>();
    for (const key of keys) {
      const mapping = this.mappings.get(key);
      if (mapping) existing.set(mapping.lineId, mapping);
    }
    if (existing.size > 1)
      return { kind: 'ambiguous', lineIds: [...existing.keys()].sort() };
    if (existing.size === 0) {
      let intent: IndexEntry['intent'];
      try {
        proposal = copy(proposal);
        const decoded = decodeRecord(encodeRecord(proposal.intent));
        if (
          decoded.kind !== 'revision' ||
          decoded.revision !== 0 ||
          decoded.correctionKey !== undefined
        )
          throw new AccountingError('InvalidRecord');
        const meters = new MeterRegistry();
        for (const quantity of decoded.facts.measurements) {
          if (!meters.get(quantity.meter))
            meters.register({
              id: quantity.meter,
              unit: '',
              maxScale: quantity.value.scale,
            });
        }
        validateFacts(proposal.intent.facts, meters);
        intent = decoded;
      } catch {
        throw new AccountingError('InvalidRecord');
      }
      // A new line's visible original aliases must be exactly its claimed keys.
      const intendedKeys = new Set([intent.lineId, ...intent.aliases]);
      const claimedKeys = new Set(keys);
      if (
        intent.lineId !== proposal.lineId ||
        intent.homeLedger !== proposal.home ||
        intendedKeys.size !== claimedKeys.size ||
        [...intendedKeys].some((key) => !claimedKeys.has(key))
      )
        throw new AccountingError('InvalidRecord');
    }
    const mapping = existing.values().next().value ?? copy(proposal);
    const namespace = namespaceOf(mapping.lineId);
    if (
      !scope.some(
        (prefix) => namespace === prefix || namespace.startsWith(`${prefix}.`),
      )
    )
      return { kind: 'outside', lineId: mapping.lineId };
    for (const key of keys) this.mappings.set(key, mapping);
    return {
      kind: existing.size ? 'existing' : 'claimed',
      line: copy(mapping),
    };
  }

  /** Look up the canonical mapping for an identifier. */
  async lookup(key: ActivityId): Promise<IndexEntry | undefined> {
    const mapping = this.mappings.get(key);
    return mapping && copy(mapping);
  }

  /** Enumerate a snapshot of the keys and their canonical lines. */
  async *claims(): AsyncIterable<{
    key: ActivityId;
    lineId: ActivityId;
    home: LedgerId;
  }> {
    const entries = [...this.mappings].map(([key, mapping]) => ({
      key,
      lineId: mapping.lineId,
      home: mapping.home,
    }));
    yield* entries;
  }
}
