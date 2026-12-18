/** Activity fact validation. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import { Decimal } from '../src/decimal.js';
import { validateFacts } from '../src/facts.js';
import { meterId, poolId, rateCardId, sourceId } from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import type { ActivityFacts } from '../src/records.js';

const meter = meterId('source-a:units');
const base: ActivityFacts = {
  occurredAt: instant('2024-01-01T00:00:00Z'),
  evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
  measurements: [{ meter, value: Decimal.parse('1') }],
  dimensions: {},
  cost: { kind: 'unknown', reason: 'unknown' },
  funding: { kind: 'unknown', reason: 'unknown' },
  evidenceRank: 0,
};
const registry = new MeterRegistry();
registry.register({ id: meter, unit: 'units', maxScale: 0 });

// core.md 5.1: evidence, distinct measurements, and nonnegative integral rank are required.
it('rejects missing evidence, duplicate meters and invalid rank', () => {
  for (const facts of [
    { ...base, evidence: [] },
    { ...base, measurements: [...base.measurements, ...base.measurements] },
    { ...base, evidenceRank: -1 },
  ]) {
    expect(() => {
      validateFacts(facts, registry);
    }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
  }
});

// core.md 5.1: malformed elements and undeclared fields fail with an accounting error.
it('rejects malformed elements and extra fields', () => {
  const evidenceWithExtra = [...base.evidence];
  Object.assign(evidenceWithExtra, { extra: true });
  for (const input of [
    { ...base, evidence: [null] },
    { ...base, evidence: evidenceWithExtra },
    { ...base, measurements: [null] },
    { ...base, extra: 'unexpected' },
    { ...base, dimensions: new Date() },
    { ...base, cost: { kind: 'priced', amounts: [null] } },
    {
      ...base,
      cost: {
        kind: 'priced',
        amounts: [
          {
            amount: Decimal.parse('1'),
            currency: 'ABC',
            basis: 'reported',
            rateCard: null,
          },
        ],
      },
    },
    {
      ...base,
      cost: {
        kind: 'priced',
        amounts: [
          {
            amount: Decimal.parse('1'),
            currency: 'ABC',
            basis: 'reported',
            rateCard: { id: 'source-a:rate', version: 1 },
          },
        ],
      },
    },
    { ...base, funding: { kind: 'drawn', draws: [null] } },
  ]) {
    expect(() => {
      validateFacts(input as unknown as ActivityFacts, registry);
    }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
  }
});

// core.md 5.1: evidence references and rate-card versions are strings, including empty strings.
it('accepts empty evidence references and rate-card versions', () => {
  expect(() => {
    validateFacts(
      {
        ...base,
        evidence: [{ source: sourceId('source-a:log'), ref: '' }],
        cost: {
          kind: 'priced',
          amounts: [
            {
              amount: Decimal.parse('1'),
              currency: 'ABC',
              basis: 'reported',
              rateCard: { id: rateCardId('source-a:rate'), version: '' },
            },
          ],
        },
      },
      registry,
    );
  }).not.toThrow();
});

// core.md 5.1: included cost has zero marginal amount.
it('rejects nonzero included cost', () => {
  expect(() => {
    validateFacts(
      {
        ...base,
        cost: {
          kind: 'priced',
          amounts: [
            { amount: Decimal.parse('1'), currency: 'ABC', basis: 'included' },
          ],
        },
      },
      registry,
    );
  }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
  expect(() => {
    validateFacts(
      {
        ...base,
        cost: {
          kind: 'priced',
          amounts: [
            { amount: Decimal.parse('0'), currency: 'ABC', basis: 'included' },
            { amount: Decimal.parse('3'), currency: 'ABC', basis: 'reported' },
          ],
        },
      },
      registry,
    );
  }).not.toThrow();
});

// core.md 5.1: dimension keys and values are Unicode NFC.
it('rejects non-NFC dimensions', () => {
  expect(() => {
    validateFacts({ ...base, dimensions: { key: 'e\u0301' } }, registry);
  }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
});

// core.md 2 and 5.1: namespaced pseudo-currency identifiers are NFC.
it('rejects a non-NFC pseudo-currency', () => {
  expect(() => {
    validateFacts(
      {
        ...base,
        cost: {
          kind: 'priced',
          amounts: [
            {
              amount: Decimal.parse('1'),
              currency: 'source-a:e\u0301',
              basis: 'reported',
            },
          ],
        },
      },
      registry,
    );
  }).toThrow(expect.objectContaining({ code: 'InvalidId' }));
});

// core.md 5.1 and 5.3: missing fact containers are invalid activities rather than native errors.
it('rejects missing facts and missing cost or funding containers', () => {
  for (const input of [
    undefined,
    { ...base, cost: undefined },
    { ...base, funding: undefined },
  ]) {
    expect(() => {
      validateFacts(input as unknown as ActivityFacts, registry);
    }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
  }
});

// core.md 5.1: priced amounts are nonnegative and unique per currency and basis.
it('rejects empty, negative or duplicated priced amounts', () => {
  const amount = {
    amount: Decimal.parse('1'),
    currency: 'ABC',
    basis: 'reported' as const,
  };
  for (const amounts of [
    [],
    [{ ...amount, amount: Decimal.parse('-1') }],
    [amount, amount],
  ]) {
    expect(() => {
      validateFacts({ ...base, cost: { kind: 'priced', amounts } }, registry);
    }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
  }
});

// core.md 5.1: a currency must be an ISO-style code or a namespaced pseudo-currency.
it('rejects malformed currency identifiers', () => {
  expect(() => {
    validateFacts(
      {
        ...base,
        cost: {
          kind: 'priced',
          amounts: [
            {
              amount: Decimal.parse('1'),
              currency: 'not a currency',
              basis: 'reported',
            },
          ],
        },
      },
      registry,
    );
  }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
});

// core.md 5.1: draws are positive and unique per pool and unit.
it('rejects zero and duplicate draws', () => {
  const draw = {
    pool: poolId('project:pool'),
    unit: 'units',
    amount: Decimal.parse('1'),
  };
  for (const draws of [
    [{ ...draw, amount: Decimal.parse('0') }],
    [draw, draw],
  ]) {
    expect(() => {
      validateFacts({ ...base, funding: { kind: 'drawn', draws } }, registry);
    }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
  }
});

// core.md 5.1: an unpriced activity requires a measurement.
it('rejects unknown cost with no measurements', () => {
  expect(() => {
    validateFacts({ ...base, measurements: [] }, registry);
  }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
});
