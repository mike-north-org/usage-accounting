/** Recording parsed agent events with the public in-memory adapters. */
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  MeterRegistry,
  activityId,
  createBooks,
  instant,
  ledgerId,
  sourceId,
} from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import type { AgentEvent } from '@usage-accounting/agent-events';
import { parseClaudeCodeLine } from '@usage-accounting/agent-events/claude-code';
import { eventsFromLines } from '@usage-accounting/agent-events/disk';
import { createCodexLineParser } from '@usage-accounting/agent-events/codex';
import * as claudeReader from '@usage-accounting/source-claude-code';
import { eventSourceId, recordEvents, registerMeters } from '../src/index.js';

function fixture() {
  const meters = new MeterRegistry();
  registerMeters(meters);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2026-01-01T00:00:00Z') },
  });
  return {
    books,
    source: books.source({
      sources: [
        eventSourceId('claude-code'),
        sourceId('claude-code:session-log'),
      ],
      namespaces: ['claude-code'],
    }),
  };
}

/** A synthetic transcript line; `complete` controls whether it carries a stop reason. */
function line(
  uuid: string,
  messageId: string,
  output: number,
  complete: boolean,
  session = 'session-1',
): string {
  return JSON.stringify({
    type: 'assistant',
    uuid,
    sessionId: session,
    cwd: '/work/example',
    gitBranch: 'main',
    timestamp: '2026-01-01T00:00:00Z',
    message: {
      id: messageId,
      model: 'model-a',
      stop_reason: complete ? 'end_turn' : null,
      usage: {
        input_tokens: 10,
        output_tokens: output,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 4,
      },
    },
  });
}

const duration = JSON.stringify({
  type: 'system',
  subtype: 'turn_duration',
  uuid: 'turn-1',
  sessionId: 'session-1',
  timestamp: '2026-01-01T00:05:00Z',
  durationMs: 61_250,
});

async function events(lines: string[]): Promise<AgentEvent[]> {
  const out: AgentEvent[] = [];
  for await (const e of eventsFromLines(lines, parseClaudeCodeLine))
    out.push(e);
  return out;
}

async function totals(books: ReturnType<typeof fixture>['books']) {
  const report = await books.report(await books.cut(), {
    asOf: instant('2026-01-02T00:00:00Z'),
  });
  return {
    lines: report.suspense.lines,
    quantities: Object.fromEntries(
      report.suspense.quantities.map((q) => [q.meter, q.value.toString()]),
    ),
  };
}

describe('recordEvents', () => {
  it('records model usage and turn time with hand-calculated totals', async () => {
    const { books, source } = fixture();
    const summary = await recordEvents(
      await events([
        line('r1', 'm1', 3, true),
        line('r2', 'm2', 5, true),
        duration,
      ]),
      source,
    );
    expect(summary).toEqual({
      recorded: 3,
      superseded: 0,
      conflictingHints: 0,
      conflictingActivities: [],
      skipped: {},
    });
    expect(await totals(books)).toEqual({
      lines: 3,
      quantities: {
        'model-usage:input-tokens': '20',
        'model-usage:output-tokens': '8',
        'model-usage:cache-read-input-tokens': '4',
        'model-usage:cache-creation-input-tokens': '8',
        'agent-time:wall-seconds': '61.25',
      },
    });
    const turn = await source.line(
      activityId('claude-code:turn/session-1/turn-1'),
    );
    expect(turn?.facts.dimensions).toEqual({ agent: 'claude-code' });
    const message = await source.line(activityId('claude-code:m1'));
    expect(message?.facts.dimensions).toEqual({
      vendor: 'anthropic',
      model: 'model-a',
    });
    expect(message?.hints.map((h) => [h.kind, h.value])).toEqual([
      ['claude-code:session', 'session-1'],
      ['claude-code:project', '/work/example'],
      ['claude-code:branch', 'main'],
    ]);
  });

  it('counts a replay once', async () => {
    const { books, source } = fixture();
    const input = await events([line('r1', 'm1', 3, true), duration]);
    await recordEvents(input, source);
    const again = await recordEvents(input, source);
    expect(again.recorded).toBe(0);
    expect(again.superseded).toBe(2);
    expect((await totals(books)).lines).toBe(2);
  });

  it('converges to the complete observation in any order', async () => {
    const copies = await events([
      line('r1', 'm1', 1, false),
      line('r2', 'm1', 7, true),
      line('r3', 'm1', 4, false),
      line('r4', 'm2', 2, true),
    ]);
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(copies, {
          minLength: copies.length,
          maxLength: copies.length,
        }),
        async (order) => {
          const { books, source } = fixture();
          await recordEvents(order, source);
          expect(await totals(books)).toEqual({
            lines: 2,
            quantities: {
              'model-usage:input-tokens': '20',
              'model-usage:output-tokens': '9',
              'model-usage:cache-read-input-tokens': '4',
              'model-usage:cache-creation-input-tokens': '8',
            },
          });
        },
      ),
      { numRuns: 30 },
    );
  });

  it('matches the per-format reader on the same transcript', async () => {
    const lines = [
      line('r1', 'm1', 1, false),
      line('r2', 'm1', 7, true),
      line('r3', 'm2', 2, true),
    ];
    const viaEvents = fixture();
    await recordEvents(await events(lines), viaEvents.source);
    const viaReader = fixture();
    await claudeReader.readLines(lines, viaReader.source);
    expect(await totals(viaEvents.books)).toEqual(
      await totals(viaReader.books),
    );
  });

  it('skips rather than double counts a line the per-format reader owns', async () => {
    const { books, source } = fixture();
    await claudeReader.readLines([line('r1', 'm1', 3, true)], source);
    const summary = await recordEvents(
      await events([line('r1', 'm1', 3, true)]),
      source,
    );
    expect(summary.skipped).toEqual({ 'unsupported-evidence': 1 });
    expect((await totals(books)).lines).toBe(1);
  });

  it('counts copies whose sessions disagree', async () => {
    const { source } = fixture();
    const summary = await recordEvents(
      await events([
        line('r1', 'm1', 3, true, 'session-1'),
        line('r2', 'm1', 3, true, 'session-2'),
      ]),
      source,
    );
    expect(summary.conflictingHints).toBe(1);
    expect(summary.conflictingActivities).toEqual(['claude-code:m1']);
  });

  it('skips invalid, foreign and unsafe events with reasons', async () => {
    const { books, source } = fixture();
    const [valid] = await events([line('r1', 'm1', 3, true)]);
    const summary = await recordEvents(
      [
        { nope: true },
        { ...valid, occurredAt: 'yesterday' },
        { ...valid, schema: 'agent-events/9' },
        { ...valid, kind: 'other' },
        { ...valid, session: { id: 'session 1' } },
        { ...valid, session: { id: 's', cwd: '../escape' } },
      ],
      source,
    );
    expect(summary.skipped).toEqual({
      'invalid-event': 3,
      'unsupported-schema': 2,
      'unsupported-kind': 1,
    });
    expect((await totals(books)).lines).toBe(0);
  });

  it('rejects a sink that cannot correct before recording', async () => {
    await expect(
      recordEvents([], {
        record: () => Promise.reject(new Error('x')),
      } as never),
    ).rejects.toThrow('correction-capable');
  });

  it('records Codex responses and turn time under the codex namespace', async () => {
    const meters = new MeterRegistry();
    registerMeters(meters);
    const ledger = new MemoryLedger(ledgerId('ledger-c'));
    const books = createBooks({
      ledgers: [ledger],
      index: new MemoryIdentityIndex(),
      directory: new MemoryCostObjectDirectory(),
      routes: { entries: [], default: ledger.id },
      meters,
      clock: { now: () => instant('2026-01-01T00:00:00Z') },
    });
    const source = books.source({
      sources: [eventSourceId('codex')],
      namespaces: ['codex'],
    });
    const rows = [
      JSON.stringify({
        timestamp: '2026-01-01T00:00:00Z',
        type: 'session_meta',
        payload: { id: 'session-c', model_provider: 'openai' },
      }),
      JSON.stringify({
        timestamp: '2026-01-01T00:00:01Z',
        type: 'token_usage_record',
        payload: {
          thread_id: 'session-c',
          response_id: 'resp_1',
          model: 'model-c',
          usage: {
            input_tokens: 50,
            cached_input_tokens: 20,
            output_tokens: 9,
            reasoning_output_tokens: 4,
          },
        },
      }),
      JSON.stringify({
        timestamp: '2026-01-01T00:00:09Z',
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          turn_id: 'turn-1',
          duration_ms: 8001,
        },
      }),
    ];
    const input: AgentEvent[] = [];
    for await (const e of eventsFromLines(rows, createCodexLineParser()))
      input.push(e);
    expect((await recordEvents(input, source)).recorded).toBe(2);
    expect(await totals(books)).toEqual({
      lines: 2,
      quantities: {
        'model-usage:input-tokens': '30',
        'model-usage:output-tokens': '9',
        'model-usage:cache-read-input-tokens': '20',
        'model-usage:reasoning-output-tokens': '4',
        'agent-time:wall-seconds': '8.001',
      },
    });
    const line = await source.line(activityId('codex:resp_1'));
    expect(line?.facts.dimensions).toEqual({
      vendor: 'openai',
      model: 'model-c',
    });
  });
});
