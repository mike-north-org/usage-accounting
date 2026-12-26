/** A displayed count must always contain the count it was made from. */
import fc from 'fast-check';
import { expect, it } from 'vitest';
import { canEqualSum, parseCount } from '../src/count.js';

const range = (stated: string) => {
  const count = parseCount(stated);
  if (!count) throw new Error(`Not a count: ${stated}`);
  return [count.min.toString(), count.max.toString()];
};

it.each([
  ['1.2M', '1100001', '1299999'],
  ['1.0K', '901', '1099'],
  ['353K', '352001', '353999'],
  ['1B', '1', '1999999999'],
  ['2.25T', '2240000000001', '2259999999999'],
  ['115', '115', '115'],
  ['0', '0', '0'],
  ['0K', '0', '999'],
])('bounds %s by one step on each side', (stated, min, max) => {
  expect(range(stated)).toEqual([min, max]);
});

it.each(['', '-1', '+1', '01', '1.5', '1,234', '1k', '1.K', '1 K', '1e3', '—'])(
  'does not read %j as a count',
  (stated) => {
    expect(parseCount(stated)).toBeUndefined();
  },
);

it('contains the original count whether the display rounds or truncates', () => {
  const suffixes = ['', 'K', 'M', 'B', 'T'];
  const display = (
    count: bigint,
    round: boolean,
    keepZero: boolean,
  ): string => {
    let power = 0;
    while (power < 4 && count >= 1000n ** BigInt(power + 1)) power++;
    if (power === 0) return count.toString();
    const tenth = 1000n ** BigInt(power) / 10n;
    const tenths = (count + (round ? tenth / 2n : 0n)) / tenth;
    const fraction = tenths % 10n;
    const digits = (tenths / 10n).toString();
    return `${digits}${fraction === 0n && !keepZero ? '' : `.${fraction.toString()}`}${suffixes[power] ?? ''}`;
  };
  fc.assert(
    fc.property(
      fc.bigInt({ min: 0n, max: 10n ** 15n }),
      fc.integer({ min: 0, max: 15 }),
      fc.boolean(),
      fc.boolean(),
      (seed, digits, round, keepZero) => {
        const count = seed % 10n ** BigInt(digits);
        const [min = '', max = ''] = range(display(count, round, keepZero));
        expect(BigInt(min) <= count && count <= BigInt(max)).toBe(true);
      },
    ),
  );
});

it('accepts a total exactly when its range meets the sum of the parts', () => {
  const count = (stated: string) => {
    const parsed = parseCount(stated);
    if (!parsed) throw new Error(stated);
    return parsed;
  };
  // 1.2K allows 1101 to 1299.
  expect(canEqualSum(count('1.2K'), [count('600'), count('501')])).toBe(true);
  expect(canEqualSum(count('1.2K'), [count('600'), count('500')])).toBe(false);
  expect(canEqualSum(count('1.2K'), [count('600'), count('699')])).toBe(true);
  expect(canEqualSum(count('1.2K'), [count('600'), count('700')])).toBe(false);
});
