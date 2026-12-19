/** Composer-owned cost-object hierarchy and attribution lookup contract. */
import { costObjectId, type CostObjectId, type SourceId } from './ids.js';
import { AccountingError } from './errors.js';
import type { Instant } from './instant.js';
import type { AttributionHint } from './records.js';

/** A cost object's identity and lifecycle at a directory version. */
export interface CostObjectInfo {
  readonly id: CostObjectId;
  readonly createdAtVersion: number;
  readonly retired: boolean;
  readonly label?: string;
}

/** Capture and validate the directory's declared snapshot fields. */
export function parseCostObjectInfo(value: unknown): CostObjectInfo {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error();
    const input = value as CostObjectInfo;
    const id = costObjectId(input.id);
    const createdAtVersion = input.createdAtVersion;
    const retired = input.retired;
    const label = input.label;
    if (
      !Number.isSafeInteger(createdAtVersion) ||
      createdAtVersion < 0 ||
      typeof retired !== 'boolean' ||
      (label !== undefined && typeof label !== 'string')
    )
      throw new Error();
    return Object.freeze({
      id,
      createdAtVersion,
      retired,
      ...(label === undefined ? {} : { label }),
    });
  } catch {
    throw new AccountingError('InvalidActivity', { rule: 'directory info' });
  }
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
