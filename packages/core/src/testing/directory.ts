/** Versioned in-memory cost objects and time-bounded hint mappings for tests. */
/* eslint-disable @typescript-eslint/require-await -- Operations finish synchronously before their promises yield, preserving atomic mutations. */
import type { CostObjectDirectory, CostObjectInfo } from '../directory.js';
import { sourceId, type CostObjectId, type SourceId } from '../ids.js';
import { instant, type Instant } from '../instant.js';
import type { AttributionHint } from '../records.js';

type Entry = {
  info: CostObjectInfo;
  retiredAt?: number;
  parents: Array<{ version: number; parent: CostObjectId | undefined }>;
};
type Mapping = {
  version: number;
  kind: string;
  value: string;
  id: CostObjectId;
  from: Instant;
  to: Instant;
};

/** A process-local directory preserving every version of its hierarchy. */
export class MemoryCostObjectDirectory implements CostObjectDirectory {
  private currentVersion = 0;
  private readonly objects = new Map<CostObjectId, Entry>();
  private readonly mappings: Mapping[] = [];

  /** Create a cost object that remains visible after retirement. */
  async create(id: CostObjectId, label?: string): Promise<void> {
    if (this.objects.has(id)) throw new Error('Cost object already exists');
    this.currentVersion++;
    const info: CostObjectInfo =
      label === undefined
        ? { id, createdAtVersion: this.currentVersion, retired: false }
        : { id, createdAtVersion: this.currentVersion, retired: false, label };
    this.objects.set(id, { info, parents: [] });
  }

  /** Retire an object without removing its history. */
  async retire(id: CostObjectId): Promise<void> {
    const entry = this.objects.get(id);
    if (!entry || entry.retiredAt !== undefined)
      throw new Error('Unknown or retired cost object');
    entry.retiredAt = ++this.currentVersion;
  }

  /** Set one parent while preserving all earlier versions and preventing cycles. */
  async setParent(
    id: CostObjectId,
    parent: CostObjectId | undefined,
  ): Promise<void> {
    const entry = this.objects.get(id);
    if (!entry || (parent !== undefined && !this.objects.has(parent)))
      throw new Error('Unknown cost object');
    let cursor = parent;
    while (cursor !== undefined) {
      if (cursor === id) throw new Error('Cost object cycle');
      cursor = this.parent(cursor, this.currentVersion);
    }
    entry.parents.push({ version: ++this.currentVersion, parent });
  }

  /** Map a hint to an object over a half-open event-time interval. */
  async mapHint(
    kind: string,
    value: string,
    id: CostObjectId,
    from: Instant,
    to: Instant,
  ): Promise<void> {
    from = instant(from);
    to = instant(to);
    if (
      !this.objects.has(id) ||
      from >= to ||
      this.mappings.some(
        (m) =>
          m.kind === kind && m.value === value && from < m.to && m.from < to,
      )
    )
      throw new Error('Invalid hint mapping');
    this.mappings.push({
      kind,
      value,
      id,
      from,
      to,
      version: ++this.currentVersion,
    });
  }

  /** Return the current directory version. */
  async version(): Promise<number> {
    return this.currentVersion;
  }
  /** Read the object and retirement state at a version. */
  async get(
    id: CostObjectId,
    atVersion: number,
  ): Promise<CostObjectInfo | undefined> {
    const entry = this.objects.get(id);
    if (!entry || entry.info.createdAtVersion > atVersion) return undefined;
    return {
      ...entry.info,
      retired: entry.retiredAt !== undefined && entry.retiredAt <= atVersion,
    };
  }
  private parent(id: CostObjectId, version: number): CostObjectId | undefined {
    return this.objects
      .get(id)
      ?.parents.findLast((item) => item.version <= version)?.parent;
  }
  /** Read the parent at a directory version. */
  async parentAt(
    id: CostObjectId,
    atVersion: number,
  ): Promise<CostObjectId | undefined> {
    return this.parent(id, atVersion);
  }
  /** Resolve the first matching hint at the activity's event time. */
  async resolve(
    hints: readonly AttributionHint[],
    occurredAt: Instant,
    atVersion: number,
    source: SourceId,
  ): Promise<CostObjectId | undefined> {
    occurredAt = instant(occurredAt);
    sourceId(source);
    for (const hint of hints) {
      const match = this.mappings.find(
        (m) =>
          m.version <= atVersion &&
          m.kind === hint.kind &&
          m.value === hint.value &&
          m.from <= occurredAt &&
          occurredAt < m.to,
      );
      if (match) return match.id;
    }
    return undefined;
  }
}
