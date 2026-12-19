/** Codex turn accounting preserves per-turn usage and excludes content. */
import { expect, it, vi } from 'vitest';
import { registerMeters } from '../src/index.js';
import { readLines as readNativeLines } from './whole-file.js';
import {
  AccountingError,
  Decimal,
  MeterRegistry,
  meterId,
} from '@usage-accounting/core';
import type {
  CorrectInput,
  RecordInput,
  SourceContext,
} from '@usage-accounting/core';

/** Reader-owned evidence for mocked earlier observations. */
function responseId(totals: number[]) {
  if (totals.some((value) => value < 0)) throw new Error('invalid total');
  return 'codex:session-a';
}
function supportedEvidence(_ordinal: number) {
  if (_ordinal < 0) throw new Error('invalid synthetic ordinal');
  return {
    evidenceRank: 0,
    measurements: [
      'model-usage:input-tokens',
      'model-usage:cache-read-input-tokens',
      'model-usage:output-tokens',
      'model-usage:reasoning-output-tokens',
    ].map((meter) => ({ meter: meterId(meter), value: Decimal.parse('0') })),
    dimensions: { model: 'model-a' },
    occurredAt: '2024-01-01T00:01:00.000Z',
    evidence: [
      {
        source: 'codex:session-log',
        ref: JSON.stringify({
          version: 5,
          id: responseId([200, 0, 0, 0, 0]),
          fingerprint: 'a'.repeat(64),
          tuple: [0, 0, 0, 0, 0, -1],
        }),
      },
    ],
  };
}

/** Give synthetic examples the contiguous native sequence used by rollouts. */
function readLines(
  lines: string[],
  source: Pick<SourceContext, 'record'> &
    Partial<Pick<SourceContext, 'correct' | 'line'>>,
) {
  return readNativeLines(
    lines.map((line, ordinal) => {
      const row = JSON.parse(line) as {
        type: string;
        ordinal?: number;
        payload?: Record<string, unknown>;
      };
      const payload = row.payload;
      const info = payload?.info;
      if (
        row.type === 'event_msg' &&
        payload?.type === 'token_count' &&
        info &&
        typeof info === 'object' &&
        !Array.isArray(info)
      ) {
        const usage = info as Record<string, unknown>;
        if (usage.total_token_usage === undefined)
          usage.total_token_usage = {
            input_tokens: (row.ordinal ?? ordinal) * 100,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          };
      }
      return JSON.stringify({
        ...row,
        ordinal: row.ordinal ?? ordinal,
      });
    }),
    { correct: vi.fn(), line: vi.fn(), ...source },
  );
}

it('rejects a sink that cannot correct and reread effective lines', async () => {
  const sink = { record: vi.fn() } as unknown as Parameters<
    typeof readNativeLines
  >[1];
  await expect(readNativeLines([], sink)).rejects.toThrow('correction-capable');
});

it('registers the shared token meters idempotently', () => {
  const registry = new MeterRegistry();
  registerMeters(registry);
  registerMeters(registry);
  for (const meter of [
    'input-tokens',
    'cache-read-input-tokens',
    'output-tokens',
    'reasoning-output-tokens',
  ]) {
    expect(registry.get(meterId(`model-usage:${meter}`))).toEqual({
      id: `model-usage:${meter}`,
      unit: 'tokens',
      maxScale: 0,
    });
  }
});

it('records the highest cumulative session counts and counts context records', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const lines = [
    {
      type: 'session_meta',
      payload: {
        model_provider: 'vendor-a',
        id: 'session-a',
        cwd: '/work/project-a',
        git: {
          branch: 'main',
          commit_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
      },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-before', model: 'model-a' },
    },
    {
      type: 'event_msg',
      ordinal: 2,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 90,
            cached_input_tokens: 27,
            output_tokens: 45,
            reasoning_output_tokens: 18,
          },
          last_token_usage: {
            input_tokens: 90,
            cached_input_tokens: 27,
            output_tokens: 45,
            reasoning_output_tokens: 18,
          },
        },
      },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      ordinal: 4,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 3,
            output_tokens: 5,
            reasoning_output_tokens: 2,
          },
          total_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 30,
            output_tokens: 50,
            reasoning_output_tokens: 20,
          },
        },
        text: 'secret content',
      },
    },
  ].map((row) => JSON.stringify(row));
  expect(await readLines(lines, { record })).toEqual({
    recorded: 1,
    superseded: 0,
    conflictingHints: 0,
    conflictingActivities: [],
    skipped: { 'context-record': 3 },
  });
  const input = record.mock.calls[0]?.[0] as RecordInput;
  expect(input.id).toBe('codex:session-a');
  expect(
    input.facts.measurements.map((m: { value: { toString(): string } }) =>
      m.value.toString(),
    ),
  ).toEqual(['70', '30', '50', '20']);
  expect(
    JSON.stringify(input, (_key, value: unknown) =>
      typeof value === 'bigint' ? String(value) : value,
    ),
  ).not.toContain('secret content');
});

// A turn may span several token observations; only the latest cumulative
// difference belongs to the turn, even if the last increment is smaller.
it('corrects a turn using the later per-turn observation', async () => {
  const record = vi
    .fn()
    .mockResolvedValueOnce({
      status: 'created',
      line: {
        id: 'codex:session-a',
        aliases: [],
        hints: [],
        revision: 0,
        facts: supportedEvidence(1),
      },
    })
    .mockResolvedValueOnce({
      status: 'existing',
      line: {
        id: 'codex:session-a',
        aliases: [],
        hints: [],
        revision: 0,
        facts: supportedEvidence(1),
      },
    });
  const correct = vi.fn().mockResolvedValue({});
  const event = (ordinal: number, total: number, last: number) =>
    JSON.stringify({
      type: 'event_msg',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: total,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: last,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    });
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    }),
    event(2, 200, 10),
    event(3, 15, 5),
  ];
  await readLines(lines.slice(0, 3), { record, correct });
  await readLines([...lines.slice(0, 2), event(2, 200, 5)], {
    record,
    correct,
  });
  expect(correct).toHaveBeenCalledOnce();
  expect(
    (
      correct.mock.calls[0]?.[0] as CorrectInput
    ).facts.measurements[0]?.value.toString(),
  ).toBe('200');
  expect((correct.mock.calls[0]?.[0] as CorrectInput).facts.evidenceRank).toBe(
    0,
  );
});

it('records both responses when context is repeated within a turn', async () => {
  const record = vi
    .fn()
    .mockResolvedValueOnce({ status: 'created' })
    .mockResolvedValueOnce({
      status: 'existing',
      line: {
        id: 'codex:session-a',
        aliases: [],
        hints: [],
        revision: 0,
        facts: supportedEvidence(1),
      },
    });
  const correct = vi.fn().mockResolvedValue({});
  const context = JSON.stringify({
    type: 'turn_context',
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-a', model: 'model-a' },
  });
  const event = (ordinal: number, n: number) =>
    JSON.stringify({
      type: 'event_msg',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: n,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    });
  await readLines(
    [
      JSON.stringify({
        type: 'session_meta',
        payload: { model_provider: 'vendor-a', id: 'session-a' },
      }),
      context,
      event(2, 10),
      context,
      event(4, 15),
    ],
    { record, correct },
  );
  expect(
    (
      record.mock.calls[0]?.[0] as RecordInput
    ).facts.measurements[0]?.value.toString(),
  ).toBe('400');
});

it('attributes a later turn when an earlier usage snapshot is malformed', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const lines = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      ordinal: 2,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: { total_token_usage: { input_tokens: 'bad' } },
      },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    },
    {
      type: 'event_msg',
      ordinal: 4,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ].map((x) => JSON.stringify(x));
  const summary = await readLines(lines, { record });
  expect(record).toHaveBeenCalledOnce();
  expect(summary.skipped['invalid-usage']).toBe(1);
});

it('records the highest cumulative observation', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const event = (ordinal: number, input: number) =>
    JSON.stringify({
      type: 'event_msg',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: input,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    });
  const lines = [
    JSON.stringify({
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    }),
    JSON.stringify({
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    }),
    event(2, 10),
    event(3, 5),
  ];
  const summary = await readLines(lines, { record });
  expect(record).toHaveBeenCalledTimes(1);
  expect(summary.skipped['invalid-usage']).toBeUndefined();
});

it('passes unpriced observations to the caller for the pricing hand-off', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      ordinal: 2,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 2,
            output_tokens: 3,
            reasoning_output_tokens: 1,
          },
        },
      },
    },
  ];
  await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  const input = record.mock.calls[0]?.[0] as RecordInput;
  expect(input.facts.cost).toEqual({
    kind: 'unknown',
    reason: 'not priced by source',
  });
  expect(input.facts.funding.kind).toBe('unknown');
  expect(input.facts.dimensions).toEqual({
    vendor: 'vendor-a',
    model: 'model-a',
  });
});

it('passes unpriced corrections to the caller for pricing', async () => {
  const record = vi
    .fn()
    .mockResolvedValueOnce({ status: 'created' })
    .mockResolvedValueOnce({
      status: 'existing',
      line: {
        id: 'codex:session-a',
        aliases: [],
        hints: [],
        revision: 0,
        facts: supportedEvidence(1),
      },
    });
  const correct = vi.fn().mockResolvedValue({});
  const token = (input: number) => ({
    type: 'event_msg',
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    token(10),
    token(20),
  ];
  await readLines(
    rows.slice(0, 3).map((row) => JSON.stringify(row)),
    { record, correct },
  );
  await readLines(
    [...rows.slice(0, 2), rows[3]].map((row) => JSON.stringify(row)),
    { record, correct },
  );
  const correction = correct.mock.calls[0]?.[0] as CorrectInput;
  expect(correction.facts.cost).toEqual({
    kind: 'unknown',
    reason: 'not priced by source',
  });
  expect(correction.facts.funding.kind).toBe('unknown');
});

it('records a later turn after an unrecordable observation', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const token = (timestamp: string, ordinal: number, input: number) => ({
    type: 'event_msg',
    ordinal,
    timestamp,
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    token('invalid', 2, 50),
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    },
    token('2024-01-01T00:00:00Z', 4, 100),
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).toHaveBeenCalledOnce();
  expect(summary.skipped['malformed-record']).toBe(1);
});

it('records later usage despite an ordinal gap', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const token = (ordinal: number, input: number) => ({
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
  const rows = [
    {
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session-a', model_provider: 'vendor-a' },
    },
    {
      type: 'turn_context',
      ordinal: 1,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    token(2, 10),
    {
      type: 'turn_context',
      ordinal: 4,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    },
    token(5, 100),
  ];
  const summary = await readNativeLines(
    rows.map((row) => JSON.stringify(row)),
    { record, correct: vi.fn(), line: vi.fn() },
  );
  expect(record).toHaveBeenCalledTimes(1);
  expect(summary.skipped['unknown-baseline']).toBeUndefined();
});

it('rejects a session with no verifiable starting ordinal', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 300,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: 100,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  const summary = await readNativeLines(
    rows.map((row) => JSON.stringify(row)),
    { record, correct: vi.fn(), line: vi.fn() },
  );
  expect(record).not.toHaveBeenCalled();
  expect(summary.skipped['malformed-record']).toBe(2);
  expect(summary.skipped['missing-session']).toBe(1);
});

it('preserves native identity boundaries and excludes unrelated payload fields', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: {
        model_provider: 'vendor-a',
        id: 'session-a',
        cwd: '/work/project-a',
        git: {
          branch: 'branch-a',
          commit_hash: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        },
        instructions: 'private text',
      },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        turn_id: 'turn-b',
        model: 'model-a',
        command: 'private command',
      },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  const input = record.mock.calls[0]?.[0] as RecordInput;
  expect(input.id).toBe(responseId([200, 0, 0, 0, 0]));
  expect(JSON.parse(input.facts.evidence[0]?.ref ?? '{}')).toMatchObject({
    version: 6,
    id: responseId([200, 0, 0, 0, 0]),
  });
  expect(input.hints.map((hint) => hint.kind)).toEqual([
    'codex:session',
    'codex:project',
    'codex:branch',
    'codex:commit',
  ]);
  expect(
    JSON.stringify(input, (_key, value: unknown) =>
      typeof value === 'bigint' ? String(value) : value,
    ),
  ).not.toMatch(/private text|private command/);
});

it('records session usage after turn completion', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const token = (value: number) => ({
    type: 'event_msg',
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: value,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    token(10),
    {
      type: 'event_msg',
      payload: { type: 'task_complete', turn_id: 'turn-a' },
    },
    token(20),
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).toHaveBeenCalledTimes(1);
  expect(summary.skipped['missing-context']).toBeUndefined();
});

it.each([
  ['', 'turn-a'],
  ['session-a', ''],
  ['  ', 'turn-a'],
  ['session-a', '  '],
])('handles missing session or turn metadata', async (session, turn) => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: session },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: turn, model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  if (session.trim()) {
    expect(record).toHaveBeenCalledOnce();
    expect(
      (record.mock.calls[0]?.[0] as RecordInput).facts.dimensions.model,
    ).toBeUndefined();
    expect(summary.skipped['malformed-context']).toBe(1);
    return;
  }
  expect(record).not.toHaveBeenCalled();
  expect(
    summary.skipped[
      turn === ''
        ? 'malformed-context'
        : session === ''
          ? 'missing-session'
          : 'missing-context'
    ],
  ).toBe(1);
});

it('records the winning cumulative cache count across turns', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const token = (input: number, cached: number) => ({
    type: 'event_msg',
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const context = (turn: string) => ({
    type: 'turn_context',
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: turn, model: 'model-a' },
  });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    context('turn-a'),
    token(10, 0),
    context('turn-b'),
    token(11, 2),
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).toHaveBeenCalledTimes(1);
  expect(summary.skipped['invalid-usage']).toBeUndefined();
});

it('uses the model provider observed in session metadata as the vendor', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { id: 'session-a', model_provider: 'vendor-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(
    (record.mock.calls[0]?.[0] as RecordInput).facts.dimensions.vendor,
  ).toBe('vendor-a');
});

it('skips a turn whose vendor is not observed', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    { type: 'session_meta', ordinal: 0, payload: { id: 'session-a' } },
    {
      type: 'turn_context',
      ordinal: 1,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      ordinal: 2,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 200,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  const summary = await readNativeLines(
    rows.map((row) => JSON.stringify(row)),
    { record, correct: vi.fn(), line: vi.fn() },
  );
  expect(record).not.toHaveBeenCalled();
  expect(summary.skipped['missing-context']).toBe(1);
});

it('records one session across distinct turns', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const token = () => ({
    type: 'event_msg',
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: 10,
          cached_input_tokens: 2,
          output_tokens: 1,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const context = (turn: string) => ({
    type: 'turn_context',
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: turn, model: 'model-a' },
  });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    context('turn-a'),
    token(),
    context('turn-b'),
    token(),
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).toHaveBeenCalledTimes(1);
  expect(summary.skipped['no-usage']).toBeUndefined();
});

it('keeps a turn when reasoning output is the only observed usage', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 0,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 2,
          },
        },
      },
    },
  ];
  await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).toHaveBeenCalledTimes(1);
});

it('records session usage after a new task starts', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const token = (input: number) => ({
    type: 'event_msg',
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    token(10),
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-b' } },
    token(20),
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).toHaveBeenCalledTimes(1);
  expect(summary.skipped['missing-context']).toBeUndefined();
});

it('records one unknown-model session after a model change', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const correct = vi.fn();
  const token = (input: number) => ({
    type: 'event_msg',
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const context = (model: string) => ({
    type: 'turn_context',
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-a', model },
  });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    context('model-a'),
    token(10),
    context('model-b'),
    token(20),
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record, correct },
  );
  expect(record).toHaveBeenCalledTimes(1);
  expect(
    (record.mock.calls[0]?.[0] as RecordInput).facts.dimensions.model,
  ).toBeUndefined();
  expect(correct).not.toHaveBeenCalled();
  expect(summary.skipped['model-changed']).toBeUndefined();
});

it('records without a model when the model identifier is non-ASCII', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-e\u0301' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).toHaveBeenCalledOnce();
  expect(
    (record.mock.calls[0]?.[0] as RecordInput).facts.dimensions.model,
  ).toBeUndefined();
  expect(summary.skipped['unsafe-identifier']).toBe(1);
});

it('records without a model when the model field contains free text', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'do private work' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).toHaveBeenCalledOnce();
  expect(
    (record.mock.calls[0]?.[0] as RecordInput).facts.dimensions.model,
  ).toBeUndefined();
  expect(summary.skipped['unsafe-identifier']).toBe(1);
});

it('rejects a command masquerading as a commit object id', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: {
        model_provider: 'vendor-a',
        id: 'session-a',
        git: { commit_hash: 'pwd' },
      },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  const result = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).not.toHaveBeenCalled();
  expect(result.skipped['unsafe-identifier']).toBe(1);
});

it('rejects a long invalid path promptly and continues reading later records', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: {
        model_provider: 'vendor-a',
        id: 'session-a',
        cwd: `/work/${'a'.repeat(70)} bad`,
      },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-b' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  const summary = await readLines(
    rows.slice(0, 3).map((row) => JSON.stringify(row)),
    { record },
  );
  await readLines(
    rows.slice(3).map((row) => JSON.stringify(row)),
    { record },
  );
  expect(summary.skipped['unsafe-identifier']).toBe(1);
  expect(record).toHaveBeenCalledTimes(1);
}, 1000);

it('records positive cache-write usage on the shared cache-creation meter', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 0,
            cache_write_input_tokens: 4,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: 10,
            cached_input_tokens: 0,
            cache_write_input_tokens: 4,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  const input = record.mock.calls[0]?.[0] as RecordInput;
  expect(
    input.facts.measurements
      .find((q) => q.meter === 'model-usage:cache-creation-input-tokens')
      ?.value.toString(),
  ).toBe('4');
});

it('records cache-write-only usage as a billed turn', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: 0,
            cached_input_tokens: 0,
            cache_write_input_tokens: 4,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
          last_token_usage: {
            input_tokens: 0,
            cached_input_tokens: 0,
            cache_write_input_tokens: 4,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  const result = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(result.recorded).toBe(1);
  expect(
    (record.mock.calls[0]?.[0] as RecordInput).facts.measurements
      .find((q) => q.meter === 'model-usage:cache-creation-input-tokens')
      ?.value.toString(),
  ).toBe('4');
});

it.each([
  ['2', '1.00000000000000001'],
  ['2.0000000000000001', '1'],
])(
  'rejects fractional wire ordinal or counter before numeric rounding',
  async (ordinal, count) => {
    const record = vi.fn();
    const lines = [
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
      `{"type":"event_msg","ordinal":${ordinal},"timestamp":"2024-01-01T00:00:00Z","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":${count},"cached_input_tokens":0,"output_tokens":0,"reasoning_output_tokens":0}}}}`,
    ];
    const result = await readNativeLines(lines, {
      record,
      correct: vi.fn(),
      line: vi.fn(),
    });
    expect(record).not.toHaveBeenCalled();
    expect(result.skipped['malformed-record']).toBe(1);
  },
);

it.each([null, { turn_id: 'turn-a' }])(
  'holds a turn after a malformed context transition',
  async (bad) => {
    const record = vi.fn().mockResolvedValue({ status: 'created' });
    const context = (model: string) => ({
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model },
    });
    const token = (input: number) => ({
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: input,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    });
    const rows = [
      {
        type: 'session_meta',
        payload: { model_provider: 'vendor-a', id: 'session-a' },
      },
      context('model-a'),
      token(10),
      { type: 'turn_context', timestamp: '2024-01-01T00:00:00Z', payload: bad },
      context(bad === null ? 'model-a' : 'model-b'),
      token(20),
    ];
    const result = await readLines(
      rows.map((row) => JSON.stringify(row)),
      { record },
    );
    expect(record).toHaveBeenCalledTimes(1);
    expect(result.skipped['malformed-context']).toBe(1);
    expect(result.skipped['model-changed']).toBeUndefined();
  },
);

it.each(['session', 'turn', 'provider', 'project', 'branch', 'commit'])(
  'rejects unsafe %s metadata',
  async (field) => {
    const record = vi.fn().mockResolvedValue({ status: 'created' });
    const session = {
      id: field === 'session' ? 'private text' : 'session-a',
      model_provider: field === 'provider' ? 'private text' : 'vendor-a',
      ...(field === 'project' ? { cwd: '/work/private text' } : {}),
      ...(field === 'branch' ? { git: { branch: 'private text' } } : {}),
      ...(field === 'commit' ? { git: { commit_hash: 'private text' } } : {}),
    };
    const rows = [
      { type: 'session_meta', payload: session },
      {
        type: 'turn_context',
        timestamp: '2024-01-01T00:00:00Z',
        payload: {
          turn_id: field === 'turn' ? 'private text' : 'turn-a',
          model: 'model-a',
        },
      },
      {
        type: 'event_msg',
        timestamp: '2024-01-01T00:00:00Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1,
              cached_input_tokens: 0,
              output_tokens: 0,
              reasoning_output_tokens: 0,
            },
          },
        },
      },
    ];
    const summary = await readLines(
      rows.map((row) => JSON.stringify(row)),
      { record },
    );
    if (field === 'turn') {
      expect(record).toHaveBeenCalledOnce();
      expect(
        (record.mock.calls[0]?.[0] as RecordInput).facts.dimensions.model,
      ).toBeUndefined();
    } else expect(record).not.toHaveBeenCalled();
    expect(summary.skipped['unsafe-identifier']).toBe(1);
  },
);

it('counts an observation without a session id as missing-session', async () => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    { type: 'session_meta', payload: { model_provider: 'vendor-a' } },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).not.toHaveBeenCalled();
  expect(summary.skipped['missing-session']).toBe(1);
});

it('rechecks the effective line after a concurrent correction', async () => {
  const old = {
    id: 'codex:session-a',
    aliases: [],
    hints: [],
    revision: 0,
    facts: supportedEvidence(1),
  };
  const record = vi.fn().mockResolvedValue({ status: 'existing', line: old });
  const correct = vi
    .fn()
    .mockRejectedValueOnce(
      new AccountingError('RevisionConflict', { revision: 1 }),
    )
    .mockResolvedValue({});
  const line = vi.fn().mockResolvedValue({ ...old, revision: 1 });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
          },
        },
      },
    },
  ];
  await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record, correct, line },
  );
  expect(correct).toHaveBeenCalledTimes(2);
  expect(line).toHaveBeenCalledTimes(2);
});

it.each(['', '  '])(
  'records observations without a usable model dimension',
  async (model) => {
    const record = vi.fn().mockResolvedValue({ status: 'created' });
    const rows = [
      {
        type: 'session_meta',
        payload: { model_provider: 'vendor-a', id: 'session-a' },
      },
      {
        type: 'turn_context',
        timestamp: '2024-01-01T00:00:00Z',
        payload: { turn_id: 'turn-a', model },
      },
      {
        type: 'event_msg',
        timestamp: '2024-01-01T00:00:00Z',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1,
              cached_input_tokens: 0,
              output_tokens: 0,
              reasoning_output_tokens: 0,
            },
          },
        },
      },
    ];
    const summary = await readLines(
      rows.map((row) => JSON.stringify(row)),
      { record },
    );
    expect(record).toHaveBeenCalledOnce();
    expect(
      (record.mock.calls[0]?.[0] as RecordInput).facts.dimensions.model,
    ).toBeUndefined();
    expect(summary.skipped['malformed-context']).toBe(1);
  },
);

it.each([
  {
    input_tokens: 1,
    cached_input_tokens: 2,
    output_tokens: 3,
    reasoning_output_tokens: 1,
  },
])('skips cached input that exceeds total input', async (total) => {
  const record = vi.fn().mockResolvedValue({ status: 'created' });
  const rows = [
    {
      type: 'session_meta',
      payload: { model_provider: 'vendor-a', id: 'session-a' },
    },
    {
      type: 'turn_context',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    },
    {
      type: 'event_msg',
      timestamp: '2024-01-01T00:00:00Z',
      payload: { type: 'token_count', info: { total_token_usage: total } },
    },
  ];
  const summary = await readLines(
    rows.map((row) => JSON.stringify(row)),
    { record },
  );
  expect(record).not.toHaveBeenCalled();
  expect(summary.skipped['invalid-usage']).toBe(1);
});
