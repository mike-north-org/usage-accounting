/** Generic dimensional rate cards and conversions between derived meters. */
/* eslint-disable @typescript-eslint/no-unnecessary-condition -- Public inputs are untrusted at runtime. */
import {
  AccountingError,
  Decimal,
  divideToScale,
  instant,
  meterId,
  rateCardId,
} from '../index.js';
import type {
  ActivityFacts,
  Cost,
  Instant,
  MeterId,
  MeterRegistry,
  Quantity,
  RateCardId,
  UnknownQuantity,
} from '../index.js';
import { minorUnits } from './iso4217.js';

/** Capture detached, frozen plain input data before validation or computation. */
function snapshot<T>(value: T, active = new WeakSet<object>()): T {
  if (value instanceof Decimal) return Decimal.parse(value.toString()) as T;
  if (!value || typeof value !== 'object') return value;
  if (active.has(value))
    throw new AccountingError('InvalidActivity', { rule: 'cyclic data' });
  active.add(value);
  if (Array.isArray(value)) {
    if (Reflect.ownKeys(value).length !== value.length + 1)
      throw new AccountingError('InvalidActivity', { rule: 'array shape' });
    const result: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
        throw new AccountingError('InvalidActivity', { rule: 'array shape' });
      result.push(snapshot(descriptor.value as unknown, active));
    }
    active.delete(value);
    return Object.freeze(result) as T;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null)
    throw new AccountingError('InvalidActivity', { rule: 'plain data' });
  const fields: [string, unknown][] = [];
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      typeof key !== 'string' ||
      !descriptor ||
      !descriptor.enumerable ||
      !('value' in descriptor) ||
      descriptor.value === undefined
    )
      throw new AccountingError('InvalidActivity', { rule: 'object shape' });
    fields.push([key, snapshot(descriptor.value as unknown, active)]);
  }
  active.delete(value);
  return Object.freeze(Object.fromEntries(fields)) as T;
}

/** Reject unsupported rounding policies instead of silently truncating. */
function roundingMode(mode: RoundingMode): RoundingMode {
  if (!['half-even', 'half-up', 'ceil', 'floor', 'down'].includes(mode))
    throw new RangeError('Invalid rounding mode');
  return mode;
}

/** Reject missing, extra, or malformed fields in captured data. */
function shape(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): void {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    required.some((k) => !Object.hasOwn(value, k)) ||
    Object.keys(value).some(
      (k) => !required.includes(k) && !optional.includes(k),
    )
  )
    throw new AccountingError('InvalidActivity', { rule: 'object shape' });
}

/** Validate dimension keys and values without changing their meaning. */
function checkDimensions(value: Readonly<Record<string, string>>): void {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new AccountingError('InvalidActivity', { rule: 'dimensions' });
  for (const [key, item] of Object.entries(value))
    if (
      typeof item !== 'string' ||
      key.normalize('NFC') !== key ||
      item.normalize('NFC') !== item
    )
      throw new AccountingError('InvalidActivity', { rule: 'dimensions' });
}

/** Check unique nonnegative measured quantities. */
function checkMeasurements(quantities: readonly Quantity[]): void {
  if (!Array.isArray(quantities))
    throw new AccountingError('InvalidActivity', { rule: 'measurements' });
  const seen = new Set<MeterId>();
  for (const quantity of quantities as readonly Quantity[]) {
    shape(quantity, ['meter', 'value']);
    meterId(quantity.meter);
    if (!(quantity.value instanceof Decimal))
      throw new AccountingError('InvalidActivity', { rule: 'measurement' });
    if (quantity.value.coefficient < 0n)
      throw new AccountingError('NegativeQuantity', { meter: quantity.meter });
    if (seen.has(quantity.meter))
      throw new AccountingError('InvalidActivity', {
        rule: 'duplicate measurement',
      });
    seen.add(quantity.meter);
  }
}

/** A dimensional price for a meter. */
export interface RateEntry {
  readonly meter: MeterId;
  readonly match: Readonly<Record<string, string>>;
  readonly unitPrice: Decimal;
  readonly per: Decimal;
}
/** Immutable versioned pricing rules for an effective interval. */
export interface RateCard {
  readonly id: RateCardId;
  readonly version: string;
  readonly effectiveFrom: Instant;
  readonly effectiveTo?: Instant;
  readonly currency: string;
  readonly basis: 'list' | 'estimate';
  readonly entries: readonly RateEntry[];
  readonly required: readonly MeterId[];
  /** Meters known to lack a supported price in this period. */
  readonly unpricedMeters?: readonly MeterId[];
  /** Allowed values for dimensions when evidence supplies them. */
  readonly dimensionValues?: Readonly<Record<string, readonly string[]>>;
  /** Dimension combinations for which no supported price is known. */
  readonly excludedMatches?: readonly Readonly<Record<string, string>>[];
  /** Measurement relationships required for a meaningful total. */
  readonly subsets?: readonly {
    readonly child: MeterId;
    readonly parent: MeterId;
    readonly disjointGroup?: string;
    readonly requires?: MeterId;
  }[];
  /** Measurements that cannot be priced by this card, with their reason. */
  readonly unpriced?: readonly {
    readonly meter: MeterId;
    readonly reason: string;
    readonly match?: Readonly<Record<string, string>>;
  }[];
}

/** Test a dimensional constraint against a fact's dimensions. */
function matches(
  pattern: Readonly<Record<string, string>>,
  dimensions: Readonly<Record<string, string>>,
): boolean {
  return Object.entries(pattern).every(
    ([key, value]) =>
      Object.hasOwn(dimensions, key) && dimensions[key] === value,
  );
}

/** Capture and normalize caller-owned card data before inspecting its rules. */
function parseCard(input: RateCard): RateCard {
  shape(
    input,
    [
      'id',
      'version',
      'effectiveFrom',
      'currency',
      'basis',
      'entries',
      'required',
    ],
    [
      'effectiveTo',
      'dimensionValues',
      'subsets',
      'excludedMatches',
      'unpricedMeters',
      'unpriced',
    ],
  );
  const {
    id,
    version,
    effectiveFrom,
    effectiveTo,
    currency,
    basis,
    entries,
    required,
    dimensionValues,
    subsets,
    excludedMatches,
    unpricedMeters,
    unpriced,
  } = input;
  if (
    typeof version !== 'string' ||
    typeof currency !== 'string' ||
    currency.normalize('NFC') !== currency ||
    !Array.isArray(entries) ||
    !Array.isArray(required) ||
    (unpriced !== undefined && !Array.isArray(unpriced)) ||
    Object.keys(entries).length !== entries.length ||
    Object.keys(required).length !== required.length
  )
    throw new AccountingError('InvalidRateCard');
  const parsedEntries = (entries as readonly RateEntry[]).map((entry) => {
    shape(entry, ['meter', 'match', 'unitPrice', 'per']);
    const { meter, match, unitPrice, per } = entry;
    if (!match || typeof match !== 'object' || Array.isArray(match))
      throw new AccountingError('InvalidRateCard');
    const dimensions: Record<string, string> = Object.create(null) as Record<
      string,
      string
    >;
    for (const [key, value] of Object.entries(match)) {
      if (
        typeof value !== 'string' ||
        key.normalize('NFC') !== key ||
        value.normalize('NFC') !== value
      )
        throw new AccountingError('InvalidRateCard');
      dimensions[key] = value;
    }
    return Object.freeze({
      meter: meterId(meter),
      match: Object.freeze(dimensions),
      unitPrice,
      per,
    });
  });
  const parsed = Object.freeze({
    id: rateCardId(id),
    version,
    effectiveFrom: instant(effectiveFrom),
    ...(effectiveTo === undefined ? {} : { effectiveTo: instant(effectiveTo) }),
    currency,
    basis,
    entries: Object.freeze(parsedEntries),
    required: Object.freeze(required.map(meterId)),
    ...(dimensionValues === undefined ? {} : { dimensionValues }),
    ...(subsets === undefined ? {} : { subsets }),
    ...(excludedMatches === undefined ? {} : { excludedMatches }),
    ...(unpricedMeters === undefined ? {} : { unpricedMeters }),
    ...(unpriced === undefined
      ? {}
      : {
          unpriced: Object.freeze(
            (unpriced as NonNullable<RateCard['unpriced']>).map((item) => {
              shape(item, ['meter', 'reason'], ['match']);
              if (typeof item.reason !== 'string' || !item.reason.trim())
                throw new AccountingError('InvalidRateCard');
              if (item.match !== undefined) checkDimensions(item.match);
              return Object.freeze({
                meter: meterId(item.meter),
                reason: item.reason,
                ...(item.match === undefined ? {} : { match: item.match }),
              });
            }),
          ),
        }),
  });
  checkCard(parsed);
  return parsed;
}

/** Reject invalid or ambiguously overlapping pricing rules. */
export function validateRateCard(card: RateCard): void {
  parseCard(snapshot(card));
}

/** Check invariants over a detached canonical card. */
function checkCard(card: RateCard): void {
  if (card.unpricedMeters !== undefined) {
    if (!Array.isArray(card.unpricedMeters))
      throw new AccountingError('InvalidRateCard');
    for (const meter of card.unpricedMeters as readonly MeterId[])
      meterId(meter);
  }
  if (card.excludedMatches !== undefined) {
    if (!Array.isArray(card.excludedMatches))
      throw new AccountingError('InvalidRateCard');
    for (const match of card.excludedMatches as readonly Readonly<
      Record<string, string>
    >[]) {
      checkDimensions(match);
      if (!Object.keys(match).length)
        throw new AccountingError('InvalidRateCard');
    }
  }
  if (card.dimensionValues !== undefined) {
    if (
      !card.dimensionValues ||
      typeof card.dimensionValues !== 'object' ||
      Array.isArray(card.dimensionValues)
    )
      throw new AccountingError('InvalidRateCard');
    for (const [key, values] of Object.entries(card.dimensionValues)) {
      if (
        key.normalize('NFC') !== key ||
        !Array.isArray(values) ||
        !values.length ||
        values.some(
          (value) =>
            typeof value !== 'string' || value.normalize('NFC') !== value,
        )
      )
        throw new AccountingError('InvalidRateCard');
    }
  }
  if (card.subsets !== undefined) {
    if (!Array.isArray(card.subsets))
      throw new AccountingError('InvalidRateCard');
    const memberships = new Set<string>();
    for (const subset of card.subsets as readonly {
      child: MeterId;
      parent: MeterId;
      disjointGroup?: string;
      requires?: MeterId;
    }[]) {
      shape(subset, ['child', 'parent'], ['disjointGroup', 'requires']);
      if (subset.requires !== undefined) meterId(subset.requires);
      if (
        subset.disjointGroup !== undefined &&
        (typeof subset.disjointGroup !== 'string' || !subset.disjointGroup)
      )
        throw new AccountingError('InvalidRateCard');
      meterId(subset.child);
      meterId(subset.parent);
      if (subset.child === subset.parent)
        throw new AccountingError('InvalidRateCard');
      if (subset.disjointGroup !== undefined) {
        const key = JSON.stringify([
          subset.parent,
          subset.disjointGroup,
          subset.child,
        ]);
        if (memberships.has(key)) throw new AccountingError('InvalidRateCard');
        memberships.add(key);
      }
    }
  }
  rateCardId(card.id);
  instant(card.effectiveFrom);
  if (card.effectiveTo) instant(card.effectiveTo);
  if (
    typeof card.version !== 'string' ||
    (card.effectiveTo && card.effectiveTo <= card.effectiveFrom) ||
    !/^(?:[A-Z]{3}|[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*:[^\s\p{Cc}]+)$/u.test(
      card.currency,
    ) ||
    !['list', 'estimate'].includes(card.basis)
  )
    throw new AccountingError('InvalidRateCard');
  for (const entry of card.entries) {
    meterId(entry.meter);
    if (
      !(entry.unitPrice instanceof Decimal) ||
      !(entry.per instanceof Decimal) ||
      entry.unitPrice.coefficient < 0n ||
      !/^10*$/.test(entry.per.toString())
    )
      throw new AccountingError('InvalidRateCard');
  }
  for (const required of card.required) {
    meterId(required);
    if (!card.entries.some((e) => e.meter === required))
      throw new AccountingError('InvalidRateCard');
  }
  for (const item of card.unpriced ?? []) {
    if (
      (!item.match || Object.keys(item.match).length === 0) &&
      card.entries.some((entry) => entry.meter === item.meter)
    )
      throw new AccountingError('InvalidRateCard');
  }
  for (let i = 0; i < card.entries.length; i++)
    for (let j = i + 1; j < card.entries.length; j++) {
      const a = card.entries[i];
      const b = card.entries[j];
      if (!a || !b) continue;
      if (
        a.meter !== b.meter ||
        !Object.entries(a.match).every(
          ([k, v]) => !Object.hasOwn(b.match, k) || b.match[k] === v,
        )
      )
        continue;
      const ab = Object.keys(a.match).every((k) => Object.hasOwn(b.match, k));
      const ba = Object.keys(b.match).every((k) => Object.hasOwn(a.match, k));
      if ((ab && ba) || (!ab && !ba))
        throw new AccountingError('AmbiguousRate', { meter: a.meter });
    }
}

/** Encode card content independently of object key insertion order. */
function canonical(value: unknown): string {
  if (value instanceof Decimal) return JSON.stringify(value.toString());
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`;
  return value === undefined ? 'null' : JSON.stringify(value);
}

/** Enforce card validity and immutable identity across a collection. */
export function validateRateCards(cards: readonly RateCard[]): void {
  cards = snapshot(cards);
  const seen = new Map<string, string>();
  for (const input of cards) {
    const card = parseCard(input);
    const key = JSON.stringify([card.id, card.version]);
    const content = canonical(card);
    const prior = seen.get(key);
    if (prior !== undefined && prior !== content)
      throw new AccountingError('RateCardConflict', {
        id: card.id,
        version: card.version,
      });
    seen.set(key, content);
  }
}

/** Select the uniquely latest applicable card at an event time. */
export function selectCard(
  cards: readonly RateCard[],
  occurredAt: Instant,
): RateCard | undefined {
  cards = snapshot(cards).map(parseCard);
  validateRateCards(cards);
  occurredAt = instant(occurredAt);
  const applicable = cards
    .filter(
      (c) =>
        c.effectiveFrom <= occurredAt &&
        (!c.effectiveTo || occurredAt < c.effectiveTo),
    )
    .sort((a, b) =>
      a.effectiveFrom < b.effectiveFrom
        ? 1
        : a.effectiveFrom > b.effectiveFrom
          ? -1
          : 0,
    );
  const starts = new Set<string>();
  for (const candidate of applicable) {
    if (starts.has(candidate.effectiveFrom))
      throw new AccountingError('AmbiguousRate');
    starts.add(candidate.effectiveFrom);
  }
  return applicable[0];
}

/** The facts a price depends on. */
export type PriceableActivity = Pick<
  ActivityFacts,
  'measurements' | 'unknownMeasurements' | 'dimensions' | 'occurredAt'
>;

/** Check meters whose quantity is unknown, none of them also measured. */
function checkUnknownMeasurements(activity: PriceableActivity): void {
  const unknown = activity.unknownMeasurements;
  if (unknown === undefined) return;
  const invalid = () =>
    new AccountingError('InvalidActivity', { rule: 'unknown measurements' });
  if (!Array.isArray(unknown) || unknown.length === 0) throw invalid();
  const seen = new Set<MeterId>(activity.measurements.map((q) => q.meter));
  for (const quantity of unknown as readonly UnknownQuantity[]) {
    shape(quantity, ['meter', 'reason']);
    meterId(quantity.meter);
    if (
      typeof quantity.reason !== 'string' ||
      !quantity.reason ||
      seen.has(quantity.meter)
    )
      throw invalid();
    seen.add(quantity.meter);
  }
}

/** Capture and validate both pricing inputs before any selection or arithmetic. */
export function capturePricing(
  activity: PriceableActivity,
  card: RateCard,
): {
  activity: PriceableActivity;
  card: RateCard;
} {
  try {
    card = parseCard(snapshot(card));
  } catch (error) {
    // Failures while reading a card describe configuration, not activity data.
    if (
      error instanceof AccountingError &&
      error.code !== 'InvalidRateCard' &&
      error.code !== 'AmbiguousRate'
    )
      throw new AccountingError('InvalidRateCard', {
        causeCode: error.code,
        causeDetails: error.details,
      });
    throw error;
  }
  if (!activity || typeof activity !== 'object' || Array.isArray(activity))
    throw new AccountingError('InvalidActivity', { rule: 'activity' });
  const fields = ['measurements', 'dimensions', 'occurredAt'] as const;
  const captured = fields.map((key) => {
    const descriptor = Object.getOwnPropertyDescriptor(activity, key);
    if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
      throw new AccountingError('InvalidActivity', { rule: 'activity' });
    return [key, snapshot(descriptor.value as unknown)] as const;
  });
  // Callers pass whole facts, where an absent optional field may be undefined.
  const unknown = Object.getOwnPropertyDescriptor(
    activity,
    'unknownMeasurements',
  );
  if (unknown && (!unknown.enumerable || !('value' in unknown)))
    throw new AccountingError('InvalidActivity', { rule: 'activity' });
  activity = Object.freeze({
    ...Object.fromEntries(captured),
    ...(unknown?.value === undefined
      ? {}
      : { unknownMeasurements: snapshot(unknown.value as unknown) }),
  }) as PriceableActivity;
  checkDimensions(activity.dimensions);
  checkMeasurements(activity.measurements);
  checkUnknownMeasurements(activity);
  activity = Object.freeze({
    ...activity,
    occurredAt: instant(activity.occurredAt),
    dimensions: Object.freeze(
      Object.fromEntries(
        Object.entries(activity.dimensions).sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        ),
      ),
    ),
  });
  if (
    activity.occurredAt < card.effectiveFrom ||
    (card.effectiveTo && activity.occurredAt >= card.effectiveTo)
  )
    throw new AccountingError('RateCardNotEffective');
  return { activity, card };
}

/** Price every billed measurement exactly or return an explicit unknown. */
export function price(activity: PriceableActivity, card: RateCard): Cost {
  ({ activity, card } = capturePricing(activity, card));
  const dimensionText = Object.entries(activity.dimensions)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join(', ');
  const billsMeter = (meter: MeterId) =>
    card.entries.some((entry) => entry.meter === meter);
  const measured = (meter: MeterId) =>
    activity.measurements.some((q) => q.meter === meter);
  // A charge that depends on an unseen quantity is unknown, never a lower price.
  const unseen = (activity.unknownMeasurements ?? []).filter(
    ({ meter }) =>
      billsMeter(meter) ||
      card.unpricedMeters?.includes(meter) ||
      // An unseen part shows that its whole, and any companion rate, applied.
      card.subsets?.some(
        ({ child, parent, requires }) =>
          child === meter &&
          ((requires !== undefined && !measured(requires)) ||
            (billsMeter(parent) && !measured(parent))),
      ) ||
      card.unpriced?.some(
        (item) =>
          item.meter === meter &&
          matches(item.match ?? {}, activity.dimensions),
      ),
  );
  if (unseen.length)
    return {
      kind: 'unknown',
      reason: `Unknown quantity of ${unseen.map((q) => `${q.meter} (${q.reason})`).join(', ')}`,
    };
  const unpriced = activity.measurements.filter((quantity) =>
    card.unpricedMeters?.includes(quantity.meter),
  );
  if (unpriced.length)
    return {
      kind: 'unknown',
      reason: `No rate for ${unpriced.map((quantity) => quantity.meter).join(', ')} with ${Object.entries(
        activity.dimensions,
      )
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, value]) => `${key}=${value}`)
        .join(', ')}`,
    };
  for (const [key, values] of Object.entries(card.dimensionValues ?? {}).sort(
    ([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
  )) {
    if (!Object.hasOwn(activity.dimensions, key)) continue;
    const value = activity.dimensions[key];
    if (value !== undefined && !values.includes(value))
      return {
        kind: 'unknown',
        reason: `Unpriced meters: ${activity.measurements.map((q) => q.meter).join(', ')} with ${dimensionText} (unrecognized ${key}=${value})`,
      };
  }
  for (const match of card.excludedMatches ?? []) {
    if (matches(match, activity.dimensions))
      return {
        kind: 'unknown',
        reason: `No rate for ${activity.measurements.map((q) => q.meter).join(', ')} with ${dimensionText}`,
      };
  }
  for (const { child, parent, requires, disjointGroup } of card.subsets ?? []) {
    const part = activity.measurements.find((q) => q.meter === child);
    const total = activity.measurements.find((q) => q.meter === parent);
    if (
      part &&
      requires &&
      !activity.measurements.some((q) => q.meter === requires) &&
      (!total ||
        part.value.compare(total.value) !== 0 ||
        !disjointGroup ||
        !card.subsets?.some(
          (sibling) =>
            sibling.parent === parent &&
            sibling.child === requires &&
            sibling.disjointGroup === disjointGroup,
        ))
    )
      return {
        kind: 'unknown',
        reason: `Missing ${requires} for ${child} with ${dimensionText}`,
      };
    if (part && (!total || part.value.compare(total.value) > 0))
      return {
        kind: 'unknown',
        reason: `Invalid subset ${child} of ${parent} with ${dimensionText}`,
      };
  }
  for (const subset of card.subsets ?? []) {
    if (!subset.disjointGroup) continue;
    const siblings = (card.subsets ?? []).filter(
      (item) =>
        item.parent === subset.parent &&
        item.disjointGroup === subset.disjointGroup,
    );
    const total = activity.measurements.find((q) => q.meter === subset.parent);
    const sum = siblings.reduce(
      (value, item) =>
        value.add(
          activity.measurements.find((q) => q.meter === item.child)?.value ??
            Decimal.parse('0'),
        ),
      Decimal.parse('0'),
    );
    const complete = siblings.every((item) =>
      activity.measurements.some((q) => q.meter === item.child),
    );
    if (
      total &&
      (sum.compare(total.value) > 0 ||
        (complete && sum.compare(total.value) !== 0))
    )
      return {
        kind: 'unknown',
        reason: `Invalid disjoint subsets ${siblings.map((item) => item.child).join(', ')} of ${subset.parent} with ${dimensionText}`,
      };
  }
  const unavailable = card.unpriced?.find(
    (item) =>
      activity.measurements.some((q) => q.meter === item.meter) &&
      matches(item.match ?? {}, activity.dimensions),
  );
  if (unavailable)
    return {
      kind: 'unknown',
      reason: `${unavailable.meter}: ${unavailable.reason}`,
    };
  const billed = activity.measurements.filter((q) =>
    card.entries.some((e) => e.meter === q.meter),
  );
  const missing = card.required.filter(
    (m) => !billed.some((q) => q.meter === m),
  );
  const unmatched: MeterId[] = [];
  let total = Decimal.parse('0');
  for (const quantity of billed) {
    const entries = card.entries
      .filter(
        (e) =>
          e.meter === quantity.meter && matches(e.match, activity.dimensions),
      )
      .sort(
        (a, b) => Object.keys(b.match).length - Object.keys(a.match).length,
      );
    const entry = entries[0];
    if (!entry) {
      unmatched.push(quantity.meter);
      continue;
    }
    const product = quantity.value.multiply(entry.unitPrice);
    total = total.add(
      divideToScale(
        product,
        entry.per,
        product.scale + entry.per.toString().length - 1,
        'down',
      ),
    );
  }
  if (!billed.length || missing.length || unmatched.length)
    return {
      kind: 'unknown',
      reason:
        card.entries.length === 0
          ? 'Rate card bills no meters'
          : `Unpriced meters: ${[...new Set([...missing, ...unmatched, ...(!billed.length ? card.entries.map((e) => e.meter) : [])])].join(', ')}${
              Object.keys(activity.dimensions).length
                ? ` with ${dimensionText}`
                : ''
            }`,
    };
  return {
    kind: 'priced',
    amounts: [
      {
        amount: total,
        currency: card.currency,
        basis: card.basis,
        rateCard: { id: card.id, version: card.version },
      },
    ],
  };
}

/** Format an exact amount once at the currency's minor unit. */
export function formatAmount(
  amount: Decimal,
  currency: string,
  options: { minorUnits?: number; mode?: RoundingMode } = {},
): string {
  amount = snapshot(amount);
  options = snapshot(options);
  if (!(amount instanceof Decimal) || typeof currency !== 'string')
    throw new RangeError('Invalid amount or currency');
  shape(options, [], ['minorUnits', 'mode']);
  let scale = options.minorUnits;
  const mode = roundingMode(
    Object.hasOwn(options, 'mode')
      ? (options.mode as RoundingMode)
      : 'half-even',
  );
  if (scale === undefined) {
    scale = Object.hasOwn(minorUnits, currency)
      ? minorUnits[currency]
      : undefined;
    if (scale === undefined)
      throw new AccountingError('UnknownCurrencyMinorUnits', { currency });
  }
  if (scale === undefined || !Number.isSafeInteger(scale) || scale < 0)
    throw new RangeError('Invalid minor units');
  const rounded = divideToScale(
    amount,
    Decimal.parse('1'),
    scale,
    mode,
  ).toString();
  if (!scale) return rounded;
  const [whole = '0', fraction = ''] = rounded.split('.');
  return `${whole}.${fraction.padEnd(scale, '0')}`;
}

/** Rounding policies available for a declared conversion. */
export type RoundingMode = 'half-even' | 'half-up' | 'ceil' | 'floor' | 'down';

/** A declared transformation between measured and derived meters. */
export interface Conversion {
  readonly from: MeterId;
  readonly to: MeterId;
  readonly round?: { readonly scale: number; readonly mode: RoundingMode };
  /** Rounding applied after multiplication, for vendor billing rules. */
  readonly roundResult?: {
    readonly scale: number;
    readonly mode: RoundingMode;
  };
  readonly factor: Decimal;
  /** Exact positive denominator, requiring result rounding. */
  readonly divisor?: Decimal;
  readonly match?: Readonly<Record<string, string>>;
}

/** Derive quantities from original measurements without combining or replacing them. */
export function derive(
  measurements: readonly Quantity[],
  dimensions: Readonly<Record<string, string>>,
  conversions: readonly Conversion[],
  meters: Pick<MeterRegistry, 'get'>,
): readonly Quantity[] {
  measurements = snapshot(measurements);
  dimensions = snapshot(dimensions);
  conversions = snapshot(conversions);
  checkMeasurements(measurements);
  checkDimensions(dimensions);
  if (!Array.isArray(conversions))
    throw new AccountingError('InvalidActivity', { rule: 'conversions' });
  for (const conversion of conversions as readonly Conversion[]) {
    shape(
      conversion,
      ['from', 'to', 'factor'],
      ['round', 'roundResult', 'divisor', 'match'],
    );
    if (
      Object.hasOwn(conversion, 'divisor') &&
      (!(conversion.divisor instanceof Decimal) ||
        conversion.divisor.coefficient <= 0n ||
        !conversion.roundResult)
    )
      throw new AccountingError('InvalidActivity', {
        rule: 'conversion divisor',
      });
    meterId(conversion.from);
    meterId(conversion.to);
    if (!(conversion.factor instanceof Decimal))
      throw new AccountingError('InvalidActivity', {
        rule: 'conversion factor',
      });
    if (Object.hasOwn(conversion, 'match'))
      checkDimensions(conversion.match as Readonly<Record<string, string>>);
    if (Object.hasOwn(conversion, 'round')) {
      shape(conversion.round, ['scale', 'mode']);
      if (!conversion.round)
        throw new AccountingError('InvalidActivity', {
          rule: 'conversion rounding',
        });
      roundingMode(conversion.round.mode);
      if (
        !Number.isSafeInteger(conversion.round.scale) ||
        conversion.round.scale < 0
      )
        throw new RangeError('Invalid rounding scale');
    }
    if (Object.hasOwn(conversion, 'roundResult')) {
      shape(conversion.roundResult, ['scale', 'mode']);
      if (!conversion.roundResult) throw new AccountingError('InvalidActivity');
      roundingMode(conversion.roundResult.mode);
      if (
        !Number.isSafeInteger(conversion.roundResult.scale) ||
        conversion.roundResult.scale < 0
      )
        throw new RangeError('Invalid rounding scale');
    }
  }
  const result = [...measurements];
  for (const conversion of conversions as readonly Conversion[]) {
    if (conversion.round) roundingMode(conversion.round.mode);
    const source = measurements.find((q) => q.meter === conversion.from);
    if (
      !source ||
      !Object.entries(conversion.match ?? {}).every(
        ([key, value]) =>
          Object.hasOwn(dimensions, key) && dimensions[key] === value,
      )
    )
      continue;
    if (result.some((q) => q.meter === conversion.to))
      throw new AccountingError('ConversionConflict', { meter: conversion.to });
    const meter = meters.get(conversion.to);
    if (!meter)
      throw new AccountingError('UnknownMeter', { meter: conversion.to });
    const rounded = conversion.round
      ? divideToScale(
          source.value,
          Decimal.parse('1'),
          conversion.round.scale,
          conversion.round.mode,
        )
      : source.value;
    const product = rounded.multiply(conversion.factor);
    if (product.coefficient < 0n)
      throw new AccountingError('NegativeQuantity', { meter: conversion.to });
    const value = conversion.roundResult
      ? divideToScale(
          product,
          conversion.divisor ?? Decimal.parse('1'),
          conversion.roundResult.scale,
          conversion.roundResult.mode,
        )
      : product;
    if (value.scale > meter.maxScale)
      throw new AccountingError('ScaleExceeded', { meter: conversion.to });
    if (value.coefficient < 0n)
      throw new AccountingError('NegativeQuantity', { meter: conversion.to });
    result.push({ meter: conversion.to, value });
  }
  return result;
}
