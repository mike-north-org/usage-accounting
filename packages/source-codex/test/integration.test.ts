/** Exercise replay and corrections through the real in-memory accounting ports. */
import { expect, it } from 'vitest';
import { vi } from 'vitest';
import {
  createBooks,
  activityId,
  Decimal,
  costObjectId,
  instant,
  ledgerId,
  MeterRegistry,
  meterId,
  sourceId,
} from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import { createStreamReader, readLines, registerMeters } from '../src/index.js';

/** A fresh accounting system for comparing effective reports. */
function booksFixture() {
  const meters = new MeterRegistry();
  registerMeters(meters);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new MemoryCostObjectDirectory();
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  return {
    books,
    directory,
    source: books.source({
      sources: [sourceId('codex:session-log')],
      namespaces: ['codex'],
    }),
  };
}
/** A synthetic cumulative snapshot with a distinct native observation rank. */
function event(ordinal: number, input: number) {
  return JSON.stringify({
    type: 'event_msg',
    ordinal,
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
}
const header = [
  JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-a', model_provider: 'vendor-a' },
  }),
  JSON.stringify({
    type: 'turn_context',
    ordinal: 1,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-a', model: 'model-a' },
  }),
];

// An early file and its later complete copy must lead to the same effective report.
it('reconciles overlapping rollout snapshots in either order and on replay', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const early = [...header, event(2, 10)];
  const complete = [...early, event(3, 15)];
  await readLines(early, a.source);
  await readLines(complete, a.source);
  await readLines(complete, b.source);
  await readLines(early, b.source);
  await readLines(complete, b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  const left = await a.books.report(await a.books.cut(), { asOf });
  const right = await b.books.report(await b.books.cut(), { asOf });
  expect(left).toEqual(right);
  expect(left.suspense.lines).toBe(1);
  expect(
    left.suspense.quantities
      .find((q) => q.meter === 'model-usage:input-tokens')
      ?.value.toString(),
  ).toBe('15');
});

it('does not resubmit an already processed overlapping ordinal', async () => {
  const fixture = booksFixture();
  const record = vi.fn((input: import('@usage-accounting/core').RecordInput) =>
    fixture.source.record(input),
  );
  const reader = createStreamReader('stream-a', { ...fixture.source, record });
  const rows = [
    ...header,
    event(2, 10),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  await reader.read(rows.slice(0, 3));
  await reader.read(rows.slice(2));
  expect(record).toHaveBeenCalledTimes(2);
});

it('rejects an entire conflicting fragment in either order without retaining its new row', async () => {
  for (const reverse of [false, true]) {
    const f = booksFixture();
    const reader = createStreamReader('stream-a', f.source);
    await reader.read([...header, event(2, 10)]);
    const added = event(3, 20);
    const conflict = event(2, 11);
    await expect(
      reader.read(reverse ? [conflict, added] : [added, conflict]),
    ).rejects.toThrow('Conflicting fragment ordinal');
    await reader.read([]);
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('10');
  }
});

it('accepts a differently formatted equivalent overlap and counts only new rows', async () => {
  const f = booksFixture();
  const reader = createStreamReader('stream-a', f.source);
  const first = await reader.read([...header, event(2, 10)]);
  expect(first).toMatchObject({
    recorded: 1,
    superseded: 0,
    skipped: { 'context-record': 2 },
  });
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const second = await reader.read([' ' + event(2, 10), context, event(4, 25)]);
  expect(second).toMatchObject({
    recorded: 1,
    superseded: 0,
    skipped: { 'context-record': 1 },
  });
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-b'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('does not accept a lossy fractional counter as an equivalent overlapping row', async () => {
  const f = booksFixture();
  const reader = createStreamReader('stream-a', f.source);
  await reader.read([...header, event(2, 1)]);
  const fractional = event(2, 1).replace(
    '"input_tokens":1',
    '"input_tokens":1.00000000000000001',
  );
  const result = await reader.read([fractional]);
  expect(result.skipped['malformed-record']).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('1');
});

it('uses percent-encoded colons for native session and turn identifiers', async () => {
  const f = booksFixture();
  const rows = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session:a', model_provider: 'vendor-a' },
    }),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 1,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn:b', model: 'model-a' },
    }),
    event(2, 10),
  ];
  await readLines(rows, f.source);
  expect(
    (
      await f.source.line(activityId('codex:session%3Aa/turn%3Ab'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
});

it('ignores unrelated numeric fields and recovers after an invalid usage snapshot', async () => {
  const f = booksFixture();
  const future = JSON.stringify({
    type: 'future',
    ordinal: 3,
    payload: { ordinal: 0.5, input_tokens: 0.5 },
  });
  const invalid = event(4, 11).replace(
    '"input_tokens":11',
    '"input_tokens":1.00000000000000001',
  );
  const rows = [...header, event(2, 10), future, invalid, event(5, 15)];
  const result = await readLines(rows, f.source);
  expect(result.skipped['unsupported-type']).toBe(1);
  expect(result.skipped['malformed-record']).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('keeps whole and fragmented ingestion equal around malformed JSON', async () => {
  const rows = [
    ...header,
    event(2, 10),
    '{',
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  const a = booksFixture();
  const b = booksFixture();
  const whole = await readLines(rows, a.source);
  const stream = createStreamReader('stream-a', b.source);
  const fragment = await stream.read(rows);
  expect(whole.skipped['malformed-json']).toBe(1);
  expect(fragment.skipped['malformed-json']).toBe(1);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
  expect(
    (
      await a.source.line(activityId('codex:session-a/turn-b'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it.each([
  { turn_id: '  ', model: 'model-a', timestamp: '2024-01-01T00:00:00Z' },
  { turn_id: 'turn-a', model: '  ', timestamp: '2024-01-01T00:00:00Z' },
  { turn_id: 'turn-a', model: 'model-a', timestamp: 'invalid' },
])('does not rebase a turn after invalid context metadata', async (bad) => {
  const f = booksFixture();
  const badContext = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: bad.timestamp,
    payload: { turn_id: bad.turn_id, model: bad.model },
  });
  const goodContext = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-a', model: 'model-a' },
  });
  const result = await readLines(
    [...header, event(2, 10), badContext, goodContext, event(5, 15)],
    f.source,
  );
  expect(result.skipped['malformed-context']).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('counts malformed fragment records while retaining valid fragments', async () => {
  const f = booksFixture();
  const reader = createStreamReader('stream-a', f.source);
  const summary = await reader.read(['{', ...header, event(2, 10)]);
  expect(summary.skipped['malformed-json']).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
});

it('reconciles overlapping chunks in either order to the unsplit turn totals', async () => {
  const rows = [
    ...header,
    event(2, 10),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  const full = booksFixture();
  await readLines(rows, full.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  const expected = await full.books.report(await full.books.cut(), { asOf });
  expect(expected.suspense.lines).toBe(2);
  expect(
    expected.suspense.quantities
      .find((q) => q.meter === 'model-usage:input-tokens')
      ?.value.toString(),
  ).toBe('25');
  for (const chunks of [
    [rows.slice(0, 3), rows.slice(2)],
    [rows.slice(2), rows.slice(0, 3)],
  ]) {
    const fixture = booksFixture();
    const reader = createStreamReader('stream-a', fixture.source);
    for (const chunk of chunks) await reader.read(chunk);
    expect(
      await fixture.books.report(await fixture.books.cut(), { asOf }),
    ).toEqual(expected);
    expect(
      (
        await fixture.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('10');
    expect(
      (
        await fixture.source.line(activityId('codex:session-a/turn-b'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('15');
  }
});

it('uses stable attribution time when a later observation is encountered first', async () => {
  const a = booksFixture();
  const b = booksFixture();
  for (const fixture of [a, b]) {
    await fixture.directory.create(costObjectId('project:one'));
    await fixture.directory.mapHint(
      'codex:session',
      'session-a',
      costObjectId('project:one'),
      instant('2024-01-01T00:00:30Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const stable = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session-a', model_provider: 'vendor-a' },
    }),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 1,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    }),
  ];
  const earlier = [...stable, event(2, 10)];
  const later = [...earlier, event(3, 15).replace('00:00:00Z', '00:01:00Z')];
  await readLines(earlier, a.source);
  await readLines(later, a.source);
  await readLines(later, b.source);
  await readLines(earlier, b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
  for (const fixture of [a, b]) {
    const line = await fixture.source.line(
      activityId('codex:session-a/turn-a'),
    );
    expect(line?.facts.occurredAt).toBe('2024-01-01T00:00:00.000Z');
    expect(line?.destination).toEqual({ kind: 'suspense' });
  }
});

it('handles conflicting copies of the same ranked observation independently of arrival order', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const left = [...header, event(2, 10)];
  const right = [...header, event(2, 20)];
  await readLines(left, a.source);
  await readLines(right, a.source);
  await readLines(right, b.source);
  await readLines(left, b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
});

it('prefers a larger token count when same-rank observations differ', async () => {
  const fixture = booksFixture();
  await readLines([...header, event(2, 9)], fixture.source);
  await readLines([...header, event(2, 10)], fixture.source);
  const line = await fixture.source.line(activityId('codex:session-a/turn-a'));
  expect(line?.facts.measurements[0]?.value.toString()).toBe('10');
});

it('does not append another correction when a complete rollout is replayed', async () => {
  const fixture = booksFixture();
  const full = [...header, event(2, 10), event(3, 15)];
  await readLines(full, fixture.source);
  const before = await fixture.source.line(
    activityId('codex:session-a/turn-a'),
  );
  await readLines(full, fixture.source);
  const after = await fixture.source.line(activityId('codex:session-a/turn-a'));
  expect(before?.revision).toBe(1);
  expect(after?.revision).toBe(before?.revision);
});

it('converges on the larger observation in either arrival order', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const early = [...header, event(2, 10)];
  const complete = [...header, event(2, 20)];
  await readLines(early, a.source);
  await readLines(complete, a.source);
  await readLines(complete, b.source);
  await readLines(early, b.source);
  for (const fixture of [a, b]) {
    const line = await fixture.source.line(
      activityId('codex:session-a/turn-a'),
    );
    expect(line?.facts.measurements[0]?.value.toString()).toBe('20');
    expect(line?.destination).toEqual({ kind: 'suspense' });
  }
});

it('names conflicting metadata while preserving the first destination', async () => {
  const a = booksFixture();
  const b = booksFixture();
  for (const fixture of [a, b]) {
    await fixture.directory.create(costObjectId('project:one'));
    await fixture.directory.mapHint(
      'codex:project',
      '/work/project-a',
      costObjectId('project:one'),
      instant('2023-01-01T00:00:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const absent = [...header, event(2, 10)];
  const present = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: {
        id: 'session-a',
        model_provider: 'vendor-a',
        cwd: '/work/project-a',
      },
    }),
    ...header.slice(1),
    event(2, 10),
  ];
  await readLines(absent, a.source);
  const conflictA = await readLines(present, a.source);
  await readLines(present, b.source);
  const conflictB = await readLines(absent, b.source);
  for (const conflict of [conflictA, conflictB]) {
    expect(conflict.conflictingHints).toBe(1);
    expect(conflict.conflictingActivities).toEqual(['codex:session-a/turn-a']);
  }
  const lineA = await a.source.line(activityId('codex:session-a/turn-a'));
  const lineB = await b.source.line(activityId('codex:session-a/turn-a'));
  expect(lineA?.destination).toEqual({ kind: 'suspense' });
  expect(lineB?.destination).toEqual({
    kind: 'cost-object',
    id: costObjectId('project:one'),
  });
  expect(lineA?.facts.measurements[0]?.value.toString()).toBe('10');
  expect(lineB?.facts.measurements[0]?.value.toString()).toBe('10');
});

it('converges complete effective facts despite conflicting first posting hints', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const alternate = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: {
      id: 'session-a',
      model_provider: 'vendor-a',
      cwd: '/work/project-a',
    },
  });
  const low = [...header, event(2, 10)];
  const high = [alternate, header[1] as string, event(2, 20)];
  await readLines(low, a.source);
  await readLines(high, a.source);
  await readLines(high, b.source);
  await readLines(low, b.source);
  const first = await a.source.line(activityId('codex:session-a/turn-a'));
  const second = await b.source.line(activityId('codex:session-a/turn-a'));
  expect(first?.destination).toEqual({ kind: 'suspense' });
  expect(second?.destination).toEqual({ kind: 'suspense' });
  expect(first?.facts).toEqual(second?.facts);
  expect(first?.facts.measurements[0]?.value.toString()).toBe('20');
});

it('converges evidence when equal-count copies have different posting inputs', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const alternate = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: {
      id: 'session-a',
      model_provider: 'vendor-a',
      cwd: '/work/project-a',
    },
  });
  const first = [...header, event(2, 10)];
  const second = [alternate, header[1] as string, event(2, 10)];
  await readLines(first, a.source);
  await readLines(second, a.source);
  await readLines(second, b.source);
  await readLines(first, b.source);
  expect(
    (await a.source.line(activityId('codex:session-a/turn-a')))?.facts,
  ).toEqual((await b.source.line(activityId('codex:session-a/turn-a')))?.facts);
});

it('reports per-turn deltas once for distinct turns and a rollout replay', async () => {
  const fixture = booksFixture();
  const context = (ordinal: number, id: string) =>
    JSON.stringify({
      type: 'turn_context',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: id, model: 'model-a' },
    });
  const usage = (
    ordinal: number,
    input: number,
    cached: number,
    output: number,
    reasoning: number,
  ) =>
    JSON.stringify({
      type: 'event_msg',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 1,
            reasoning_output_tokens: 0,
          },
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: output,
            reasoning_output_tokens: reasoning,
          },
        },
      },
    });
  const rows = [
    header[0] as string,
    context(1, 'turn-a'),
    usage(2, 10, 2, 4, 1),
    context(3, 'turn-b'),
    usage(4, 25, 5, 10, 3),
  ];
  await readLines(rows, fixture.source);
  await readLines(rows, fixture.source);
  const report = await fixture.books.report(await fixture.books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(2);
  expect(
    Object.fromEntries(
      report.suspense.quantities.map((q) => [q.meter, q.value.toString()]),
    ),
  ).toEqual({
    'model-usage:input-tokens': '25',
    'model-usage:cache-read-input-tokens': '5',
    'model-usage:output-tokens': '10',
    'model-usage:reasoning-output-tokens': '3',
  });
});

it('does not price cache writes against an unobserved predecessor counter', async () => {
  const f = booksFixture();
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const usage = JSON.stringify({
    type: 'event_msg',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 25,
          cached_input_tokens: 0,
          cache_write_input_tokens: 4,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const result = await readLines(
    [...header, event(2, 10), context, usage],
    f.source,
  );
  expect(result.skipped['unknown-cache-baseline']).toBe(1);
  expect(
    await f.source.line(activityId('codex:session-a/turn-b')),
  ).toBeUndefined();
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
});

it('skips unsupported stored evidence without attaching aliases and continues to later turns', async () => {
  const f = booksFixture();
  const id = activityId('codex:session-a/turn-a');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [
      { source: sourceId('codex:session-log'), ref: 'unknown-format' },
    ],
    measurements: [
      {
        meter: meterId('model-usage:input-tokens'),
        value: Decimal.parse('10'),
      },
    ],
    dimensions: { vendor: 'vendor-a', model: 'model-a' },
    cost: { kind: 'unknown' as const, reason: 'not priced by source' },
    funding: { kind: 'unknown' as const, reason: 'not observed' },
    evidenceRank: 1,
  };
  await f.source.record({ id, hints: [], facts });
  const before = await f.source.line(id);
  const rows = [
    ...header,
    event(2, 10),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  const summary = await readLines(rows, f.source);
  expect(summary.skipped['unsupported-evidence']).toBe(1);
  expect(await f.source.line(id)).toEqual(before);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-b'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('does not attach aliases when unsupported evidence wins a concurrent claim', async () => {
  const f = booksFixture();
  const id = activityId('codex:session-a/turn-a');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [
      { source: sourceId('codex:session-log'), ref: 'unknown-format' },
    ],
    measurements: [
      {
        meter: meterId('model-usage:input-tokens'),
        value: Decimal.parse('10'),
      },
    ],
    dimensions: { vendor: 'vendor-a', model: 'model-a' },
    cost: { kind: 'unknown' as const, reason: 'not priced by source' },
    funding: { kind: 'unknown' as const, reason: 'not observed' },
    evidenceRank: 1,
  };
  const sink = {
    line: f.source.line,
    correct: (input: import('@usage-accounting/core').CorrectInput) =>
      f.source.correct(input),
    record: async (input: import('@usage-accounting/core').RecordInput) => {
      await f.source.record({ id, hints: [], facts });
      return f.source.record(input);
    },
  };
  const summary = await readLines([...header, event(2, 10)], sink);
  const stored = await f.source.line(id);
  expect(summary.skipped['unsupported-evidence']).toBe(1);
  expect(stored?.aliases).toEqual([]);
  expect(stored?.facts.evidence[0]?.ref).toBe('unknown-format');
  expect(stored?.revision).toBe(0);
});

it('lets a composer price initial facts and replacement facts before writing', async () => {
  const fixture = booksFixture();
  const price = (
    facts: import('@usage-accounting/core').ActivityFacts,
  ): import('@usage-accounting/core').ActivityFacts => ({
    ...facts,
    cost: {
      kind: 'priced',
      amounts: [
        {
          amount: Decimal.parse(facts.measurements[0]?.value.toString() ?? '0'),
          currency: 'USD',
          basis: 'estimate',
        },
      ],
    },
  });
  const sink = {
    line: fixture.source.line,
    record: (input: import('@usage-accounting/core').RecordInput) =>
      fixture.source.record({ ...input, facts: price(input.facts) }),
    correct: (input: import('@usage-accounting/core').CorrectInput) =>
      fixture.source.correct({ ...input, facts: price(input.facts) }),
  };
  await readLines([...header, event(2, 10)], sink);
  const initial = await fixture.source.line(
    activityId('codex:session-a/turn-a'),
  );
  expect(initial?.facts.evidenceRank).toBe(2);
  expect(initial?.facts.cost.kind).toBe('priced');
  if (initial?.facts.cost.kind !== 'priced')
    throw new Error('expected initial price');
  expect(initial.facts.cost.amounts[0]?.amount.toString()).toBe('10');
  await readLines([...header, event(2, 10), event(3, 15)], sink);
  const line = await fixture.source.line(activityId('codex:session-a/turn-a'));
  expect(line?.facts.cost.kind).toBe('priced');
  if (line?.facts.cost.kind !== 'priced')
    throw new Error('expected priced facts');
  expect(line.facts.cost.amounts[0]?.amount.toString()).toBe('15');
  expect(line.facts.evidenceRank).toBe(3);
});
