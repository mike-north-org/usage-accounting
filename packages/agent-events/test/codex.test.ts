import { describe, expect, it } from 'vitest';
import { checkEvent, type AgentEvent } from '../src/index.js';
import { createCodexLineParser } from '../src/codex.js';
import { emptyCounts, eventsFromLines } from '../src/disk.js';

/** Synthetic rollout rows in the shape of a Codex session file. */
const meta = (id = 'session-c') =>
  JSON.stringify({
    timestamp: '2026-02-01T10:00:00.000Z',
    type: 'session_meta',
    payload: {
      id,
      cwd: '/work/example',
      git: { branch: 'feature/y' },
      model_provider: 'openai',
    },
  });

const usage = (responseId: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    timestamp: '2026-02-01T10:00:05.123456Z',
    ordinal: 3,
    type: 'token_usage_record',
    payload: {
      thread_id: 'thread-1',
      turn_id: 'turn-1',
      session_id: 'session-c',
      root_turn_id: 'turn-1',
      response_id: responseId,
      model: 'example-codex-model',
      usage: {
        input_tokens: 100,
        cached_input_tokens: 60,
        cache_write_input_tokens: 5,
        output_tokens: 30,
        reasoning_output_tokens: 10,
        total_tokens: 130,
      },
      turn_token_usage: {},
      thread_token_usage: {},
      ...extra,
    },
  });

const complete = JSON.stringify({
  timestamp: '2026-02-01T10:01:00.000Z',
  type: 'event_msg',
  payload: {
    type: 'task_complete',
    root_turn_id: 'turn-1',
    turn_id: 'turn-1',
    last_agent_message: 'secret agent reply text',
    started_at: 1,
    completed_at: 2,
    duration_ms: 42_500,
    time_to_first_token_ms: 900,
  },
});

async function read(lines: string[]) {
  const counts = emptyCounts();
  const events: AgentEvent[] = [];
  for await (const e of eventsFromLines(lines, createCodexLineParser(), counts))
    events.push(e);
  return { events, counts };
}

describe('createCodexLineParser', () => {
  it('reads per-response usage and turn time after the header', async () => {
    const { events, counts } = await read([
      meta(),
      usage('resp_1'),
      JSON.stringify({ type: 'event_msg', payload: { type: 'token_count' } }),
      complete,
    ]);
    expect(events).toHaveLength(2);
    const [response, turn] = events;
    expect(response).toMatchObject({
      source: 'codex',
      kind: 'model-response',
      occurredAt: '2026-02-01T10:00:05.123Z',
      session: { id: 'session-c', cwd: '/work/example', branch: 'feature/y' },
      response: {
        id: 'resp_1',
        vendor: 'openai',
        model: 'example-codex-model',
        stopReason: null,
        complete: true,
      },
      usage: {
        input: 35,
        cacheRead: 60,
        cacheWrite: 5,
        output: 30,
        reasoningOutput: 10,
      },
    });
    expect(response?.id).toMatch(/^codex:resp_1\/[0-9a-f]{16}$/);
    expect(turn).toMatchObject({
      kind: 'turn-duration',
      turn: { id: 'turn-1', durationMs: 42_500 },
    });
    expect(turn?.id).toMatch(/^codex:turn\/turn-1\//);
    for (const e of events)
      expect(checkEvent(e)).toEqual({ ok: true, event: e });
    expect(JSON.stringify(events)).not.toContain('secret agent reply text');
    expect({ ...counts.ignored }).toEqual({ session_meta: 1, event_msg: 1 });
  });

  it('gives the same events when the file is read again', async () => {
    const lines = [meta(), usage('resp_1'), complete];
    expect((await read(lines)).events).toEqual((await read(lines)).events);
  });

  it.each([
    [[usage('resp_1')], 'missing-session'],
    [[meta(), meta('session-other')], 'conflicting-header'],
    [
      [meta(), usage('resp_1', { session_id: 'session-other' })],
      'conflicting-session',
    ],
    [[meta(), usage('resp 1')], 'unsafe-identifier'],
    [
      [
        meta(),
        usage('resp_1', {
          usage: {
            input_tokens: 1,
            cached_input_tokens: 2,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        }),
      ],
      'invalid-usage',
    ],
    [
      [
        meta(),
        usage('resp_1', {
          usage: {
            input_tokens: 1.5,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        }),
      ],
      'invalid-usage',
    ],
    [['{'], 'malformed-json'],
  ])('skips with a reason %#', async (lines, reason) => {
    const { events, counts } = await read(lines);
    expect(events).toEqual([]);
    expect(Object.keys(counts.skipped)).toEqual([reason]);
  });
});
