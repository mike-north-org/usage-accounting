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
  money: Array<{
    currency: string;
    basis: 'reported' | 'estimate' | 'list' | 'included';
    amount: Decimal;
  }>;
  draws: Array<{ pool: PoolId; unit: string; amount: Decimal }>;
  unknownCost: number;
  unknownFunding: number;
}
/** Direct and rolled-up totals for objects, plus separate suspense totals. */
export interface Report {
  objects: Array<{ id: CostObjectId; direct: Totals; rolledUp: Totals }>;
  suspense: Totals & {
    oldestOccurredAt?: Instant;
    ages: {
      underHour: number;
      underDay: number;
      underWeek: number;
      older: number;
    };
  };
}
function empty(): Totals {
  return {
    lines: 0,
    quantities: [],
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
): Promise<Report> {
  const objects = new Map<
    CostObjectId,
    { id: CostObjectId; direct: Totals; rolledUp: Totals }
  >();
  const suspense: Report['suspense'] = {
    ...empty(),
    ages: { underHour: 0, underDay: 0, underWeek: 0, older: 0 },
  };
  for (const line of lines) {
    if (line.destination.kind === 'suspense') {
      add(suspense, line);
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
        objects.set(cursor, object);
      }
      if (direct) add(object.direct, line);
      add(object.rolledUp, line);
      direct = false;
      cursor = await directory.parentAt(cursor, version);
    }
  }
  sortTotals(suspense);
  for (const object of objects.values()) {
    sortTotals(object.direct);
    sortTotals(object.rolledUp);
  }
  return {
    objects: [...objects.values()].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    ),
    suspense,
  };
}
