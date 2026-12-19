/** Generic dimensional rate cards and conversions between derived meters. */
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
} from '../index.js';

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

/** Reject invalid or ambiguously overlapping pricing rules. */
export function validateRateCard(card: RateCard): void {
  rateCardId(card.id);
  instant(card.effectiveFrom);
  if (card.effectiveTo) instant(card.effectiveTo);
  if (
    !card.version ||
    (card.effectiveTo && card.effectiveTo <= card.effectiveFrom) ||
    !/^(?:[A-Z]{3}|[a-z0-9][a-z0-9.-]*:[^\s]+)$/.test(card.currency) ||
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
  const seen = new Map<string, string>();
  for (const card of cards) {
    validateRateCard(card);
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
  if (
    applicable[0] &&
    applicable[1] &&
    applicable[0].effectiveFrom === applicable[1].effectiveFrom
  )
    throw new AccountingError('AmbiguousRate');
  return applicable[0];
}

/** Price every billed measurement exactly or return an explicit unknown. */
export function price(
  activity: Pick<ActivityFacts, 'measurements' | 'dimensions' | 'occurredAt'>,
  card: RateCard,
): Cost {
  if (
    activity.occurredAt < card.effectiveFrom ||
    (card.effectiveTo && activity.occurredAt >= card.effectiveTo)
  )
    throw new AccountingError('RateCardNotEffective');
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
      reason: `Unpriced meters: ${[...new Set([...missing, ...unmatched, ...(!billed.length ? card.entries.map((e) => e.meter) : [])])].join(', ')}`,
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
  let scale = options.minorUnits;
  if (scale === undefined) {
    if (!Intl.supportedValuesOf('currency').includes(currency))
      throw new RangeError('Unknown currency minor units');
    scale = new Intl.NumberFormat('en', {
      style: 'currency',
      currency,
    }).resolvedOptions().maximumFractionDigits;
  }
  if (scale === undefined || !Number.isSafeInteger(scale) || scale < 0)
    throw new RangeError('Invalid minor units');
  const rounded = divideToScale(
    amount,
    Decimal.parse('1'),
    scale,
    options.mode ?? 'half-even',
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
  readonly factor: Decimal;
  readonly match?: Readonly<Record<string, string>>;
}

/** Derive quantities from original measurements without combining or replacing them. */
export function derive(
  measurements: readonly Quantity[],
  dimensions: Readonly<Record<string, string>>,
  conversions: readonly Conversion[],
  meters: Pick<MeterRegistry, 'get'>,
): readonly Quantity[] {
  const result = [...measurements];
  for (const conversion of conversions) {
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
    const value = rounded.multiply(conversion.factor);
    if (value.scale > meter.maxScale)
      throw new AccountingError('ScaleExceeded', { meter: conversion.to });
    if (value.coefficient < 0n)
      throw new AccountingError('NegativeQuantity', { meter: conversion.to });
    result.push({ meter: conversion.to, value });
  }
  return result;
}
