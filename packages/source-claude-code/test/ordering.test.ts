/** Completeness ordering for observations of the same native message. */
import { expect, it } from 'vitest';
import fc from 'fast-check';
import { compareObservations } from '../src/index.js';

// sources.md 2: completion, output, total, and UUID are compared in order.
it('uses each ordering key only after the preceding keys tie', () => {
  const partial = {
    complete: false,
    output: 100,
    total: 100n,
    uuid: 'record-z',
  };
  const complete = { complete: true, output: 1, total: 1n, uuid: 'record-a' };
  expect(compareObservations(complete, partial)).toBeGreaterThan(0);
  expect(
    compareObservations({ ...complete, output: 2 }, complete),
  ).toBeGreaterThan(0);
  expect(
    compareObservations({ ...complete, total: 2n }, complete),
  ).toBeGreaterThan(0);
  expect(
    compareObservations({ ...complete, uuid: 'record-b' }, complete),
  ).toBeGreaterThan(0);
});

// sources.md 2: output takes precedence over total when they disagree.
it('prefers higher output even when the other observation has higher total', () => {
  const a = { complete: true, output: 4, total: 5n, uuid: 'record-a' };
  const b = { complete: true, output: 3, total: 100n, uuid: 'record-z' };
  expect(compareObservations(a, b)).toBeGreaterThan(0);
});

// sources.md 2: the comparison has the antisymmetry needed for order independence.
it('compares in opposite directions consistently', () => {
  const observation = fc.record({
    complete: fc.boolean(),
    output: fc.nat(),
    total: fc.bigInt({ min: 0n, max: 100000n }),
    uuid: fc.string(),
  });
  fc.assert(
    fc.property(observation, observation, (a, b) => {
      expect(
        Math.sign(compareObservations(a, b)) +
          Math.sign(compareObservations(b, a)),
      ).toBe(0);
    }),
  );
});
