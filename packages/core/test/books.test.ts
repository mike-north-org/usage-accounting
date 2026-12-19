/** Recording identity and suspense. @see ../../../docs/spec/core.md */
import { expect, it, vi } from 'vitest';
import { createBooks } from '../src/books.js';
import {
  activityId,
  costObjectId,
  ledgerId,
  meterId,
  rateCardId,
  sourceId,
} from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import { FixtureDirectory } from './fixture-directory.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';
import { Decimal } from '../src/decimal.js';
import { correctionRevision } from '../src/records.js';
import { price } from '../src/pricing/index.js';

it('replays a priced correction when dimension key order changes', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const meter = meterId('example:input');
  const meters = new MeterRegistry();
  meters.register({ id: meter, unit: 'tokens', maxScale: 0 });
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a'],
  });
  const id = activityId('source-a:replay');
  const card = {
    id: rateCardId('example:rates'),
    version: '1',
    effectiveFrom: instant('2024-01-01T00:00:00Z'),
    currency: 'USD',
    basis: 'list' as const,
    required: [meter],
    entries: [
      {
        meter,
        match: { model: 'known' },
        unitPrice: Decimal.parse('1'),
        per: Decimal.parse('1'),
      },
    ],
  };
  const measurements = [{ meter, value: Decimal.parse('1') }];
  const occurredAt = instant('2024-01-01T00:00:00Z');
  const dimensions = { model: 'unlisted', vendor: 'example' };
  const facts = {
    occurredAt,
    evidence: [{ source: sourceId('source-a:log'), ref: 'example' }],
    measurements,
    dimensions,
    cost: price({ occurredAt, measurements, dimensions }, card),
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 1,
  };
  await source.record({ id, hints: [], facts });
  await source.correct({
    lineId: id,
    revision: 1,
    correctionKey: 'same',
    facts,
  });
  const reversed = { vendor: 'example', model: 'unlisted' };
  await expect(
    source.correct({
      lineId: id,
      revision: 1,
      correctionKey: 'same',
      facts: {
        ...facts,
        dimensions: reversed,
        cost: price({ occurredAt, measurements, dimensions: reversed }, card),
      },
    }),
  ).resolves.toBeDefined();
});

// core.md 13.1: malformed cut data fails with the cut error before reading a port.
it('rejects a throwing cut getter with InvalidCut', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const head = vi.spyOn(ledger, 'head');
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const cut = {
    get positions(): Record<string, number> {
      throw new Error('unavailable');
    },
    directoryVersion: 0,
  };
  await expect(books.lines(cut)).rejects.toMatchObject({ code: 'InvalidCut' });
  expect(head).not.toHaveBeenCalled();
});

// core.md 10.3: a route table is one captured construction value.
it('uses one getter-backed route table for explicit and default routes', async () => {
  const a = new MemoryLedger(ledgerId('ledger-a'));
  const b = new MemoryLedger(ledgerId('ledger-b'));
  class LedgerList extends Array<MemoryLedger> {
    override [Symbol.iterator]() {
      return [a].values();
    }
  }
  let reads = 0;
  const options = {
    ledgers: new LedgerList(a, b),
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
    get routes() {
      return ++reads === 1
        ? { entries: [['source-a', b.id]] as const, default: a.id }
        : { entries: [['source-a', a.id]] as const, default: b.id };
    },
  };
  const books = createBooks(options);
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a', 'source-b'],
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
  const explicit = activityId('source-a:one');
  const fallback = activityId('source-b:one');
  await source.record({ id: explicit, hints: [], facts });
  await source.record({ id: fallback, hints: [], facts });
  expect(reads).toBe(1);
  expect(await b.readLine(explicit)).toHaveLength(1);
  expect(await a.readLine(fallback)).toHaveLength(1);
});

// core.md 10.3: routing remains fixed after the caller mutates its routes.
it('routes writes using the original default and explicit entries', async () => {
  const a = new MemoryLedger(ledgerId('ledger-a'));
  const b = new MemoryLedger(ledgerId('ledger-b'));
  const routes = {
    entries: [['source-a', b.id]] as Array<[string, typeof a.id]>,
    default: a.id,
  };
  const books = createBooks({
    ledgers: [a, b],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes,
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  routes.default = b.id;
  routes.entries[0] = ['source-a', a.id];
  const source = books.source({
    sources: [sourceId('source-a:log')],
    namespaces: ['source-a', 'source-b'],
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
  const explicit = activityId('source-a:one');
  const fallback = activityId('source-b:one');
  await source.record({ id: explicit, hints: [], facts });
  await source.record({ id: fallback, hints: [], facts });
  expect(await a.readLine(fallback)).toHaveLength(1);
  expect(await b.readLine(explicit)).toHaveLength(1);
  expect(await a.readLine(explicit)).toHaveLength(0);
  expect(await b.readLine(fallback)).toHaveLength(0);
});

// core.md 13.3: report age uses the supplied asOf before any asynchronous validation.
it('keeps the report age reference while validation is paused', async () => {
  const directory = new FixtureDirectory();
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
  const at = instant('2024-01-01T00:00:00Z');
  await source.record({
    id: activityId('source-a:one'),
    hints: [],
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
  const cut = await books.cut();
  let release = () => {};
  let reached = () => {};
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
  const options = { asOf: at };
  const pending = books.report(cut, options);
  await paused;
  options.asOf = instant('2024-01-09T00:00:00Z');
  release();
  expect((await pending).suspense.ages).toEqual({
    underHour: 1,
    underDay: 0,
    underWeek: 0,
    older: 0,
  });
  let reads = 0;
  const getterOptions = {
    get asOf() {
      return ++reads === 1 ? at : instant('2024-01-09T00:00:00Z');
    },
  };
  expect((await books.report(cut, getterOptions)).suspense.ages.underHour).toBe(
    1,
  );
  expect(reads).toBe(1);
});

// core.md 5.3: concurrent recordings append once and replays return the stored line.
it('records a single line under concurrent calls', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const input = {
    id: activityId('source-a:one'),
    hints: [],
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [],
      dimensions: {},
      cost: {
        kind: 'priced' as const,
        amounts: [
          {
            amount: Decimal.parse('0'),
            currency: 'ABC',
            basis: 'reported' as const,
          },
        ],
      },
      funding: { kind: 'unknown' as const, reason: 'unobserved' },
      evidenceRank: 0,
    },
  };
  const results = await Promise.all(
    Array.from({ length: 10 }, () =>
      books
        .source({
          sources: [
            sourceId('source-a:log'),
            sourceId('source-b:log'),
            sourceId('source-c:log'),
          ],
          namespaces: ['source-a', 'source-b', 'source-c'],
        })
        .record(input),
    ),
  );
  expect(results.filter((result) => result.status === 'created')).toHaveLength(
    1,
  );
  expect(results.filter((result) => result.status === 'existing')).toHaveLength(
    9,
  );
  expect(await ledger.head()).toBe(0);
  expect(results[0]).toMatchObject({ line: { posting: { kind: 'suspense' } } });
});

// core.md 13.1: malformed cuts and hidden unknown positions are invalid.
it('rejects null cuts and non-enumerable extra ledger positions', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  await expect(
    books.lines(null as unknown as Parameters<typeof books.lines>[0]),
  ).rejects.toMatchObject({ code: 'InvalidCut' });
  const positions = { 'ledger-a': -1 };
  Object.defineProperty(positions, 'unknown', { value: -1 });
  await expect(
    books.lines({ positions, directoryVersion: 0 }),
  ).rejects.toMatchObject({ code: 'InvalidCut' });
});

// core.md 13.1: assignment stamps participate in coherence after all positions are validated.
it('checks assignment coherence and gives invalid positions precedence', async () => {
  const a = new MemoryLedger(ledgerId('ledger-a'));
  const b = new MemoryLedger(ledgerId('ledger-b'));
  const directory = new FixtureDirectory();
  const books = createBooks({
    ledgers: [a, b],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: a.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const id = activityId('source-a:one');
  const at = instant('2024-01-01T00:00:00Z');
  await books
    .source({ sources: [sourceId('source-a:log')], namespaces: ['source-a'] })
    .record({
      id,
      hints: [],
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
  const target = costObjectId('project:one');
  await directory.create(target);
  await books.assign({
    lineId: id,
    assignmentId: 'assign',
    costObject: target,
  });
  const cut = {
    positions: { 'ledger-a': 1, 'ledger-b': -1 },
    directoryVersion: 0,
  };
  await expect(books.lines(cut)).rejects.toMatchObject({
    code: 'IncoherentCut',
  });
  await expect(books.line(id, cut)).rejects.toMatchObject({
    code: 'IncoherentCut',
  });
  await expect(books.report(cut, { asOf: at })).rejects.toMatchObject({
    code: 'IncoherentCut',
  });
  const invalid = { ...cut, positions: { ...cut.positions, 'ledger-b': 0 } };
  await expect(books.report(invalid, { asOf: at })).rejects.toMatchObject({
    code: 'InvalidCut',
  });
});

// core.md 13.1 and 13.2: a report uses the directory version captured before suspension.
it('keeps a report directory version fixed while validation is paused', async () => {
  const directory = new FixtureDirectory();
  const a = costObjectId('project:a');
  const b = costObjectId('project:b');
  const child = costObjectId('project:child');
  await directory.create(a);
  await directory.create(b);
  await directory.create(child);
  await directory.setParent(child, a);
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
  const at = instant('2024-01-01T00:00:00Z');
  await source.record({
    id: activityId('source-a:one'),
    hints: [{ kind: 'source-a:cost-object', value: child, at }],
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
  const cut = await books.cut();
  await directory.setParent(child, b);
  const newVersion = await directory.version();
  const version = directory.version.bind(directory);
  let release: () => void = () => {};
  let reached: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const paused = new Promise<void>((resolve) => {
    reached = resolve;
  });
  vi.spyOn(directory, 'version').mockImplementationOnce(async () => {
    reached();
    await gate;
    return version();
  });
  const pending = books.report(cut, { asOf: at });
  await paused;
  (cut as { directoryVersion: number }).directoryVersion = newVersion;
  release();
  expect((await pending).objects.map((object) => object.id)).toEqual([
    a,
    child,
  ]);
});

// core.md 13.1: reads use the cut values supplied before the first port call.
it('keeps a cut fixed while its validation is suspended', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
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
  const version = directory.version.bind(directory);
  for (const mode of ['lines', 'line', 'report'] as const) {
    let release: () => void = () => {};
    let reached: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const paused = new Promise<void>((resolve) => {
      reached = resolve;
    });
    vi.spyOn(directory, 'version').mockImplementationOnce(async () => {
      reached();
      await gate;
      return version();
    });
    const cut = { positions: { 'ledger-a': -1 }, directoryVersion: 0 };
    const pending =
      mode === 'lines'
        ? books.lines(cut)
        : mode === 'line'
          ? books.line(activityId('source-a:one'), cut)
          : books.report(cut, { asOf: instant('2024-01-01T00:00:00Z') });
    await paused;
    cut.positions['ledger-a'] = 0;
    release();
    const result = await pending;
    if (mode === 'lines') expect(result).toEqual([]);
    else if (mode === 'line') expect(result).toBeUndefined();
    else expect(result).toMatchObject({ objects: [], suspense: { lines: 0 } });
  }
});

// core.md 10.3 and 13.1: configured topology cannot change after books construction.
it('snapshots topology and rejects missing or duplicate ledger routes', async () => {
  const a = new MemoryLedger(ledgerId('ledger-a'));
  const b = new MemoryLedger(ledgerId('ledger-b'));
  const ledgers = [a];
  const routes: {
    entries: Array<[string, typeof a.id]>;
    default: typeof a.id;
  } = { entries: [], default: a.id };
  const options = {
    ledgers,
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes,
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  };
  const books = createBooks(options);
  ledgers.push(b);
  routes.default = b.id;
  expect(Object.keys((await books.cut()).positions)).toEqual(['ledger-a']);
  await expect(books.lines(await books.cut())).resolves.toEqual([]);
  expect(() =>
    createBooks({
      ...options,
      ledgers: [a, a],
      routes: { entries: [], default: a.id },
    }),
  ).toThrow();
  expect(() =>
    createBooks({
      ...options,
      ledgers: [a],
      routes: { entries: [['source-a', b.id]], default: a.id },
    }),
  ).toThrow();
  expect(() =>
    createBooks({
      ...options,
      ledgers: [a],
      routes: { entries: [], default: b.id },
    }),
  ).toThrow();
});

// core.md 13.1: cuts cannot read beyond a ledger head or directory version.
it('rejects future positions and directory versions', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  await expect(
    books.lines({ positions: { 'ledger-a': 0 }, directoryVersion: 0 }),
  ).rejects.toMatchObject({ code: 'InvalidCut' });
  await expect(
    books.lines({ positions: { 'ledger-a': -1 }, directoryVersion: 1 }),
  ).rejects.toMatchObject({ code: 'InvalidCut' });
  await expect(
    books.lines({ positions: { 'ledger-a': -1 }, directoryVersion: 0.5 }),
  ).rejects.toMatchObject({ code: 'InvalidCut' });
});

// core.md 4 and 5.3: an unknown meter rejects before the identity is claimed.
it('allows a valid retry after an unknown meter is registered', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const index = new MemoryIdentityIndex();
  const meters = new MeterRegistry();
  const meter = meterId('source-a:units');
  const id = activityId('source-a:one');
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const input = {
    id,
    hints: [],
    facts: {
      occurredAt: instant('2024-01-01T00:00:00Z'),
      evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
      measurements: [{ meter, value: Decimal.parse('1') }],
      dimensions: {},
      cost: { kind: 'unknown' as const, reason: 'unknown' },
      funding: { kind: 'unknown' as const, reason: 'unknown' },
      evidenceRank: 0,
    },
  };
  await expect(
    books
      .source({
        sources: [
          sourceId('source-a:log'),
          sourceId('source-b:log'),
          sourceId('source-c:log'),
        ],
        namespaces: ['source-a', 'source-b', 'source-c'],
      })
      .record(input),
  ).rejects.toMatchObject({
    code: 'UnknownMeter',
  });
  expect(await index.lookup(id)).toBeUndefined();
  meters.register({ id: meter, unit: 'units', maxScale: 0 });
  expect(
    (
      await books
        .source({
          sources: [
            sourceId('source-a:log'),
            sourceId('source-b:log'),
            sourceId('source-c:log'),
          ],
          namespaces: ['source-a', 'source-b', 'source-c'],
        })
        .record(input)
    ).status,
  ).toBe('created');
});

// core.md 13.1: cuts with missing positions cannot name every known ledger.
it('rejects cuts without a positions object', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  await expect(
    books.lines({ directoryVersion: 0 } as Parameters<typeof books.lines>[0]),
  ).rejects.toMatchObject({ code: 'InvalidCut' });
});

// core.md 3.2 and 13.3: report age references must be valid instants.
it('rejects an invalid report age reference', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  await expect(
    books.report(await books.cut(), {
      asOf: 'bad' as ReturnType<typeof instant>,
    }),
  ).rejects.toMatchObject({ code: 'InvalidInstant' });
});

// core.md 10.2: live reads resolve aliases, but cut reads require the canonical id.
it('uses aliases only for live reads', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const id = activityId('source-a:one');
  const alias = activityId('source-a:alias');
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id,
      aliases: [alias],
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
  expect(
    (
      await books
        .source({
          sources: [
            sourceId('source-a:log'),
            sourceId('source-b:log'),
            sourceId('source-c:log'),
          ],
          namespaces: ['source-a', 'source-b', 'source-c'],
        })
        .line(alias)
    )?.id,
  ).toBe(id);
  const cut = await books.cut();
  expect(await books.line(alias, cut)).toBeUndefined();
  expect((await books.line(id, cut))?.id).toBe(id);
});

// core.md 6.2, 7, and 13.1: later revisions and assignments do not alter an earlier cut.
it('preserves historical effective facts and destination across later writes', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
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
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({ id, hints: [], facts });
  const original = await books.cut();
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .correct({
      lineId: id,
      revision: 1,
      correctionKey: 'fix-1',
      facts: { ...facts, evidenceRank: 1 },
    });
  const corrected = await books.cut();
  await books.assign({
    lineId: id,
    assignmentId: 'assign-1',
    costObject: target,
  });
  expect(await books.line(id, original)).toMatchObject({
    revision: 0,
    destination: { kind: 'suspense' },
  });
  expect(await books.line(id, corrected)).toMatchObject({
    revision: 1,
    destination: { kind: 'suspense' },
  });
  expect(await books.line(id, await books.cut())).toMatchObject({
    revision: 1,
    destination: { kind: 'cost-object', id: target },
  });
});

// core.md 6.1: a losing append reports the current highest revision, including subsequent appends.
it.each(['other-key', 'same-key'])(
  'classifies %s competing append even when a later read fails',
  async (mode) => {
    const ledger = new MemoryLedger(ledgerId('ledger-a'));
    const books = createBooks({
      ledgers: [ledger],
      index: new MemoryIdentityIndex(),
      directory: new FixtureDirectory(),
      routes: { entries: [], default: ledger.id },
      meters: new MeterRegistry(),
      clock: { now: () => instant('2024-01-01T00:00:00Z') },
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
    await books
      .source({
        sources: [
          sourceId('source-a:log'),
          sourceId('source-b:log'),
          sourceId('source-c:log'),
        ],
        namespaces: ['source-a', 'source-b', 'source-c'],
      })
      .record({ id, hints: [], facts });
    const append = ledger.appendIfAbsent.bind(ledger);
    vi.spyOn(ledger, 'appendIfAbsent').mockImplementation(async (record) => {
      if (
        record.kind === 'revision' &&
        record.correctionKey !== undefined &&
        record.revision === 1
      ) {
        await append({
          ...record,
          correctionKey: mode === 'same-key' ? 'loser' : 'winner',
          facts: { ...record.facts, dimensions: { changed: 'yes' } },
        });
        await append({
          ...record,
          revision: correctionRevision(2),
          correctionKey: 'next',
        });
        vi.spyOn(ledger, 'readLine').mockRejectedValueOnce(
          new Error('unavailable'),
        );
      }
      return append(record);
    });
    await expect(
      books
        .source({
          sources: [
            sourceId('source-a:log'),
            sourceId('source-b:log'),
            sourceId('source-c:log'),
          ],
          namespaces: ['source-a', 'source-b', 'source-c'],
        })
        .correct({ lineId: id, revision: 1, correctionKey: 'loser', facts }),
    ).rejects.toMatchObject({
      code: mode === 'same-key' ? 'CorrectionKeyConflict' : 'RevisionConflict',
    });
  },
);

// core.md 2 and 6.1: correction identifiers and command keys are validated.
it('rejects malformed correction ids and empty keys', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const index = new MemoryIdentityIndex();
  const lookup = vi.spyOn(index, 'lookup');
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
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
    books
      .source({
        sources: [
          sourceId('source-a:log'),
          sourceId('source-b:log'),
          sourceId('source-c:log'),
        ],
        namespaces: ['source-a', 'source-b', 'source-c'],
      })
      .correct({
        lineId: 'invalid' as typeof id,
        revision: 1,
        correctionKey: 'key',
        facts,
      }),
  ).rejects.toMatchObject({ code: 'InvalidId' });
  expect(lookup).not.toHaveBeenCalled();
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({ id, hints: [], facts });
  await expect(
    books
      .source({
        sources: [
          sourceId('source-a:log'),
          sourceId('source-b:log'),
          sourceId('source-c:log'),
        ],
        namespaces: ['source-a', 'source-b', 'source-c'],
      })
      .correct({ lineId: id, revision: 1, correctionKey: '', facts }),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  expect(await ledger.head()).toBe(0);
});

// core.md 10.3: longest segment-wise namespace prefix selects the home ledger.
it('routes by longest namespace prefix without matching partial segments', async () => {
  const fallback = new MemoryLedger(ledgerId('ledger-a'));
  const broad = new MemoryLedger(ledgerId('ledger-b'));
  const specific = new MemoryLedger(ledgerId('ledger-c'));
  const books = createBooks({
    ledgers: [fallback, broad, specific],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: {
      entries: [
        ['source-a', broad.id],
        ['source-a.part', specific.id],
      ],
      default: fallback.id,
    },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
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
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({ id: activityId('source-a.part.child:one'), hints: [], facts });
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({ id: activityId('source-a.other:one'), hints: [], facts });
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-ab', 'source-b', 'source-c'],
    })
    .record({ id: activityId('source-ab:one'), hints: [], facts });
  expect(await specific.head()).toBe(0);
  expect(await broad.head()).toBe(0);
  expect(await fallback.head()).toBe(0);
});

// core.md 5.3: hint resolution and destination validation use the same directory version.
it('stamps the directory version used for hint resolution even when it changes', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
  const target = costObjectId('project:one');
  await directory.create(target);
  await directory.mapHint(
    'source-a:session',
    'one',
    target,
    instant('2024-01-01T00:00:00Z'),
    instant('2024-02-01T00:00:00Z'),
  );
  const originalVersion = await directory.version();
  const originalResolve = directory.resolve.bind(directory);
  vi.spyOn(directory, 'resolve').mockImplementation(
    async (hints, at, version, source) => {
      const result = await originalResolve(hints, at, version, source);
      await directory.retire(target);
      return result;
    },
  );
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const result = await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id: activityId('source-a:one'),
      hints: [
        {
          kind: 'source-a:session',
          value: 'one',
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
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
    kind: 'cost-object',
    id: target,
  });
  const records = await ledger.readLine(activityId('source-a:one'));
  expect(records[0]?.record.directoryVersion).toBe(originalVersion);
});

// core.md 5.3: invalid fact shapes fail before identity or directory access.
it('does not touch ports for malformed facts', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const index = new MemoryIdentityIndex();
  const directory = new FixtureDirectory();
  const lookup = vi.spyOn(index, 'lookup');
  const version = vi.spyOn(directory, 'version');
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  await expect(
    books
      .source({
        sources: [
          sourceId('source-a:log'),
          sourceId('source-b:log'),
          sourceId('source-c:log'),
        ],
        namespaces: ['source-a', 'source-b', 'source-c'],
      })
      .record({
        id: activityId('source-a:one'),
        hints: [],
        facts: {
          occurredAt: instant('2024-01-01T00:00:00Z'),
          evidence: [],
          measurements: [],
          dimensions: {},
          cost: { kind: 'unknown', reason: 'unknown' },
          funding: { kind: 'unknown', reason: 'unknown' },
          evidenceRank: 0,
        },
      }),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  expect(lookup).not.toHaveBeenCalled();
  expect(version).not.toHaveBeenCalled();
  expect(await ledger.head()).toBe(-1);
});

// core.md 5.3, 6.1, and 7: unknown objects and activities reject without appending records.
it('rejects unknown destinations and activity commands without writes', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const id = activityId('source-a:one');
  const target = costObjectId('project:missing');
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
    books
      .source({
        sources: [
          sourceId('source-a:log'),
          sourceId('source-b:log'),
          sourceId('source-c:log'),
        ],
        namespaces: ['source-a', 'source-b', 'source-c'],
      })
      .correct({ lineId: id, revision: 1, correctionKey: 'fix-1', facts }),
  ).rejects.toMatchObject({ code: 'UnknownActivity' });
  await expect(
    books.assign({ lineId: id, assignmentId: 'assign-1', costObject: target }),
  ).rejects.toMatchObject({ code: 'UnknownActivity' });
  expect(await ledger.head()).toBe(-1);
  await books
    .source({ sources: [sourceId('source-a:log')], namespaces: ['source-a'] })
    .record({ id, hints: [], facts });
  await expect(
    books.assign({ lineId: id, assignmentId: 'assign-1', costObject: target }),
  ).rejects.toMatchObject({ code: 'UnknownCostObject' });
});

// core.md 5.3: resolved hints pointing at retired objects are posted to suspense.
it('puts a resolved retired destination into suspense', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
  const target = costObjectId('project:one');
  await directory.create(target);
  await directory.mapHint(
    'source-a:session',
    'one',
    target,
    instant('2024-01-01T00:00:00Z'),
    instant('2024-02-01T00:00:00Z'),
  );
  await directory.retire(target);
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const result = await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id: activityId('source-a:one'),
      hints: [
        {
          kind: 'source-a:session',
          value: 'one',
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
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

// core.md 5.2 and 5.3: malformed hints are rejected before any port is touched.
it('validates hint identity before looking up activity keys', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const index = new MemoryIdentityIndex();
  const lookup = vi.spyOn(index, 'lookup');
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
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
    books
      .source({
        sources: [
          sourceId('source-a:log'),
          sourceId('source-b:log'),
          sourceId('source-c:log'),
        ],
        namespaces: ['source-a', 'source-b', 'source-c'],
      })
      .record({
        id: activityId('source-a:one'),
        hints: [
          {
            kind: 'invalid',
            value: 'one',
            at: instant('2024-01-01T00:00:00Z'),
          },
        ],
        facts,
      }),
  ).rejects.toMatchObject({ code: 'InvalidId' });
  expect(lookup).not.toHaveBeenCalled();
});

// core.md 13.3: suspense ages require a caller-supplied reference instant.
it('requires an age reference for reports', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  // @ts-expect-error Runtime callers must receive an error when omitting asOf.
  await expect(books.report(await books.cut())).rejects.toMatchObject({
    code: 'InvalidInstant',
  });
  await expect(
    books.report(await books.cut(), {
      get asOf(): ReturnType<typeof instant> {
        throw new Error('unavailable');
      },
    }),
  ).rejects.toMatchObject({ code: 'InvalidInstant' });
});

// core.md 5.3: a completed replay must not consult a directory that has changed or failed.
it('replays completed lines without reading the directory', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
  const target = costObjectId('project:a');
  await directory.create(target);
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const input = {
    id: activityId('source-a:one'),
    hints: [
      {
        kind: 'source-a:cost-object',
        value: target,
        at: instant('2024-01-01T00:00:00Z'),
      },
    ],
    facts: {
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
    },
  };
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record(input);
  vi.spyOn(directory, 'version').mockRejectedValue(new Error('unavailable'));
  expect(
    (
      await books
        .source({
          sources: [
            sourceId('source-a:log'),
            sourceId('source-b:log'),
            sourceId('source-c:log'),
          ],
          namespaces: ['source-a', 'source-b', 'source-c'],
        })
        .record(input)
    ).status,
  ).toBe('existing');
});

// core.md 13.2 and 13.3: direct costs roll up once per ancestor; suspense stays separate.
it('rolls up exact totals while keeping suspense separate', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
  const parent = costObjectId('project:parent');
  const child = costObjectId('project:child');
  await directory.create(parent);
  await directory.create(child);
  await directory.setParent(child, parent);
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const facts = (amount: string) => ({
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse(amount),
          currency: 'ABC',
          basis: 'reported' as const,
        },
      ],
    },
    funding: { kind: 'unknown' as const, reason: 'unknown' },
    evidenceRank: 0,
  });
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id: activityId('source-a:one'),
      hints: [
        {
          kind: 'source-a:cost-object',
          value: parent,
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
      facts: facts('3'),
    });
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id: activityId('source-a:two'),
      hints: [
        {
          kind: 'source-a:cost-object',
          value: child,
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
      facts: facts('7'),
    });
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({ id: activityId('source-a:three'), hints: [], facts: facts('2') });
  const report = await books.report(await books.cut(), {
    asOf: instant('2024-01-01T02:00:00Z'),
  });
  expect(
    report.objects
      .find((item) => item.id === parent)
      ?.rolledUp.money[0]?.amount.toString(),
  ).toBe('10');
  expect(report.objects.find((item) => item.id === parent)?.direct.lines).toBe(
    1,
  );
  expect(report.objects.find((item) => item.id === child)?.rolledUp.lines).toBe(
    1,
  );
  expect(report.suspense.lines).toBe(1);
  expect(report.suspense.ages.underDay).toBe(1);
});

// core.md 13.1: a cut fixes ledger positions and rejects missing or unknown ledgers.
it('reads a line at a cut and validates its ledger positions', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const empty = await books.cut();
  const id = activityId('source-a:one');
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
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
  expect(await books.line(id, empty)).toBeUndefined();
  expect((await books.line(id, await books.cut()))?.id).toBe(id);
  await expect(
    books.lines({ positions: {}, directoryVersion: 0 }),
  ).rejects.toMatchObject({ code: 'InvalidCut' });
  await expect(
    books.lines({
      positions: { 'ledger-a': 0, extra: 0 },
      directoryVersion: 0,
    }),
  ).rejects.toMatchObject({ code: 'InvalidCut' });
});

// core.md 13.1: a cut cannot precede a record's validation version.
it('rejects an incoherent cut', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
  const target = costObjectId('project:a');
  await directory.create(target);
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id: activityId('source-a:one'),
      hints: [
        {
          kind: 'source-a:cost-object',
          value: target,
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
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
  await expect(
    books.lines({ positions: { 'ledger-a': 0 }, directoryVersion: 0 }),
  ).rejects.toMatchObject({ code: 'IncoherentCut' });
});

// core.md 7: assignment moves a line, replays without directory validation, and rejects a changed destination.
it('assigns suspense and preserves idempotent commands', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
  const target = costObjectId('project:a');
  const other = costObjectId('project:b');
  await directory.create(target);
  await directory.create(other);
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const id = activityId('source-a:one');
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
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
  const assigned = await books.assign({
    lineId: id,
    assignmentId: 'assign-1',
    costObject: target,
  });
  expect(assigned.destination).toEqual({ kind: 'cost-object', id: target });
  await directory.retire(target);
  await expect(
    books.assign({ lineId: id, assignmentId: 'assign-1', costObject: target }),
  ).resolves.toEqual(assigned);
  await expect(
    books.assign({ lineId: id, assignmentId: 'assign-1', costObject: other }),
  ).rejects.toMatchObject({ code: 'AssignmentConflict' });
});

// core.md 6.1 and 6.3: command replay precedes revision and rank checks, and rank cannot fall.
it('replays corrections and rejects conflicting keys and stale evidence', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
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
    evidenceRank: 1,
  };
  const source = books.source({
    sources: [
      sourceId('source-a:log'),
      sourceId('source-b:log'),
      sourceId('source-c:log'),
    ],
    namespaces: ['source-a', 'source-b', 'source-c'],
  });
  await source.record({ id, hints: [], facts });
  const revised = { ...facts, evidenceRank: 2 };
  await source.correct({
    lineId: id,
    revision: 1,
    correctionKey: 'fix-1',
    facts: revised,
  });
  await source.correct({
    lineId: id,
    revision: 2,
    correctionKey: 'fix-2',
    facts: { ...revised, dimensions: { version: 'new' } },
  });
  const replay = await source.correct({
    lineId: id,
    revision: 1,
    correctionKey: 'fix-1',
    facts: revised,
  });
  expect(replay.facts.evidenceRank).toBe(2);
  expect(replay.facts.dimensions).toEqual({ version: 'new' });
  await expect(
    source.correct({ lineId: id, revision: 1, correctionKey: 'fix-1', facts }),
  ).rejects.toMatchObject({ code: 'CorrectionKeyConflict' });
  await expect(
    source.correct({ lineId: id, revision: 3, correctionKey: 'fix-3', facts }),
  ).rejects.toMatchObject({ code: 'StaleEvidence' });
  await expect(
    source.correct({
      lineId: id,
      revision: 1,
      correctionKey: 'fix-4',
      facts: revised,
    }),
  ).rejects.toMatchObject({ code: 'RevisionConflict' });
});
