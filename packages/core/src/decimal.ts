/** Exact base-ten arithmetic, independent of presentation and storage. */
import { AccountingError } from './errors.js';

/** An immutable exact decimal represented by a coefficient and a scale. */
export class Decimal {
  private constructor(
    readonly coefficient: bigint,
    readonly scale: number,
  ) {
    Object.freeze(this);
  }

  /** Parse a decimal without exponent notation or insignificant leading zeros. */
  static parse(value: string): Decimal {
    if (
      typeof value !== 'string' ||
      !/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(value)
    ) {
      throw new AccountingError('InvalidDecimal', { value });
    }
    const parts = value.split('.');
    return Decimal.normalized(BigInt(parts.join('')), parts[1]?.length ?? 0);
  }

  private static normalized(coefficient: bigint, scale: number): Decimal {
    while (scale > 0 && coefficient % 10n === 0n) {
      coefficient /= 10n;
      scale--;
    }
    return new Decimal(coefficient, scale);
  }

  /** Add values without rounding. */
  add(other: Decimal): Decimal {
    const scale = Math.max(this.scale, other.scale);
    return Decimal.normalized(
      this.coefficient * 10n ** BigInt(scale - this.scale) +
        other.coefficient * 10n ** BigInt(scale - other.scale),
      scale,
    );
  }

  /** Subtract values without rounding. */
  subtract(other: Decimal): Decimal {
    return this.add(new Decimal(-other.coefficient, other.scale));
  }

  /** Multiply two values exactly. */
  multiply(other: Decimal): Decimal {
    return Decimal.normalized(
      this.coefficient * other.coefficient,
      this.scale + other.scale,
    );
  }

  /** Compare numerical values regardless of their scale. */
  compare(other: Decimal): number {
    const difference = this.subtract(other).coefficient;
    return difference < 0n ? -1 : difference > 0n ? 1 : 0;
  }

  /** Format the value without trailing fractional zeros. */
  toString(): string {
    const negative = this.coefficient < 0n;
    const digits = (negative ? -this.coefficient : this.coefficient)
      .toString()
      .padStart(this.scale + 1, '0');
    const value =
      this.scale === 0
        ? digits
        : `${digits.slice(0, -this.scale)}.${digits.slice(-this.scale)}`;
    return negative ? `-${value}` : value;
  }
}

/** Divide to a declared scale using the specified rounding rule. */
export function divideToScale(
  a: Decimal,
  b: Decimal,
  scale: number,
  mode: 'half-even' | 'half-up' | 'ceil' | 'floor' | 'down',
): Decimal {
  if (b.coefficient === 0n) throw new AccountingError('DivisionByZero');
  if (!Number.isSafeInteger(scale) || scale < 0) {
    throw new RangeError('Invalid division');
  }
  // Reduce first so an exact result does not require the requested precision.
  let exactNumerator = a.coefficient * 10n ** BigInt(b.scale);
  let exactDenominator = b.coefficient * 10n ** BigInt(a.scale);
  if (exactDenominator < 0n) {
    exactNumerator = -exactNumerator;
    exactDenominator = -exactDenominator;
  }
  let left = exactNumerator < 0n ? -exactNumerator : exactNumerator;
  let right = exactDenominator;
  while (right !== 0n) {
    const remainder = left % right;
    left = right;
    right = remainder;
  }
  exactNumerator /= left;
  exactDenominator /= left;
  let twos = 0;
  let fives = 0;
  while (exactDenominator % 2n === 0n) {
    exactDenominator /= 2n;
    twos++;
  }
  while (exactDenominator % 5n === 0n) {
    exactDenominator /= 5n;
    fives++;
  }
  const exactScale = Math.max(twos, fives);
  if (exactDenominator === 1n && exactScale <= scale) {
    const coefficient =
      exactNumerator *
      2n ** BigInt(exactScale - twos) *
      5n ** BigInt(exactScale - fives);
    const negative = coefficient < 0n;
    const digits = (negative ? -coefficient : coefficient)
      .toString()
      .padStart(exactScale + 1, '0');
    const value = exactScale
      ? `${digits.slice(0, -exactScale)}.${digits.slice(-exactScale)}`
      : digits;
    return Decimal.parse(negative ? `-${value}` : value);
  }
  // Bound work for inexact results before allocating a power of ten.
  if (scale > 10000) throw new RangeError('Division precision exceeded');
  let numerator = a.coefficient * 10n ** BigInt(b.scale + scale);
  let denominator = b.coefficient * 10n ** BigInt(a.scale);
  if (denominator < 0n) {
    numerator = -numerator;
    denominator = -denominator;
  }
  let quotient = numerator / denominator;
  const remainder = numerator % denominator;
  const magnitude = remainder < 0n ? -remainder : remainder;
  const direction = numerator < 0n ? -1n : 1n;
  if (
    remainder !== 0n &&
    ((mode === 'ceil' && direction > 0n) ||
      (mode === 'floor' && direction < 0n) ||
      (mode === 'half-up' && magnitude * 2n >= denominator) ||
      (mode === 'half-even' &&
        (magnitude * 2n > denominator ||
          (magnitude * 2n === denominator && quotient % 2n !== 0n))))
  )
    quotient += direction;
  const negative = quotient < 0n;
  const digits = (negative ? -quotient : quotient)
    .toString()
    .padStart(scale + 1, '0');
  const result =
    scale === 0 ? digits : `${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
  return Decimal.parse(negative ? `-${result}` : result);
}
