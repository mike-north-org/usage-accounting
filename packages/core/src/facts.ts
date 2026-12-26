/** Validation of the accounting invariants shared by new lines and revisions. */
/* eslint-disable @typescript-eslint/no-unnecessary-condition -- Public inputs can be malformed despite static types. */
import { Decimal } from './decimal.js';
import { AccountingError } from './errors.js';
import { activityId, meterId, poolId, rateCardId, sourceId } from './ids.js';
import { instant } from './instant.js';
import type { MeterRegistry } from './meters.js';
import type { ActivityFacts } from './records.js';

// Exact plain-object shapes keep unrecognized fields out of durable records.
function shape(value: unknown, keys: readonly string[]): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return (
    (proto === Object.prototype || proto === null) &&
    Reflect.ownKeys(value).every((key) => {
      if (typeof key !== 'string' || !keys.includes(key)) return false;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return (
        !!descriptor && descriptor.enumerable === true && 'value' in descriptor
      );
    })
  );
}

function denseArray(value: unknown): boolean {
  if (
    !Array.isArray(value) ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    return false;
  for (let i = 0; i < value.length; i++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
      return false;
  }
  return true;
}

/** Reject facts that cannot represent a valid observed activity. */
export function validateFacts(
  facts: ActivityFacts,
  meters: MeterRegistry,
): void {
  const invalid = (rule: string): never => {
    throw new AccountingError('InvalidActivity', { rule });
  };
  if (
    !shape(facts, [
      'occurredAt',
      'evidence',
      'measurements',
      'unknownMeasurements',
      'dimensions',
      'cost',
      'funding',
      'evidenceRank',
    ]) ||
    !facts.cost ||
    !facts.funding
  )
    invalid('facts');
  instant(facts.occurredAt);
  if (!denseArray(facts.evidence) || facts.evidence.length === 0)
    invalid('evidence');
  for (const evidence of facts.evidence) {
    if (!shape(evidence, ['source', 'ref'])) invalid('evidence');
    sourceId(evidence.source);
    if (typeof evidence.ref !== 'string') invalid('evidence reference');
  }
  if (!Number.isSafeInteger(facts.evidenceRank) || facts.evidenceRank < 0)
    invalid('evidence rank');
  if (!denseArray(facts.measurements)) invalid('measurements');
  const unknown = facts.unknownMeasurements ?? [];
  // An empty list would be a second encoding of the same facts.
  if (
    Object.hasOwn(facts, 'unknownMeasurements') &&
    (!denseArray(unknown) || unknown.length === 0)
  )
    invalid('unknown measurements');
  if (
    !facts.measurements.length &&
    !unknown.length &&
    facts.cost?.kind !== 'priced'
  )
    invalid('unmeasured activity');
  const quantities = new Set<string>();
  for (const quantity of facts.measurements) {
    if (!shape(quantity, ['meter', 'value'])) invalid('measurement');
    meterId(quantity.meter);
    if (!(quantity.value instanceof Decimal) || quantities.has(quantity.meter))
      invalid('measurement');
    quantities.add(quantity.meter);
    meters.validate(quantity);
  }
  // Sharing the measured set rejects a meter that is both known and unknown.
  for (const quantity of unknown) {
    if (!shape(quantity, ['meter', 'reason'])) invalid('unknown measurement');
    meterId(quantity.meter);
    if (
      typeof quantity.reason !== 'string' ||
      !quantity.reason ||
      quantities.has(quantity.meter)
    )
      invalid('unknown measurement');
    quantities.add(quantity.meter);
    if (!meters.get(quantity.meter))
      throw new AccountingError('UnknownMeter', { meter: quantity.meter });
  }
  if (
    !shape(facts.dimensions, Object.keys(facts.dimensions ?? {})) ||
    Object.values(facts.dimensions).some((value) => typeof value !== 'string')
  )
    invalid('dimensions');
  if (
    Object.entries(facts.dimensions).some(
      ([key, value]) =>
        key.normalize('NFC') !== key || value.normalize('NFC') !== value,
    )
  )
    invalid('dimension normalization');
  if (facts.cost?.kind === 'priced') {
    if (!shape(facts.cost, ['kind', 'amounts'])) invalid('cost');
    if (!denseArray(facts.cost.amounts) || !facts.cost.amounts.length)
      invalid('priced amounts');
    const prices = new Set<string>();
    for (const price of facts.cost.amounts) {
      if (!shape(price, ['amount', 'currency', 'basis', 'rateCard']))
        invalid('priced amount');
      if (
        typeof price.currency !== 'string' ||
        !['reported', 'estimate', 'list', 'included'].includes(price.basis)
      )
        invalid('priced amount');
      if (price.currency.includes(':')) activityId(price.currency);
      const key = JSON.stringify([price.currency, price.basis]);
      if (
        !(price.amount instanceof Decimal) ||
        price.amount.coefficient < 0n ||
        (price.basis === 'included' && price.amount.coefficient !== 0n) ||
        !(
          /^[A-Z]{3}$/.test(price.currency) ||
          /^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*:[^\s\p{Cc}]+$/u.test(
            price.currency,
          )
        ) ||
        prices.has(key)
      )
        invalid('priced amount');
      if (price.rateCard !== undefined) {
        if (!shape(price.rateCard, ['id', 'version'])) invalid('rate card');
        rateCardId(price.rateCard.id);
        if (typeof price.rateCard.version !== 'string') invalid('rate card');
      }
      prices.add(key);
    }
  } else if (
    facts.cost?.kind !== 'unknown' ||
    !shape(facts.cost, ['kind', 'reason']) ||
    typeof facts.cost.reason !== 'string'
  )
    invalid('cost');
  if (facts.funding?.kind === 'drawn') {
    if (!shape(facts.funding, ['kind', 'draws'])) invalid('funding');
    if (!denseArray(facts.funding.draws)) invalid('draws');
    const draws = new Set<string>();
    for (const draw of facts.funding.draws) {
      if (!shape(draw, ['pool', 'unit', 'amount'])) invalid('draw');
      poolId(draw.pool);
      if (typeof draw.unit !== 'string') invalid('draw');
      const key = JSON.stringify([draw.pool, draw.unit]);
      if (
        !(draw.amount instanceof Decimal) ||
        draw.amount.coefficient <= 0n ||
        draws.has(key)
      )
        invalid('draw');
      draws.add(key);
    }
  } else if (
    facts.funding?.kind !== 'unknown' ||
    !shape(facts.funding, ['kind', 'reason']) ||
    typeof facts.funding.reason !== 'string'
  )
    invalid('funding');
}
