/** Exact arithmetic rules. @see ../../../docs/spec/core.md */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { Decimal, divideToScale } from '../src/decimal.js';

describe('Decimal', () => {
  // core.md 3.1 and 3.2: generated fractional values and totals match an independent integer oracle.
  it('matches an integer oracle across signed scales', () => {
    const render = (coefficient: bigint, scale: number): string => {
      const negative = coefficient < 0n;
      const digits = (negative ? -coefficient : coefficient)
        .toString()
        .padStart(scale + 1, '0');
      const raw = scale
        ? `${digits.slice(0, -scale)}.${digits.slice(-scale)}`
        : digits;
      const normalized = raw.includes('.')
        ? raw.replace(/0+$/, '').replace(/\.$/, '')
        : raw;
      return negative && coefficient !== 0n ? `-${normalized}` : normalized;
    };
    fc.assert(
      fc.property(
        fc.integer({ min: -100000, max: 100000 }),
        fc.integer({ min: 0, max: 6 }),
        fc.integer({ min: -100000, max: 100000 }),
        fc.integer({ min: 0, max: 6 }),
        (a, as, b, bs) => {
          const left = render(BigInt(a), as);
          const right = render(BigInt(b), bs);
          const scale = Math.max(as, bs);
          const expected =
            BigInt(a) * 10n ** BigInt(scale - as) +
            BigInt(b) * 10n ** BigInt(scale - bs);
          expect(Decimal.parse(left).toString()).toBe(left);
          expect(Decimal.parse(right).toString()).toBe(right);
          expect(Decimal.parse(left).add(Decimal.parse(right)).toString()).toBe(
            render(expected, scale),
          );
        },
      ),
      { seed: 101 },
    );
  });
  // core.md 3.1: non-string values are not decimal syntax.
  it('rejects non-string input with an accounting error', () => {
    expect(() => Decimal.parse(1 as unknown as string)).toThrow(
      expect.objectContaining({ code: 'InvalidDecimal' }),
    );
  });
  // core.md 3.1: decimals remain immutable after construction.
  it('does not allow coefficient mutation', () => {
    const value = Decimal.parse('1.5');
    expect(() => {
      (value as { coefficient: bigint }).coefficient = 7n;
    }).toThrow();
    expect(value.toString()).toBe('1.5');
  });

  // core.md 3.2: summing in any order has no arithmetic drift.
  it('sums a list identically in reverse order', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: -100000, max: 100000 }), { maxLength: 50 }),
        (values) => {
          const sum = (items: number[]) =>
            items.reduce(
              (total, item) => total.add(Decimal.parse(`${String(item)}.125`)),
              Decimal.parse('0'),
            );
          expect(sum(values).toString()).toBe(
            sum([...values].reverse()).toString(),
          );
        },
      ),
      { seed: 94 },
    );
  });
  // core.md 3.1: division by zero has a stable accounting error code.
  it('rejects division by zero', () => {
    expect(() =>
      divideToScale(Decimal.parse('1'), Decimal.parse('0'), 0, 'down'),
    ).toThrow(expect.objectContaining({ code: 'DivisionByZero' }));
  });
  // core.md 3.1: formatting removes fractional trailing zeros and negative zero.
  it('normalizes canonical decimal strings', () => {
    expect(Decimal.parse('1.50').toString()).toBe('1.5');
    expect(Decimal.parse('-0').toString()).toBe('0');
  });

  // core.md 3.1: parsing rejects noncanonical syntax.
  it.each(['+1', '01', '1e2', ' 1', '.1', '1.', '1\n', '1\r'])(
    'rejects %s',
    (value) => {
      expect(() => Decimal.parse(value)).toThrow(
        expect.objectContaining({ code: 'InvalidDecimal' }),
      );
    },
  );

  // core.md 3.2: addition is associative and commutative and subtraction reverses it.
  it('obeys exact addition laws', () => {
    fc.assert(
      fc.property(fc.integer(), fc.integer(), fc.integer(), (x, y, z) => {
        const a = Decimal.parse(String(x));
        const b = Decimal.parse(String(y));
        const c = Decimal.parse(String(z));
        expect(a.add(b).toString()).toBe(b.add(a).toString());
        expect(a.add(b).add(c).toString()).toBe(a.add(b.add(c)).toString());
        expect(a.add(b).subtract(b).toString()).toBe(a.toString());
      }),
      { seed: 42 },
    );
  });

  // core.md 3.1: comparisons are by value and multiplication is exact.
  it('compares and multiplies values without rounding', () => {
    expect(Decimal.parse('1.50').compare(Decimal.parse('1.5'))).toBe(0);
    expect(Decimal.parse('-0.01').compare(Decimal.parse('0'))).toBe(-1);
    expect(
      Decimal.parse('1.25').multiply(Decimal.parse('-0.2')).toString(),
    ).toBe('-0.25');
  });

  // core.md 3.1: rounding modes apply to signed values and ties.
  it.each([
    ['half-even', '2.5', '2'],
    ['half-even', '3.5', '4'],
    ['half-up', '-2.5', '-3'],
    ['ceil', '-2.1', '-2'],
    ['floor', '-2.1', '-3'],
    ['down', '-2.9', '-2'],
  ] as const)('rounds %s %s to %s', (mode, input, expected) => {
    expect(
      divideToScale(
        Decimal.parse(input),
        Decimal.parse('1'),
        0,
        mode,
      ).toString(),
    ).toBe(expected);
  });

  // core.md 3.2: decimal parsing and formatting round trip.
  it('round trips formatted values', () => {
    fc.assert(
      fc.property(fc.integer(), fc.nat({ max: 999 }), (whole, fraction) => {
        const value = Decimal.parse(
          `${String(whole)}.${String(fraction).padStart(3, '0')}`,
        );
        expect(Decimal.parse(value.toString()).compare(value)).toBe(0);
      }),
      { seed: 43 },
    );
  });
});
