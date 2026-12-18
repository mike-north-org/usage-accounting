/** Attribution mappings for reporting tests. @see ../../../docs/spec/core.md */
import { costObjectId, type CostObjectId, type SourceId } from '../src/ids.js';
import type { Instant } from '../src/instant.js';
import type { AttributionHint } from '../src/records.js';
import { MemoryCostObjectDirectory } from '../src/testing/directory.js';

/** Resolve the test's explicit attribution hint while preserving normal directory behavior. */
export class FixtureDirectory extends MemoryCostObjectDirectory {
  override async resolve(
    hints: readonly AttributionHint[],
    occurredAt: Instant,
    version: number,
    source: SourceId,
  ): Promise<CostObjectId | undefined> {
    const hint = hints.find((item) => item.kind === 'source-a:cost-object');
    return hint
      ? costObjectId(hint.value)
      : super.resolve(hints, occurredAt, version, source);
  }
}
