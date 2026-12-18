/** Composer-owned cost-object hierarchy and attribution lookup contract. */
import type { CostObjectId, SourceId } from './ids.js';
import type { Instant } from './instant.js';
import type { AttributionHint } from './records.js';

/** A cost object's identity and lifecycle at a directory version. */
export interface CostObjectInfo {
  readonly id: CostObjectId;
  readonly createdAtVersion: number;
  readonly retired: boolean;
  readonly label?: string;
}
/** Read-only, versioned view of the composer's cost objects. */
export interface CostObjectDirectory {
  /** Current version, advanced whenever directory contents change. */
  version(): Promise<number>;
  /** Read an object's existence and retirement at the requested version. */
  get(id: CostObjectId, atVersion: number): Promise<CostObjectInfo | undefined>;
  /** Find the object's sole parent at the requested version. */
  parentAt(
    id: CostObjectId,
    atVersion: number,
  ): Promise<CostObjectId | undefined>;
  /** Resolve attribution using event-time membership known at the requested version. */
  resolve(
    hints: readonly AttributionHint[],
    occurredAt: Instant,
    atVersion: number,
    source: SourceId,
  ): Promise<CostObjectId | undefined>;
}
