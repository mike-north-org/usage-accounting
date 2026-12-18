/** Identifier and timestamp contracts. @see ../../../docs/spec/core.md */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  activityId,
  costObjectId,
  ledgerId,
  meterId,
  namespaceOf,
  poolId,
  rateCardId,
  sourceId,
} from '../src/ids.js';
import { instant } from '../src/instant.js';

describe('identifiers', () => {
  // core.md 2: identifiers are primitive strings in Unicode NFC.
  it('rejects non-string and non-NFC identifiers', () => {
    expect(() => activityId(['source-a:one'] as unknown as string)).toThrow(
      expect.objectContaining({ code: 'InvalidId' }),
    );
    expect(() => activityId('source-a:e\u0301')).toThrow(
      expect.objectContaining({ code: 'InvalidId' }),
    );
  });
  // core.md 2: every namespaced identifier constructor validates the same grammar.
  it.each([activityId, costObjectId, meterId, poolId, rateCardId, sourceId])(
    'validates each namespaced id kind',
    (makeId) => {
      expect(makeId('source-a:one/two')).toBe('source-a:one/two');
      expect(() => makeId('INVALID:value')).toThrow(
        expect.objectContaining({ code: 'InvalidId' }),
      );
    },
  );
  // core.md 2: the first colon separates the namespace from the local part.
  it('accepts a local part containing colons and slashes', () => {
    expect(namespaceOf(activityId('source-a.part:session:1/item'))).toBe(
      'source-a.part',
    );
  });
  // core.md 2: identifiers reject malformed namespaces and whitespace in the local part.
  it.each(['A:x', 'a..b:x', 'a:', 'a:x y', ':x', 'a:x\n'])(
    'rejects %s',
    (value) => {
      expect(() => activityId(value)).toThrow(
        expect.objectContaining({ code: 'InvalidId' }),
      );
    },
  );
  // core.md 2: ledger identifiers are plain lowercase names.
  it('validates ledger names', () => {
    expect(ledgerId('ledger-1')).toBe('ledger-1');
    expect(() => ledgerId('a:b')).toThrow(
      expect.objectContaining({ code: 'InvalidId' }),
    );
  });
  // core.md 2: formatted names preserve their namespace.
  it('round trips namespace and local parts', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc
            .array(fc.constantFrom('a', 'b', '0', '-', '9'), {
              minLength: 0,
              maxLength: 6,
            })
            .map((parts) => `a${parts.join('')}`),
          { minLength: 1, maxLength: 4 },
        ),
        fc.array(fc.constantFrom('a', 'b', '0', ':', '/', '-', 'é'), {
          minLength: 1,
          maxLength: 20,
        }),
        (segments, local) => {
          const namespace = segments.join('.');
          const expected = `${namespace}:${local.join('')}`;
          const id = activityId(expected);
          expect(namespaceOf(id)).toBe(namespace);
          expect(id).toBe(expected);
        },
      ),
      { seed: 44 },
    );
  });
});

describe('instants', () => {
  // core.md 3.2: non-string values cannot be coerced into valid timestamps.
  it('rejects non-string instants', () => {
    expect(() =>
      instant(['2024-01-01T00:00:00Z'] as unknown as string),
    ).toThrow(expect.objectContaining({ code: 'InvalidInstant' }));
  });
  // core.md 3.2: equivalent times have a canonical millisecond representation.
  it('normalizes fractional seconds', () => {
    expect(instant('2024-02-29T01:02:03Z')).toBe('2024-02-29T01:02:03.000Z');
    expect(instant('2024-02-29T01:02:03.1Z')).toBe('2024-02-29T01:02:03.100Z');
  });
  // core.md 3.2: impossible dates and excess precision are invalid.
  it.each([
    '2023-02-29T00:00:00Z',
    '2024-01-01T24:00:00Z',
    '2024-01-01T00:00:00.0001Z',
  ])('rejects %s', (value) => {
    expect(() => instant(value)).toThrow(
      expect.objectContaining({ code: 'InvalidInstant' }),
    );
  });
});
