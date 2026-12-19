import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import {
  checkEvent,
  emptyCounts,
  eventsFromLines,
  parseClaudeCodeLine,
  readJsonlFile,
  type AgentEvent,
  type JsonValue,
} from '../src/index.js';

/** A synthetic assistant record in the shape of a Claude Code transcript line. */
function assistant(overrides: Record<string, unknown> = {}) {
  const { message, ...rest } = overrides;
  return {
    type: 'assistant',
    uuid: 'rec-1',
    parentUuid: 'rec-0',
    timestamp: '2026-01-02T03:04:05.678Z',
    sessionId: 'session-a',
    cwd: '/work/example',
    gitBranch: 'feature/x',
    isSidechain: false,
    requestId: 'req_1',
    version: '9.9.9',
    message: {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'example-model',
      content: [{ type: 'text', text: 'secret conversation text' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 40,
        cache_creation: {
          ephemeral_5m_input_tokens: 15,
          ephemeral_1h_input_tokens: 25,
        },
        server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
        service_tier: 'standard',
      },
      ...(message as object | undefined),
    },
    ...rest,
  };
}

function only(line: string): AgentEvent {
  const outcome = parseClaudeCodeLine(line);
  if (outcome.kind !== 'events') throw new Error(JSON.stringify(outcome));
  expect(outcome.events).toHaveLength(1);
  return outcome.events[0] as AgentEvent;
}

function walk(value: JsonValue, visit: (key: string, v: JsonValue) => void) {
  if (Array.isArray(value))
    for (const v of value as readonly JsonValue[]) walk(v, visit);
  else if (value && typeof value === 'object')
    for (const [k, v] of Object.entries(value)) {
      visit(k, v);
      walk(v, visit);
    }
}

describe('parseClaudeCodeLine', () => {
  it('types an assistant usage record as a model response', () => {
    const event = only(JSON.stringify(assistant()));
    expect(event).toMatchObject({
      schema: 'agent-events/0',
      id: 'claude-code:rec-1',
      source: 'claude-code',
      kind: 'model-response',
      occurredAt: '2026-01-02T03:04:05.678Z',
      session: { id: 'session-a', cwd: '/work/example', branch: 'feature/x' },
      response: {
        id: 'msg_1',
        requestId: 'req_1',
        vendor: 'anthropic',
        model: 'example-model',
        stopReason: 'end_turn',
        complete: true,
        sidechain: false,
      },
      usage: {
        input: 10,
        output: 20,
        cacheRead: 30,
        cacheWrite: 40,
        cacheWrite5m: 15,
        cacheWrite1h: 25,
        webSearchRequests: 2,
        webFetchRequests: 1,
      },
    });
    expect(checkEvent(event)).toEqual({ ok: true, event });
  });

  it('keeps unknown fields in raw instead of skipping the record', () => {
    const event = only(
      JSON.stringify(
        assistant({
          attributionSkill: 'some-skill',
          entrypoint: 'cli',
          _audit_timestamp: '2026-01-02T03:04:06.000Z',
          message: {
            usage: {
              input_tokens: 1,
              output_tokens: 2,
              cache_read_input_tokens: 0,
              cache_creation_input_tokens: 0,
              brand_new_counter: 7,
            },
          },
        }),
      ),
    );
    expect(event.raw).toMatchObject({
      attributionSkill: 'some-skill',
      entrypoint: 'cli',
      _audit_timestamp: '2026-01-02T03:04:06.000Z',
      message: { usage: { brand_new_counter: 7 } },
    });
  });

  it('removes content from raw', () => {
    const event = only(
      JSON.stringify(
        assistant({ toolUseResult: { stdout: 'x' }, slug: 'y'.repeat(300) }),
      ),
    );
    const serialized = JSON.stringify(event);
    expect(serialized).not.toContain('secret conversation text');
    expect(event.raw).not.toHaveProperty('toolUseResult');
    expect(event.raw).toMatchObject({
      slug: { $omitted: 'long-string', length: 300 },
    });
    expect((event.raw.message as Record<string, unknown>).content).toBe(
      undefined,
    );
  });

  it('marks a record without a stop reason as incomplete', () => {
    const event = only(
      JSON.stringify(assistant({ message: { stop_reason: null } })),
    );
    expect(event.kind === 'model-response' && event.response).toMatchObject({
      stopReason: null,
      complete: false,
    });
  });

  it('reads the snake_case session id and optional thinking tokens', () => {
    const record = assistant() as Record<string, unknown>;
    delete record.sessionId;
    record.session_id = 'session-b';
    (
      (record.message as Record<string, unknown>).usage as Record<
        string,
        unknown
      >
    ).output_tokens_details = { thinking_tokens: 5 };
    const event = only(JSON.stringify(record));
    expect(event.session.id).toBe('session-b');
    expect(event.kind === 'model-response' && event.usage.reasoningOutput).toBe(
      5,
    );
  });

  it('gives the same event for the same line, read again', () => {
    const line = JSON.stringify(assistant());
    expect(only(line)).toEqual(only(line));
  });

  it('types a turn duration record', () => {
    const event = only(
      JSON.stringify({
        type: 'system',
        subtype: 'turn_duration',
        uuid: 'rec-9',
        timestamp: '2026-01-02T03:10:00Z',
        sessionId: 'session-a',
        durationMs: 61_250,
      }),
    );
    expect(event).toMatchObject({
      id: 'claude-code:rec-9',
      kind: 'turn-duration',
      occurredAt: '2026-01-02T03:10:00.000Z',
      turn: { id: 'rec-9', durationMs: 61_250 },
    });
    expect(checkEvent(event).ok).toBe(true);
  });

  it.each([
    ['not json', 'skipped', 'malformed-json'],
    ['[1]', 'skipped', 'not-an-object'],
    ['', 'ignored', 'blank'],
    [JSON.stringify({ type: 'user', uuid: 'u' }), 'ignored', 'user'],
    [
      JSON.stringify({ type: 'system', subtype: 'compact' }),
      'ignored',
      'system:compact',
    ],
    [JSON.stringify(assistant({ uuid: undefined })), 'skipped', 'missing-uuid'],
    [
      JSON.stringify(assistant({ timestamp: '2026-13-01T00:00:00Z' })),
      'skipped',
      'invalid-timestamp',
    ],
    [
      JSON.stringify(assistant({ sessionId: undefined })),
      'skipped',
      'missing-session',
    ],
    [
      JSON.stringify(assistant({ message: { id: undefined } })),
      'skipped',
      'missing-response-id',
    ],
    [
      JSON.stringify(
        assistant({
          message: {
            usage: { input_tokens: 1.5, output_tokens: 1 },
          },
        }),
      ),
      'skipped',
      'invalid-usage',
    ],
    [
      JSON.stringify(
        assistant({
          message: {
            usage: {
              input_tokens: 1,
              output_tokens: 1,
              cache_creation_input_tokens: 1,
              cache_creation: { ephemeral_5m_input_tokens: 2 },
            },
          },
        }),
      ),
      'skipped',
      'invalid-usage',
    ],
    [
      JSON.stringify(assistant({ message: { stop_reason: 3 } })),
      'skipped',
      'invalid-stop-reason',
    ],
    [
      JSON.stringify({
        type: 'system',
        subtype: 'turn_duration',
        uuid: 'u',
        timestamp: '2026-01-01T00:00:00Z',
        sessionId: 's',
        durationMs: -1,
      }),
      'skipped',
      'invalid-duration',
    ],
  ])('classifies %s', (line, kind, reason) => {
    expect(parseClaudeCodeLine(line)).toEqual({ kind, reason });
  });

  it('only emits contract-valid, content-free events', () => {
    const contentKeys = new Set(['content', 'text', 'toolUseResult']);
    fc.assert(
      fc.property(
        fc.record({
          extra: fc.dictionary(
            fc.string({ minLength: 1, maxLength: 8 }),
            fc.jsonValue(),
          ),
          input: fc.nat(),
          output: fc.nat(),
          stop: fc.option(fc.constantFrom('end_turn', 'tool_use')),
        }),
        ({ extra, input, output, stop }) => {
          const record = {
            ...extra,
            ...assistant({
              message: {
                stop_reason: stop,
                usage: { input_tokens: input, output_tokens: output },
              },
            }),
          };
          const event = only(JSON.stringify(record));
          expect(checkEvent(event).ok).toBe(true);
          walk(event.raw, (key, v) => {
            expect(contentKeys.has(key)).toBe(false);
            if (typeof v === 'string')
              expect(v.length).toBeLessThanOrEqual(256);
          });
        },
      ),
    );
  });
});

describe('checkEvent', () => {
  const event = only(JSON.stringify(assistant()));
  it.each([
    [{ ...event, schema: 'agent-events/1' }, 'unsupported-schema'],
    [{ ...event, kind: 'other' }, 'unsupported-kind'],
    [{ ...event, id: 'codex:rec-1' }, 'invalid-event'],
    [{ ...event, occurredAt: '2026-01-02T03:04:05Z' }, 'invalid-event'],
    [{ ...event, session: {} }, 'invalid-event'],
    [
      {
        ...event,
        response: {
          ...(event as never as { response: object }).response,
          complete: false,
        },
      },
      'invalid-event',
    ],
    [{ ...event, usage: { input: 1 } }, 'invalid-event'],
    [{ ...event, raw: { n: Number.NaN } }, 'invalid-event'],
    [null, 'invalid-event'],
  ])('rejects %#', (value, reason) => {
    expect(checkEvent(value)).toEqual({ ok: false, reason });
  });
});

describe('disk helper', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('streams a file and counts lines by outcome', async () => {
    dir = mkdtempSync(join(tmpdir(), 'agent-events-'));
    const path = join(dir, 'session.jsonl');
    writeFileSync(
      path,
      [
        JSON.stringify({ type: 'user', uuid: 'u' }),
        JSON.stringify(assistant()),
        'not json',
        JSON.stringify(assistant({ uuid: 'rec-2' })),
      ].join('\n'),
    );
    const counts = emptyCounts();
    const ids: string[] = [];
    for await (const event of readJsonlFile(path, parseClaudeCodeLine, counts))
      ids.push(event.id);
    expect(ids).toEqual(['claude-code:rec-1', 'claude-code:rec-2']);
    expect(counts).toEqual({
      lines: 4,
      events: 2,
      ignored: { user: 1 },
      skipped: { 'malformed-json': 1 },
    });
    expect(JSON.stringify(ids)).not.toContain(dir);
  });

  it('parses in-memory lines the same way', async () => {
    const events: AgentEvent[] = [];
    for await (const event of eventsFromLines(
      [JSON.stringify(assistant())],
      parseClaudeCodeLine,
    ))
      events.push(event);
    expect(events).toEqual([only(JSON.stringify(assistant()))]);
  });
});
