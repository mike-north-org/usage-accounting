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
      thread_id: 'session-c',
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

/** A turn's declared model, independent of any usage row. */
const context = (turn: unknown, model: unknown) =>
  JSON.stringify({ type: 'turn_context', payload: { turn_id: turn, model } });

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
  it.each([
    ['fallback', [context('turn-1', 'model-b')], {}, 'model-b', undefined],
    [
      'null fallback',
      [context('turn-1', 'model-b')],
      { model: null },
      'model-b',
      undefined,
    ],
    [
      'own model',
      [context('turn-1', 'model-b')],
      { model: 'model-c' },
      'model-c',
      undefined,
    ],
    [
      'unusable own model',
      [context('turn-1', 'model-b')],
      { model: 'bad model' },
      undefined,
      'unsafe-identifier',
    ],
    [
      'different turn',
      [context('turn-2', 'model-b')],
      {},
      undefined,
      'missing-model',
    ],
    [
      'missing turn',
      [context('turn-1', 'model-b')],
      { turn_id: undefined },
      undefined,
      'missing-model',
    ],
    [
      'model change',
      [context('turn-1', 'model-b'), context('turn-2', 'model-c')],
      {},
      'model-b',
      undefined,
    ],
    [
      'later context',
      [context('turn-1', 'model-b'), context('turn-1', 'model-c')],
      {},
      'model-c',
      undefined,
    ],
    [
      'unusable context',
      [context('turn-1', 'bad model')],
      {},
      undefined,
      'unsafe-identifier',
    ],
    [
      'cleared context',
      [context('turn-1', 'model-b'), context('turn-1', null)],
      {},
      undefined,
      'missing-model',
    ],
  ])(
    'selects the model for %s',
    async (_name, contexts, extra, model, reason) => {
      const { events, counts } = await read([
        meta(),
        ...contexts,
        usage('resp_1', { model: undefined, ...extra }),
      ]);
      expect(
        events.map(
          (event) => event.kind === 'model-response' && event.response.model,
        ),
      ).toEqual(model ? [model] : []);
      expect({ ...counts.skipped }).toEqual(reason ? { [reason]: 1 } : {});
      expect(counts.ignored.turn_context).toBe(contexts.length);
    },
  );

  it('uses matching turn context in a fork holding parent rows', async () => {
    const fork = JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'session-c',
        forked_from_id: 'session-parent',
        model_provider: 'openai',
      },
    });
    const { events, counts } = await read([
      fork,
      meta('session-parent'),
      context('parent-turn', 'model-parent'),
      usage('resp_parent', {
        thread_id: 'session-parent',
        turn_id: 'parent-turn',
        model: undefined,
      }),
      context('turn-1', 'model-child'),
      usage('resp_1', { model: undefined }),
    ]);
    expect(
      events.map(
        (event) => event.kind === 'model-response' && event.response.model,
      ),
    ).toEqual(['model-child']);
    expect({ ...counts.skipped }).toEqual({ 'inherited-record': 1 });
  });
  it('uses the new turn model after earlier usage', async () => {
    const { events } = await read([
      meta(),
      context('turn-1', 'model-a'),
      usage('resp_1', { model: undefined }),
      context('turn-2', 'model-b'),
      usage('resp_2', { turn_id: 'turn-2', model: undefined }),
    ]);
    expect(
      events.map(
        (event) => event.kind === 'model-response' && event.response.model,
      ),
    ).toEqual(['model-a', 'model-b']);
  });

  it.each([false, true])(
    'does not borrow a different turn model in a fork (extra context: %s)',
    async (extra) => {
      const fork = JSON.stringify({
        type: 'session_meta',
        payload: {
          id: 'session-c',
          forked_from_id: 'session-parent',
          model_provider: 'openai',
        },
      });
      const { events, counts } = await read([
        fork,
        meta('session-parent'),
        context('parent-turn', 'model-parent'),
        ...(extra ? [context('other-turn', 'model-other')] : []),
        usage('resp_1', { turn_id: 'child-turn', model: undefined }),
      ]);
      expect(events).toEqual([]);
      expect({ ...counts.skipped }).toEqual({ 'missing-model': 1 });
    },
  );

  it('uses pre-header turn context without reporting it as an event', async () => {
    const { events, counts } = await read([
      context('turn-1', 'model-a'),
      meta(),
      usage('resp_1', { model: undefined }),
    ]);
    expect(
      events.map(
        (event) => event.kind === 'model-response' && event.response.model,
      ),
    ).toEqual(['model-a']);
    expect(counts.ignored.turn_context).toBe(1);
  });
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

  it('reads a fork as its own thread only', async () => {
    const parent = usage('resp_parent', { thread_id: 'session-parent' });
    const own = usage('resp_own', { thread_id: 'session-c' });
    const { events, counts } = await read([
      meta('session-c'),
      meta('session-parent'),
      parent,
      own,
    ]);
    expect(
      events.map((e) => e.kind === 'model-response' && e.response.id),
    ).toEqual(['resp_own']);
    expect({ ...counts.ignored }).toMatchObject({ 'inherited-header': 1 });
    expect({ ...counts.skipped }).toEqual({ 'inherited-record': 1 });
  });

  it('takes the provider from the header and settings, never a default', async () => {
    const noProvider = JSON.stringify({
      timestamp: '2026-02-01T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: 'session-c' },
    });
    const settings = (provider: string, thread?: string) =>
      JSON.stringify({
        timestamp: '2026-02-01T10:00:01.000Z',
        type: 'event_msg',
        payload: {
          type: 'thread_settings_applied',
          ...(thread ? { thread_id: thread } : {}),
          thread_settings: { model_provider_id: provider },
        },
      });
    const first = await read([noProvider, usage('resp_1')]);
    expect({ ...first.counts.skipped }).toEqual({ 'unknown-provider': 1 });
    const resumed = await read([
      noProvider,
      settings('Gateway', 'session-c'),
      usage('resp_1'),
    ]);
    expect(
      resumed.events[0]?.kind === 'model-response' &&
        resumed.events[0].response.vendor,
    ).toBe('gateway');
    const missingModel = await read([
      meta(),
      usage('resp_1', { model: undefined }),
    ]);
    expect({ ...missingModel.counts.skipped }).toEqual({ 'missing-model': 1 });
  });

  it('never lets a later header replace a malformed first one, or counts unowned rows in a fork', async () => {
    const badFirst = JSON.stringify({
      timestamp: '2026-02-01T10:00:00.000Z',
      type: 'session_meta',
      payload: { id: '', forked_from_id: 'session-parent' },
    });
    const takeover = await read([
      badFirst,
      meta('session-parent'),
      usage('resp_1', { thread_id: 'session-parent' }),
    ]);
    expect(takeover.events).toEqual([]);
    const fork = JSON.stringify({
      timestamp: '2026-02-01T10:00:00.000Z',
      type: 'session_meta',
      payload: {
        id: 'session-c',
        forked_from_id: 'session-parent',
        model_provider: 'openai',
      },
    });
    const unowned = await read([
      fork,
      meta('session-parent'),
      usage('resp_1', { thread_id: undefined }),
      complete,
    ]);
    expect(unowned.events).toEqual([]);
    expect({ ...unowned.counts.skipped }).toEqual({
      'missing-thread': 1,
      'unattributable-turn': 1,
    });
  });
});
