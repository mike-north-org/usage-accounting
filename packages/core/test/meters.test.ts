/** Meter and measurement contracts. @see ../../../docs/spec/core.md */
import { describe, expect, it } from 'vitest';
import { Decimal } from '../src/decimal.js';
import { meterId } from '../src/ids.js';
import { MeterRegistry } from '../src/meters.js';
import {
  correctionRevision,
  decodeRecord,
  encodeRecord,
} from '../src/records.js';
import { activityId, sourceId } from '../src/ids.js';
import { instant } from '../src/instant.js';

describe('meters', () => {
  const id = meterId('source-a:requests');
  // core.md 4: a quantity is checked using one captured value.
  it('validates the first value returned by a quantity getter', () => {
    const meters = new MeterRegistry();
    meters.register({ id, unit: 'requests', maxScale: 0 });
    let reads = 0;
    const quantity = {
      meter: id,
      get value() {
        return Decimal.parse(++reads === 1 ? '1.25' : '1');
      },
    };
    expect(() => {
      meters.validate(quantity);
    }).toThrow(expect.objectContaining({ code: 'ScaleExceeded' }));
    expect(reads).toBe(1);
  });
  // core.md 4: malformed getter-backed meter definitions use an accounting error.
  it('rejects a throwing meter getter with an accounting error', () => {
    const meters = new MeterRegistry();
    const definition = {
      id,
      get unit(): string {
        throw new Error('unavailable');
      },
      maxScale: 0,
    };
    expect(() => {
      meters.register(definition);
    }).toThrow(expect.objectContaining({ code: 'MeterConflict' }));
    expect(meters.get(id)).toBeUndefined();
  });
  // core.md 4: declared precision applies even when a meter uses prototype getters.
  it('retains definitions supplied by prototype getters', () => {
    const meters = new MeterRegistry();
    class Definition {
      get id() {
        return id;
      }
      get unit() {
        return 'requests';
      }
      get maxScale() {
        return 0;
      }
    }
    meters.register(new Definition());
    expect(meters.get(id)).toEqual({ id, unit: 'requests', maxScale: 0 });
    expect(() => {
      meters.validate({ meter: id, value: Decimal.parse('1.25') });
    }).toThrow(expect.objectContaining({ code: 'ScaleExceeded' }));
  });
  // core.md 4: identical registrations are no-ops; different definitions conflict.
  it('preserves a single definition per identifier', () => {
    const meters = new MeterRegistry();
    meters.register({ id, unit: 'requests', maxScale: 0 });
    meters.register({ id, unit: 'requests', maxScale: 0 });
    expect(() => {
      meters.register({ id, unit: 'items', maxScale: 0 });
    }).toThrow(expect.objectContaining({ code: 'MeterConflict' }));
  });
  // core.md 4: unknown meters, excess precision, and negative consumption are rejected.
  it('validates measured quantities without rounding', () => {
    const meters = new MeterRegistry();
    expect(() => {
      meters.validate({ meter: id, value: Decimal.parse('1') });
    }).toThrow(expect.objectContaining({ code: 'UnknownMeter' }));
    meters.register({ id, unit: 'requests', maxScale: 0 });
    expect(() => {
      meters.validate({ meter: id, value: Decimal.parse('0.1') });
    }).toThrow(expect.objectContaining({ code: 'ScaleExceeded' }));
    expect(() => {
      meters.validate({ meter: id, value: Decimal.parse('-1') });
    }).toThrow(expect.objectContaining({ code: 'NegativeQuantity' }));
    expect(() => {
      meters.validate({ meter: id, value: Decimal.parse('1.0') });
    }).not.toThrow();
  });
});

// core.md 4: meter units and quantity values have the declared runtime types.
it('rejects a non-string unit and non-decimal quantity', () => {
  const registry = new MeterRegistry();
  const id = meterId('source-a:units');
  expect(() => {
    registry.register(
      null as unknown as Parameters<typeof registry.register>[0],
    );
  }).toThrow(expect.objectContaining({ code: 'MeterConflict' }));
  expect(() => {
    registry.register({ id, unit: 1 as unknown as string, maxScale: 0 });
  }).toThrow(expect.objectContaining({ code: 'MeterConflict' }));
  registry.register({ id, unit: 'units', maxScale: 0 });
  expect(() => {
    registry.validate({ meter: id, value: '1' as unknown as Decimal });
  }).toThrow(expect.objectContaining({ code: 'InvalidActivity' }));
});

// core.md 4: normalized measurement scale survives a JSON round trip.
it('preserves normalized precision through the codec', () => {
  const registry = new MeterRegistry();
  const id = meterId('source-a:time');
  registry.register({ id, unit: 'units', maxScale: 1 });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [{ meter: id, value: Decimal.parse('1.20') }],
    dimensions: {},
    cost: { kind: 'unknown' as const, reason: 'unknown' },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const decoded = decodeRecord(
    JSON.parse(
      JSON.stringify(
        encodeRecord({
          kind: 'revision',
          lineId: activityId('source-a:one'),
          revision: correctionRevision(1),
          correctionKey: 'fix-1',
          facts,
        }),
      ),
    ),
  );
  if (decoded.kind !== 'revision') throw new Error('Unexpected record');
  const quantity = decoded.facts.measurements[0];
  if (!quantity) throw new Error('Missing quantity');
  expect(quantity.value.scale).toBe(1);
  expect(() => {
    registry.validate(quantity);
  }).not.toThrow();
});
