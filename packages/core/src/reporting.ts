/** Exact aggregation of effective lines against a directory snapshot. */
import { Decimal } from './decimal.js';
import type { CostObjectDirectory } from './directory.js';
import { parseCostObjectInfo } from './directory.js';
import type { CostObjectId, MeterId, PoolId } from './ids.js';
import type { Instant } from './instant.js';
import type { LineView } from './books.js';

/** Totals separated by measurement, currency and basis, and pool unit. */
export interface Totals {
  lines: number;
  quantities: Array<{ meter: MeterId; value: Decimal }>;
  /** Lines per meter whose quantity is unknown; that meter's sum is a lower bound. */
  unknownQuantities: Array<{ meter: MeterId; lines: number }>;
  money: Array<{
    currency: string;
    basis: 'reported' | 'estimate' | 'list' | 'included';
    amount: Decimal;
  }>;
  draws: Array<{ pool: PoolId; unit: string; amount: Decimal }>;
  unknownCost: number;
  unknownFunding: number;
}
/** One distinct dimension value, including the absence of a key. */
export interface BreakdownBucket {
  value: { kind: 'absent' } | { kind: 'present'; value: string };
  totals: Totals;
}
/** Independent direct and descendant partitions for a dimension. */
export interface ObjectBreakdown {
  key: string;
  direct: BreakdownBucket[];
  rolledUp: BreakdownBucket[];
}
/** Direct and rolled-up totals for objects, plus separate suspense totals. */
export interface Report {
  objects: Array<{
    id: CostObjectId;
    direct: Totals;
    rolledUp: Totals;
    breakdown?: ObjectBreakdown[];
  }>;
  suspense: Totals & {
    breakdown?: Array<{ key: string; buckets: BreakdownBucket[] }>;
    oldestOccurredAt?: Instant;
    ages: {
      underHour: number;
      underDay: number;
      underWeek: number;
      older: number;
    };
  };
}
/** Per-report indexes use undefined for absence and never escape aggregation. */
type BucketIndexes = Map<
  BreakdownBucket[],
  Map<string | undefined, BreakdownBucket>
>;
/** Partition a line without conflating a missing key with a present value. */
function addBucket(
  bucketIndexes: BucketIndexes,
  buckets: BreakdownBucket[],
  key: string,
  line: LineView,
): void {
  const present = Object.hasOwn(line.facts.dimensions, key);
  const value = line.facts.dimensions[key] ?? '';
  let index = bucketIndexes.get(buckets);
  if (!index) {
    index = new Map();
    bucketIndexes.set(buckets, index);
  }
  const bucketKey = present ? value : undefined;
  let bucket = index.get(bucketKey);
  if (!bucket) {
    bucket = {
      value: present ? { kind: 'present', value } : { kind: 'absent' },
      totals: empty(),
    };
    buckets.push(bucket);
    index.set(bucketKey, bucket);
  }
  add(bucket.totals, line);
}
/** Stable ordering makes reports independent of ledger traversal order. */
function sortBuckets(buckets: BreakdownBucket[]): void {
  for (const bucket of buckets) sortTotals(bucket.totals);
  buckets.sort((a, b) =>
    a.value.kind === 'absent'
      ? b.value.kind === 'absent'
        ? 0
        : -1
      : b.value.kind === 'absent'
        ? 1
        : a.value.value < b.value.value
          ? -1
          : a.value.value > b.value.value
            ? 1
            : 0,
  );
}
function empty(): Totals {
  return {
    lines: 0,
    quantities: [],
    unknownQuantities: [],
    money: [],
    draws: [],
    unknownCost: 0,
    unknownFunding: 0,
  };
}
function add(total: Totals, line: LineView): void {
  total.lines++;
  for (const q of line.facts.measurements) {
    const existing = total.quantities.find((item) => item.meter === q.meter);
    if (existing) existing.value = existing.value.add(q.value);
    else total.quantities.push({ meter: q.meter, value: q.value });
  }
  for (const { meter } of line.facts.unknownMeasurements ?? []) {
    const existing = total.unknownQuantities.find(
      (item) => item.meter === meter,
    );
    if (existing) existing.lines++;
    else total.unknownQuantities.push({ meter, lines: 1 });
  }
  if (line.facts.cost.kind === 'unknown') total.unknownCost++;
  else
    for (const amount of line.facts.cost.amounts) {
      const existing = total.money.find(
        (item) =>
          item.currency === amount.currency && item.basis === amount.basis,
      );
      if (existing) existing.amount = existing.amount.add(amount.amount);
      else
        total.money.push({
          currency: amount.currency,
          basis: amount.basis,
          amount: amount.amount,
        });
    }
  if (line.facts.funding.kind === 'unknown') total.unknownFunding++;
  else
    for (const draw of line.facts.funding.draws) {
      const existing = total.draws.find(
        (item) => item.pool === draw.pool && item.unit === draw.unit,
      );
      if (existing) existing.amount = existing.amount.add(draw.amount);
      else
        total.draws.push({
          pool: draw.pool,
          unit: draw.unit,
          amount: draw.amount,
        });
    }
}
function sortTotals(total: Totals): void {
  const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  total.quantities.sort((a, b) => compare(a.meter, b.meter));
  total.unknownQuantities.sort((a, b) => compare(a.meter, b.meter));
  total.money.sort(
    (a, b) => compare(a.currency, b.currency) || compare(a.basis, b.basis),
  );
  total.draws.sort(
    (a, b) => compare(a.pool, b.pool) || compare(a.unit, b.unit),
  );
}

/** Aggregate each line at its destination and once in each ancestor. */
export async function aggregate(
  lines: readonly LineView[],
  directory: CostObjectDirectory,
  version: number,
  asOf: Instant,
  breakdown: readonly string[] = [],
): Promise<Report> {
  const bucketIndexes: BucketIndexes = new Map();
  const objects = new Map<CostObjectId, Report['objects'][number]>();
  const suspense: Report['suspense'] = {
    ...empty(),
    ages: { underHour: 0, underDay: 0, underWeek: 0, older: 0 },
  };
  if (breakdown.length)
    suspense.breakdown = breakdown.map((key) => ({ key, buckets: [] }));
  for (const line of lines) {
    if (line.destination.kind === 'suspense') {
      add(suspense, line);
      for (const part of suspense.breakdown ?? [])
        addBucket(bucketIndexes, part.buckets, part.key, line);
      if (
        !suspense.oldestOccurredAt ||
        line.facts.occurredAt < suspense.oldestOccurredAt
      )
        suspense.oldestOccurredAt = line.facts.occurredAt;
      const age = Date.parse(asOf) - Date.parse(line.facts.occurredAt);
      if (age < 3600000) suspense.ages.underHour++;
      else if (age < 86400000) suspense.ages.underDay++;
      else if (age < 604800000) suspense.ages.underWeek++;
      else suspense.ages.older++;
      continue;
    }
    let cursor: CostObjectId | undefined = line.destination.id;
    let direct = true;
    const visited = new Set<CostObjectId>();
    while (cursor !== undefined) {
      if (visited.has(cursor)) throw new Error('Directory cycle');
      visited.add(cursor);
      const rawInfo = await directory.get(cursor, version);
      const info =
        rawInfo === undefined ? undefined : parseCostObjectInfo(rawInfo);
      if (!info) break;
      let object = objects.get(cursor);
      if (!object) {
        object = { id: cursor, direct: empty(), rolledUp: empty() };
        if (breakdown.length)
          object.breakdown = breakdown.map((key) => ({
            key,
            direct: [],
            rolledUp: [],
          }));
        objects.set(cursor, object);
      }
      if (direct) add(object.direct, line);
      add(object.rolledUp, line);
      for (const part of object.breakdown ?? []) {
        if (direct) addBucket(bucketIndexes, part.direct, part.key, line);
        addBucket(bucketIndexes, part.rolledUp, part.key, line);
      }
      direct = false;
      cursor = await directory.parentAt(cursor, version);
    }
  }
  sortTotals(suspense);
  for (const part of suspense.breakdown ?? []) sortBuckets(part.buckets);
  for (const object of objects.values()) {
    sortTotals(object.direct);
    sortTotals(object.rolledUp);
    for (const part of object.breakdown ?? []) {
      sortBuckets(part.direct);
      sortBuckets(part.rolledUp);
    }
  }
  return {
    objects: [...objects.values()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ),
    suspense,
  };
}
