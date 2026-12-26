import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { checkEvent, type AgentEvent, type JsonValue } from '../src/index.js';
import { parseClaudeCodeLine } from '../src/claude-code.js';
import { emptyCounts, eventsFromLines, readJsonlFile } from '../src/disk.js';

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
    expect(event.id).toMatch(/^claude-code:rec-1\/[0-9a-f]{16}$/);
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
      kind: 'turn-duration',
      occurredAt: '2026-01-02T03:10:00.000Z',
      turn: { id: 'rec-9', durationMs: 61_250 },
    });
    expect(event.id).toMatch(/^claude-code:rec-9\//);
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
              cache_read_input_tokens: 0,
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
                usage: {
                  input_tokens: input,
                  output_tokens: output,
                  cache_read_input_tokens: 0,
                  cache_creation_input_tokens: 0,
                },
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
          complete: 'yes',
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
    expect(ids).toEqual([
      expect.stringMatching(/^claude-code:rec-1\//),
      expect.stringMatching(/^claude-code:rec-2\//),
    ]);
    expect(counts.lines).toBe(4);
    expect(counts.events).toBe(2);
    expect({ ...counts.ignored }).toEqual({ user: 1 });
    expect({ ...counts.skipped }).toEqual({ 'malformed-json': 1 });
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

// Review findings on the first version of this package.
describe('hardening', () => {
  const base = assistant();
  const usage = (extra: Record<string, unknown>) =>
    JSON.stringify(
      assistant({
        message: {
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            ...extra,
          },
        },
      }),
    );

  it.each([
    [
      { message: { stop_reason: 'The user said: hello there' } },
      'invalid-stop-reason',
    ],
    [{ message: { id: 'msg with spaces' } }, 'unsafe-identifier'],
    [{ message: { model: 'a model\nname' } }, 'unsafe-identifier'],
    [{ uuid: 'x'.repeat(200) }, 'unsafe-identifier'],
    [{ sessionId: 'free text session' }, 'unsafe-identifier'],
    [{ requestId: 'free text' }, 'unsafe-identifier'],
  ])('skips free text in typed fields %#', (overrides, reason) => {
    expect(parseClaudeCodeLine(JSON.stringify(assistant(overrides)))).toEqual({
      kind: 'skipped',
      reason,
    });
  });

  it('drops a cwd or branch with control characters instead of typing it', () => {
    const event = only(
      JSON.stringify(assistant({ cwd: '/a\nb', gitBranch: 'x'.repeat(2000) })),
    );
    expect(event.session).toEqual({ id: 'session-a' });
  });

  it.each([
    ['absent', { cache_read_input_tokens: undefined }],
    ['null', { cache_creation_input_tokens: null }],
  ])('requires both cache counts (%s)', (_name, extra) => {
    expect(parseClaudeCodeLine(usage(extra))).toEqual({
      kind: 'skipped',
      reason: 'invalid-usage',
    });
  });

  it('treats null optional containers as absent', () => {
    const event = only(
      usage({
        cache_creation: null,
        server_tool_use: null,
        output_tokens_details: null,
      }),
    );
    expect(event.kind === 'model-response' && event.usage).toEqual({
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
    });
  });

  it('rejects counts whose text is not an integer literal', () => {
    for (const literal of ['1.00000000000000001', '1.0', '1e0']) {
      const line = usage({}).replace(
        '"input_tokens":1',
        `"input_tokens":${literal}`,
      );
      expect(parseClaudeCodeLine(line)).toEqual({
        kind: 'skipped',
        reason: 'invalid-usage',
      });
    }
    const duration = `{"type":"system","subtype":"turn_duration","uuid":"u","timestamp":"2026-01-01T00:00:00Z","sessionId":"s","durationMs":2.00000000000000001}`;
    expect(parseClaudeCodeLine(duration)).toEqual({
      kind: 'skipped',
      reason: 'invalid-duration',
    });
  });

  it('never throws on odd type or subtype values', () => {
    for (const line of [
      '{"type":"system","subtype":{"toString":1}}',
      '{"type":{"toString":1}}',
      '{"type":"constructor"}',
      '{"type":"__proto__"}',
      `{"type":"${'a'.repeat(100)}"}`,
    ])
      expect(parseClaudeCodeLine(line).kind).toBe('ignored');
  });

  it('counts any reason, including prototype names', async () => {
    const counts = emptyCounts();
    const lines = [
      '{"type":"constructor"}',
      '{"type":"constructor"}',
      '{"type":"hasOwnProperty"}',
    ];
    for await (const event of eventsFromLines(
      lines,
      parseClaudeCodeLine,
      counts,
    ))
      expect(event).toBeUndefined();
    expect({ ...counts.ignored }).toEqual({
      constructor: 2,
      hasOwnProperty: 1,
    });
    const parse = () => ({ kind: 'ignored', reason: '__proto__' }) as const;
    for await (const event of eventsFromLines(['x', 'y'], parse, counts))
      expect(event).toBeUndefined();
    expect(
      Object.getOwnPropertyDescriptor(counts.ignored, '__proto__')?.value,
    ).toBe(2);
  });

  it('gives differing copies of one native record different ids', () => {
    const partial = only(
      JSON.stringify(assistant({ message: { stop_reason: null } })),
    );
    const complete = only(JSON.stringify(base));
    expect(partial.id).not.toBe(complete.id);
    expect(partial.id.split('/')[0]).toBe(complete.id.split('/')[0]);
  });

  it('keeps deep non-content metadata up to the documented depth', () => {
    let nested: Record<string, unknown> = { leaf: 'kept' };
    for (let i = 0; i < 40; i++) nested = { n: nested };
    const event = only(JSON.stringify(assistant({ deep: nested })));
    expect(JSON.stringify(event.raw)).toContain('"leaf":"kept"');
  });
});

describe('checkEvent hardening', () => {
  const event = only(JSON.stringify(assistant()));
  it.each([
    [{ ...event, raw: { prompt: 'hi' } }],
    [{ ...event, raw: { nested: [{ content: 'hi' }] } }],
    [{ ...event, raw: { s: 'x'.repeat(257) } }],
    [{ ...event, session: { id: 's', cwd: 'a\nb' } }],
    [
      {
        ...event,
        response: {
          ...(event as never as { response: object }).response,
          stopReason: 'free text here',
        },
      },
    ],
  ])('rejects content where the contract forbids it %#', (value) => {
    expect(checkEvent(value)).toEqual({ ok: false, reason: 'invalid-event' });
  });

  it('returns a fresh copy with only contract fields', () => {
    const extra = {
      ...event,
      extra: 1,
      method: () => 1,
      raw: { ...event.raw },
    };
    const checked = checkEvent(extra);
    expect(checked.ok && checked.event).toEqual(event);
    expect(checked.ok && checked.event).not.toBe(extra);
    expect(() => JSON.stringify(checked)).not.toThrow();
    expect(checkEvent({ ...event, extra: 1n })).toEqual({
      ok: false,
      reason: 'invalid-event',
    });
  });
});

// Findings from the second review.
describe('second review', () => {
  it('only accepts documented stop reasons', () => {
    expect(
      parseClaudeCodeLine(
        JSON.stringify(
          assistant({ message: { stop_reason: 'transcript_excerpt' } }),
        ),
      ),
    ).toEqual({ kind: 'skipped', reason: 'invalid-stop-reason' });
  });

  it('keeps cwd and branch only when they are a path and a ref', () => {
    const event = only(
      JSON.stringify(
        assistant({
          cwd: 'please send the report',
          gitBranch: 'echo hello world',
        }),
      ),
    );
    expect(event.session).toEqual({ id: 'session-a' });
    const checked = checkEvent({
      ...event,
      session: { id: 'session-a', cwd: 'please send the report' },
    });
    expect(checked).toEqual({ ok: false, reason: 'invalid-event' });
  });

  it('drops stop sequences from raw', () => {
    const event = only(
      JSON.stringify(
        assistant({ message: { stop_sequence: 'USER STOP TEXT' } }),
      ),
    );
    expect(JSON.stringify(event)).not.toContain('USER STOP TEXT');
  });

  it('leaves non-count numbers in raw as parsed and rejects bad containers', () => {
    const line = JSON.stringify(assistant({ fraction: 7 })).replace(
      '"fraction":7',
      '"fraction":1.0',
    );
    expect(only(line).raw.fraction).toBe(1);
    const container = JSON.stringify(
      assistant({
        message: {
          usage: {
            input_tokens: 1,
            output_tokens: 1,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            cache_creation: 3,
          },
        },
      }),
    ).replace('"cache_creation":3', '"cache_creation":1.0');
    expect(parseClaudeCodeLine(container)).toEqual({
      kind: 'skipped',
      reason: 'invalid-usage',
    });
  });

  it('gives the same id whatever the member order', () => {
    const record = assistant();
    const reversed = Object.fromEntries(Object.entries(record).reverse());
    expect(only(JSON.stringify(reversed)).id).toBe(
      only(JSON.stringify(record)).id,
    );
  });

  it('reads a valid record with very deep unknown metadata', () => {
    const deep = '['.repeat(3000) + ']'.repeat(3000);
    const line = JSON.stringify(assistant({ deep: 0 })).replace(
      '"deep":0',
      `"deep":${deep}`,
    );
    const event = only(line);
    expect(event.kind).toBe('model-response');
    expect(checkEvent(event).ok).toBe(true);
    const spelled = line.replace('"input_tokens":10', '"input_tokens":10.0');
    expect(parseClaudeCodeLine(spelled)).toEqual({
      kind: 'skipped',
      reason: 'invalid-usage',
    });
  });

  it('agrees with the validator at the depth boundary', () => {
    const nest = (depth: number, leaf: unknown): unknown =>
      depth === 0 ? leaf : { n: nest(depth - 1, leaf) };
    // raw's own fields are at depth 1; `deep` holds 63 more levels.
    const event = only(JSON.stringify(assistant({ deep: nest(63, 'leaf') })));
    expect(JSON.stringify(event.raw)).toContain('"leaf"');
    expect(checkEvent(event).ok).toBe(true);
    const cut = only(JSON.stringify(assistant({ deep: nest(63, { x: 1 }) })));
    expect(JSON.stringify(cut.raw)).toContain('too-deep');
    expect(checkEvent(cut).ok).toBe(true);
    expect(checkEvent({ ...event, raw: nest(64, { x: 1 }) }).ok).toBe(false);
    expect(checkEvent({ ...event, raw: nest(64, 's') }).ok).toBe(true);
  });

  it('validates a snapshot, not a live object', () => {
    const event = only(JSON.stringify(assistant()));
    let reads = 0;
    const raw = {
      get s() {
        reads++;
        return reads === 1 ? 'ok' : 'x'.repeat(300);
      },
    };
    const checked = checkEvent({ ...event, raw });
    expect(checked.ok && checked.event.raw).toEqual({ s: 'ok' });
    const tricky = Object.assign([1], { prompt: 'hidden' });
    const result = checkEvent({ ...event, raw: { list: tricky } });
    expect(JSON.stringify(result)).not.toContain('hidden');
  });

  it('counts safely into caller-supplied plain buckets', async () => {
    const counts = { lines: 0, events: 0, ignored: {}, skipped: {} };
    const parse = () => ({ kind: 'ignored', reason: '__proto__' }) as const;
    for await (const event of eventsFromLines(['x'], parse, counts))
      expect(event).toBeUndefined();
    expect(
      Object.getOwnPropertyDescriptor(counts.ignored, '__proto__')?.value,
    ).toBe(1);
    expect(Object.getPrototypeOf(counts.ignored)).toBe(Object.prototype);
  });

  it('keeps a long string at the depth limit valid', () => {
    const nest = (depth: number, leaf: unknown): unknown =>
      depth === 0 ? leaf : { n: nest(depth - 1, leaf) };
    const event = only(
      JSON.stringify(assistant({ deep: nest(63, 'L'.repeat(300)) })),
    );
    expect(JSON.stringify(event.raw)).toContain('too-deep');
    expect(checkEvent(event).ok).toBe(true);
  });

  it('sorts integer-like keys by code unit in the digest encoding', async () => {
    const { canonicalJson } = await import('../src/index.js');
    expect(canonicalJson({ b: 1, '10': 1, '9': 1, a: [{ d: 1, c: 2 }] })).toBe(
      '{"10":1,"9":1,"a":[{"c":2,"d":1}],"b":1}',
    );
  });
});
