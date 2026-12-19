/** Ledger append and read contracts. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import { activityId, costObjectId, ledgerId } from '../src/ids.js';
import { MemoryLedger } from '../src/testing/ledger.js';
import type { LedgerRecord } from '../src/records.js';
import { correctionRevision } from '../src/records.js';
import { instant } from '../src/instant.js';
import { sourceId } from '../src/ids.js';
import { Decimal } from '../src/decimal.js';
import { createBooks } from '../src/books.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryCostObjectDirectory } from '../src/testing/directory.js';
import { MeterRegistry } from '../src/meters.js';

const lineId = activityId('source-a:one');
const record: LedgerRecord = {
  kind: 'revision',
  lineId,
  revision: 0,
  directoryVersion: 0,
  aliases: [],
  posting: { kind: 'suspense' },
  hints: [],
  homeLedger: ledgerId('ledger-a'),
  recordedAt: instant('2024-01-01T00:00:00Z'),
  source: sourceId('source-a:log'),
  facts: {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'item-1' }],
    measurements: [],
    dimensions: { label: 'before' },
    cost: {
      kind: 'priced',
      amounts: [
        { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
      ],
    },
    funding: { kind: 'unknown', reason: 'unknown' },
    evidenceRank: 0,
  },
};

// core.md 5.1 and 10.1: discriminated facts cannot lose invalid fields during encoding.
it.each(['cost tag', 'funding tag', 'mixed cost'] as const)(
  'rejects %s before ledger append or identity claim',
  async (mode) => {
    const ledger = new MemoryLedger(ledgerId('ledger-a'));
    const index = new MemoryIdentityIndex();
    const priced = {
      kind: 'priced',
      amounts: [
        { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
      ],
    };
    const cost =
      mode === 'cost tag'
        ? { ...priced, kind: 'unexpected' }
        : mode === 'mixed cost'
          ? { ...priced, reason: 'wrong arm' }
          : priced;
    const funding =
      mode === 'funding tag'
        ? { kind: 'unexpected', draws: [] }
        : { kind: 'unknown', reason: 'unknown' };
    const malformed = {
      ...record,
      facts: { ...record.facts, cost, funding },
    } as unknown as LedgerRecord;
    await expect(ledger.appendIfAbsent(malformed)).rejects.toMatchObject({
      code: 'InvalidRecord',
    });
    await expect(
      index.claim(
        [lineId],
        {
          lineId,
          home: ledger.id,
          intent:
            malformed as import('../src/identity-index.js').InitialRevision,
        },
        ['source-a'],
      ),
    ).rejects.toMatchObject({ code: 'InvalidRecord' });
    expect(await ledger.head()).toBe(-1);
    expect(await index.lookup(lineId)).toBeUndefined();
  },
);

// core.md 10.1: concurrent appends of one key yield exactly one position.
// core.md 6.1 and 10.1: revision zero must be an initial record, never a correction.
// core.md 3.1 and 10.1: a numeric amount cannot be coerced into an exact Decimal.
// core.md 10.1: declared getter-backed fields encode like the corresponding plain record.
it('captures getter-backed record fields as canonical plain data', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const initial = record;
  class Initial {
    get kind() {
      return initial.kind;
    }
    get lineId() {
      return initial.lineId;
    }
    get revision() {
      return initial.revision;
    }
    get directoryVersion() {
      return initial.directoryVersion;
    }
    get aliases() {
      return initial.aliases;
    }
    get posting() {
      return initial.posting;
    }
    get hints() {
      return initial.hints;
    }
    get homeLedger() {
      return initial.homeLedger;
    }
    get recordedAt() {
      return initial.recordedAt;
    }
    get source() {
      return initial.source;
    }
    get facts() {
      return initial.facts;
    }
  }
  const result = await ledger.appendIfAbsent(new Initial());
  expect(result.record).toEqual(record);
  expect(await ledger.readLine(lineId)).toEqual([{ position: 0, record }]);
});

it('rejects a numeric amount before reserving a ledger key', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const invalid = {
    ...record,
    facts: {
      ...record.facts,
      cost: {
        kind: 'priced',
        amounts: [{ amount: 42, currency: 'ABC', basis: 'reported' }],
      },
    },
  } as unknown as LedgerRecord;
  await expect(ledger.appendIfAbsent(invalid)).rejects.toMatchObject({
    code: 'InvalidRecord',
  });
  expect(await ledger.head()).toBe(-1);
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
  const result = await source.record({
    id: lineId,
    hints: [],
    facts: record.facts,
  });
  expect(result).toMatchObject({
    status: 'created',
    line: { facts: record.facts },
  });
});

it('rejects a correction shaped as revision zero without reserving the key', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const invalid = {
    kind: 'revision',
    lineId,
    revision: 0,
    correctionKey: 'fix',
    facts: record.facts,
  } as unknown as LedgerRecord;
  await expect(ledger.appendIfAbsent(invalid)).rejects.toMatchObject({
    code: 'InvalidRecord',
  });
  expect(await ledger.head()).toBe(-1);
  expect(await ledger.appendIfAbsent(record)).toMatchObject({
    appended: true,
    position: 0,
    record,
  });
});

// core.md 5.3 and 10.1: rejected malformed storage cannot poison a later record.
it('records normally through books after a malformed initial slot is rejected', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const invalidTyped: LedgerRecord = {
    kind: 'revision',
    lineId,
    revision: 0,
    // @ts-expect-error A correction cannot use revision zero.
    correctionKey: 'fix',
    facts: record.facts,
  };
  const invalid = {
    kind: 'revision',
    lineId,
    revision: 0,
    correctionKey: 'fix',
    facts: record.facts,
  } as unknown as LedgerRecord;
  expect(invalidTyped).toEqual(invalid);
  await expect(ledger.appendIfAbsent(invalid)).rejects.toMatchObject({
    code: 'InvalidRecord',
  });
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
  expect(
    await source.record({ id: lineId, hints: [], facts: record.facts }),
  ).toMatchObject({ status: 'created', line: { id: lineId, revision: 0 } });
  expect(await books.pendingLines()).toEqual([]);
  expect(await ledger.head()).toBe(0);
});

it('atomically deduplicates concurrent appends and preserves order', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const results = await Promise.all(
    Array.from({ length: 20 }, () => ledger.appendIfAbsent(record)),
  );
  expect(results.filter((result) => result.appended)).toHaveLength(1);
  expect(await ledger.head()).toBe(0);
  const entries = [];
  for await (const entry of ledger.read(0, 10)) entries.push(entry);
  expect(entries).toEqual([{ position: 0, record }]);
});

// core.md 10.1: keys include line identity and record kind, and duplicate keys return the winner.
it('keeps compound keys distinct and returns the stored competing payload', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const other = activityId('source-a:two');
  const first = {
    ...record,
    facts: { ...record.facts, dimensions: { label: 'first' } },
  };
  const rival = {
    ...record,
    facts: { ...record.facts, dimensions: { label: 'rival' } },
  };
  const [winner, loser] = await Promise.all([
    ledger.appendIfAbsent(first),
    ledger.appendIfAbsent(rival),
  ]);
  expect(winner).toMatchObject({ appended: true, position: 0, record: first });
  expect(loser).toMatchObject({ appended: false, position: 0, record: first });
  const correction = {
    kind: 'revision' as const,
    lineId,
    revision: correctionRevision(1),
    correctionKey: 'same',
    facts: record.facts,
  };
  expect(await ledger.appendIfAbsent(correction)).toMatchObject({
    appended: true,
    position: 1,
  });
  expect(
    await ledger.appendIfAbsent({ ...correction, lineId: other }),
  ).toMatchObject({ appended: true, position: 2 });
  const target = costObjectId('project:one');
  expect(
    await ledger.appendIfAbsent({
      kind: 'assignment',
      lineId,
      assignmentId: 'same',
      costObject: target,
      directoryVersion: 0,
    }),
  ).toMatchObject({ appended: true, position: 3 });
  expect(
    await ledger.appendIfAbsent({
      kind: 'assignment',
      lineId: other,
      assignmentId: 'same',
      costObject: target,
      directoryVersion: 0,
    }),
  ).toMatchObject({ appended: true, position: 4 });
  const positions: number[] = [];
  for await (const entry of ledger.read(0, 9)) positions.push(entry.position);
  expect(positions).toEqual([0, 1, 2, 3, 4]);
});

// core.md 10.1: an append derives its key and stored value from one snapshot.
it('snapshots an accessor-backed record once before keying it', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  let reads = 0;
  const input = {
    ...record,
    get lineId() {
      reads++;
      return reads === 1
        ? activityId('source-a:one')
        : activityId('source-a:two');
    },
  };
  const first = await ledger.appendIfAbsent(input);
  const second = await ledger.appendIfAbsent(record);
  expect(reads).toBe(1);
  expect(first.record.lineId).toBe(activityId('source-a:one'));
  expect(second.appended).toBe(false);
  expect(second.record.lineId).toBe(first.record.lineId);
});

// core.md 10.1: reads yield only integer positions inside the requested inclusive range.
it('does not interpret negative range ends as array offsets', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  await ledger.appendIfAbsent(record);
  await ledger.appendIfAbsent({
    ...record,
    lineId: activityId('source-a:two'),
  });
  const entries = [];
  for await (const entry of ledger.read(0, -2)) entries.push(entry);
  expect(entries).toEqual([]);
  const fractional = [];
  for await (const entry of ledger.read(0.5, 1.5))
    fractional.push(entry.position);
  expect(fractional).toEqual([1]);
  const nonzero = [];
  for await (const entry of ledger.read(1, 5)) nonzero.push(entry.position);
  expect(nonzero).toEqual([1]);
});

// core.md 10.1: line reads return only records for the requested canonical id.
it('reads records by line', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  await ledger.appendIfAbsent(record);
  expect(await ledger.readLine(lineId)).toEqual([{ position: 0, record }]);
  expect(await ledger.readLine(activityId('source-a:other'))).toEqual([]);
});

// core.md 10.1: appended records cannot be modified by callers.
it('isolates stored records from mutation', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const input = {
    ...record,
    facts: { ...record.facts, dimensions: { ...record.facts.dimensions } },
  };
  await ledger.appendIfAbsent(input);
  (input.facts.dimensions as Record<string, string>).label = 'after';
  const entries = [];
  for await (const entry of ledger.read(0, 0)) entries.push(entry);
  expect(entries[0]?.record).toMatchObject({
    facts: { dimensions: { label: 'before' } },
  });
});
