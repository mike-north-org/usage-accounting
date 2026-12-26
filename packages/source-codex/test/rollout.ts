/** Synthetic rollout rows; every identifier, path and count is made up. */
import {
  createBooks,
  instant,
  ledgerId,
  MeterRegistry,
  sourceId,
} from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import { registerMeters } from '../src/index.js';

export const commit = 'a'.repeat(40);

/** The header a rollout starts with. */
export function header(payload: Record<string, unknown> = {}): string {
  return JSON.stringify({
    timestamp: '2024-01-01T00:00:00.000Z',
    ordinal: 0,
    type: 'session_meta',
    payload: {
      session_id: 'session-a',
      id: 'thread-a',
      cwd: '/work/example',
      model_provider: 'vendor-a',
      git: { branch: 'feature/a', commit_hash: commit },
      ...payload,
    },
  });
}

/** One response: 40 ordinary, 50 cached and 10 written input; 30 output, 5 of it reasoning. */
export function usage(
  response: string,
  payload: Record<string, unknown> = {},
  counts: Record<string, unknown> = {},
  timestamp = '2024-01-01T00:00:05.000Z',
): string {
  return JSON.stringify({
    timestamp,
    ordinal: 1,
    type: 'token_usage_record',
    payload: {
      thread_id: 'thread-a',
      turn_id: 'turn-a',
      session_id: 'session-a',
      root_turn_id: 'turn-a',
      response_id: response,
      model: 'model-a',
      usage: {
        input_tokens: 100,
        cached_input_tokens: 50,
        cache_write_input_tokens: 10,
        output_tokens: 30,
        reasoning_output_tokens: 5,
        total_tokens: 130,
        ...counts,
      },
      // Running totals that differ from the response's own usage.
      turn_token_usage: { input_tokens: 7000 },
      thread_token_usage: { input_tokens: 9000 },
      ...payload,
    },
  });
}

/** The older running counter, which newer rollouts still write. */
export function counter(total: number): string {
  const counts = {
    input_tokens: total,
    cached_input_tokens: 0,
    output_tokens: 0,
    reasoning_output_tokens: 0,
    total_tokens: total,
  };
  return JSON.stringify({
    timestamp: '2024-01-01T00:00:06.000Z',
    ordinal: 2,
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: { total_token_usage: counts, last_token_usage: counts },
    },
  });
}

/** Isolated in-memory books with a handle scoped to this source. */
export function fixture() {
  const meters = new MeterRegistry();
  registerMeters(meters);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2024-01-02T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('codex:session-log')],
    namespaces: ['codex'],
  });
  const report = async (breakdown: string[] = []) =>
    books.report(await books.cut(), {
      asOf: instant('2024-01-02T00:00:00Z'),
      ...(breakdown.length ? { breakdown } : {}),
    });
  /** Totals by meter over everything read. */
  const totals = async () =>
    Object.fromEntries(
      (await report()).suspense.quantities.map((q) => [
        q.meter.slice('model-usage:'.length),
        q.value.toString(),
      ]),
    );
  return { books, source, report, totals };
}
