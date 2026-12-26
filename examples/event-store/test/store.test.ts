/** The event store prototype keeps facts idempotent and rebuilds derived lines from them alone. */
import { expect, it } from 'vitest';
import { parseClaudeCodeLine } from '@usage-accounting/agent-events/claude-code';
import { eventsFromLines } from '@usage-accounting/agent-events/disk';
import {
  ingest,
  openStore,
  pruneContent,
  rebuildDerived,
  replay,
} from '../store.ts';

function line(uuid: string, messageId: string, output: number, at: string) {
  return JSON.stringify({
    type: 'assistant',
    uuid,
    sessionId: 'session-1',
    timestamp: at,
    message: {
      id: messageId,
      model: 'model-a',
      stop_reason: output > 1 ? 'end_turn' : null,
      usage: {
        input_tokens: 10,
        output_tokens: output,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
}

const transcript = [
  line('r2', 'm1', 5, '2026-01-01T00:00:02Z'),
  line('r1', 'm1', 1, '2026-01-01T00:00:01Z'),
  line('r3', 'm2', 3, '2026-01-01T00:00:03Z'),
  JSON.stringify({
    type: 'system',
    subtype: 'turn_duration',
    uuid: 't1',
    sessionId: 'session-1',
    timestamp: '2026-01-01T00:00:04Z',
    durationMs: 4000,
  }),
];

function derived(db: ReturnType<typeof openStore>) {
  return db
    .prepare('SELECT * FROM derived_lines ORDER BY activity_id')
    .all()
    .map((row) => ({ ...row }));
}

it('appends facts once and replays them in event-time order', async () => {
  const db = openStore(':memory:');
  expect(
    await ingest(db, eventsFromLines(transcript, parseClaudeCodeLine)),
  ).toEqual({ inserted: 4, duplicate: 0, invalid: 0 });
  expect(
    await ingest(db, eventsFromLines(transcript, parseClaudeCodeLine)),
  ).toEqual({ inserted: 0, duplicate: 4, invalid: 0 });
  expect([...replay(db)].map((e) => e.id.split('/')[0])).toEqual([
    'claude-code:r1',
    'claude-code:r2',
    'claude-code:r3',
    'claude-code:t1',
  ]);
});

it('rebuilds the same derived lines from facts, before and after content ages out', async () => {
  const db = openStore(':memory:');
  await ingest(db, eventsFromLines(transcript, parseClaudeCodeLine));
  const [first] = replay(db);
  db.prepare(
    'INSERT INTO content (fact_id, captured_at, body) VALUES (?, ?, ?)',
  ).run(first?.id ?? null, '2026-01-01T00:00:01.000Z', 'synthetic body');
  await rebuildDerived(db, ['claude-code']);
  const lines = derived(db);
  expect(lines).toEqual([
    {
      source: 'claude-code',
      activity_id: 'claude-code:m1',
      occurred_at: '2026-01-01T00:00:02.000Z',
      dimensions: '{"vendor":"anthropic","model":"model-a"}',
      measurements:
        '{"model-usage:input-tokens":"10","model-usage:output-tokens":"5","model-usage:cache-read-input-tokens":"0"}',
    },
    {
      source: 'claude-code',
      activity_id: 'claude-code:m2',
      occurred_at: '2026-01-01T00:00:03.000Z',
      dimensions: '{"vendor":"anthropic","model":"model-a"}',
      measurements:
        '{"model-usage:input-tokens":"10","model-usage:output-tokens":"3","model-usage:cache-read-input-tokens":"0"}',
    },
    {
      source: 'claude-code',
      activity_id: 'claude-code:turn/session-1/t1',
      occurred_at: '2026-01-01T00:00:04.000Z',
      dimensions: '{"agent":"claude-code"}',
      measurements: '{"agent-time:wall-seconds":"4"}',
    },
  ]);
  expect(pruneContent(db, '2027-01-01T00:00:00.000Z')).toBe(1);
  db.exec('DELETE FROM derived_lines');
  await rebuildDerived(db, ['claude-code']);
  expect(derived(db)).toEqual(lines);
});

it('counts invalid events without storing them', async () => {
  const db = openStore(':memory:');
  expect(await ingest(db, [{ schema: 'agent-events/0' }])).toEqual({
    inserted: 0,
    duplicate: 0,
    invalid: 1,
  });
});

it('rebuilds only the requested sources from a mixed store', async () => {
  const db = openStore(':memory:');
  await ingest(db, eventsFromLines(transcript, parseClaudeCodeLine));
  await rebuildDerived(db, ['claude-code']);
  expect(derived(db)).toHaveLength(3);
  await expect(rebuildDerived(db, ['codex'])).resolves.toMatchObject({
    recorded: 0,
  });
  expect(derived(db)).toHaveLength(3);
});
