/** Interpret counts rounded for display without claiming more precision than they state. */
import { Decimal } from '@usage-accounting/core';

/** A displayed count and the inclusive range of whole numbers it can stand for. */
export interface StatedCount {
  /** The figure as displayed, such as `1.2M`. */
  readonly stated: string;
  /** The least count the figure can stand for. */
  readonly min: Decimal;
  /** The greatest count the figure can stand for. */
  readonly max: Decimal;
}

/** Powers of ten named by the display suffixes. */
const exponents: Readonly<Record<string, number>> = { K: 3, M: 6, B: 9, T: 12 };

/** Return the range a displayed count allows, or undefined when it is not a count. */
export function parseCount(stated: string): StatedCount | undefined {
  const match = /^(0|[1-9][0-9]*)(?:(?:\.([0-9]{1,3}))?([KMBT]))?$/.exec(
    stated,
  );
  if (!match) return undefined;
  const [, whole = '', fraction = '', suffix] = match;
  const exponent = suffix === undefined ? 0 : (exponents[suffix] ?? 0);
  const step = 10n ** BigInt(exponent - fraction.length);
  const value = BigInt(whole + fraction) * step;
  // The display may round or truncate; the count is less than one step away either way.
  const least = value - step + 1n;
  return {
    stated,
    min: Decimal.parse((least < 0n ? 0n : least).toString()),
    max: Decimal.parse((value + step - 1n).toString()),
  };
}

/** Whether a total can equal the sum of its parts, given every figure's range. */
export function canEqualSum(
  total: StatedCount,
  parts: readonly StatedCount[],
): boolean {
  const zero = Decimal.parse('0');
  const least = parts.reduce((sum, part) => sum.add(part.min), zero);
  const greatest = parts.reduce((sum, part) => sum.add(part.max), zero);
  return total.min.compare(greatest) <= 0 && total.max.compare(least) >= 0;
}
