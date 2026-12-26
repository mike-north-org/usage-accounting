/**
 * Prototype, to inform a future parser project: a local SQLite store with
 * three layers. `facts` is the durable, append-only table of parsed events
 * (raw, content-free). `content` is a separate table that may age out.
 * `derived_lines` is rebuilt at any time by replaying facts into accounting.
 */
import { DatabaseSync } from 'node:sqlite';
import {
  MeterRegistry,
  createBooks,
  instant,
  ledgerId,
} from '@usage-accounting/core';
import type { ActivityId } from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import { checkEvent } from '@usage-accounting/agent-events';
import type { AgentEvent } from '@usage-accounting/agent-events';
import {
  eventSourceId,
  recordEvents,
  registerMeters,
  type ReadSummary,
} from '@usage-accounting/source-agent-events';

const schema = `
CREATE TABLE IF NOT EXISTS facts (
  id TEXT PRIMARY KEY,
  schema TEXT NOT NULL,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  session_id TEXT NOT NULL,
  event TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS facts_by_time ON facts (occurred_at, id);
CREATE TABLE IF NOT EXISTS content (
  fact_id TEXT PRIMARY KEY REFERENCES facts (id),
  captured_at TEXT NOT NULL,
  body TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS derived_lines (
  activity_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  dimensions TEXT NOT NULL,
  measurements TEXT NOT NULL
) STRICT;
`;

/** Open (or create) a store at a caller-supplied path; `:memory:` works for tests. */
export function openStore(path: string): DatabaseSync {
  const db = new DatabaseSync(path);
  db.exec(schema);
  return db;
}

/** Append events; a fact already present by id is left untouched. */
export async function ingest(
  db: DatabaseSync,
  events: Iterable<unknown> | AsyncIterable<unknown>,
): Promise<{ inserted: number; duplicate: number; invalid: number }> {
  const insert = db.prepare(
    'INSERT OR IGNORE INTO facts (id, schema, source, kind, occurred_at, session_id, event) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const counts = { inserted: 0, duplicate: 0, invalid: 0 };
  for await (const value of events) {
    const checked = checkEvent(value);
    if (!checked.ok) {
      counts.invalid++;
      continue;
    }
    const e = checked.event;
    const { changes } = insert.run(
      e.id,
      e.schema,
      e.source,
      e.kind,
      e.occurredAt,
      e.session.id,
      JSON.stringify(e),
    );
    if (Number(changes) === 1) counts.inserted++;
    else counts.duplicate++;
  }
  return counts;
}

/** Facts in event-time order, then id: never arrival order. */
export function* replay(
  db: DatabaseSync,
  sources?: readonly string[],
): Generator<AgentEvent> {
  const rows = (
    sources
      ? db
          .prepare(
            `SELECT event FROM facts WHERE source IN (${sources.map(() => '?').join(',') || 'NULL'}) ORDER BY occurred_at, id`,
          )
          .iterate(...sources)
      : db.prepare('SELECT event FROM facts ORDER BY occurred_at, id').iterate()
  ) as Iterable<{ event: string }>;
  for (const row of rows) yield JSON.parse(row.event) as AgentEvent;
}

/** Delete content captured before an instant. Facts and derived lines are unaffected. */
export function pruneContent(db: DatabaseSync, before: string): number {
  return Number(
    db.prepare('DELETE FROM content WHERE captured_at < ?').run(before).changes,
  );
}

/** Rebuild the derived lines of the given sources from their facts alone; other sources' lines are kept. */
export async function rebuildDerived(
  db: DatabaseSync,
  sources: readonly string[],
): Promise<ReadSummary> {
  const meters = new MeterRegistry();
  registerMeters(meters);
  const ledger = new MemoryLedger(ledgerId('derived'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('1970-01-01T00:00:00Z') },
  });
  const handle = books.source({
    sources: sources.map(eventSourceId),
    namespaces: [...sources],
  });
  const summary = await recordEvents(replay(db, sources), handle);
  const ids = new Set<ActivityId>();
  for await (const { record } of ledger.read(0, await ledger.head()))
    ids.add(record.lineId);
  const lines = [];
  for (const id of [...ids].sort()) {
    const line = await handle.line(id);
    if (line) lines.push(line);
  }
  // The write block is synchronous, so no other caller can join the transaction.
  db.exec('BEGIN');
  try {
    const remove = db.prepare('DELETE FROM derived_lines WHERE source = ?');
    for (const source of sources) remove.run(source);
    const insert = db.prepare(
      'INSERT INTO derived_lines (activity_id, source, occurred_at, dimensions, measurements) VALUES (?, ?, ?, ?, ?)',
    );
    for (const line of lines) {
      insert.run(
        line.id,
        line.id.slice(0, line.id.indexOf(':')),
        line.facts.occurredAt,
        JSON.stringify(line.facts.dimensions),
        JSON.stringify(
          Object.fromEntries(
            line.facts.measurements.map((q) => [q.meter, q.value.toString()]),
          ),
        ),
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return summary;
}
