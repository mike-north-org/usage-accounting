/** The parser observes rollout lines without writing to an accounting sink. */
import { expect, it } from 'vitest';
import { createParserState, parseLines } from '../src/index.js';

it('returns sanitized observations and updated explicit state without mutating its input', () => {
  const initial = createParserState();
  const before = structuredClone(initial);
  const context = parseLines(
    [
      JSON.stringify({
        type: 'session_meta',
        ordinal: 0,
        payload: {
          id: 'session-a',
          model_provider: 'vendor-a',
          instructions: 'private text',
        },
      }),
      JSON.stringify({
        type: 'turn_context',
        ordinal: 1,
        timestamp: '2024-01-01T00:00:00Z',
        payload: { turn_id: 'turn-a', model: 'model-a' },
      }),
    ],
    initial,
  );
  expect(initial).toEqual(before);
  expect(context.observations).toEqual([
    { kind: 'skip', reason: 'context-record' },
    { kind: 'skip', reason: 'context-record' },
  ]);
  const contextBefore = structuredClone(context.state);
  const result = parseLines(
    [
      JSON.stringify({
        type: 'event_msg',
        ordinal: 2,
        timestamp: '2024-01-01T00:00:00Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 10,
              cached_input_tokens: 2,
              output_tokens: 3,
              reasoning_output_tokens: 1,
            },
          },
        },
      }),
    ],
    context.state,
  );
  expect(context.state).toEqual(contextBefore);
  const observation = result.observations[0];
  expect(observation?.kind).toBe('record');
  if (!observation || observation.kind !== 'record')
    throw new Error('expected observation');
  expect(observation.input.id).toBe('codex:session-a/turn-a');
  expect(
    observation.input.facts.measurements.map((q) => q.value.toString()),
  ).toEqual(['10', '2', '3', '1']);
  expect(
    JSON.stringify(result, (_key, value: unknown) =>
      typeof value === 'bigint' ? String(value) : value,
    ),
  ).not.toContain('private text');
});
