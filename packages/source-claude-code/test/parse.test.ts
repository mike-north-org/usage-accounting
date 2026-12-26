/** Behavioral examples for the Claude Code source contract. */
import { inspect } from 'node:util';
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
it.each(['model', 'uuid', 'session'])('skips unsafe %s metadata', (field) => {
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
  expect(parseLine(JSON.stringify(row))).toEqual({
    kind: 'skip',
    reason: 'unsafe-identifier',
  });
});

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

/** A record as current versions write it, with fields no meter covers. */
const familiar = (
  usage: Record<string, unknown> = {},
  record: Record<string, unknown> = {},
) =>
  parseLine(
    JSON.stringify({
      type: 'assistant',
      uuid: 'record-1',
      sessionId: 'session-1',
      timestamp: '2024-01-01T00:00:00Z',
      future_record_field: { nested: 'private text' },
      message: {
        id: 'message-1',
        model: 'model-a',
        future_message_field: 'private text',
        usage: {
          input_tokens: 1,
          output_tokens: 2,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
          ...usage,
        },
      },
      ...record,
    }),
  );

// sources.md 2: local metadata must not cost the usage beside it, nor leak.
it('records usage beside unfamiliar record and message fields', () => {
  const result = familiar();
  expect(result).toMatchObject({
    kind: 'record',
    omitted: [],
    unreadUsage: [],
  });
  if (result.kind !== 'record') throw new Error('expected a record');
  expect(
    result.input.facts.measurements.map((q) => q.value.toString()),
  ).toEqual(['1', '2', '0', '0']);
  expect(inspect(result.input, { depth: null })).not.toContain('private');
});

/** One step of a request, matching the totals of `familiar` by default. */
const step = (fields: Record<string, unknown>) => ({
  input_tokens: 1,
  output_tokens: 2,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
  ...fields,
});

// sources.md 2: usage no meter covers can change the charge, so it is named.
it.each([
  [{ future_tokens: 3 }, ['future_tokens']],
  [{ service_tier: 'priority' }, ['service_tier']],
  [{ 'private text': 1 }, ['other']],
  [{ constructor: 1 }, ['other']],
  [{ iterations: [] }, []],
  [{ iterations: [step({ type: 'message' })] }, []],
  [{ iterations: [step({ type: 'compaction' })] }, ['iterations']],
  // Each step claims the one search that the totals count.
  [
    {
      server_tool_use: { web_search_requests: 1 },
      iterations: [{}, { input_tokens: 0, output_tokens: 0 }].map((counts) =>
        step({
          type: 'message',
          server_tool_use: { web_search_requests: 1 },
          ...counts,
        }),
      ),
    },
    ['iterations'],
  ],
  [
    {
      speed: 'standard',
      iterations: [{}, { input_tokens: 0, output_tokens: 0 }].map((counts) =>
        step({ type: 'message', speed: 'standard', ...counts }),
      ),
    },
    [],
  ],
  [
    { iterations: [step({ type: 'message', future_tokens: 5 })] },
    ['iterations'],
  ],
  [{ iterations: [step({ type: 'message', speed: 'fast' })] }, ['iterations']],
  [
    {
      iterations: [step({ type: 'message', output_tokens: { valueOf: null } })],
    },
    ['iterations'],
  ],
  [
    { iterations: [step({ type: 'message', output_tokens: 9 })] },
    ['iterations'],
  ],
  [
    {
      service_tier: 'standard',
      speed: null,
      future_tokens: 0,
      output_tokens_details: { thinking_tokens: 1 },
    },
    [],
  ],
])('names unread usage in %j', (usage, unreadUsage) => {
  expect(familiar(usage)).toMatchObject({ kind: 'record', unreadUsage });
});

// sources.md 2: a tool the record does not mention was not used.
it('records one server-tool count without the other', () => {
  const result = familiar({ server_tool_use: { web_search_requests: 2 } });
  if (result.kind !== 'record') throw new Error('expected a record');
  expect(result.input.facts.measurements.map((q) => q.meter)).toEqual(
    expect.arrayContaining(['model-usage:web-search-requests']),
  );
  expect(result.input.facts.measurements).toHaveLength(5);
});

// sources.md 2: a label that cannot be used is dropped, not the usage.
it.each([
  [{ gitBranch: '', cwd: '/work/example' }, []],
  [{ gitBranch: 'private text' }, ['branch']],
  [{ cwd: '/work/private text' }, ['project']],
])('omits unusable labels in %j', (record, omitted) => {
  const result = familiar({}, record);
  expect(result).toMatchObject({ kind: 'record', omitted });
  if (result.kind !== 'record') throw new Error('expected a record');
  expect(inspect(result.input, { depth: null })).not.toContain('private');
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
