/** Source write authority. @see ../../../docs/spec/core.md */
import { expect, it, vi } from 'vitest';
import { createBooks } from '../src/books.js';
import { Decimal } from '../src/decimal.js';
import {
  activityId,
  costObjectId,
  ledgerId,
  meterId,
  sourceId,
} from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import { MemoryCostObjectDirectory } from '../src/testing/directory.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';
import { FakeClock } from '../src/testing/clock.js';
import {
  correctionRevision,
  decodeRecord,
  encodeRecord,
} from '../src/records.js';
import { Gate, PausableIndex, PausableLedger } from './pausable-ports.js';

// core.md 5.3 and 6.1: indexed evidence is captured once into a plain array before authority checks.
it('rejects outside evidence hidden by an array subclass for record and correction', async () => {
  const index = new MemoryIdentityIndex();
  const lookup = vi.spyOn(index, 'lookup');
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const own = { source: sourceId('source-a:log'), ref: 'one' };
  const foreign = { source: sourceId('source-b:log'), ref: 'one' };
  class Evidence extends Array<typeof own> {
    override [Symbol.iterator]() {
      return [own].values();
    }
  }
  const evidence = new Evidence(foreign);
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence,
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const id = activityId('source-a:one');
  await expect(source.record({ id, hints: [], facts })).rejects.toMatchObject({
    code: 'OutsideAuthority',
  });
  await expect(
    source.correct({ lineId: id, revision: 1, correctionKey: 'fix', facts }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  let reads = 0;
  const changing = [own];
  Object.defineProperty(changing, '0', {
    enumerable: true,
    get: () => (++reads === 1 ? foreign : own),
  });
  await expect(
    source.record({ id, hints: [], facts: { ...facts, evidence: changing } }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  expect(reads).toBe(1);
  expect(lookup).not.toHaveBeenCalled();
  expect(await ledger.head()).toBe(-1);
});

// core.md 5.1: dimensions are string-valued data and cannot hide lossy fields.
it('rejects hidden dimension values before accessing the index', async () => {
  const index = new MemoryIdentityIndex();
  const lookup = vi.spyOn(index, 'lookup');
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const dimensions = Object.defineProperty({}, 'hidden', { value: 42 });
  await expect(
    source.record({
      id: activityId('source-a:one'),
      hints: [],
      facts: {
        occurredAt: instant('2024-01-01T00:00:00Z'),
        evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
        measurements: [],
        dimensions,
        cost: {
          kind: 'priced',
          amounts: [
            { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
          ],
        },
        funding: { kind: 'unknown', reason: 'unknown' },
        evidenceRank: 0,
      },
    }),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  expect(lookup).not.toHaveBeenCalled();
});

// core.md 6.1: malformed correction commands fail before port access.
it('rejects a nonnumeric correction revision before lookup', async () => {
  const index = new MemoryIdentityIndex();
  const lookup = vi.spyOn(index, 'lookup');
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await expect(
    source.correct({
      lineId: activityId('source-a:one'),
      revision: '1' as unknown as number,
      correctionKey: 'fix',
      facts,
    }),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  expect(lookup).not.toHaveBeenCalled();
});

// core.md 5.3 and 10.2: an intent crosses into the index as immutable canonical data.
it('passes a frozen parsed intent to the identity port', async () => {
  const index = new MemoryIdentityIndex();
  const claim = index.claim.bind(index);
  vi.spyOn(index, 'claim').mockImplementation(async (keys, proposal, scope) => {
    expect(Object.isFrozen(proposal)).toBe(true);
    expect(Object.isFrozen(proposal.intent)).toBe(true);
    expect(Object.isFrozen(proposal.intent.facts)).toBe(true);
    return claim(keys, proposal, scope);
  });
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  await source.record({
    id: activityId('source-a:one'),
    hints: [],
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [
          { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
        ],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  });
});

// core.md 10.2: malformed adapter intents are rejected before a line is read.
it('rejects an invalid intent returned by the identity adapter', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  await source.record({
    id,
    hints: [],
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [
          { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
        ],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  });
  const entry = await index.lookup(id);
  if (!entry) throw new Error('Missing entry');
  const malformed = {
    ...entry,
    intent: {
      ...entry.intent,
      facts: {
        ...entry.intent.facts,
        cost: {
          kind: 'priced',
          amounts: [{ amount: 42, currency: 'ABC', basis: 'reported' }],
        },
      },
    },
  } as unknown as typeof entry;
  vi.spyOn(index, 'lookup').mockResolvedValue(malformed);
  const read = vi.spyOn(ledger, 'readLine');
  await expect(source.line(id)).rejects.toMatchObject({
    code: 'InvalidRecord',
  });
  expect(read).not.toHaveBeenCalled();
});

// core.md 10.1: adapter data is validated before becoming an effective line.
it('rejects a lossy amount returned by a ledger adapter', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  await source.record({
    id,
    hints: [],
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [
          { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
        ],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  });
  const entries = await ledger.readLine(id);
  const first = entries[0];
  if (!first || first.record.kind !== 'revision')
    throw new Error('Missing initial revision');
  const malformed = {
    ...first,
    record: {
      ...first.record,
      facts: {
        ...first.record.facts,
        cost: {
          kind: 'priced',
          amounts: [{ amount: 42, currency: 'ABC', basis: 'reported' }],
        },
      },
    },
  } as unknown as typeof first;
  vi.spyOn(ledger, 'readLine').mockResolvedValue([malformed]);
  await expect(source.line(id)).rejects.toMatchObject({
    code: 'InvalidRecord',
  });
});

// core.md 5.3: record commands accept declared getter-backed values as plain data.
it('records a getter-backed command with the same facts as a plain command', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  class Command {
    get id() {
      return activityId('source-a:one');
    }
    get hints() {
      return [];
    }
    get facts() {
      return facts;
    }
  }
  expect(await source.record(new Command())).toMatchObject({
    status: 'created',
    line: { facts },
  });
});

// core.md 4 and 5.3: a source enforces a getter-backed meter's declared precision.
it('enforces getter-backed meter precision through record', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = meterId('source-a:units');
  class Definition {
    get id() {
      return id;
    }
    get unit() {
      return 'units';
    }
    get maxScale() {
      return 0;
    }
  }
  source.meters.register(new Definition());
  await expect(
    source.record({
      id: activityId('source-a:one'),
      hints: [],
      facts: {
        occurredAt: instant('2024-01-01T00:00:00Z'),
        evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
        measurements: [{ meter: id, value: Decimal.parse('1.25') }],
        dimensions: {},
        cost: { kind: 'unknown', reason: 'unknown' },
        funding: { kind: 'unknown', reason: 'unknown' },
        evidenceRank: 0,
      },
    }),
  ).rejects.toMatchObject({ code: 'ScaleExceeded' });
  expect(await ledger.head()).toBe(-1);
});

// core.md 12: a source's directory view cannot mutate the composer's snapshot.
it('parses getter-backed directory information into a frozen declared shape', async () => {
  const directory = new MemoryCostObjectDirectory();
  const id = costObjectId('project:one');
  class Info {
    extra = 'ignored';
    get id() {
      return id;
    }
    get createdAtVersion() {
      return 0;
    }
    get retired() {
      return false;
    }
    get label() {
      return 'Example';
    }
  }
  vi.spyOn(directory, 'get').mockResolvedValue(new Info());
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const info = await source.costObjects.get(id, 0);
  expect(info).toEqual({
    id,
    createdAtVersion: 0,
    retired: false,
    label: 'Example',
  });
  expect(Object.isFrozen(info)).toBe(true);
});

it('detaches directory information exposed to sources', async () => {
  const directory = new MemoryCostObjectDirectory();
  const id = costObjectId('project:one');
  const info = { id, createdAtVersion: 0, retired: true };
  vi.spyOn(directory, 'get').mockResolvedValue(info);
  vi.spyOn(directory, 'resolve').mockResolvedValue(id);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const exposed = await source.costObjects.get(id, 0);
  expect(exposed).toEqual(info);
  expect(Reflect.set(exposed as object, 'retired', false)).toBe(false);
  expect(info.retired).toBe(true);
  expect((await source.costObjects.get(id, 0))?.retired).toBe(true);
  const result = await source.record({
    id: activityId('source-a:one'),
    hints: [],
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [
          { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
        ],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  });
  expect(result.status !== 'ambiguous' && result.line.destination).toEqual({
    kind: 'suspense',
  });
});

// core.md 5.1, 5.3 and 6.1: malformed facts fail before either write touches ports.
it.each(['currency', 'basis', 'unit'] as const)(
  'rejects a malformed %s before accessing ports',
  async (field) => {
    const index = new MemoryIdentityIndex();
    const lookup = vi.spyOn(index, 'lookup');
    const claim = vi.spyOn(index, 'claim');
    const ledger = new MemoryLedger(ledgerId('ledger-a'));
    const append = vi.spyOn(ledger, 'appendIfAbsent');
    const books = createBooks({
      ledgers: [ledger],
      index,
      directory: new MemoryCostObjectDirectory(),
      routes: { entries: [], default: ledger.id },
      meters: new MeterRegistry(),
      clock: { now: () => instant('2024-01-01T00:00:00Z') },
    });
    const source = books.source({
      sources: [sourceId('source-a:log')],
      namespaces: ['source-a'],
    });
    const price = {
      amount: Decimal.parse('1'),
      currency: field === 'currency' ? 1 : 'ABC',
      basis: field === 'basis' ? 1n : 'reported',
    };
    const facts = {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: { kind: 'priced', amounts: [price] },
      funding:
        field === 'unit'
          ? {
              kind: 'drawn',
              draws: [
                { pool: 'project:pool', unit: 1n, amount: Decimal.parse('1') },
              ],
            }
          : { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    } as unknown as import('../src/records.js').ActivityFacts;
    const id = activityId('source-a:one');
    const rule = field === 'unit' ? 'draw' : 'priced amount';
    await expect(source.record({ id, hints: [], facts })).rejects.toMatchObject(
      { code: 'InvalidActivity', details: { rule } },
    );
    await expect(
      source.correct({ lineId: id, revision: 1, correctionKey: 'fix', facts }),
    ).rejects.toMatchObject({ code: 'InvalidActivity', details: { rule } });
    expect(lookup).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
    expect(append).not.toHaveBeenCalled();
  },
);

// core.md 5.3 and 12.2: unauthorized evidence, identifiers, and hints fail before ports.
it('rejects unowned identifiers, evidence and hints', async () => {
  const index = new MemoryIdentityIndex();
  const lookup = vi.spyOn(index, 'lookup');
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await expect(
    source.record({ id: activityId('source-b:one'), hints: [], facts }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  await expect(
    source.record({
      id: activityId('source-a:one'),
      hints: [
        {
          kind: 'source-b:session',
          value: 'one',
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
      facts,
    }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  await expect(
    source.correct({
      lineId: activityId('source-a:one'),
      correctionKey: 'fix',
      revision: 1,
      facts: {
        ...facts,
        evidence: [{ source: sourceId('source-b:log'), ref: 'one' }],
      },
    }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  expect(lookup).not.toHaveBeenCalled();
});

// core.md 5.3: a resolver cannot mutate the validated hint snapshot.
it('passes immutable hints to the resolver', async () => {
  const directory = new MemoryCostObjectDirectory();
  const target = costObjectId('project:one');
  const other = costObjectId('project:other');
  await directory.create(target);
  await directory.create(other);
  const at = instant('2024-01-01T00:00:00Z');
  const end = instant('2024-02-01T00:00:00Z');
  await directory.mapHint('source-a:session', 'one', target, at, end);
  await directory.mapHint('source-a:session', 'two', other, at, end);
  const resolve = directory.resolve.bind(directory);
  vi.spyOn(directory, 'resolve').mockImplementationOnce(
    async (hints, time, version, source) => {
      expect(Reflect.set(hints[0] ?? {}, 'value', 'two')).toBe(false);
      return resolve(hints, time, version, source);
    },
  );
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => at },
  });
  const result = await books
    .source({ sources: [sourceId('source-a:log')], namespaces: ['source-a'] })
    .record({
      id: activityId('source-a:one'),
      hints: [{ kind: 'source-a:session', value: 'one', at }],
      facts: {
        occurredAt: at,
        evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
        measurements: [],
        dimensions: {},
        cost: {
          kind: 'priced',
          amounts: [
            { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
          ],
        },
        funding: { kind: 'unknown', reason: 'unknown' },
        evidenceRank: 0,
      },
    });
  expect(result.status !== 'ambiguous' && result.line.destination).toEqual({
    kind: 'cost-object',
    id: target,
  });
});

// core.md 6.1: a correction whose append committed before a lost response replays successfully.
it('replays a correction whose stored price retains an undefined optional', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await source.record({ id, hints: [], facts });
  const withOptional = {
    ...facts,
    cost: {
      kind: 'priced' as const,
      amounts: [{ ...facts.cost.amounts[0], rateCard: undefined }],
    },
  } as unknown as typeof facts;
  await ledger.appendIfAbsent({
    kind: 'revision',
    lineId: id,
    revision: correctionRevision(1),
    correctionKey: 'fix',
    facts: withOptional,
  });
  expect(
    (
      await source.correct({
        lineId: id,
        revision: 1,
        correctionKey: 'fix',
        facts: withOptional,
      })
    ).revision,
  ).toBe(1);
});

it('recovers a correction after its committed response is lost', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const options = {
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  };
  const grant = {
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  };
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const source = createBooks(options).source(grant);
  await source.record({ id, hints: [], facts });
  const append = ledger.appendIfAbsent.bind(ledger);
  vi.spyOn(ledger, 'appendIfAbsent').mockImplementationOnce(async (record) => {
    await append(
      decodeRecord(JSON.parse(JSON.stringify(encodeRecord(record)))),
    );
    throw new Error('response lost');
  });
  const command = {
    lineId: id,
    revision: 1,
    correctionKey: 'fix',
    facts: {
      ...facts,
      dimensions: { version: 'corrected' },
      cost: {
        kind: 'priced' as const,
        amounts: [
          {
            amount: Decimal.parse('1'),
            currency: 'ABC',
            basis: 'reported',
            rateCard: undefined,
          },
        ],
      },
    },
  } as unknown as Parameters<typeof source.correct>[0];
  await expect(source.correct(command)).rejects.toThrow('response lost');
  vi.spyOn(ledger, 'appendIfAbsent').mockRejectedValue(
    new Error('unavailable'),
  );
  const replay = await createBooks(options).source(grant).correct(command);
  expect(replay.revision).toBe(1);
  expect(replay.facts.dimensions).toEqual({ version: 'corrected' });
  expect(await ledger.head()).toBe(1);
});

// core.md 5.3 and 13.3: a lost response after commit replays the stored facts without duplication.
it('recovers a committed record after the response is lost', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new MemoryCostObjectDirectory();
  const options = {
    ledgers: [ledger],
    index,
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  };
  const grant = {
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  };
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'original' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('7'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const append = ledger.appendIfAbsent.bind(ledger);
  vi.spyOn(ledger, 'appendIfAbsent').mockImplementationOnce(async (record) => {
    await append(record);
    throw new Error('response lost');
  });
  await expect(
    createBooks(options).source(grant).record({ id, hints: [], facts }),
  ).rejects.toThrow('response lost');
  const books = createBooks(options);
  const retry = await books.source(grant).record({
    id,
    hints: [],
    facts: {
      ...facts,
      evidence: [{ source: sourceId('source-a:log'), ref: 'retry' }],
    },
  });
  expect(retry.status).toBe('existing');
  expect(
    retry.status !== 'ambiguous' && retry.line.facts.evidence[0]?.ref,
  ).toBe('original');
  expect(await ledger.head()).toBe(0);
  const report = await books.report(await books.cut(), {
    asOf: instant('2024-01-01T00:00:00Z'),
  });
  expect(report.suspense.lines).toBe(1);
  expect(report.suspense.money[0]?.amount.toString()).toBe('7');
});

// core.md 5.2 and 5.3: malformed alias and hint shapes fail before any claim.
it('rejects malformed aliases and hints with accounting errors', async () => {
  const index = new MemoryIdentityIndex();
  const lookup = vi.spyOn(index, 'lookup');
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const id = activityId('source-a:one');
  const malformed = [
    { id, aliases: 1, hints: [], facts },
    { id, hints: [null], facts },
    {
      id,
      hints: [
        {
          kind: 'source-a:hint',
          value: 'one',
          at: instant('2024-01-01T00:00:00Z'),
          extra: true,
        },
      ],
      facts,
    },
  ];
  for (const input of malformed)
    await expect(
      source.record(input as unknown as Parameters<typeof source.record>[0]),
    ).rejects.toMatchObject({ code: 'InvalidActivity' });
  expect(lookup).not.toHaveBeenCalled();
});

// core.md 5.3 and 12.2: record authority precedes full measurement validation.
it('checks every record namespace before unknown-meter validation', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [
      { meter: meterId('source-a:missing'), value: Decimal.parse('1') },
    ],
    dimensions: {},
    cost: { kind: 'unknown' as const, reason: 'unknown' },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await expect(
    source.record({ id: activityId('source-b:one'), hints: [], facts }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  await expect(
    source.record({
      id: activityId('source-a:one'),
      aliases: [activityId('source-b:alias')],
      hints: [],
      facts,
    }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  await expect(
    source.record({
      id: activityId('source-a:one'),
      hints: [
        {
          kind: 'source-b:session',
          value: 'one',
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
      facts,
    }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  expect(await ledger.head()).toBe(-1);
});

// core.md 5.3: malformed cyclic command data produces an accounting error before storage.
it('rejects cyclic command data without a native exception', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const input: Record<string, unknown> = {
    id: activityId('source-a:one'),
    hints: [],
  };
  input.facts = input;
  await expect(
    source.record(input as unknown as Parameters<typeof source.record>[0]),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  expect(await ledger.head()).toBe(-1);
});

// core.md 5.3, 6.1, and 7: commands reject undeclared top-level fields before port access.
it('rejects extra fields on write commands', async () => {
  const index = new MemoryIdentityIndex();
  const lookup = vi.spyOn(index, 'lookup');
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await expect(
    source.record({ id, hints: [], facts, extra: true } as Parameters<
      typeof source.record
    >[0]),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  await expect(
    source.correct({
      lineId: id,
      revision: 1,
      correctionKey: 'fix',
      facts,
      extra: true,
    } as Parameters<typeof source.correct>[0]),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  await expect(
    books.assign({
      lineId: id,
      assignmentId: 'assign',
      costObject: costObjectId('project:one'),
      extra: true,
    } as Parameters<typeof books.assign>[0]),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  expect(lookup).not.toHaveBeenCalled();
});

// core.md 5.1 and 5.3: unrecognized fields cannot disappear during command capture.
it('rejects hidden extra fields before touching ports', async () => {
  const index = new MemoryIdentityIndex();
  const lookup = vi.spyOn(index, 'lookup');
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  Object.defineProperty(facts, 'extra', { value: 'hidden' });
  await expect(
    source.record({ id: activityId('source-a:one'), hints: [], facts }),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  expect(lookup).not.toHaveBeenCalled();
});

// core.md 5.3 and 10.2: an outside mapping installed after lookup cannot gain aliases or completion.
it('does not attach to an outside claim installed before atomic claim', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const a = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const b = books.source({
    sources: [sourceId('source-b:log')],
    namespaces: ['source-b'],
  });
  const facts = (source: ReturnType<typeof sourceId>) => ({
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source, ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  });
  const foreign = activityId('source-b:one');
  const id = activityId('source-a:one');
  const alias = activityId('source-a:alias');
  vi.spyOn(ledger, 'appendIfAbsent').mockRejectedValueOnce(
    new Error('interrupted'),
  );
  await expect(
    b.record({
      id: foreign,
      hints: [],
      facts: facts(sourceId('source-b:log')),
    }),
  ).rejects.toThrow('interrupted');
  const entry = await index.lookup(foreign);
  if (!entry) throw new Error('Missing pending claim');
  let release: () => void = () => {};
  let reached: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const claim = index.claim.bind(index);
  vi.spyOn(index, 'claim').mockImplementationOnce(async (...args) => {
    reached();
    await gate;
    return claim(...args);
  });
  const pending = a.record({
    id,
    aliases: [alias],
    hints: [],
    facts: facts(sourceId('source-a:log')),
  });
  await paused;
  await claim([foreign, id], entry, ['source-b']);
  release();
  await expect(pending).rejects.toMatchObject({ code: 'OutsideAuthority' });
  expect(await index.lookup(alias)).toBeUndefined();
  expect(await ledger.head()).toBe(-1);
  expect(await books.pendingLines()).toHaveLength(1);
});

// core.md 5.3 and 10.2: the claim winner's intent is appended even by a different caller.
it('appends the stored winner when another recorder reaches append first', async () => {
  const index = new PausableIndex(new MemoryIdentityIndex());
  const ledger = new PausableLedger(new MemoryLedger(ledgerId('ledger-a')));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const alias = activityId('source-a:alias');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'first' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const claimGate = new Gate();
  const appendGate = new Gate();
  index.claimGate = claimGate;
  ledger.appendGate = appendGate;
  const first = source.record({ id, aliases: [alias], hints: [], facts });
  await claimGate.reached;
  const second = source.record({
    id,
    hints: [],
    facts: {
      ...facts,
      evidence: [{ source: sourceId('source-a:log'), ref: 'winner' }],
    },
  });
  await appendGate.reached;
  claimGate.release();
  const firstResult = await first;
  appendGate.release();
  const secondResult = await second;
  expect(firstResult.status).toBe('created');
  expect(secondResult.status).toBe('existing');
  expect(
    firstResult.status !== 'ambiguous' &&
      firstResult.line.facts.evidence[0]?.ref,
  ).toBe('winner');
  expect((await index.lookup(alias))?.intent.facts.evidence[0]?.ref).toBe(
    'winner',
  );
  expect(await ledger.head()).toBe(0);
});

// core.md 5.3 and 10.2: an atomic key-set check decides ambiguity when lookups interleave with claims.
// core.md 5.3: ambiguity contains the complete key set at one atomic observation.
it('returns all three lines when claims appear during the lookup pass', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const ids = ['source-a:one', 'source-a:two', 'source-a:three'].map(
    activityId,
  );
  const [first, second, third] = ids;
  if (!first || !second || !third) throw new Error('Missing IDs');
  let release = () => {};
  let reached = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const lookup = index.lookup.bind(index);
  vi.spyOn(index, 'lookup').mockImplementationOnce(async (id) => {
    const result = await lookup(id);
    reached();
    await gate;
    return result;
  });
  const pending = source.record({
    id: first,
    aliases: [second, third],
    hints: [],
    facts,
  });
  await paused;
  for (const id of ids) await source.record({ id, hints: [], facts });
  release();
  expect(await pending).toEqual({
    status: 'ambiguous',
    lineIds: [...ids].sort(),
  });
});

it('reports ambiguity when mappings change between key lookups', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const a = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const b = books.source({
    sources: [sourceId('source-b:log')],
    namespaces: ['source-b'],
  });
  const facts = (source: ReturnType<typeof sourceId>) => ({
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source, ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  });
  const own = activityId('source-a:canonical');
  const foreign = activityId('source-b:canonical');
  const first = activityId('source-a:first');
  const second = activityId('source-a:second');
  await a.record({
    id: own,
    hints: [],
    facts: facts(sourceId('source-a:log')),
  });
  await b.record({
    id: foreign,
    hints: [],
    facts: facts(sourceId('source-b:log')),
  });
  const ownEntry = await index.lookup(own);
  const foreignEntry = await index.lookup(foreign);
  if (!ownEntry || !foreignEntry) throw new Error('Missing claims');
  await index.claim([foreign, second], foreignEntry, ['source-b']);
  const lookup = index.lookup.bind(index);
  let release: () => void = () => {};
  let reached: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    reached = resolve;
  });
  vi.spyOn(index, 'lookup').mockImplementationOnce(async (key) => {
    const result = await lookup(key);
    reached();
    await gate;
    return result;
  });
  const pending = a.record({
    id: first,
    aliases: [second],
    hints: [],
    facts: facts(sourceId('source-a:log')),
  });
  await paused;
  await index.claim([own, first], ownEntry, ['source-a']);
  release();
  expect(await pending).toEqual({
    status: 'ambiguous',
    lineIds: [own, foreign].sort(),
  });
  expect(await ledger.head()).toBe(1);
});

// core.md 7: a concurrent identical assignment remains a replay after retirement.
it.each([false, true])(
  'reconciles a competing assignment after retirement (different: %s)',
  async (different) => {
    const directory = new MemoryCostObjectDirectory();
    const target = costObjectId('project:one');
    await directory.create(target);
    const other = costObjectId('project:other');
    await directory.create(other);
    const ledger = new MemoryLedger(ledgerId('ledger-a'));
    const books = createBooks({
      ledgers: [ledger],
      index: new MemoryIdentityIndex(),
      directory,
      routes: { entries: [], default: ledger.id },
      meters: new MeterRegistry(),
      clock: { now: () => instant('2024-01-01T00:00:00Z') },
    });
    const source = books.source({
      sources: [sourceId('source-a:log')],
      namespaces: ['source-a'],
    });
    const id = activityId('source-a:one');
    await source.record({
      id,
      hints: [],
      facts: {
        occurredAt: instant('2024-01-01T00:00:00Z'),
        evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
        measurements: [],
        dimensions: {},
        cost: {
          kind: 'priced',
          amounts: [
            { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
          ],
        },
        funding: { kind: 'unknown', reason: 'unknown' },
        evidenceRank: 0,
      },
    });
    let release: () => void = () => {};
    let reached: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const version = directory.version.bind(directory);
    vi.spyOn(directory, 'version').mockImplementationOnce(async () => {
      reached();
      await gate;
      return version();
    });
    const command = { lineId: id, assignmentId: 'assign', costObject: target };
    const pending = books.assign(command);
    await paused;
    await books.assign({ ...command, costObject: different ? other : target });
    await directory.retire(target);
    release();
    if (different)
      await expect(pending).rejects.toMatchObject({
        code: 'AssignmentConflict',
      });
    else
      expect((await pending).destination).toEqual({
        kind: 'cost-object',
        id: target,
      });
    expect(await ledger.head()).toBe(1);
  },
);

// core.md 7: an assignment commits the destination validated before a suspended directory call.
it('does not change an assignment while directory validation is pending', async () => {
  const directory = new MemoryCostObjectDirectory();
  const target = costObjectId('project:one');
  await directory.create(target);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  await source.record({
    id,
    hints: [],
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [
          { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
        ],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  });
  let release: () => void = () => {};
  let reached: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const get = directory.get.bind(directory);
  vi.spyOn(directory, 'get').mockImplementationOnce(async (key, version) => {
    reached();
    await gate;
    return get(key, version);
  });
  const command = { lineId: id, assignmentId: 'assign', costObject: target };
  const pending = books.assign(command);
  await paused;
  command.costObject = costObjectId('project:missing');
  release();
  expect((await pending).destination).toEqual({
    kind: 'cost-object',
    id: target,
  });
});

// core.md 3.2 and 10.1: accepted timestamps are canonical before the intent is stored.
it('stores canonical activity, hint and clock timestamps', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const raw = '2024-01-01T00:00:00Z' as ReturnType<typeof instant>;
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => raw },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  await source.record({
    id: activityId('source-a:one'),
    hints: [{ kind: 'source-a:session', value: 'one', at: raw }],
    facts: {
      occurredAt: raw,
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [
          { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
        ],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  });
  const record = (await ledger.readLine(activityId('source-a:one')))[0]?.record;
  expect(record).toMatchObject({
    recordedAt: instant(raw),
    hints: [{ at: instant(raw) }],
    facts: { occurredAt: instant(raw) },
  });
  if (!record) throw new Error('Missing record');
  expect(decodeRecord(encodeRecord(record))).toEqual(record);
});

// core.md 12.2: source handles expose neither clock mutation nor replaceable shared meter validation.
it('isolates clock and meter capabilities from source mutation', async () => {
  const clock = new FakeClock(instant('2024-01-01T00:00:00Z'));
  const meters = new MeterRegistry();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters,
    clock,
  });
  const grant = {
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  };
  const first = books.source(grant);
  const second = books.source(grant);
  expect('set' in first.clock).toBe(false);
  expect(() => {
    Object.assign(first.meters, { validate: () => {} });
  }).toThrow();
  await expect(
    second.record({
      id: activityId('source-a:one'),
      hints: [],
      facts: {
        occurredAt: instant('2024-01-01T00:00:00Z'),
        evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
        measurements: [
          { meter: meterId('source-a:unknown'), value: Decimal.parse('1') },
        ],
        dimensions: {},
        cost: { kind: 'unknown', reason: 'unknown' },
        funding: { kind: 'unknown', reason: 'unknown' },
        evidenceRank: 0,
      },
    }),
  ).rejects.toMatchObject({ code: 'UnknownMeter' });
  expect(clock.now()).toBe(instant('2024-01-01T00:00:00Z'));
});

// core.md 6.1 and 10.1: canonical command encoding is independent of dimension insertion order.
it('replays canonically identical dimensions in another insertion order', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: { a: 'one', 'a\u200D': 'two' },
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await source.record({ id, hints: [], facts });
  await source.correct({
    lineId: id,
    revision: 1,
    correctionKey: 'fix',
    facts,
  });
  expect(
    (
      await source.correct({
        lineId: id,
        revision: 1,
        correctionKey: 'fix',
        facts: { ...facts, dimensions: { 'a\u200D': 'two', a: 'one' } },
      })
    ).revision,
  ).toBe(1);
});

// core.md 2, 6.1 and 7: command keys are nonempty strings before any port access.
it('rejects malformed keys without completing a pending line', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  vi.spyOn(ledger, 'appendIfAbsent').mockRejectedValueOnce(
    new Error('interrupted'),
  );
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await expect(source.record({ id, hints: [], facts })).rejects.toThrow(
    'interrupted',
  );
  const lookup = vi.spyOn(index, 'lookup');
  for (const key of ['', 1 as unknown as string]) {
    await expect(
      source.correct({ lineId: id, revision: 4, correctionKey: key, facts }),
    ).rejects.toMatchObject({ code: 'InvalidActivity' });
    await expect(
      books.assign({
        lineId: id,
        assignmentId: key,
        costObject: costObjectId('project:one'),
      }),
    ).rejects.toMatchObject({ code: 'InvalidActivity' });
  }
  expect(lookup).not.toHaveBeenCalled();
  expect(await ledger.head()).toBe(-1);
  expect(await books.pendingLines()).toHaveLength(1);
});

// core.md 5.3, 6.1, and 7: committed replays do not invoke append.
it('replays committed commands when appends are unavailable', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new MemoryCostObjectDirectory();
  const target = costObjectId('project:one');
  await directory.create(target);
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const input = { id, hints: [], facts };
  const correction = { lineId: id, revision: 1, correctionKey: 'fix', facts };
  const assignment = { lineId: id, assignmentId: 'assign', costObject: target };
  await source.record(input);
  await source.correct(correction);
  await books.assign(assignment);
  const append = vi
    .spyOn(ledger, 'appendIfAbsent')
    .mockRejectedValue(new Error('unavailable'));
  expect((await source.record(input)).status).toBe('existing');
  expect((await source.correct(correction)).revision).toBe(1);
  expect((await books.assign(assignment)).destination).toEqual({
    kind: 'cost-object',
    id: target,
  });
  expect(append).not.toHaveBeenCalled();
});

// core.md 6.1: an in-flight correction commits the facts checked before lookup.
it('snapshots a correction before the index read', async () => {
  const index = new PausableIndex(new MemoryIdentityIndex());
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'original' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await source.record({ id, hints: [], facts });
  const gate = new Gate();
  index.lookupGate = gate;
  const command = { lineId: id, revision: 1, correctionKey: 'fix', facts };
  const pending = source.correct(command);
  await gate.reached;
  facts.evidence[0] = { source: sourceId('source-b:log'), ref: 'changed' };
  gate.release();
  expect((await pending).facts.evidence[0]?.ref).toBe('original');
});

// core.md 5.3 and 12.2: one validated record snapshot determines the claimed line.
it('does not let a caller change an in-flight record after validation', async () => {
  const index = new MemoryIdentityIndex();
  const lookup = index.lookup.bind(index);
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached: () => void = () => {};
  const paused = new Promise<void>((resolve) => {
    reached = resolve;
  });
  vi.spyOn(index, 'lookup').mockImplementationOnce(async (id) => {
    reached();
    await gate;
    return lookup(id);
  });
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const input = {
    id: activityId('source-a:one'),
    hints: [],
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'first' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced' as const,
        amounts: [
          {
            amount: Decimal.parse('1'),
            currency: 'ABC',
            basis: 'reported' as const,
          },
        ],
      },
      funding: { kind: 'unknown' as const, reason: 'unknown' },
      evidenceRank: 0,
    },
  };
  const result = source.record(input);
  await paused;
  input.id = activityId('source-b:foreign');
  input.facts.evidence[0] = {
    source: sourceId('source-a:log'),
    ref: 'changed',
  };
  release();
  const committed = await result;
  expect(committed.status !== 'ambiguous' && committed.line.id).toBe(
    activityId('source-a:one'),
  );
  expect(
    committed.status !== 'ambiguous' && committed.line.facts.evidence[0]?.ref,
  ).toBe('first');
  expect(await index.lookup(activityId('source-b:foreign'))).toBeUndefined();
});

// core.md 12.2: issued grants are unaffected by later caller mutations.
it.each(['namespace', 'source'] as const)(
  'retains the issued %s grant independently',
  async (dimension) => {
    const ledger = new MemoryLedger(ledgerId('ledger-a'));
    const index = new MemoryIdentityIndex();
    const claim = vi.spyOn(index, 'claim');
    const books = createBooks({
      ledgers: [ledger],
      index,
      directory: new MemoryCostObjectDirectory(),
      routes: { entries: [], default: ledger.id },
      meters: new MeterRegistry(),
      clock: { now: () => instant('2024-01-01T00:00:00Z') },
    });
    const grant = {
      sources: [sourceId('source-a:log')],
      namespaces: ['source-a'],
    };
    const source = books.source(grant);
    grant.namespaces.push('source-b');
    grant.sources.push(sourceId('source-b:log'));
    const facts = {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [
        {
          source: sourceId(
            dimension === 'source' ? 'source-b:log' : 'source-a:log',
          ),
          ref: 'one',
        },
      ],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced' as const,
        amounts: [
          {
            amount: Decimal.parse('1'),
            currency: 'ABC',
            basis: 'reported' as const,
          },
        ],
      },
      funding: { kind: 'unknown' as const, reason: 'unknown' },
      evidenceRank: 0,
    };
    await expect(
      source.record({
        id: activityId(
          dimension === 'namespace' ? 'source-b:one' : 'source-a:one',
        ),
        hints: [],
        facts,
      }),
    ).rejects.toMatchObject({ code: 'OutsideAuthority' });
    expect(claim).not.toHaveBeenCalled();
  },
);

// core.md 6.1: a valid correction completes a pending intent before appending its revision.
it('completes a pending line before a valid correction', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  vi.spyOn(ledger, 'appendIfAbsent').mockRejectedValueOnce(
    new Error('interrupted'),
  );
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await expect(source.record({ id, hints: [], facts })).rejects.toThrow(
    'interrupted',
  );
  expect(
    (
      await source.correct({
        lineId: id,
        revision: 1,
        correctionKey: 'fix',
        facts,
      })
    ).revision,
  ).toBe(1);
  expect(await books.pendingLines()).toEqual([]);
});

// core.md 7: the composer completes a pending line before assigning it.
it('completes a pending line before assignment', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new MemoryCostObjectDirectory();
  const target = costObjectId('project:one');
  await directory.create(target);
  vi.spyOn(ledger, 'appendIfAbsent').mockRejectedValueOnce(
    new Error('interrupted'),
  );
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  await expect(
    source.record({
      id,
      hints: [],
      facts: {
        occurredAt: instant('2024-01-01T00:00:00Z'),
        evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
        measurements: [],
        dimensions: {},
        cost: {
          kind: 'priced',
          amounts: [
            { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
          ],
        },
        funding: { kind: 'unknown', reason: 'unknown' },
        evidenceRank: 0,
      },
    }),
  ).rejects.toThrow('interrupted');
  expect(
    (
      await books.assign({
        lineId: id,
        assignmentId: 'assign-1',
        costObject: target,
      })
    ).destination,
  ).toEqual({ kind: 'cost-object', id: target });
  expect(await books.pendingLines()).toEqual([]);
});

// core.md 5.3 and 6.1: an in-scope alias cannot grant authority over an out-of-scope canonical line.
it('rejects a resolved canonical line outside the handle scope', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const owner = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const outsider = books.source({
    sources: [sourceId('source-b:log')],
    namespaces: ['source-b'],
  });
  const id = activityId('source-a:one');
  const alias = activityId('source-b:alias');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await owner.record({ id, hints: [], facts });
  const entry = await index.lookup(id);
  if (!entry) throw new Error('Missing claim');
  await index.claim([id, alias], entry, ['source-a']);
  const otherFacts = {
    ...facts,
    evidence: [{ source: sourceId('source-b:log'), ref: 'one' }],
  };
  await expect(
    outsider.record({ id: alias, hints: [], facts: otherFacts }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  await expect(
    outsider.correct({
      lineId: alias,
      revision: 1,
      correctionKey: 'fix',
      facts: otherFacts,
    }),
  ).rejects.toMatchObject({ code: 'OutsideAuthority' });
  expect(await ledger.head()).toBe(0);
});

// core.md 5.3 and 11: the resolver receives the first evidence source and one version.
it('passes the first evidence source to the directory resolver', async () => {
  const directory = new MemoryCostObjectDirectory();
  const resolve = vi.spyOn(directory, 'resolve');
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log'), sourceId('source-b:log')],
    namespaces: ['source-a'],
  });
  const at = instant('2024-01-01T00:00:00Z');
  await source.record({
    id: activityId('source-a:one'),
    hints: [],
    facts: {
      occurredAt: at,
      evidence: [
        { source: sourceId('source-a:log'), ref: 'one' },
        { source: sourceId('source-b:log'), ref: 'two' },
      ],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced',
        amounts: [
          { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
        ],
      },
      funding: { kind: 'unknown', reason: 'unknown' },
      evidenceRank: 0,
    },
  });
  expect(resolve).toHaveBeenCalledWith([], at, 0, sourceId('source-a:log'));
  expect(resolve).toHaveBeenCalledTimes(1);
  expect(
    (await ledger.readLine(activityId('source-a:one')))[0]?.record,
  ).toMatchObject({ source: sourceId('source-a:log') });
});

// core.md 5.3: completing a pending line uses its stored intent after retirement.
it('completes the original posting after its object retires', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new MemoryCostObjectDirectory();
  const target = costObjectId('project:one');
  await directory.create(target);
  await directory.mapHint(
    'source-a:session',
    'one',
    target,
    instant('2024-01-01T00:00:00Z'),
    instant('2024-02-01T00:00:00Z'),
  );
  vi.spyOn(ledger, 'appendIfAbsent').mockRejectedValueOnce(
    new Error('interrupted'),
  );
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'first' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const hints = [
    {
      kind: 'source-a:session',
      value: 'one',
      at: instant('2024-01-01T00:00:00Z'),
    },
  ];
  await expect(source.record({ id, hints, facts })).rejects.toThrow(
    'interrupted',
  );
  await directory.retire(target);
  const result = await source.record({ id, hints: [], facts });
  expect(result.status).toBe('created');
  expect(result.status !== 'ambiguous' && result.line.destination).toEqual({
    kind: 'cost-object',
    id: target,
  });
});

// core.md 5.3: racing records commit the first claimed intent, regardless of append order.
it('returns the same claimed facts to racing recorders', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'first' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  const results = await Promise.all([
    source.record({ id, hints: [], facts }),
    source.record({
      id,
      hints: [],
      facts: {
        ...facts,
        evidence: [{ source: sourceId('source-a:log'), ref: 'second' }],
      },
    }),
  ]);
  expect(results.filter((result) => result.status === 'created')).toHaveLength(
    1,
  );
  expect(
    results.map(
      (result) =>
        result.status !== 'ambiguous' && result.line.facts.evidence[0]?.ref,
    ),
  ).toEqual(['first', 'first']);
});

// core.md 6.1 and 6.3: invalid correction facts leave a pending intent untouched.
it('does not complete a pending line for an unknown correction meter', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  vi.spyOn(ledger, 'appendIfAbsent').mockRejectedValueOnce(
    new Error('interrupted'),
  );
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'first' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await expect(source.record({ id, hints: [], facts })).rejects.toThrow(
    'interrupted',
  );
  const lookup = vi.spyOn(index, 'lookup');
  await expect(
    source.correct({
      lineId: id,
      revision: 1,
      correctionKey: 'fix',
      facts: {
        ...facts,
        measurements: [
          { meter: meterId('source-a:unknown'), value: Decimal.parse('1') },
        ],
      },
    }),
  ).rejects.toMatchObject({ code: 'UnknownMeter' });
  source.meters.register({
    id: meterId('source-a:unknown'),
    unit: 'units',
    maxScale: 0,
  });
  await expect(
    source.correct({
      lineId: id,
      revision: 1,
      correctionKey: 'fix',
      facts: {
        ...facts,
        measurements: [
          { meter: meterId('source-a:unknown'), value: Decimal.parse('0.1') },
        ],
      },
    }),
  ).rejects.toMatchObject({ code: 'ScaleExceeded' });
  expect(lookup).not.toHaveBeenCalled();
  expect(await ledger.head()).toBe(-1);
  expect(await books.pendingLines()).toHaveLength(1);
});

// core.md 5.3 and 12.1: an interrupted append leaves one pending line that a retry completes.
it('reports and completes a pending intent on retry', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const append = ledger.appendIfAbsent.bind(ledger);
  vi.spyOn(ledger, 'appendIfAbsent').mockRejectedValueOnce(
    new Error('interrupted'),
  );
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'first' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await expect(source.record({ id, hints: [], facts })).rejects.toThrow(
    'interrupted',
  );
  expect(await books.pendingLines()).toHaveLength(1);
  expect(await source.line(id)).toBeUndefined();
  vi.spyOn(ledger, 'appendIfAbsent').mockImplementation(append);
  const result = await source.record({
    id,
    hints: [],
    facts: {
      ...facts,
      evidence: [{ source: sourceId('source-a:log'), ref: 'retry' }],
    },
  });
  expect(result.status).toBe('created');
  expect(
    result.status !== 'ambiguous' && result.line.facts.evidence[0]?.ref,
  ).toBe('first');
  expect(await books.pendingLines()).toEqual([]);
});

// core.md 6.1: concurrent copies of one correction are idempotent.
it('accepts concurrent copies of the same correction', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await source.record({ id, hints: [], facts });
  const command = { lineId: id, revision: 1, correctionKey: 'fix-1', facts };
  const results = await Promise.all([
    source.correct(command),
    source.correct(command),
  ]);
  expect(results.map((line) => line.revision)).toEqual([1, 1]);
  await expect(
    source.correct({ ...command, revision: 2 }),
  ).rejects.toMatchObject({ code: 'CorrectionKeyConflict' });
  expect(await ledger.head()).toBe(1);
  const records = await ledger.readLine(id);
  expect(records[0]?.record).toMatchObject({
    source: sourceId('source-a:log'),
  });
  expect(records[1]?.record).not.toHaveProperty('directoryVersion');
});

// core.md 5.3: a committed record attaches new aliases and replays without resolving again.
it('attaches a new alias to the committed line', async () => {
  const index = new MemoryIdentityIndex();
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new MemoryCostObjectDirectory();
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:one');
  const alias = activityId('source-a:alias');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('1'),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  };
  await source.record({ id, hints: [], facts });
  vi.spyOn(directory, 'version').mockRejectedValue(new Error('unavailable'));
  expect(
    (await source.record({ id, aliases: [alias], hints: [], facts })).status,
  ).toBe('existing');
  expect((await source.line(alias))?.id).toBe(id);
});
