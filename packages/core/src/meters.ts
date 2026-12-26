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

/** A meter that applies to an activity whose quantity could not be observed. */
export interface UnknownQuantity {
  readonly meter: MeterId;
  readonly reason: string;
}

/** Capture a meter's declared fields once before registering its definition. */
function parseMeter(input: Meter): Meter {
  try {
    const value: unknown = input;
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error();
    const id = meterId(input.id);
    const unit = input.unit;
    const maxScale = input.maxScale;
    if (
      typeof unit !== 'string' ||
      !Number.isSafeInteger(maxScale) ||
      maxScale < 0
    )
      throw new Error();
    return Object.freeze({ id, unit, maxScale });
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError('MeterConflict');
  }
}

/** Holds consistent meter definitions and validates measurements against them. */
export class MeterRegistry {
  private readonly definitions = new Map<MeterId, Meter>();

  /** Register a definition, preserving any identical existing definition. */
  register(meter: Meter): void {
    meter = parseMeter(meter);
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
    let captured: Quantity;
    try {
      const value: unknown = quantity;
      if (!value || typeof value !== 'object' || Array.isArray(value))
        throw new Error();
      captured = { meter: quantity.meter, value: quantity.value };
    } catch {
      throw new AccountingError('InvalidActivity', { rule: 'measurement' });
    }
    quantity = captured;
    if (!(quantity.value instanceof Decimal))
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
