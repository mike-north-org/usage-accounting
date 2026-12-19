/** Behavioral examples for the Claude Code source contract. */
import { expect, it } from 'vitest';
import { parseLine } from '../src/index.js';

// sources.md: ignored content must not change usage parsing.
it('ignores similarly named fractional numbers in tool content', () => {
  const base = {
    type: 'assistant',
    uuid: 'record-1',
    sessionId: 'session-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
      content: [] as unknown[],
    },
  };
  const original = parseLine(JSON.stringify(base));
  base.message.content.push({ type: 'tool_use', input: { input_tokens: 0.5 } });
  expect(parseLine(JSON.stringify(base))).toEqual(original);
});

// sources.md review checklist: identifiers cannot be used as containers for text.
it.each(['model', 'uuid', 'session', 'branch', 'project'])(
  'skips unsafe %s metadata',
  (field) => {
    const row = {
      type: 'assistant',
      uuid: 'record-1',
      sessionId: 'session-1',
      cwd: '/work/example-project',
      gitBranch: 'branch-a',
      timestamp: '2024-01-01T00:00:00Z',
      message: {
        id: 'message-1',
        model: 'model-a',
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    };
    if (field === 'model') row.message.model = 'private text\nmore text';
    if (field === 'uuid') row.uuid = 'private text\nmore text';
    if (field === 'session') row.sessionId = 'private text\nmore text';
    if (field === 'branch') row.gitBranch = 'private text\nmore text';
    if (field === 'project') row.cwd = 'private text\nmore text';
    expect(parseLine(JSON.stringify(row))).toEqual({
      kind: 'skip',
      reason: 'unsafe-identifier',
    });
  },
);

// sources.md 2: raw non-integral numbers cannot round into valid measurements.
it.each(['0.99999999999999999', '-1e-324'])(
  'rejects non-integral raw token value %s',
  (number) => {
    const line = `{"type":"assistant","uuid":"record-1","sessionId":"session-1","timestamp":"2024-01-01T00:00:00Z","message":{"id":"message-1","model":"model-a","usage":{"input_tokens":${number},"output_tokens":1,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}`;
    expect(parseLine(line)).toEqual({
      kind: 'skip',
      reason: 'malformed-record',
    });
  },
);

// sources.md 2: non-string stop markers cannot outrank valid partial records.
it('rejects a non-string stop reason', () => {
  const line = JSON.stringify({
    type: 'assistant',
    uuid: 'record-1',
    sessionId: 'session-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      stop_reason: false,
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
  expect(parseLine(line)).toEqual({ kind: 'skip', reason: 'malformed-record' });
});

// sources.md 2: a usage observation without session attribution is skipped.
it('counts a missing session instead of recording unhinted usage', () => {
  const line = JSON.stringify({
    type: 'assistant',
    uuid: 'record-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
  expect(parseLine(line)).toEqual({ kind: 'skip', reason: 'missing-session' });
});

// sources.md 2: native message identity and usage must survive copies.
it('uses the native message ID and emits only permitted evidence', () => {
  const line = JSON.stringify({
    type: 'assistant',
    uuid: 'record-1',
    timestamp: '2024-01-01T00:00:00Z',
    sessionId: 'session-1',
    cwd: '/work/example-project',
    gitBranch: 'branch-a',
    message: {
      id: 'message-1',
      model: 'model-a',
      content: [{ text: 'private conversation' }],
      usage: {
        input_tokens: 10,
        output_tokens: 3,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 4,
      },
    },
  });
  const parsed = parseLine(line);
  expect(parsed.kind).toBe('record');
  if (parsed.kind !== 'record') throw new Error('expected a record');
  expect(parsed.input.id).toBe('claude-code:message-1');
  expect(parsed.order).toMatchObject({
    complete: false,
    output: 3,
    total: 19n,
    uuid: 'record-1',
  });
  expect(parsed.input.facts.cost).toEqual({
    kind: 'unknown',
    reason: 'not priced by source',
  });
  expect(
    parsed.input.facts.measurements.map((q) => q.value.toString()),
  ).toEqual(['10', '3', '2', '4']);
  expect(
    JSON.stringify(parsed, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    ),
  ).not.toContain('private conversation');
  expect(parseLine(line)).toEqual(parsed);
});

// sources.md 1: every unrecognized or malformed line is counted with a reason.
it('returns distinct reasons for malformed JSON and unsupported records', () => {
  expect(parseLine('{')).toEqual({ kind: 'skip', reason: 'malformed-json' });
  expect(parseLine('{"type":"future"}')).toEqual({
    kind: 'skip',
    reason: 'unsupported-type',
  });
});

// sources.md 2: a native UUID is required to break completeness ties.
it('counts a usage record without a native UUID as skipped', () => {
  const line = JSON.stringify({
    type: 'assistant',
    sessionId: 'session-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
  expect(parseLine(line)).toEqual({
    kind: 'skip',
    reason: 'missing-native-uuid',
  });
});

// sources.md 1 and 2: missing or invalid measurements are skips, never zeros.
it.each([undefined, -1, 1.5, '1'])(
  'skips an invalid token count: %s',
  (count) => {
    const line = JSON.stringify({
      type: 'assistant',
      timestamp: '2024-01-01T00:00:00Z',
      message: {
        id: 'message-1',
        model: 'model-a',
        usage: {
          input_tokens: count,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
    expect(parseLine(line)).toEqual({
      kind: 'skip',
      reason: 'malformed-record',
    });
  },
);

// sources.md 1: an unfamiliar measurement must not disappear from accounting silently.
it('counts an unrecognized usage field as an unsupported record', () => {
  const line = JSON.stringify({
    type: 'assistant',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        future_tokens: 3,
      },
    },
  });
  expect(parseLine(line)).toEqual({
    kind: 'skip',
    reason: 'unknown-usage-field',
  });
});

// sources.md 1: new record fields must not disappear silently.
it('counts an unrecognized record field', () => {
  const line = JSON.stringify({
    type: 'assistant',
    timestamp: '2024-01-01T00:00:00Z',
    future_field: true,
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
  expect(parseLine(line)).toEqual({
    kind: 'skip',
    reason: 'unknown-record-field',
  });
});

// sources.md 1: unknown message fields must be surfaced to the caller.
it('counts an unrecognized assistant message field', () => {
  const line = JSON.stringify({
    type: 'assistant',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      future_field: true,
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
  expect(parseLine(line)).toEqual({
    kind: 'skip',
    reason: 'unknown-message-field',
  });
});

// sources.md 2: documented cache lifetime counts refine the cache-write total.
it('accepts a consistent cache creation breakdown', () => {
  const line = JSON.stringify({
    type: 'assistant',
    uuid: 'record-1',
    sessionId: 'session-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 4,
        cache_creation: {
          ephemeral_5m_input_tokens: 1,
          ephemeral_1h_input_tokens: 3,
        },
      },
    },
  });
  const result = parseLine(line);
  expect(result.kind).toBe('record');
  if (result.kind !== 'record') throw new Error('expected a record');
  expect(
    result.input.facts.measurements.map((quantity) => quantity.meter),
  ).toContain('model-usage:cache-creation-1h-input-tokens');
  expect(
    Object.fromEntries(
      result.input.facts.measurements.map((q) => [q.meter, q.value.toString()]),
    ),
  ).toMatchObject({
    'model-usage:cache-creation-input-tokens': '4',
    'model-usage:cache-creation-5m-input-tokens': '1',
    'model-usage:cache-creation-1h-input-tokens': '3',
  });
});

// sources.md 2: observed server-tool request counts remain measurements.
it('preserves documented server-tool request counts', () => {
  const line = JSON.stringify({
    type: 'assistant',
    uuid: 'record-1',
    sessionId: 'session-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
      },
    },
  });
  const parsed = parseLine(line);
  expect(parsed.kind).toBe('record');
  if (parsed.kind !== 'record') throw new Error('expected a record');
  expect(
    parsed.input.facts.measurements.map((q) => [q.meter, q.value.toString()]),
  ).toContainEqual(['model-usage:web-search-requests', '2']);
});

// sources.md 2: a breakdown must not contradict the aggregate or hide a new class.
it.each([
  [
    { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 1 },
    'malformed-record',
  ],
  [
    {
      ephemeral_5m_input_tokens: 1,
      ephemeral_1h_input_tokens: 3,
      future_input_tokens: 2,
    },
    'unknown-usage-field',
  ],
])('counts invalid cache breakdowns as skips', (cacheCreation, reason) => {
  const line = JSON.stringify({
    type: 'assistant',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 4,
        cache_creation: cacheCreation,
      },
    },
  });
  expect(parseLine(line)).toEqual({ kind: 'skip', reason });
});
