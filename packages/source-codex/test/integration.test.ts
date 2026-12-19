/** Exercise replay and corrections through the real in-memory accounting ports. */
import { expect, it } from 'vitest';
import fc from 'fast-check';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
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
import { readRoot, registerMeters } from '../src/index.js';
import { readLines } from './whole-file.js';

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
          input_tokens: ordinal * 100,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
}
/** A cumulative tuple now maps to its session identity. */
function responseTupleId(totals: number[], session = 'session-a') {
  if (totals.some((total) => total < 0)) throw new Error('invalid total');
  return activityId(`codex:${encodeURIComponent(session)}`);
}
function responseId(ordinal: number, session = 'session-a') {
  return responseTupleId([ordinal * 100, 0, 0, 0, 0], session);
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

it('combines crossed cumulative counters rather than selecting one row', async () => {
  const f = booksFixture();
  const reverse = booksFixture();
  const row = (ordinal: number, input: number, output: number) => {
    const value = JSON.parse(event(ordinal, 1)) as {
      payload: { info: Record<string, unknown> };
    };
    value.payload.info.total_token_usage = {
      input_tokens: input,
      cached_input_tokens: 10,
      output_tokens: output,
      reasoning_output_tokens: 0,
    };
    return JSON.stringify(value);
  };
  const first = row(2, 100, 200);
  const second = row(3, 200, 100);
  await readLines([...header, first, second], f.source);
  await readLines([...header, second], reverse.source);
  await readLines([...header, first], reverse.source);
  const a = await f.source.line(activityId('codex:session-a'));
  const b = await reverse.source.line(activityId('codex:session-a'));
  expect(a?.facts.measurements.map((m) => m.value.toString())).toEqual([
    '190',
    '10',
    '200',
    '0',
  ]);
  expect(b?.facts).toEqual(a?.facts);
});

it('retains billed maxima across a context-window overflow and replay', async () => {
  const f = booksFixture();
  const row = (
    ordinal: number,
    input: number,
    cached: number,
    output: number,
    total: number,
  ) => {
    const value = JSON.parse(event(ordinal, 1)) as {
      payload: { info: Record<string, unknown> };
    };
    value.payload.info.total_token_usage = {
      input_tokens: input,
      cached_input_tokens: cached,
      output_tokens: output,
      reasoning_output_tokens: 0,
      total_tokens: total,
    };
    return JSON.stringify(value);
  };
  const positive = row(2, 100, 20, 10, 110);
  const overflow = row(3, 0, 0, 0, 8192);
  await readLines([...header, positive], f.source);
  await readLines([...header, positive, overflow], f.source);
  expect(
    (
      await f.source.line(activityId('codex:session-a'))
    )?.facts.measurements.map((m) => m.value.toString()),
  ).toEqual(['80', '20', '10', '0']);
});

it('uses componentwise maxima when a larger snapshot omits the aggregate', async () => {
  const f = booksFixture();
  const row = (ordinal: number, usage: Record<string, number>) => {
    const value = JSON.parse(event(ordinal, 1)) as {
      payload: { info: Record<string, unknown> };
    };
    value.payload.info.total_token_usage = usage;
    return JSON.stringify(value);
  };
  const small = row(2, {
    input_tokens: 100,
    cached_input_tokens: 20,
    output_tokens: 10,
    reasoning_output_tokens: 0,
    total_tokens: 110,
  });
  const large = row(3, {
    input_tokens: 1000,
    cached_input_tokens: 400,
    output_tokens: 300,
    reasoning_output_tokens: 0,
  });
  await readLines([...header, large], f.source);
  await readLines([...header, small, large], f.source);
  expect(
    (
      await f.source.line(activityId('codex:session-a'))
    )?.facts.measurements.map((m) => m.value.toString()),
  ).toEqual(['600', '400', '300', '0']);
});

it('rejects conflicting explicit session ids even with the same thread id', async () => {
  const f = booksFixture();
  const h = (session: string) =>
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: {
        id: 'thread-a',
        session_id: session,
        model_provider: 'vendor-a',
      },
    });
  const result = await readLines(
    [h('session-a'), h('session-b'), header[1] as string, event(2, 1)],
    f.source,
  );
  expect(result.skipped['conflicting-sessions']).toBe(1);
  expect(
    (
      await f.books.report(await f.books.cut(), {
        asOf: instant('2024-01-01T01:00:00Z'),
      })
    ).suspense.lines,
  ).toBe(0);
});

it('omits the model when a no-turn-id context names another model', async () => {
  const f = booksFixture();
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { model: 'model-b' },
  });
  await readLines([...header, context, event(4, 1)], f.source);
  expect(
    (await f.source.line(activityId('codex:session-a')))?.facts.dimensions
      .model,
  ).toBeUndefined();
});

it('does not overwrite a stored version-five tuple that disagrees with facts', async () => {
  const seed = booksFixture();
  await readLines([...header, event(2, 1)], seed.source);
  const id = activityId('codex:session-a');
  const line = await seed.source.line(id);
  if (!line) throw new Error('missing seed');
  const ref = JSON.parse(line.facts.evidence[0]?.ref ?? '{}') as Record<
    string,
    unknown
  >;
  ref.tuple = [-1, 100, 0, 0, -1, 1];
  const f = booksFixture();
  await f.source.record({
    id,
    hints: line.hints,
    facts: {
      ...line.facts,
      evidence: [
        { source: sourceId('codex:session-log'), ref: JSON.stringify(ref) },
      ],
    },
  });
  const before = await f.source.line(id);
  const result = await readLines([...header, event(3, 1)], f.source);
  expect(result.skipped['unsupported-evidence']).toBe(1);
  expect(await f.source.line(id)).toEqual(before);
});

it('uses native session identity across different threads', async () => {
  const f = booksFixture();
  const h = (thread: string) =>
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: {
        id: thread,
        session_id: 'session-root',
        model_provider: 'vendor-a',
      },
    });
  await readLines([h('thread-a'), header[1] as string, event(2, 1)], f.source);
  await readLines([h('thread-b'), header[1] as string, event(3, 1)], f.source);
  const report = await f.books.report(await f.books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-root'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('300');
});

it('includes model evidence from context without a turn id', async () => {
  const f = booksFixture();
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 1,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { model: 'model-b' },
  });
  await readLines([header[0] as string, context, event(2, 1)], f.source);
  expect(
    (await f.source.line(activityId('codex:session-a')))?.facts.dimensions
      .model,
  ).toBe('model-b');
});

it('retains componentwise maxima when cumulative counters cross', async () => {
  const f = booksFixture();
  const row = (
    ordinal: number,
    input: number,
    output: number,
    total: number,
  ) => {
    const value = JSON.parse(event(ordinal, 1)) as {
      payload: { info: { total_token_usage: Record<string, number> } };
    };
    value.payload.info.total_token_usage = {
      input_tokens: input,
      cached_input_tokens: 20,
      output_tokens: output,
      reasoning_output_tokens: 0,
      total_tokens: total,
    };
    return JSON.stringify(value);
  };
  await readLines(
    [...header, row(2, 100, 1, 101), row(3, 90, 200, 290)],
    f.source,
  );
  expect(
    (
      await f.source.line(activityId('codex:session-a'))
    )?.facts.measurements.map((m) => m.value.toString()),
  ).toEqual(['80', '20', '200', '0']);
});

it('converges concurrent session scans on the highest cumulative tuple', async () => {
  const f = booksFixture();
  await readLines([...header, event(2, 1)], f.source);
  await Promise.all([
    readLines([...header, event(3, 1)], f.source),
    readLines([...header, event(4, 1)], f.source),
  ]);
  const line = await f.source.line(activityId('codex:session-a'));
  expect(line?.facts.measurements[0]?.value.toString()).toBe('400');
});

it('records cumulative usage without relying on the last-response counter', async () => {
  const f = booksFixture();
  const row = JSON.parse(event(2, 5)) as {
    payload: { info: Record<string, unknown> };
  };
  row.payload.info.last_token_usage = { input_tokens: 'invalid' };
  const result = await readLines([...header, JSON.stringify(row)], f.source);
  expect(
    (
      await f.source.line(activityId('codex:session-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('200');
  expect(result.skipped['invalid-usage']).toBeUndefined();
});

it('records disjoint cached and uncached input from the winning cumulative snapshot', async () => {
  const f = booksFixture();
  const row = JSON.parse(event(2, 1)) as {
    payload: { info: { total_token_usage: Record<string, number> } };
  };
  row.payload.info.total_token_usage = {
    input_tokens: 100,
    cached_input_tokens: 40,
    output_tokens: 10,
    reasoning_output_tokens: 2,
  };
  await readLines([...header, JSON.stringify(row)], f.source);
  const line = await f.source.line(activityId('codex:session-a'));
  expect(line?.facts.measurements.map((m) => m.value.toString())).toEqual([
    '60',
    '40',
    '10',
    '2',
  ]);
});

it('does not lower session totals when a later cumulative record is malformed', async () => {
  const f = booksFixture();
  const malformed = event(3, 5).replace(
    '"input_tokens":300',
    '"input_tokens":300.5',
  );
  const result = await readLines([...header, event(2, 9), malformed], f.source);
  expect(result.skipped['malformed-record']).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('200');
});

it('converges to the higher cumulative session total in either scan order', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const lower = [...header, event(2, 9)];
  const higher = [...header, event(3, 7)];
  await readLines(lower, a.source);
  await readLines(higher, a.source);
  await readLines(higher, b.source);
  await readLines(lower, b.source);
  const first = await a.source.line(activityId('codex:session-a'));
  const second = await b.source.line(activityId('codex:session-a'));
  expect(first?.facts.measurements[0]?.value.toString()).toBe('300');
  expect(first?.facts).toEqual(second?.facts);
});

it('ranks session snapshots by the cumulative total-token counter before timestamp', async () => {
  const f = booksFixture();
  const row = (ordinal: number, timestamp: string, totalTokens: number) => {
    const value = JSON.parse(event(ordinal, 10)) as {
      timestamp: string;
      payload: { info: { total_token_usage: Record<string, number> } };
    };
    value.timestamp = timestamp;
    value.payload.info.total_token_usage.input_tokens = 100;
    value.payload.info.total_token_usage.total_tokens = totalTokens;
    return JSON.stringify(value);
  };
  await readLines(
    [
      ...header,
      row(2, '2024-01-01T00:00:00Z', 100),
      row(3, '2024-01-01T00:01:00Z', 101),
    ],
    f.source,
  );
  const line = await f.source.line(activityId('codex:session-a'));
  expect(line?.facts.occurredAt).toBe('2024-01-01T00:01:00.000Z');
});

it('records one session from its highest cumulative usage', async () => {
  const fixture = booksFixture();
  const first = event(2, 10);
  const second = event(3, 20);
  await readLines([...header, first, second], fixture.source);
  const report = await fixture.books.report(await fixture.books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(1);
  expect(
    report.suspense.quantities
      .find((q) => q.meter === 'model-usage:input-tokens')
      ?.value.toString(),
  ).toBe('300');
});

it('omits the session model when valid contexts name multiple models', async () => {
  const fixture = booksFixture();
  const next = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-b' },
  });
  const records: import('@usage-accounting/core').RecordInput[] = [];
  await readLines([...header, event(2, 10), next, event(4, 20)], {
    ...fixture.source,
    record: (input) => {
      records.push(input);
      return fixture.source.record(input);
    },
  });
  expect(records).toHaveLength(1);
  expect(records[0]?.facts.dimensions.model).toBeUndefined();
});

it('retains the model when every valid context names the same model', async () => {
  const f = booksFixture();
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  await readLines([...header, event(2, 1), context, event(4, 1)], f.source);
  const line = await f.source.line(activityId('codex:session-a'));
  expect(line?.facts.dimensions.model).toBe('model-a');
  expect(line?.facts.measurements[0]?.value.toString()).toBe('400');
});

it('records unknown model when no valid context names a model', async () => {
  const fixture = booksFixture();
  await readLines([header[0] as string, event(2, 10)], fixture.source);
  const line = await fixture.source.line(activityId('codex:session-a'));
  expect(line?.facts.dimensions.model).toBeUndefined();
  expect(line?.facts.measurements[0]?.value.toString()).toBe('200');
});

it('chooses the latest timestamp for identical cumulative copies', async () => {
  const f = booksFixture();
  const make = (ordinal: number, time: string) => {
    const row = JSON.parse(event(ordinal, 10)) as {
      timestamp: string;
      payload: { info: Record<string, unknown> };
    };
    row.timestamp = time;
    row.payload.info.total_token_usage = {
      input_tokens: 10,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
    };
    return JSON.stringify(row);
  };
  const ids: import('@usage-accounting/core').RecordInput[] = [];
  const sink = {
    ...f.source,
    record: (input: import('@usage-accounting/core').RecordInput) => {
      ids.push(input);
      return f.source.record(input);
    },
  };
  await readLines(
    [
      ...header,
      make(2, '2024-01-01T00:00:00Z'),
      make(3, '2024-01-01T00:01:00Z'),
    ],
    sink,
  );
  expect(ids).toHaveLength(1);
  expect(ids[0]?.facts.occurredAt).toBe('2024-01-01T00:01:00.000Z');
});

it('converges equal-count timestamps across file order and row order', async () => {
  const row = (ordinal: number, timestamp: string) => {
    const decoded = JSON.parse(event(ordinal, 10)) as {
      timestamp: string;
      payload: { info: Record<string, unknown> };
    };
    decoded.timestamp = timestamp;
    decoded.payload.info.total_token_usage = {
      input_tokens: 100,
      cached_input_tokens: 0,
      output_tokens: 0,
      reasoning_output_tokens: 0,
    };
    return JSON.stringify(decoded);
  };
  const early = row(2, '2024-01-01T00:00:00Z');
  const late = row(3, '2024-01-01T00:01:00Z');
  const a = booksFixture();
  const b = booksFixture();
  const c = booksFixture();
  const d = booksFixture();
  const fixtures = [a, b, c, d];
  await readLines([...header, early, late], a.source);
  await readLines([...header, late, early], b.source);
  await readLines([...header, early], c.source);
  await readLines([...header, late], c.source);
  await readLines([...header, late], d.source);
  await readLines([...header, early], d.source);
  const id = responseTupleId([100, 0, 0, 0, 0]);
  const facts = await Promise.all(
    fixtures.map(async (f) => (await f.source.line(id))?.facts),
  );
  expect(facts[0]?.occurredAt).toBe('2024-01-01T00:01:00.000Z');
  for (const item of facts.slice(1)) expect(item).toEqual(facts[0]);
});

it('records input excluding cached input and rejects cached input exceeding total', async () => {
  const f = booksFixture();
  const valid = event(2, 10).replaceAll(
    '"cached_input_tokens":0',
    '"cached_input_tokens":4',
  );
  const invalid = event(3, 5).replaceAll(
    '"cached_input_tokens":0',
    '"cached_input_tokens":301',
  );
  const result = await readLines([...header, valid, invalid], f.source);
  const report = await f.books.report(await f.books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(1);
  expect(
    report.suspense.quantities
      .find((q) => q.meter === 'model-usage:input-tokens')
      ?.value.toString(),
  ).toBe('196');
  expect(
    report.suspense.quantities
      .find((q) => q.meter === 'model-usage:cache-read-input-tokens')
      ?.value.toString(),
  ).toBe('4');
  expect(result.skipped['invalid-usage']).toBe(1);
});

it('ignores a malformed model boundary when valid contexts agree', async () => {
  const clean = booksFixture();
  const broken = booksFixture();
  const bad = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b' },
  });
  await readLines([...header, event(2, 10), event(4, 25)], clean.source);
  const result = await readLines(
    [...header, event(2, 10), bad, event(4, 25)],
    broken.source,
  );
  const id = responseId(4);
  expect(result.skipped['malformed-context']).toBe(1);
  const observed = await broken.source.line(id);
  expect(observed?.facts.dimensions.model).toBe('model-a');
  expect(observed?.facts.measurements).toEqual(
    (await clean.source.line(id))?.facts.measurements,
  );
});

it('rejects a file that names two distinct valid sessions', async () => {
  const f = booksFixture();
  const other = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-z', model_provider: 'vendor-a' },
  });
  const result = await readLines([...header, event(2, 10), other], f.source);
  expect(result.skipped['conflicting-sessions']).toBe(1);
  const report = await f.books.report(await f.books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(0);
});

it('counts a malformed timestamp without suppressing the highest session total', async () => {
  const f = booksFixture();
  const bad = event(3, 12).replace('2024-01-01T00:00:00Z', 'bad');
  const next = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const result = await readLines(
    [...header, event(2, 10), bad, event(3, 15), next, event(5, 7)],
    f.source,
  );
  expect(result.skipped['malformed-record']).toBe(1);
  expect(
    (
      await f.source.line(responseId(5))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('500');
});

it('counts a malformed header beside a valid header and keeps the turn', async () => {
  const f = booksFixture();
  const bad = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-a', model_provider: 'vendor-a', cwd: 'relative' },
  });
  const summary = await readLines([bad, ...header, event(2, 10)], f.source);
  expect(summary.skipped['unsafe-identifier']).toBe(1);
  expect(
    (
      await f.source.line(responseId(2))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('200');
});

it('records cumulative usage rather than last-response usage despite ordinal gaps', async () => {
  const f = booksFixture();
  const usage = JSON.stringify({
    type: 'event_msg',
    ordinal: 7,
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: 12,
          cached_input_tokens: 2,
          output_tokens: 3,
          reasoning_output_tokens: 1,
        },
        total_token_usage: {
          input_tokens: 999,
          cached_input_tokens: 99,
          output_tokens: 90,
          reasoning_output_tokens: 10,
        },
      },
    },
  });
  await readLines([...header, usage], f.source);
  expect(
    (
      await f.source.line(responseTupleId([999, 99, 90, 10, 0]))
    )?.facts.measurements.map((m) => m.value.toString()),
  ).toEqual(['900', '99', '90', '10']);
});

it('does not merge separate file fragments into one rollout', async () => {
  const f = booksFixture();
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  try {
    await writeFile(join(root, 'a.jsonl'), header.join('\n'));
    await writeFile(join(root, 'b.jsonl'), event(2, 10));
    await readRoot(root, f.source);
    expect(await f.source.line(responseId(2))).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('counts a malformed usage candidate even when a valid copy shares its ordinal', async () => {
  const fixture = booksFixture();
  const malformed = event(2, 12).replace(
    '"input_tokens":200',
    '"input_tokens":"200"',
  );
  const result = await readLines(
    [...header, malformed, event(2, 10)],
    fixture.source,
  );
  expect(result.skipped['invalid-usage']).toBe(1);
  expect(
    (
      await fixture.source.line(responseId(2))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('200');
});

it('retains latest timestamp independently of quantity', async () => {
  const f = booksFixture();
  const early = event(2, 15).replace('00:00:00Z', '00:00:01Z');
  const late = event(2, 10).replace('00:00:00Z', '00:00:02Z');
  await readLines([...header, early, late], f.source);
  expect(
    (
      await f.source.line(responseId(2))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('200');
  expect((await f.source.line(responseId(2)))?.facts.occurredAt).toBe(
    '2024-01-01T00:00:02.000Z',
  );
});

it('counts an object discriminant without aborting other rows', async () => {
  const f = booksFixture();
  const bad = JSON.stringify({
    type: 'event_msg',
    ordinal: 2,
    payload: { type: { toString: null } },
  });
  const result = await readLines([...header, bad, event(2, 10)], f.source);
  expect(result.skipped['unsupported-type']).toBe(1);
  expect(
    (
      await f.source.line(responseId(2))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('200');
});

it('uses cumulative usage rather than changing last-response cache fields', async () => {
  const f = booksFixture();
  const snapshot = (ordinal: number, input: number, cached: number) => {
    const row = JSON.parse(event(ordinal, input)) as {
      payload: { info: { last_token_usage: { cached_input_tokens: number } } };
    };
    row.payload.info.last_token_usage.cached_input_tokens = cached;
    return JSON.stringify(row);
  };
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const result = await readLines(
    [
      ...header,
      snapshot(2, 10, 2),
      snapshot(3, 15, 3),
      snapshot(3, 20, 1),
      context,
      snapshot(5, 25, 4),
    ],
    f.source,
  );
  expect(result.skipped['invalid-usage']).toBeUndefined();
  expect(
    (
      await f.source.line(responseId(3))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('500');
  expect(
    (
      await f.source.line(responseId(5))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('500');
});

it('keeps the session maximum when an earlier last-response field changes', async () => {
  const fixture = booksFixture();
  const next = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const malformed = event(3, 15).replace(
    '"input_tokens":15',
    '"input_tokens":15.5',
  );
  await readLines(
    [...header, event(2, 10), malformed, next, event(5, 15)],
    fixture.source,
  );
  await readLines(
    [...header, event(2, 10), event(3, 15), next, event(5, 15)],
    fixture.source,
  );
  expect(
    (
      await fixture.source.line(responseId(5))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('500');
});

it('skips malformed cumulative usage without changing the later session total', async () => {
  const fixture = booksFixture();
  const malformed = event(3, 12).replace(
    '"input_tokens":300',
    '"input_tokens":"300"',
  );
  const next = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const result = await readLines(
    [...header, event(2, 10), malformed, next, event(5, 25)],
    fixture.source,
  );
  expect(result.skipped['invalid-usage']).toBe(1);
  expect(
    (
      await fixture.source.line(responseId(5))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('500');
});

it('treats a long zero-padded ordinal as the same integer', async () => {
  const plain = booksFixture();
  const padded = booksFixture();
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const rows = [...header, event(2, 10), context, event(4, 25)];
  await readLines(rows, plain.source);
  await readLines(
    rows.map((row) =>
      row === context
        ? row.replace('"ordinal":3', `"ordinal":3.${'0'.repeat(1023)}`)
        : row,
    ),
    padded.source,
  );
  expect((await padded.source.line(responseId(4)))?.facts).toEqual(
    (await plain.source.line(responseId(4)))?.facts,
  );
});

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
  ).toBe('300');
});

it('keeps the later session maximum in either file order', async () => {
  const bad = event(3, 15).replace(
    '"input_tokens":15',
    '"input_tokens":15.00000000000000001',
  );
  const bContext = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const partial = [...header, event(2, 10), bad, bContext, event(5, 25)];
  const complete = [
    ...header,
    event(2, 10),
    event(3, 15),
    bContext,
    event(5, 25),
  ];
  for (const pair of [
    [partial, complete],
    [complete, partial],
  ]) {
    const f = booksFixture();
    for (const rows of pair) await readLines(rows, f.source);
    expect(
      (
        await f.source.line(responseId(5))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('500');
  }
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
      await f.source.line(responseId(2, 'session:a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('200');
});

it('ignores unrelated numeric fields and recovers after an invalid usage snapshot', async () => {
  const f = booksFixture();
  const future = JSON.stringify({
    type: 'future',
    ordinal: 3,
    payload: { ordinal: 0.5, input_tokens: 0.5 },
  });
  const invalid = event(4, 11).replace(
    '"input_tokens":400',
    '"input_tokens":1.00000000000000001',
  );
  const rows = [...header, event(2, 10), future, invalid, event(5, 15)];
  const result = await readLines(rows, f.source);
  expect(result.skipped['unsupported-type']).toBe(1);
  expect(result.skipped['malformed-record']).toBe(1);
  expect(
    (
      await f.source.line(responseId(5))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('500');
});

it('preserves books and skip counts across whole-file JSON formatting', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 25 }), { minLength: 2, maxLength: 5 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 2 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 31 }),
      fc.boolean(),
      async (amounts, reverse, badKind, badFirst, splitSeed, reorderKeys) => {
        const first = amounts[0] as number;
        const valid = event(2, first);
        const bad =
          badKind === 0
            ? '{'
            : badKind === 1
              ? JSON.stringify({ type: 'future' })
              : valid.replace(
                  '"input_tokens":200',
                  '"input_tokens":200.00000000000000001',
                );
        const tail = amounts.slice(1).flatMap((amount, index) => {
          return [
            JSON.stringify({
              type: 'turn_context',
              ordinal: 3 + 2 * index,
              timestamp: '2024-01-01T00:00:00Z',
              payload: {
                turn_id: `turn-${String(index + 1)}`,
                model: 'model-a',
              },
            }),
            event(4 + 2 * index, amount),
          ];
        });
        const rows = [
          ...header,
          ...(badFirst ? [bad, valid] : [valid, bad]),
          ...tail,
        ];
        const a = booksFixture();
        const c = booksFixture();
        const d = booksFixture();
        const expected = await readLines(rows, a.source);
        const format = (row: string) => {
          if (row === '{' || (badKind === 2 && row === bad)) return ` ${row}`;
          if (!reorderKeys) return ` ${row}`;
          const value = JSON.parse(row) as Record<string, unknown>;
          return JSON.stringify(
            Object.fromEntries(Object.entries(value).reverse()),
          );
        };
        const formatted = rows.map((row, index) =>
          (index + splitSeed) % 2 === Number(reverse) ? format(row) : row,
        );
        const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
        try {
          const path = join(root, 'rollout.jsonl');
          await writeFile(path, rows.join('\n'));
          const fromFile = await readRoot(root, c.source);
          const parts = join(root, 'parts');
          await mkdir(parts);
          await writeFile(join(parts, 'part-a.jsonl'), formatted.join('\n'));
          const fromRoot = await readRoot(parts, d.source);
          expect(fromFile.skipped).toEqual(expected.skipped);
          expect(fromRoot.skipped).toEqual(expected.skipped);
          const asOf = instant('2024-01-01T01:00:00Z');
          const report = await a.books.report(await a.books.cut(), { asOf });
          expect(report.suspense.lines).toBe(1);
          const ids = [activityId('codex:session-a')];
          expect(
            (
              await a.source.line(ids[0] as ReturnType<typeof activityId>)
            )?.facts.measurements[0]?.value.toString(),
          ).toBe(String((2 + 2 * (amounts.length - 1)) * 100));
          for (const fixture of [c, d]) {
            expect(
              await fixture.books.report(await fixture.books.cut(), { asOf }),
            ).toEqual(report);
            for (const id of ids)
              expect((await fixture.source.line(id))?.facts).toEqual(
                (await a.source.line(id))?.facts,
              );
          }
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 100 },
  );
}, 30000);

it.each([
  { turn_id: '  ', model: 'model-a', timestamp: '2024-01-01T00:00:00Z' },
  { turn_id: 'turn-a', model: '  ', timestamp: '2024-01-01T00:00:00Z' },
  { turn_id: 'turn-a', model: 'model-a', timestamp: 'invalid' },
])('keeps session usage after invalid context metadata', async (bad) => {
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
      await f.source.line(responseId(5))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('500');
});

it('converges concurrent same-rank corrections with different winning evidence', async () => {
  const paths = ['/work/project-a', '/work/project-b', '/work/project-c']
    .map((path) => ({
      path,
      hash: createHash('sha256')
        .update(
          JSON.stringify([
            ['codex:session', 'session-a', '2024-01-01T00:00:00.000Z'],
            ['codex:project', path, '2024-01-01T00:00:00.000Z'],
          ]),
        )
        .digest('hex'),
    }))
    .sort((a, b) => a.hash.localeCompare(b.hash));
  const rows = (path: string) => [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session-a', model_provider: 'vendor-a', cwd: path },
    }),
    header[1] as string,
    event(2, 10),
  ];
  const f = booksFixture();
  await readLines(rows(paths[0]?.path ?? ''), f.source);
  let arrivals = 0;
  let release: (() => void) | undefined;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sink = {
    line: f.source.line,
    record: (input: import('@usage-accounting/core').RecordInput) =>
      f.source.record(input),
    correct: async (input: import('@usage-accounting/core').CorrectInput) => {
      arrivals++;
      if (arrivals === 2) release?.();
      if (arrivals <= 2) await barrier;
      return f.source.correct(input);
    },
  };
  await Promise.all([
    readLines(rows(paths[1]?.path ?? ''), sink),
    readLines(rows(paths[2]?.path ?? ''), sink),
  ]);
  const expected = booksFixture();
  for (const path of paths) await readLines(rows(path.path), expected.source);
  expect((await f.source.line(responseId(2)))?.facts).toEqual(
    (await expected.source.line(responseId(2)))?.facts,
  );
});

it('keeps distinct sessions separate when discovering rollout files', async () => {
  const f = booksFixture();
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  const other = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session-b', model_provider: 'vendor-a' },
    }),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 1,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    }),
    event(2, 20),
  ];
  try {
    await writeFile(
      join(root, 'a.jsonl'),
      [...header, event(2, 10)].join('\n'),
    );
    await writeFile(join(root, 'b.jsonl'), other.join('\n'));
    await readRoot(root, f.source);
    expect(
      (
        await f.source.line(responseId(2))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('200');
    expect(
      (
        await f.source.line(responseId(2, 'session-b'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('200');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('does not guess the session of a detached file without identity or overlap', async () => {
  const f = booksFixture();
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  const detached = [
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  try {
    await writeFile(
      join(root, 'anchor.jsonl'),
      [...header, event(2, 10)].join('\n'),
    );
    await writeFile(join(root, 'detached.jsonl'), detached.join('\n'));
    const result = await readRoot(root, f.source);
    expect(result.skipped['missing-session']).toBe(1);
    expect(
      (
        await f.source.line(responseId(4))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('200');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('converges facts while reporting conflicting attribution times', async () => {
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
  const aConflict = await readLines(later, a.source);
  await readLines(later, b.source);
  const bConflict = await readLines(earlier, b.source);
  expect(aConflict.conflictingHints).toBe(0);
  expect(bConflict.conflictingHints).toBe(0);
  const first = await a.source.line(responseId(2));
  const second = await b.source.line(responseId(2));
  expect(first?.facts).toEqual(second?.facts);
  expect(first?.facts.occurredAt).toBe('2024-01-01T00:01:00.000Z');
  expect(first?.destination).toEqual({ kind: 'suspense' });
  expect(second?.destination).toEqual({ kind: 'suspense' });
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
  const line = await fixture.source.line(responseId(2));
  expect(line?.facts.measurements[0]?.value.toString()).toBe('200');
});

it('does not append another correction when a complete rollout is replayed', async () => {
  const fixture = booksFixture();
  const full = [...header, event(2, 10), event(3, 15)];
  await readLines(full, fixture.source);
  const before = await fixture.source.line(responseId(3));
  await readLines(full, fixture.source);
  const after = await fixture.source.line(responseId(3));
  expect(before?.facts.measurements[0]?.value.toString()).toBe('300');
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
    const line = await fixture.source.line(responseId(2));
    expect(line?.facts.measurements[0]?.value.toString()).toBe('200');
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
    expect(conflict.conflictingActivities).toEqual([responseId(2)]);
  }
  const lineA = await a.source.line(responseId(2));
  const lineB = await b.source.line(responseId(2));
  expect(lineA?.destination).toEqual({ kind: 'suspense' });
  expect(lineB?.destination).toEqual({
    kind: 'cost-object',
    id: costObjectId('project:one'),
  });
  expect(lineA?.facts.measurements[0]?.value.toString()).toBe('200');
  expect(lineB?.facts.measurements[0]?.value.toString()).toBe('200');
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
  const first = await a.source.line(responseId(2));
  const second = await b.source.line(responseId(2));
  expect(first?.destination).toEqual({ kind: 'suspense' });
  expect(second?.destination).toEqual({ kind: 'suspense' });
  expect(first?.facts).toEqual(second?.facts);
  expect(first?.facts.measurements[0]?.value.toString()).toBe('200');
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
  expect((await a.source.line(responseId(2)))?.facts).toEqual(
    (await b.source.line(responseId(2)))?.facts,
  );
});

it('records cache writes without a predecessor counter', async () => {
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
          input_tokens: 400,
          cached_input_tokens: 0,
          cache_write_input_tokens: 4,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
        last_token_usage: {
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
  expect(result.skipped['unknown-cache-baseline']).toBeUndefined();
  const b = await f.source.line(responseId(4));
  expect(b?.facts.measurements[0]?.value.toString()).toBe('400');
  expect(
    b?.facts.measurements.some(
      (q) => q.meter === 'model-usage:cache-creation-input-tokens',
    ),
  ).toBe(true);
  expect(
    (
      await f.source.line(responseId(2))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('400');
});

it('retains optional cache-write maxima when later rows omit the counter', async () => {
  const context = (ordinal: number, id: string) =>
    JSON.stringify({
      type: 'turn_context',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: id, model: 'model-a' },
    });
  const usage = (ordinal: number, input: number, cache?: number) =>
    JSON.stringify({
      type: 'event_msg',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: ordinal * 100,
            cached_input_tokens: 0,
            ...(cache === undefined ? {} : { cache_write_input_tokens: cache }),
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: input,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            ...(cache === undefined ? {} : { cache_write_input_tokens: cache }),
          },
        },
      },
    });
  const a = booksFixture();
  const first = await readLines(
    [...header, usage(2, 10, 4), usage(3, 15)],
    a.source,
  );
  const aLine = await a.source.line(responseId(3));
  expect(aLine?.facts.measurements[0]?.value.toString()).toBe('300');
  expect(
    aLine?.facts.measurements.some(
      (q) => q.meter === 'model-usage:cache-creation-input-tokens',
    ),
  ).toBe(true);
  expect(first.skipped['missing-cache-counter']).toBeUndefined();
  const b = booksFixture();
  const result = await readLines(
    [
      ...header,
      usage(2, 10),
      context(3, 'turn-b'),
      usage(4, 25, 4),
      context(5, 'turn-c'),
      usage(6, 35),
    ],
    b.source,
  );
  expect(result.skipped['unknown-cache-baseline']).toBeUndefined();
  for (const [id, value] of [
    [2, '600'],
    [4, '600'],
    [6, '600'],
  ] as const) {
    expect(
      (
        await b.source.line(responseId(id))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe(value);
  }
  for (const id of [4, 6])
    expect(
      (await b.source.line(responseId(id)))?.facts.measurements.some(
        (q) => q.meter === 'model-usage:cache-creation-input-tokens',
      ),
    ).toBe(true);
});

it('preserves a session with unsupported stored evidence', async () => {
  const f = booksFixture();
  const id = responseId(2);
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
      await f.source.line(responseId(4))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
});

it('does not attach aliases when unsupported evidence wins a concurrent claim', async () => {
  const f = booksFixture();
  const id = responseId(2);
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

it('lets a composer price initial session facts and corrections', async () => {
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
  const initial = await fixture.source.line(responseId(2));
  expect(initial?.facts.evidenceRank).toBe(0);
  expect(initial?.facts.cost.kind).toBe('priced');
  if (initial?.facts.cost.kind !== 'priced')
    throw new Error('expected initial price');
  expect(initial.facts.cost.amounts[0]?.amount.toString()).toBe('200');
  await readLines([...header, event(2, 10), event(3, 15)], sink);
  const line = await fixture.source.line(responseId(3));
  expect(line?.facts.cost.kind).toBe('priced');
  if (line?.facts.cost.kind !== 'priced')
    throw new Error('expected priced facts');
  expect(line.facts.cost.amounts[0]?.amount.toString()).toBe('300');
  expect(line.facts.evidenceRank).toBe(0);
});

/** Synthetic usage fields varied by the session merge regressions. */
type TestUsageRow = {
  timestamp: string;
  payload: {
    info: {
      total_token_usage: { input_tokens: number; output_tokens: number };
    };
  };
};

it('uses the latest timestamp for crossed counters in every scan order', async () => {
  const row = (input: number, output: number, minute: string) => {
    const value = JSON.parse(event(2, 0)) as TestUsageRow;
    value.timestamp = `2024-01-01T00:0${minute}:00Z`;
    value.payload.info.total_token_usage.input_tokens = input;
    value.payload.info.total_token_usage.output_tokens = output;
    return JSON.stringify(value);
  };
  const rows = [row(100, 0, '2'), row(90, 20, '3'), row(100, 10, '1')];
  const results = [];
  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
  ]) {
    const fixture = booksFixture();
    for (const i of order) {
      const item = rows[i];
      if (!item) throw new Error('missing test row');
      await readLines([...header, item], fixture.source);
    }
    const line = await fixture.source.line(responseId(2));
    if (!line) throw new Error('missing session');
    const facts = line.facts;
    results.push({ time: facts.occurredAt, quantities: facts.measurements });
  }
  expect(results[0]).toEqual(results[1]);
  expect(results[0]?.time).toBe('2024-01-01T00:03:00.000Z');
});

it('removes the model when a later scan reveals multiple session models', async () => {
  const fixture = booksFixture();
  const row = (input: number, output: number, minute: string) => {
    const value = JSON.parse(event(2, 0)) as TestUsageRow;
    value.timestamp = `2024-01-01T00:0${minute}:00Z`;
    value.payload.info.total_token_usage.input_tokens = input;
    value.payload.info.total_token_usage.output_tokens = output;
    return JSON.stringify(value);
  };
  const secondModel = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-b' },
  });
  await readLines([...header, row(100, 0, '3')], fixture.source);
  await readLines([...header, row(90, 20, '4')], fixture.source);
  await readLines([...header, secondModel, row(100, 20, '2')], fixture.source);
  const facts = (await fixture.source.line(responseId(2)))?.facts;
  expect(facts?.dimensions.model).toBeUndefined();
});

it('selects the same vendor after accumulating model evidence in either order', async () => {
  const files = ['a', 'b', 'c'].map((vendor) => [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session-a', model_provider: `vendor-${vendor}` },
    }),
    ...(vendor === 'a' ? [] : [header[1] ?? '']),
    event(2, 0),
  ]);
  const results = [];
  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
  ]) {
    const fixture = booksFixture();
    for (const index of order) {
      const file = files[index];
      if (!file) throw new Error('missing fixture');
      await readLines(file, fixture.source);
    }
    results.push((await fixture.source.line(responseId(2)))?.facts);
  }
  expect(results[0]).toEqual(results[1]);
});

it('omits ambiguous providers independently of scan order and usage times', async () => {
  const file = (
    vendor: string,
    input: number,
    output: number,
    minute: string,
    model: boolean,
  ) => {
    const row = JSON.parse(event(2, 0)) as TestUsageRow;
    row.timestamp = `2024-01-01T00:0${minute}:00Z`;
    row.payload.info.total_token_usage.input_tokens = input;
    row.payload.info.total_token_usage.output_tokens = output;
    return [
      JSON.stringify({
        type: 'session_meta',
        ordinal: 0,
        payload: { id: 'session-a', model_provider: vendor },
      }),
      ...(model ? [header[1] ?? ''] : []),
      JSON.stringify(row),
    ];
  };
  const files = [
    file('vendor-b', 100, 20, '1', true),
    file('vendor-a', 100, 0, '2', false),
    file('vendor-a', 100, 20, '2', false),
  ];
  const results = [];
  for (const order of [
    [0, 1, 2],
    [0, 2, 1],
  ]) {
    const fixture = booksFixture();
    for (const i of order) {
      const item = files[i];
      if (!item) throw new Error('missing file');
      await readLines(item, fixture.source);
    }
    results.push((await fixture.source.line(responseId(2)))?.facts);
  }
  expect(results[0]).toEqual(results[1]);
  expect(results[0]?.dimensions.vendor).toBeUndefined();
});

it('reports legacy model ambiguity without applying a single-model correction', async () => {
  const fixture = booksFixture();
  const second = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { model: 'model-b', turn_id: 'turn-b' },
  });
  const legacy = {
    ...fixture.source,
    record: (input: import('@usage-accounting/core').RecordInput) => {
      const ref = JSON.parse(input.facts.evidence[0]?.ref ?? '{}') as {
        id: string;
        fingerprint: string;
        tuple: number[];
      };
      return fixture.source.record({
        ...input,
        facts: {
          ...input.facts,
          evidence: [
            {
              source: sourceId('codex:session-log'),
              ref: JSON.stringify({
                version: 5,
                id: ref.id,
                fingerprint: ref.fingerprint,
                tuple: ref.tuple,
              }),
            },
          ],
        },
      });
    },
  };
  await readLines([...header, second, event(2, 0)], legacy);
  const before = await fixture.source.line(responseId(2));
  const result = await readLines([...header, event(2, 0)], fixture.source);
  expect(result.conflictingActivities).toContain(responseId(2));
  expect(await fixture.source.line(responseId(2))).toEqual(before);
});

it('reports a posting conflict when the new resolution instant differs', async () => {
  const fixture = booksFixture();
  const early = event(2, 0).replace('00:00:00Z', '00:03:00Z');
  const late = event(3, 0).replace('00:00:00Z', '00:04:00Z');
  await readLines([...header, early], fixture.source);
  const result = await readLines([...header, late], fixture.source);
  expect(result.conflictingHints).toBe(1);
  expect(result.conflictingActivities).toContain(responseId(2));
});

it('resolves a growing session at its earliest usage time and reports earlier discoveries', async () => {
  const a = booksFixture();
  const b = booksFixture();
  for (const f of [a, b]) {
    await f.directory.create(costObjectId('project:old'));
    await f.directory.create(costObjectId('project:new'));
    await f.directory.mapHint(
      'codex:session',
      'session-a',
      costObjectId('project:old'),
      instant('2024-01-01T00:00:00Z'),
      instant('2024-01-01T00:04:00Z'),
    );
    await f.directory.mapHint(
      'codex:session',
      'session-a',
      costObjectId('project:new'),
      instant('2024-01-01T00:04:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const early = event(2, 0).replace('00:00:00Z', '00:03:00Z');
  const late = event(2, 0).replace('00:00:00Z', '00:04:00Z');
  await readLines([...header, early], a.source);
  const grown = await readLines([...header, early, late], a.source);
  await readLines([...header, early, late], b.source);
  expect(grown.conflictingHints).toBe(0);
  expect((await a.source.line(responseId(2)))?.posting).toEqual({
    kind: 'cost-object',
    id: costObjectId('project:old'),
  });
  expect((await b.source.line(responseId(2)))?.posting).toEqual({
    kind: 'cost-object',
    id: costObjectId('project:old'),
  });
  const c = booksFixture();
  await readLines([...header, late], c.source);
  const changed = await readLines([...header, early, late], c.source);
  expect(changed.conflictingActivities).toContain(responseId(2));
});

it('offers unknown cost and funding when correcting a priced line', async () => {
  const fixture = booksFixture();
  const price = (facts: import('@usage-accounting/core').ActivityFacts) => ({
    ...facts,
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse(
            String(
              facts.measurements.reduce(
                (sum, m) => sum + Number(m.value.toString()),
                0,
              ) * 2,
            ),
          ),
          currency: 'USD',
          basis: 'estimate' as const,
        },
      ],
    },
  });
  const sink = {
    line: fixture.source.line,
    record: (input: import('@usage-accounting/core').RecordInput) =>
      fixture.source.record({ ...input, facts: price(input.facts) }),
    correct: (input: import('@usage-accounting/core').CorrectInput) => {
      expect(input.facts.cost.kind).toBe('unknown');
      expect(input.facts.funding.kind).toBe('unknown');
      return fixture.source.correct({ ...input, facts: price(input.facts) });
    },
  };
  const a = JSON.parse(event(1, 0)) as TestUsageRow;
  const b = JSON.parse(event(1, 0)) as TestUsageRow;
  a.payload.info.total_token_usage.input_tokens = 100;
  b.payload.info.total_token_usage.input_tokens = 90;
  b.payload.info.total_token_usage.output_tokens = 20;
  await readLines([...header, JSON.stringify(a)], sink);
  await readLines([...header, JSON.stringify(b)], sink);
  const cost = (await fixture.source.line(responseId(2)))?.facts.cost;
  expect(cost?.kind === 'priced' && cost.amounts[0]?.amount.toString()).toBe(
    '240',
  );
});

it.each([
  { type: 'event_msg', ordinal: 3, payload: { type: 'task_started' } },
  { type: 'event_msg', ordinal: 3, payload: { type: 'task_complete' } },
  { type: 'session_meta', ordinal: 3, payload: null },
])(
  'ignores malformed lifecycle and session rows without rebasing',
  async (bad) => {
    const f = booksFixture();
    const context = JSON.stringify({
      type: 'turn_context',
      ordinal: 4,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    });
    const result = await readLines(
      [...header, event(2, 10), JSON.stringify(bad), context, event(5, 15)],
      f.source,
    );
    expect(result.skipped['malformed-context']).toBe(1);
    expect(
      (
        await f.source.line(responseId(5))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('500');
  },
);
