/** Meter definitions and validation of exact measured consumption. */
import { Decimal } from './decimal.js';
import { AccountingError } from './errors.js';
import { meterId, type MeterId } from './ids.js';

/** A named measurement and the maximum precision accepted for it. */
export interface Meter {
  readonly id: MeterId;
  readonly unit: string;
  readonly maxScale: number;
}

/** An exact nonnegative measurement of one registered meter. */
export interface Quantity {
  readonly meter: MeterId;
  readonly value: Decimal;
}

/** Holds consistent meter definitions and validates measurements against them. */
export class MeterRegistry {
  private readonly definitions = new Map<MeterId, Meter>();

  /** Register a definition, preserving any identical existing definition. */
  register(meter: Meter): void {
    const input: unknown = meter;
    if (!input || typeof input !== 'object' || Array.isArray(input))
      throw new AccountingError('MeterConflict', { meter });
    // Capture the declared definition once so validation and storage agree.
    meter = { id: meter.id, unit: meter.unit, maxScale: meter.maxScale };
    meterId(meter.id);
    if (
      typeof meter.unit !== 'string' ||
      !Number.isSafeInteger(meter.maxScale) ||
      meter.maxScale < 0
    ) {
      throw new AccountingError('MeterConflict', { meter });
    }
    const existing = this.definitions.get(meter.id);
    if (
      existing &&
      (existing.unit !== meter.unit || existing.maxScale !== meter.maxScale)
    ) {
      throw new AccountingError('MeterConflict', { meter });
    }
    if (!existing) this.definitions.set(meter.id, Object.freeze(meter));
  }

  /** Return the registered definition, if known. */
  get(id: MeterId): Meter | undefined {
    return this.definitions.get(id);
  }

  /** Reject an unknown, negative, or excessively precise measurement. */
  validate(quantity: Quantity): void {
    // Runtime callers can provide malformed values despite the static type.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
    if (!quantity || !(quantity.value instanceof Decimal))
      throw new AccountingError('InvalidActivity', { rule: 'measurement' });
    const meter = this.definitions.get(quantity.meter);
    if (!meter)
      throw new AccountingError('UnknownMeter', { meter: quantity.meter });
    if (quantity.value.coefficient < 0n)
      throw new AccountingError('NegativeQuantity', { meter: quantity.meter });
    if (quantity.value.scale > meter.maxScale)
      throw new AccountingError('ScaleExceeded', { meter: quantity.meter });
  }
}
