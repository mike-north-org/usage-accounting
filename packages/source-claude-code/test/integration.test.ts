/** End-to-end evidence accounting with the public in-memory adapters. */
import { expect, it, vi } from 'vitest';
import fc from 'fast-check';
import {
  createBooks,
  Decimal,
  AccountingError,
  activityId,
  costObjectId,
  instant,
  ledgerId,
  MeterRegistry,
  sourceId,
} from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import { parseLine, readLines, registerMeters } from '../src/index.js';

/** Synthetic evidence with deterministic identities and deliberately simple counts. */
function line(id: number): string {
  return JSON.stringify({
    type: 'assistant',
    uuid: `record-${String(id)}`,
    sessionId: 'session-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: `message-${String(id)}`,
      model: 'model-a',
      usage: {
        input_tokens: 10,
        output_tokens: 3,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 4,
      },
    },
  });
}

/** Build isolated books with only the source's meters and authority. */
function fixture() {
  const meters = new MeterRegistry();
  registerMeters(meters);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new MemoryCostObjectDirectory();
  const index = new MemoryIdentityIndex();
  const books = createBooks({
    ledgers: [ledger],
    index,
    directory,
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  return {
    books,
    ledger,
    index,
    directory,
    source: books.source({
      sources: [sourceId('claude-code:session-log')],
      namespaces: ['claude-code'],
    }),
  };
}

// sources.md 1 and core.md 13: duplicate observations count once in totals.
it('reports hand-calculated totals for two distinct messages and a replay', async () => {
  const { books, source } = fixture();
  await readLines([line(1), line(2), line(1)], source);
  const report = await books.report(await books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(2);
  expect(
    Object.fromEntries(
      report.suspense.quantities.map((q) => [q.meter, q.value.toString()]),
    ),
  ).toEqual({
    'model-usage:input-tokens': '20',
    'model-usage:output-tokens': '6',
    'model-usage:cache-read-input-tokens': '4',
    'model-usage:cache-creation-input-tokens': '8',
  });
});

// sources.md: ignored tool input cannot suppress an otherwise valid usage record.
it('has identical read outcomes with ignored fractional tool input', async () => {
  const a = fixture();
  const b = fixture();
  const row = line(1);
  const withContent = row.replace(
    '"model":"model-a"',
    '"model":"model-a","content":[{"type":"tool_use","input":{"input_tokens":0.5}}]',
  );
  expect(await readLines([row], a.source)).toEqual(
    await readLines([withContent], b.source),
  );
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
});

// sources.md 1: public parser output is a complete, replayable record input.
it('replays an input recorded directly from the public parser', async () => {
  const { source } = fixture();
  const row = line(1).replace(
    '"model":"model-a"',
    '"model":"model-a","stop_reason":"end_turn"',
  );
  const parsed = parseLine(row);
  if (parsed.kind !== 'record') throw new Error('expected record');
  expect(parsed.input.facts.evidenceRank).toBe(1);
  await source.record(parsed.input);
  expect(await readLines([row], source)).toMatchObject({ superseded: 1 });
});

// core.md 5.3: committed lines are reconciled from their effective facts.
it('records a better observation after a committed unsupported intent was repaired', async () => {
  const { source } = fixture();
  const original = line(1);
  const parsed = parseLine(original);
  if (parsed.kind !== 'record') throw new Error('expected record');
  await source.record({
    ...parsed.input,
    facts: {
      ...parsed.input.facts,
      evidence: [
        { source: sourceId('claude-code:session-log'), ref: '{"version":99}' },
      ],
    },
  });
  await source.correct({
    lineId: parsed.input.id,
    revision: 1,
    correctionKey: 'repair-1',
    facts: parsed.input.facts,
  });
  const higher = original.replace('"output_tokens":3', '"output_tokens":7');
  expect(await readLines([higher], source)).toMatchObject({
    recorded: 1,
    skipped: {},
  });
  const effective = await source.line(parsed.input.id);
  expect(effective?.revision).toBe(2);
  expect(
    effective?.facts.measurements
      .find((q) => q.meter === 'model-usage:output-tokens')
      ?.value.toString(),
  ).toBe('7');
});

// core.md 5.3: an intent that commits after preflight is read at its effective revision.
it('reconciles when the repaired line commits after preflight', async () => {
  const { source, ledger } = fixture();
  const parsed = parseLine(line(1));
  if (parsed.kind !== 'record') throw new Error('expected record');
  const unsupported = {
    ...parsed.input,
    facts: {
      ...parsed.input.facts,
      evidence: [
        { source: sourceId('claude-code:session-log'), ref: '{"version":99}' },
      ],
    },
  };
  const append = ledger.appendIfAbsent.bind(ledger);
  vi.spyOn(ledger, 'appendIfAbsent')
    .mockRejectedValueOnce(new Error('append failed'))
    .mockImplementation(append);
  await expect(source.record(unsupported)).rejects.toThrow('append failed');
  let injected = false;
  const sink = {
    ...source,
    record: async (
      input: Parameters<typeof source.record>[0],
      options?: Parameters<typeof source.record>[1],
    ) => {
      if (!injected) {
        injected = true;
        await source.record(unsupported);
        await source.correct({
          lineId: parsed.input.id,
          revision: 1,
          correctionKey: 'repair-1',
          facts: parsed.input.facts,
        });
      }
      return source.record(input, options);
    },
  };
  const higher = line(1).replace('"output_tokens":3', '"output_tokens":7');
  expect(await readLines([higher], sink)).toMatchObject({
    recorded: 1,
    skipped: {},
  });
  expect(
    (await source.line(parsed.input.id))?.facts.measurements
      .find((q) => q.meter === 'model-usage:output-tokens')
      ?.value.toString(),
  ).toBe('7');
});

// core.md 5.3: a commit during a failed pending-intent guard is re-read.
it('reads repaired effective facts when a pending intent commits during the guard', async () => {
  const { source, ledger } = fixture();
  const parsed = parseLine(line(1));
  if (parsed.kind !== 'record') throw new Error('expected record');
  const unsupported = {
    ...parsed.input,
    facts: {
      ...parsed.input.facts,
      evidence: [
        { source: sourceId('claude-code:session-log'), ref: '{"version":99}' },
      ],
    },
  };
  const append = ledger.appendIfAbsent.bind(ledger);
  vi.spyOn(ledger, 'appendIfAbsent')
    .mockRejectedValueOnce(new Error('append failed'))
    .mockImplementation(append);
  await expect(source.record(unsupported)).rejects.toThrow('append failed');
  const read = ledger.readLine.bind(ledger);
  let calls = 0;
  vi.spyOn(ledger, 'readLine').mockImplementation(async (id) => {
    calls++;
    if (calls === 3) {
      await source.record(unsupported);
      await source.correct({
        lineId: parsed.input.id,
        revision: 1,
        correctionKey: 'repair-1',
        facts: parsed.input.facts,
      });
    }
    return read(id);
  });
  const higher = line(1).replace('"output_tokens":3', '"output_tokens":7');
  expect(await readLines([higher], source)).toMatchObject({
    recorded: 1,
    skipped: {},
  });
  expect(
    (await source.line(parsed.input.id))?.facts.measurements
      .find((q) => q.meter === 'model-usage:output-tokens')
      ?.value.toString(),
  ).toBe('7');
});

// sources.md: unsupported evidence is skipped before writing and does not stop later rows.
it.each(['{"version":99}', '{"version":1}'])(
  'skips unsupported or malformed evidence and continues without writing that row',
  async (ref) => {
    const { source } = fixture();
    const row = line(1);
    const parsed = parseLine(row);
    if (parsed.kind !== 'record') throw new Error('expected record');
    await source.record({
      ...parsed.input,
      facts: {
        ...parsed.input.facts,
        evidence: [{ source: sourceId('claude-code:session-log'), ref }],
      },
    });
    const record = vi.fn(source.record.bind(source));
    const sink = { ...source, record };
    const changed = row.replace(
      '"type":"assistant"',
      '"type":"assistant","gitBranch":"branch-a"',
    );
    const result = await readLines([changed, line(2)], sink);
    expect(result).toMatchObject({
      recorded: 1,
      skipped: { 'unsupported-evidence': 1 },
    });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record.mock.calls[0]?.[0].id).toBe('claude-code:message-2');
  },
);

// sources.md: a plausible version-1 envelope must agree with the stored measurements.
it('skips a noncanonical evidence tuple and continues', async () => {
  const { source } = fixture();
  const parsed = parseLine(line(1));
  if (parsed.kind !== 'record') throw new Error('expected record');
  const ref = parsed.input.facts.evidence[0]?.ref;
  if (!ref) throw new Error('expected evidence');
  const corrupted = ref.replace(
    /"measurementKey":"(?:\\.|[^"\\])*"/,
    '"measurementKey":"invalid-tuple"',
  );
  expect(corrupted).not.toBe(ref);
  await source.record({
    ...parsed.input,
    facts: {
      ...parsed.input.facts,
      evidence: [
        { source: sourceId('claude-code:session-log'), ref: corrupted },
      ],
    },
  });
  const result = await readLines([line(1), line(2)], source);
  expect(result).toMatchObject({
    recorded: 1,
    skipped: { 'unsupported-evidence': 1 },
  });
});

// sources.md: version-1 comparison fields must match the effective facts.
it.each([
  ['output', 999],
  ['total', '999'],
  ['factKey', 'invalid'],
])('skips evidence with inconsistent %s', async (key, value) => {
  const { source } = fixture();
  const parsed = parseLine(line(1));
  if (parsed.kind !== 'record') throw new Error('expected record');
  const ref = parsed.input.facts.evidence[0]?.ref;
  if (!ref) throw new Error('expected evidence');
  const data = JSON.parse(ref) as Record<string, unknown>;
  data[key] = value;
  await source.record({
    ...parsed.input,
    facts: {
      ...parsed.input.facts,
      evidence: [
        {
          source: sourceId('claude-code:session-log'),
          ref: JSON.stringify(data),
        },
      ],
    },
  });
  expect(await readLines([line(1), line(2)], source)).toMatchObject({
    recorded: 1,
    skipped: { 'unsupported-evidence': 1 },
  });
});

// sources.md: versioned evidence must use the canonical envelope as well as valid field types.
it('skips a noncanonical version-one envelope', async () => {
  const { source } = fixture();
  const parsed = parseLine(line(1));
  if (parsed.kind !== 'record') throw new Error('expected record');
  const ref = parsed.input.facts.evidence[0]?.ref;
  if (!ref) throw new Error('expected evidence');
  const noncanonical = ref.replace('{"version":1,', '{ "version":1,');
  await source.record({
    ...parsed.input,
    facts: {
      ...parsed.input.facts,
      evidence: [
        { source: sourceId('claude-code:session-log'), ref: noncanonical },
      ],
    },
  });
  expect(await readLines([line(1), line(2)], source)).toMatchObject({
    recorded: 1,
    skipped: { 'unsupported-evidence': 1 },
  });
});

// core.md 5.3: pending intents become visible only after recovery by record.
it('skips unsupported pending evidence and continues to later rows', async () => {
  const { source, ledger } = fixture();
  const parsed = parseLine(line(1));
  if (parsed.kind !== 'record') throw new Error('expected record');
  const append = ledger.appendIfAbsent.bind(ledger);
  vi.spyOn(ledger, 'appendIfAbsent')
    .mockRejectedValueOnce(new Error('append failed'))
    .mockImplementation(append);
  await expect(
    source.record({
      ...parsed.input,
      facts: {
        ...parsed.input.facts,
        evidence: [
          {
            source: sourceId('claude-code:session-log'),
            ref: '{"version":99}',
          },
        ],
      },
    }),
  ).rejects.toThrow('append failed');
  const result = await readLines([line(1), line(2)], source);
  expect(result).toMatchObject({
    recorded: 1,
    skipped: { 'unsupported-evidence': 1 },
  });
  expect(await source.line(activityId('claude-code:message-2'))).toBeDefined();
  expect(
    await source.line(activityId('claude-code:message-1')),
  ).toBeUndefined();
});

// sources.md: revision retries must use the same evidence validation as preflight.
it('skips unsupported evidence discovered after a revision conflict', async () => {
  const { source } = fixture();
  const base = line(1);
  await readLines([base], source);
  const current = await source.line(activityId('claude-code:message-1'));
  if (!current) throw new Error('expected line');
  let injected = false;
  const sink = {
    ...source,
    correct: async (input: Parameters<typeof source.correct>[0]) => {
      if (!injected) {
        injected = true;
        await source.correct({
          lineId: current.id,
          revision: 1,
          correctionKey: 'foreign-1',
          facts: {
            ...current.facts,
            evidence: [
              {
                source: sourceId('claude-code:session-log'),
                ref: '{"version":99}',
              },
            ],
          },
        });
        throw new AccountingError('RevisionConflict', {});
      }
      return source.correct(input);
    },
  };
  const higher = base.replace('"output_tokens":3', '"output_tokens":7');
  expect(await readLines([higher, line(2)], sink)).toMatchObject({
    recorded: 1,
    skipped: { 'unsupported-evidence': 1 },
  });
});

// core.md 5.3: guarded recording cannot attach aliases before checking an intent.
it('rejects guarded record calls containing aliases before claiming', async () => {
  const { source, index } = fixture();
  const parsed = parseLine(line(1));
  if (parsed.kind !== 'record') throw new Error('expected record');
  await expect(
    source.record(parsed.input, { acceptIntent: () => true }),
  ).rejects.toMatchObject({ code: 'InvalidActivity' });
  expect(await index.lookup(parsed.input.id)).toBeUndefined();
});

// core.md 5.3: another writer can claim after preflight but before record.
it('skips an unsupported claim appearing after preflight without attaching the new alias', async () => {
  const { source, index } = fixture();
  const original = parseLine(line(1));
  const changed = parseLine(
    line(1).replace(
      '"type":"assistant"',
      '"type":"assistant","gitBranch":"branch-a"',
    ),
  );
  if (original.kind !== 'record' || changed.kind !== 'record')
    throw new Error('expected records');
  let injected = false;
  const sink = {
    ...source,
    record: async (
      input: Parameters<typeof source.record>[0],
      options?: Parameters<typeof source.record>[1],
    ) => {
      if (!injected && input.id === original.input.id) {
        injected = true;
        await source.record({
          ...original.input,
          facts: {
            ...original.input.facts,
            evidence: [
              {
                source: sourceId('claude-code:session-log'),
                ref: '{"version":99}',
              },
            ],
          },
        });
      }
      return source.record(input, options);
    },
  };
  const result = await readLines(
    [
      line(1).replace(
        '"type":"assistant"',
        '"type":"assistant","gitBranch":"branch-a"',
      ),
      line(2),
    ],
    sink,
  );
  expect(result).toMatchObject({
    recorded: 1,
    skipped: { 'unsupported-evidence': 1 },
  });
  const alias = changed.input.aliases?.[0];
  if (!alias) throw new Error('expected alias');
  expect(await index.lookup(alias)).toBeUndefined();
});

// core.md 5.3: completing a pending claim may return the prior intent as created.
it('corrects a recovered pending intent with the incoming better observation', async () => {
  const { ledger, source } = fixture();
  const append = ledger.appendIfAbsent.bind(ledger);
  vi.spyOn(ledger, 'appendIfAbsent')
    .mockRejectedValueOnce(new Error('append failed'))
    .mockImplementation(append);
  const partial = line(1);
  const complete = partial
    .replace('"model":"model-a"', '"model":"model-a","stop_reason":"end_turn"')
    .replace('"output_tokens":3', '"output_tokens":7');
  await expect(readLines([partial], source)).rejects.toThrow('append failed');
  expect(await readLines([complete], source)).toMatchObject({ recorded: 1 });
  const lineView = await source.line(activityId('claude-code:message-1'));
  expect(
    lineView?.facts.measurements
      .find((q) => q.meter === 'model-usage:output-tokens')
      ?.value.toString(),
  ).toBe('7');
});

// core.md 6.1: a delayed correction must not reuse the key of a later revision.
it('survives a delayed correction after another copy already wins', async () => {
  const { source } = fixture();
  const base = line(1).replace('"output_tokens":3', '"output_tokens":1');
  const middle = base
    .replace('"output_tokens":1', '"output_tokens":5')
    .replace('record-1', 'record-2');
  const high = base
    .replace('"output_tokens":1', '"output_tokens":9')
    .replace('record-1', 'record-3');
  await readLines([base], source);
  let release: () => void = () => {};
  let reached: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const paused = {
    ...source,
    correct: async (input: Parameters<typeof source.correct>[0]) => {
      reached();
      await gate;
      return source.correct(input);
    },
  };
  const pending = readLines([high], paused);
  await ready;
  await readLines([middle], source);
  await readLines([high], source);
  release();
  await expect(pending).resolves.toMatchObject({ superseded: 1 });
});

// sources.md pricing hand-off: composer prices creation and replacement at event time.
it('persists composer-priced facts for creation and correction', async () => {
  const { source } = fixture();
  const price = {
    kind: 'priced' as const,
    amounts: [
      {
        amount: Decimal.parse('2'),
        currency: 'USD',
        basis: 'estimate' as const,
      },
    ],
  };
  const sink = {
    ...source,
    record: (
      input: Parameters<typeof source.record>[0],
      options?: Parameters<typeof source.record>[1],
    ) =>
      source.record(
        { ...input, facts: { ...input.facts, cost: price } },
        options,
      ),
    correct: (input: Parameters<typeof source.correct>[0]) =>
      source.correct({ ...input, facts: { ...input.facts, cost: price } }),
  };
  const partial = line(1);
  const complete = partial.replace(
    '"model":"model-a"',
    '"model":"model-a","stop_reason":"end_turn"',
  );
  await readLines([partial], sink);
  await readLines([complete, partial], sink);
  const effective = await source.line(activityId('claude-code:message-1'));
  expect(effective?.facts.cost).toEqual(price);
  expect(effective?.revision).toBe(1);
});

// sources.md 2: server-tool measurements use request meters and are replay-safe.
it('reports tool request totals alongside token totals', async () => {
  const { books, source } = fixture();
  const evidence = line(1).replace(
    '"input_tokens":10',
    '"server_tool_use":{"web_search_requests":2,"web_fetch_requests":1},"input_tokens":10',
  );
  await readLines([evidence, evidence], source);
  const report = await books.report(await books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(1);
  expect(
    Object.fromEntries(
      report.suspense.quantities.map((q) => [q.meter, q.value.toString()]),
    ),
  ).toMatchObject({
    'model-usage:web-search-requests': '2',
    'model-usage:web-fetch-requests': '1',
  });
});

// sources.md privacy checklist: unsafe metadata cannot become persisted facts or hints.
it('does not persist content disguised as metadata', async () => {
  const { source, books } = fixture();
  const unsafe = line(1).replace(
    '"model":"model-a"',
    '"model":"secret text\\nmore text"',
  );
  expect(await readLines([unsafe], source)).toMatchObject({
    skipped: { 'unsafe-identifier': 1 },
  });
  expect(await books.lines(await books.cut())).toEqual([]);
});

// sources.md: a long invalid path costs its label, not its usage.
it('omits a long malformed path and records both rows', async () => {
  const { source } = fixture();
  const malformed = line(1).replace(
    '"type":"assistant"',
    `"type":"assistant","cwd":"/${'a'.repeat(500)}!"`,
  );
  const unread = line(2).replace(
    '"output_tokens"',
    '"future_tokens":1,"output_tokens"',
  );
  const result = await readLines([malformed, unread], source);
  expect(result).toMatchObject({
    recorded: 2,
    omitted: { project: 1 },
    unreadUsage: { future_tokens: 1 },
    skipped: {},
  });
  expect(await source.line(activityId('claude-code:message-2'))).toBeDefined();
});

// sources.md 2: differing first-observation hints are reported, not reassigned.
it('counts differing attribution hints without reassigning', async () => {
  const a = fixture();
  const b = fixture();
  const target = costObjectId('project:one');
  for (const fixture of [a, b]) {
    await fixture.directory.create(target);
    await fixture.directory.mapHint(
      'claude-code:session',
      'session-1',
      target,
      instant('2023-01-01T00:00:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const withoutHint = line(1);
  const withHint = withoutHint.replace(
    '"type":"assistant"',
    '"type":"assistant","gitBranch":"branch-a"',
  );
  const first = await readLines([withoutHint, withHint], a.source);
  const second = await readLines([withHint, withoutHint], b.source);
  expect(first).toMatchObject({ conflictingHints: 1 });
  expect(second).toMatchObject({ conflictingHints: 1 });
  const id = activityId('claude-code:message-1');
  expect((await a.source.line(id))?.facts).toEqual(
    (await b.source.line(id))?.facts,
  );
  for (const setup of [a, b])
    await setup.books.assign({
      lineId: id,
      assignmentId: 'assign-1',
      costObject: target,
    });
  for (const setup of [a, b]) {
    const report = await setup.books.report(await setup.books.cut(), {
      asOf: instant('2024-01-01T01:00:00Z'),
    });
    expect(report.suspense.lines).toBe(0);
    expect(report.objects[0]?.id).toBe(target);
    expect(report.objects[0]?.direct.lines).toBe(1);
    expect(
      report.objects[0]?.direct.quantities
        .find((q) => q.meter === 'model-usage:input-tokens')
        ?.value.toString(),
    ).toBe('10');
  }
});

// sources.md 1: resolution instant is a posting input and conflicts name the activity.
it('reports the activity when the resolution instant changes', async () => {
  const { source } = fixture();
  const first = line(1);
  const later = first.replace('2024-01-01T00:00:00Z', '2024-01-01T01:00:00Z');
  const result = await readLines([first, later], source);
  expect(result.conflictingHints).toBe(1);
  expect(result.conflictingActivities).toEqual(['claude-code:message-1']);
});

// sources.md 1: event-time conflicts retain their first posting until reassigned.
it('converges after assignment when equal hints resolve at different times', async () => {
  const a = fixture();
  const b = fixture();
  const one = costObjectId('project:one');
  const two = costObjectId('project:two');
  for (const setup of [a, b]) {
    await setup.directory.create(one);
    await setup.directory.create(two);
    await setup.directory.mapHint(
      'claude-code:session',
      'session-1',
      one,
      instant('2023-01-01T00:00:00Z'),
      instant('2024-01-01T00:30:00Z'),
    );
    await setup.directory.mapHint(
      'claude-code:session',
      'session-1',
      two,
      instant('2024-01-01T00:30:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const early = line(1);
  const late = early.replace('2024-01-01T00:00:00Z', '2024-01-01T01:00:00Z');
  await readLines([early], a.source);
  expect(await readLines([late], a.source)).toMatchObject({
    conflictingHints: 1,
    conflictingActivities: ['claude-code:message-1'],
  });
  await readLines([late], b.source);
  expect(await readLines([early], b.source)).toMatchObject({
    conflictingHints: 1,
    conflictingActivities: ['claude-code:message-1'],
  });
  const id = activityId('claude-code:message-1');
  expect((await a.source.line(id))?.destination).toEqual({
    kind: 'cost-object',
    id: one,
  });
  expect((await b.source.line(id))?.destination).toEqual({
    kind: 'cost-object',
    id: two,
  });
  expect((await a.source.line(id))?.facts).toEqual(
    (await b.source.line(id))?.facts,
  );
  for (const setup of [a, b])
    await setup.books.assign({
      lineId: id,
      assignmentId: 'assign-1',
      costObject: one,
    });
  const asOf = instant('2024-01-01T02:00:00Z');
  const left = await a.books.report(await a.books.cut(), { asOf });
  expect(left).toEqual(await b.books.report(await b.books.cut(), { asOf }));
  expect(left.objects[0]?.id).toBe(one);
  expect(left.objects[0]?.direct.lines).toBe(1);
  expect(
    left.objects[0]?.direct.quantities
      .find((q) => q.meter === 'model-usage:input-tokens')
      ?.value.toString(),
  ).toBe('10');
});

// sources.md 1: conflicting posting inputs retain first attribution until composer assignment.
it('converges after the composer assigns conflicting copies in either order', async () => {
  const a = fixture();
  const b = fixture();
  const one = costObjectId('project:one');
  const two = costObjectId('project:two');
  for (const setup of [a, b]) {
    await setup.directory.create(one);
    await setup.directory.create(two);
    await setup.directory.mapHint(
      'claude-code:session',
      'session-1',
      one,
      instant('2023-01-01T00:00:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
    await setup.directory.mapHint(
      'claude-code:session',
      'session-2',
      two,
      instant('2023-01-01T00:00:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const first = line(1);
  const second = first.replace('session-1', 'session-2');
  await readLines([first], a.source);
  expect(await readLines([second, first], a.source)).toMatchObject({
    conflictingHints: 1,
    conflictingActivities: ['claude-code:message-1'],
  });
  await readLines([second], b.source);
  expect(await readLines([first, second], b.source)).toMatchObject({
    conflictingHints: 1,
    conflictingActivities: ['claude-code:message-1'],
  });
  const id = activityId('claude-code:message-1');
  expect((await a.source.line(id))?.destination).toEqual({
    kind: 'cost-object',
    id: one,
  });
  expect((await b.source.line(id))?.destination).toEqual({
    kind: 'cost-object',
    id: two,
  });
  expect((await a.source.line(id))?.facts).toEqual(
    (await b.source.line(id))?.facts,
  );
  for (const setup of [a, b])
    await setup.books.assign({
      lineId: id,
      assignmentId: 'assign-1',
      costObject: one,
    });
  const asOf = instant('2024-01-01T01:00:00Z');
  const left = await a.books.report(await a.books.cut(), { asOf });
  const right = await b.books.report(await b.books.cut(), { asOf });
  expect(left).toEqual(right);
  expect(left.suspense.lines).toBe(0);
  expect(left.objects.map((entry) => entry.id)).toEqual([one]);
  expect(left.objects[0]?.direct.lines).toBe(1);
  expect(
    Object.fromEntries(
      (left.objects[0]?.direct.quantities ?? []).map((q) => [
        q.meter,
        q.value.toString(),
      ]),
    ),
  ).toEqual({
    'model-usage:input-tokens': '10',
    'model-usage:output-tokens': '3',
    'model-usage:cache-read-input-tokens': '2',
    'model-usage:cache-creation-input-tokens': '4',
  });
});

// sources.md 2: identical copies resolve the same first-observation hints.
it('keeps attribution stable when identical copies are replayed in overlapping chunks', async () => {
  const a = fixture();
  const b = fixture();
  const target = costObjectId('project:one');
  for (const setup of [a, b]) {
    await setup.directory.create(target);
    await setup.directory.mapHint(
      'claude-code:session',
      'session-1',
      target,
      instant('2023-01-01T00:00:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const observation = line(1);
  const one = await readLines([observation], a.source);
  const replay = await readLines([observation, observation], a.source);
  await readLines([observation, observation, observation], b.source);
  expect(one.conflictingHints).toBe(0);
  expect(replay).toMatchObject({ superseded: 2, conflictingHints: 0 });
  const asOf = instant('2024-01-01T01:00:00Z');
  const left = await a.books.report(await a.books.cut(), { asOf });
  const right = await b.books.report(await b.books.cut(), { asOf });
  expect(left).toEqual(right);
  for (const report of [left, right]) {
    expect(report.suspense.lines).toBe(0);
    expect(report.objects.map((entry) => entry.id)).toEqual([target]);
    expect(report.objects[0]?.direct.lines).toBe(1);
    expect(
      Object.fromEntries(
        (report.objects[0]?.direct.quantities ?? []).map((q) => [
          q.meter,
          q.value.toString(),
        ]),
      ),
    ).toEqual({
      'model-usage:input-tokens': '10',
      'model-usage:output-tokens': '3',
      'model-usage:cache-read-input-tokens': '2',
      'model-usage:cache-creation-input-tokens': '4',
    });
  }
});

// sources.md 1: replay and reversal leave effective reports unchanged.
it('is idempotent and order independent for repeated identical observations', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 0, max: 10 }), { maxLength: 15 }),
      async (ids) => {
        const a = fixture();
        const b = fixture();
        const rows = ids.map(line);
        await readLines(rows, a.source);
        await readLines([...rows].reverse(), b.source);
        await readLines(rows, b.source);
        const asOf = instant('2024-01-01T01:00:00Z');
        expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
          await b.books.report(await b.books.cut(), { asOf }),
        );
      },
    ),
  );
});

// sources.md 1: a native message can have more than one usage observation.
it('does not change totals when observations of one message arrive in reverse order', async () => {
  const first = line(1);
  const later = first.replace('"input_tokens":10', '"input_tokens":20');
  const a = fixture();
  const b = fixture();
  await readLines([first, later], a.source);
  await readLines([later, first], b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
});

// sources.md 2: equal output, total and UUID must still resolve differing measurements.
it('breaks completeness ties by the full measurement tuple across chunks', async () => {
  const first = line(1).replace(
    '"cache_read_input_tokens":2',
    '"cache_read_input_tokens":2',
  );
  const second = first
    .replace('"input_tokens":10', '"input_tokens":9')
    .replace('"cache_read_input_tokens":2', '"cache_read_input_tokens":3');
  const a = fixture();
  const b = fixture();
  await readLines([first], a.source);
  await readLines([second], a.source);
  await readLines([second, first], b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  const report = await a.books.report(await a.books.cut(), { asOf });
  expect(report).toEqual(await b.books.report(await b.books.cut(), { asOf }));
  expect(
    Object.fromEntries(
      report.suspense.quantities.map((q) => [q.meter, q.value.toString()]),
    ),
  ).toMatchObject({
    'model-usage:input-tokens': '9',
    'model-usage:cache-read-input-tokens': '3',
  });
});

// sources.md 2: tool counts participate in the complete measurement tuple.
it('breaks tied token counts by the tool measurement', async () => {
  const a = fixture();
  const b = fixture();
  const one = line(1).replace(
    '"input_tokens":10',
    '"server_tool_use":{"web_search_requests":1,"web_fetch_requests":0},"input_tokens":10',
  );
  const two = one.replace('"web_search_requests":1', '"web_search_requests":2');
  await readLines([one, two], a.source);
  await readLines([two, one], b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  const left = await a.books.report(await a.books.cut(), { asOf });
  expect(left).toEqual(await b.books.report(await b.books.cut(), { asOf }));
  expect(
    left.suspense.quantities
      .find((q) => q.meter === 'model-usage:web-search-requests')
      ?.value.toString(),
  ).toBe('2');
});

// sources.md 1: ties in native ordering cannot leave different effective facts.
it('converges when tied measurements and UUID carry different fact fields', async () => {
  const a = fixture();
  const b = fixture();
  const first = line(1);
  const second = first.replace('"model":"model-a"', '"model":"model-b"');
  await readLines([first, second], a.source);
  await readLines([second, first], b.source);
  const id = activityId('claude-code:message-1');
  expect((await a.source.line(id))?.facts).toEqual(
    (await b.source.line(id))?.facts,
  );
  expect((await a.source.line(id))?.facts.dimensions.model).toBe('model-b');
});

// sources.md 2: the most complete observation wins in any permutation.
it('converges on the complete observation in either order', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 100 }), async (output) => {
      const base = line(1);
      const partial = base.replace('"uuid":"record-1"', '"uuid":"record-a"');
      const complete = base
        .replace('"uuid":"record-1"', '"uuid":"record-b"')
        .replace(
          '"model":"model-a"',
          '"model":"model-a","stop_reason":"end_turn"',
        )
        .replace('"output_tokens":3', `"output_tokens":${String(output)}`);
      const a = fixture();
      const b = fixture();
      await readLines([partial, complete], a.source);
      await readLines([complete, partial], b.source);
      const asOf = instant('2024-01-01T01:00:00Z');
      expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
        await b.books.report(await b.books.cut(), { asOf }),
      );
    }),
  );
});

// sources.md 2: completion, output, total and UUID form a lexicographic order.
it('selects the highest observation across permutations', async () => {
  const make = (uuid: string, stop: boolean, input: number, output: number) =>
    JSON.stringify({
      type: 'assistant',
      uuid,
      sessionId: 'session-1',
      timestamp: '2024-01-01T00:00:00Z',
      message: {
        id: 'message-1',
        model: 'model-a',
        stop_reason: stop ? 'end_turn' : null,
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
  const observations = [
    make('record-a', false, 99, 99),
    make('record-b', true, 2, 3),
    make('record-c', true, 3, 3),
    make('record-d', true, 3, 3),
  ];
  await fc.assert(
    fc.asyncProperty(
      fc.shuffledSubarray(observations, { minLength: 4, maxLength: 4 }),
      async (order) => {
        const { books, source } = fixture();
        for (const observation of order) await readLines([observation], source);
        const report = await books.report(await books.cut(), {
          asOf: instant('2024-01-01T01:00:00Z'),
        });
        expect(
          report.suspense.quantities
            .find((quantity) => quantity.meter === 'model-usage:input-tokens')
            ?.value.toString(),
        ).toBe('3');
        const winner = await source.line(activityId('claude-code:message-1'));
        expect(winner?.facts.evidence[0]?.ref).toContain('record-d');
        expect(
          report.suspense.quantities
            .find((quantity) => quantity.meter === 'model-usage:output-tokens')
            ?.value.toString(),
        ).toBe('3');
        const concurrent = fixture();
        await Promise.all(
          order.map((observation) =>
            readLines([observation], concurrent.source),
          ),
        );
        const concurrentWinner = await concurrent.source.line(
          activityId('claude-code:message-1'),
        );
        expect(concurrentWinner?.facts.evidence[0]?.ref).toContain('record-d');
      },
    ),
  );
});
