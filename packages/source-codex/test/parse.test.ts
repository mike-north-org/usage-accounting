/** The parser observes rollout lines without writing to an accounting sink. */
import { expect, it } from 'vitest';
import { parseLines } from '../src/index.js';

it('does not emit records when valid headers name conflicting sessions', () => {
  const first = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-a', model_provider: 'vendor-a' },
  });
  const second = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-b', model_provider: 'vendor-a' },
  });
  expect(parseLines([first, second]).observations).toEqual([
    { kind: 'skip', reason: 'conflicting-sessions' },
  ]);
});

it('accepts an ordinal with a large cancelling exponent', () => {
  const plain = '{"type":"future","ordinal":3}';
  const expanded = `{"type":"future","ordinal":3${'0'.repeat(10001)}e-10001}`;
  expect(parseLines([expanded]).observations).toEqual(
    parseLines([plain]).observations,
  );
});

it('canonicalizes the same rollout regardless of record arrival order', () => {
  const rows = [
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
    JSON.stringify({
      type: 'event_msg',
      ordinal: 2,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 2,
            output_tokens: 3,
            reasoning_output_tokens: 1,
          },
        },
      },
    }),
  ];
  const a = parseLines(rows);
  const b = parseLines([...rows].reverse().map((row) => ` ${row}`));
  expect(b.observations).toEqual(a.observations);
});

it('canonicalizes a malformed and valid copy of one ordinal independent of order', () => {
  const h = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-a', model_provider: 'vendor-a' },
  });
  const c = JSON.stringify({
    type: 'turn_context',
    ordinal: 1,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-a', model: 'model-a' },
  });
  const valid = JSON.stringify({
    type: 'event_msg',
    ordinal: 2,
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 100,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
        last_token_usage: {
          input_tokens: 10,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const bad = valid.replace(
    '"input_tokens":10',
    '"input_tokens":10.00000000000000001',
  );
  const left = parseLines([h, c, bad, valid]);
  const right = parseLines([h, c, valid, bad]);
  expect(left.observations).toEqual(right.observations);
  expect(left.observations.some((item) => item.kind === 'record')).toBe(true);
  expect(
    left.observations.filter(
      (item) => item.kind === 'skip' && item.reason === 'malformed-record',
    ),
  ).toHaveLength(1);
});

it('deduplicates semantically identical valid records before folding state', () => {
  const rows = [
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
    JSON.stringify({
      type: 'event_msg',
      ordinal: 2,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    }),
  ];
  const once = parseLines(rows);
  const duplicate = parseLines([...rows, ` ${rows[2] ?? ''}`]);
  expect(duplicate).toEqual(once);
});

it('chooses the same observation from conflicting valid copies before folding', () => {
  const h = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-a', model_provider: 'vendor-a' },
  });
  const c = JSON.stringify({
    type: 'turn_context',
    ordinal: 1,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-a', model: 'model-a' },
  });
  const token = (n: number) =>
    JSON.stringify({
      type: 'event_msg',
      ordinal: 2,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: n,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    });
  const left = parseLines([h, c, token(10), token(20)]);
  const right = parseLines([h, c, token(20), token(10)]);
  expect(left.observations).toEqual(right.observations);
  const recorded = left.observations.filter((item) => item.kind === 'record');
  expect(recorded).toHaveLength(1);
  if (recorded[0]?.kind !== 'record') throw new Error('expected record');
  expect(recorded[0].input.facts.measurements[0]?.value.toString()).toBe('100');
});

it('counts an unsupported same-ordinal candidate without changing a valid turn', () => {
  const rows = [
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
    JSON.stringify({
      type: 'event_msg',
      ordinal: 2,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    }),
    JSON.stringify({ type: 'future', ordinal: 2 }),
  ];
  const result = parseLines(rows);
  expect(
    result.observations.filter(
      (item) => item.kind === 'skip' && item.reason === 'unsupported-type',
    ),
  ).toHaveLength(1);
  expect(
    result.observations.filter((item) => item.kind === 'record'),
  ).toHaveLength(1);
});
