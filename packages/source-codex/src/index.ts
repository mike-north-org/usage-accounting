/** Read Codex rollout evidence without retaining transcript content. */
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import {
  AccountingError,
  Decimal,
  activityId,
  instant,
  sourceId,
} from '@usage-accounting/core';
import type {
  ActivityFacts,
  MeterRegistry,
  SourceContext,
} from '@usage-accounting/core';
import {
  dimensions,
  meters,
  names,
} from '@usage-accounting/vocabulary-model-usage';

/** Counts interpreted observations and all lines excluded with their reasons. */
export interface ReadSummary {
  recorded: number;
  superseded: number;
  conflictingHints: number;
  conflictingActivities: string[];
  skipped: Record<string, number>;
}
/** A composer can wrap every operation to price facts before recording. */
export type RecordSink = Pick<SourceContext, 'record' | 'correct' | 'line'>;
/** Install the vocabulary shared with pricing and reporting. */
export function registerMeters(registry: MeterRegistry): void {
  for (const meter of meters) registry.register(meter);
}

/** Accept only plain JSON objects at structural boundaries. */
function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
/** Native identifiers are bounded single tokens, never transcript text. */
function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  );
}
/** Project hints are absolute paths with unambiguous identifier segments. */
function projectPath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 1024 &&
    /^\/(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/?)+$/.test(value) &&
    !value.split('/').some((part) => part === '.' || part === '..')
  );
}
/** Branch hints use bounded ref syntax and exclude reserved Git sequences. */
function branchName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 255 &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
    !value.includes('..') &&
    !value.includes('//') &&
    !value.endsWith('/') &&
    !value.endsWith('.') &&
    !value
      .split('/')
      .some((part) => part.startsWith('.') || part.endsWith('.lock'))
  );
}
/** Cumulative counter fields needed for the four supported token meters. */
const fields = [
  'input_tokens',
  'cached_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
] as const;
/** A cumulative snapshot is usable only when every supported count is exact. */
function counts(value: unknown): number[] | undefined {
  const row = obj(value);
  if (
    !row ||
    fields.some(
      (key) =>
        typeof row[key] !== 'number' ||
        !Number.isSafeInteger(row[key]) ||
        row[key] < 0,
    )
  )
    return undefined;
  return fields.map((key) => row[key] as number);
}

/** Order equally ranked observations by token values, then stable metadata. */
function compareFacts(left: ActivityFacts, right: ActivityFacts): number {
  for (const meter of [
    names.input,
    names.cacheRead,
    names.output,
    names.reasoning,
  ]) {
    const a = BigInt(
      left.measurements
        .find((entry) => entry.meter === meter)
        ?.value.toString() ?? '-1',
    );
    const b = BigInt(
      right.measurements
        .find((entry) => entry.meter === meter)
        ?.value.toString() ?? '-1',
    );
    if (a !== b) return a > b ? 1 : -1;
  }
  const metadata = (facts: ActivityFacts) =>
    JSON.stringify({
      dimensions: Object.entries(facts.dimensions).sort(),
      occurredAt: facts.occurredAt,
    });
  const a = metadata(left);
  const b = metadata(right);
  return a === b ? 0 : a > b ? 1 : -1;
}

/** Interpret an ordered rollout from its session header; failures in the sink propagate. */
export async function readLines(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
): Promise<ReadSummary> {
  const candidate: unknown = source;
  if (
    !candidate ||
    typeof candidate !== 'object' ||
    !('record' in candidate) ||
    typeof candidate.record !== 'function' ||
    !('correct' in candidate) ||
    typeof candidate.correct !== 'function' ||
    !('line' in candidate) ||
    typeof candidate.line !== 'function'
  )
    throw new TypeError('A correction-capable source is required');
  const result: ReadSummary = {
    recorded: 0,
    superseded: 0,
    conflictingHints: 0,
    conflictingActivities: [],
    skipped: {},
  };
  const skip = (reason: string) => {
    result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
  };
  let session: Record<string, unknown> | undefined;
  let turn: Record<string, unknown> | undefined;
  let turnTime: unknown;
  let modelChanged = false;
  // The baseline is fixed at the preceding turn's last trusted cumulative
  // snapshot; later snapshots of this turn replace, rather than add to, it.
  let last = [0, 0, 0, 0];
  let baseline = last;
  let lastKnown = true;
  let baselineKnown = true;
  let expectedOrdinal: number | undefined;
  for await (const line of lines) {
    let row: Record<string, unknown> | undefined;
    try {
      row = obj(JSON.parse(line) as unknown);
    } catch {
      lastKnown = false;
      skip('malformed-json');
      continue;
    }
    if (!row) {
      lastKnown = false;
      skip('malformed-record');
      continue;
    }
    const payload = obj(row.payload);
    // A missing native ordinal can hide either a turn boundary or usage.
    // Once continuity is lost no later turn can safely inherit the baseline.
    if (row.type === 'session_meta') {
      expectedOrdinal = row.ordinal === 0 ? 1 : undefined;
    } else if (expectedOrdinal !== undefined) {
      if (row.ordinal !== expectedOrdinal) {
        lastKnown = false;
        baselineKnown = false;
      }
      if (typeof row.ordinal === 'number' && Number.isSafeInteger(row.ordinal))
        expectedOrdinal = row.ordinal + 1;
    }
    if (row.type === 'session_meta') {
      session = payload;
      turn = undefined;
      turnTime = undefined;
      modelChanged = false;
      last = [0, 0, 0, 0];
      baseline = last;
      lastKnown = row.ordinal === 0;
      baselineKnown = lastKnown;
      skip('context-record');
      continue;
    }
    if (row.type === 'turn_context') {
      if (payload?.turn_id !== turn?.turn_id) {
        baseline = last;
        baselineKnown = lastKnown;
        turnTime = row.timestamp;
        modelChanged = false;
      } else if (
        typeof payload?.model === 'string' &&
        typeof turn?.model === 'string' &&
        payload.model.normalize('NFC') !== turn.model.normalize('NFC')
      ) {
        // The cumulative total has no per-model breakdown within this turn.
        modelChanged = true;
      }
      turn = payload;
      skip('context-record');
      continue;
    }
    if (row.type === 'event_msg' && payload?.type === 'task_started') {
      if (payload.turn_id !== turn?.turn_id) {
        turn = undefined;
        turnTime = undefined;
      }
      skip('context-record');
      continue;
    }
    if (
      row.type === 'event_msg' &&
      (payload?.type === 'task_complete' || payload?.type === 'turn_aborted')
    ) {
      if (payload.turn_id !== turn?.turn_id) lastKnown = false;
      turn = undefined;
      turnTime = undefined;
      skip('context-record');
      continue;
    }
    if (row.type !== 'event_msg' || payload?.type !== 'token_count') {
      skip('unsupported-type');
      continue;
    }
    if (modelChanged) {
      lastKnown = false;
      skip('model-changed');
      continue;
    }
    const total = counts(obj(payload.info)?.total_token_usage);
    // Cached input is a subset of input; a larger delta is inconsistent.
    if (
      !total ||
      total.some((n, i) => n < (last[i] ?? 0)) ||
      (total[1] ?? 0) - (baseline[1] ?? 0) >
        (total[0] ?? 0) - (baseline[0] ?? 0)
    ) {
      lastKnown = false;
      skip('invalid-usage');
      continue;
    }
    if (!baselineKnown) {
      lastKnown = false;
      skip('unknown-baseline');
      continue;
    }
    if (typeof session?.id !== 'string' || session.id.length === 0) {
      lastKnown = false;
      skip('missing-session');
      continue;
    }
    if (
      session.id.trim().length === 0 ||
      typeof session.model_provider !== 'string' ||
      session.model_provider.trim().length === 0 ||
      typeof turn?.turn_id !== 'string' ||
      turn.turn_id.trim().length === 0 ||
      typeof turn.model !== 'string' ||
      turn.model.trim().length === 0 ||
      typeof row.timestamp !== 'string' ||
      typeof turnTime !== 'string' ||
      typeof row.ordinal !== 'number' ||
      !Number.isSafeInteger(row.ordinal) ||
      row.ordinal < 0
    ) {
      lastKnown = false;
      skip('missing-context');
      continue;
    }
    const git = obj(session.git);
    if (
      !identifier(session.id) ||
      !identifier(session.model_provider) ||
      !identifier(turn.turn_id) ||
      !identifier(turn.model) ||
      (session.cwd !== undefined && !projectPath(session.cwd)) ||
      (git?.branch !== undefined && !branchName(git.branch)) ||
      (git?.commit_hash !== undefined && !identifier(git.commit_hash))
    ) {
      lastKnown = false;
      skip('unsafe-identifier');
      continue;
    }
    let id: ReturnType<typeof activityId>;
    let at: ReturnType<typeof instant>;
    try {
      id = activityId(
        `codex:${encodeURIComponent(session.id)}/${encodeURIComponent(turn.turn_id)}`,
      );
      instant(row.timestamp);
      at = instant(turnTime);
    } catch {
      lastKnown = false;
      skip('malformed-record');
      continue;
    }
    if (total.every((value, index) => value === baseline[index])) {
      last = total;
      lastKnown = true;
      skip('no-usage');
      continue;
    }
    const hints = (
      [
        ['session', session.id],
        ['project', session.cwd],
        ['branch', git?.branch],
        ['commit', git?.commit_hash],
      ] as const
    ).flatMap(([key, value]) =>
      typeof value === 'string' ? [{ kind: `codex:${key}`, value, at }] : [],
    );
    const ref = `${encodeURIComponent(session.id)}/${encodeURIComponent(turn.turn_id)}`;
    const facts = {
      occurredAt: at,
      evidence: [{ source: sourceId('codex:session-log'), ref }],
      measurements: [
        names.input,
        names.cacheRead,
        names.output,
        names.reasoning,
      ].map((meter, i) => ({
        meter,
        value: Decimal.parse(String((total[i] ?? 0) - (baseline[i] ?? 0))),
      })),
      dimensions: {
        [dimensions.vendor]: session.model_provider.normalize('NFC'),
        [dimensions.model]: turn.model.normalize('NFC'),
      },
      cost: { kind: 'unknown' as const, reason: 'not priced by source' },
      funding: { kind: 'unknown' as const, reason: 'not observed' },
      evidenceRank: row.ordinal,
    };
    const fingerprint = createHash('sha256')
      .update(
        JSON.stringify(hints.map(({ kind, value, at }) => [kind, value, at])),
      )
      .digest('hex');
    const alias = activityId(`codex:posting/${ref}/${fingerprint}`);
    const recorded = await source.record({
      id,
      aliases: [alias],
      hints,
      facts,
    });
    if (recorded.status === 'ambiguous')
      throw new Error('Ambiguous activity identity');
    if (
      recorded.status === 'existing' &&
      !recorded.line.aliases.includes(alias)
    ) {
      result.conflictingHints++;
      if (!result.conflictingActivities.includes(recorded.line.id))
        result.conflictingActivities.push(recorded.line.id);
    }
    // Equal ordinals can occur in conflicting copies; choose one consistently.
    const order = (value: typeof facts) =>
      JSON.stringify({
        values: value.measurements.map((measurement) =>
          measurement.value.toString(),
        ),
        dimensions: Object.entries(value.dimensions).sort(),
        occurredAt: value.occurredAt,
      });
    if (recorded.status === 'created') result.recorded++;
    else {
      let current = recorded.line;
      for (;;) {
        if (
          facts.evidenceRank < current.facts.evidenceRank ||
          (facts.evidenceRank === current.facts.evidenceRank &&
            compareFacts(facts, current.facts) <= 0)
        ) {
          result.superseded++;
          break;
        }
        const revision = current.revision + 1;
        try {
          await source.correct({
            lineId: id,
            revision,
            correctionKey: `${ref}/${String(row.ordinal)}/${String(revision)}/${order(facts)}`,
            facts,
          });
          result.recorded++;
          break;
        } catch (error) {
          if (
            !(error instanceof AccountingError) ||
            error.code !== 'RevisionConflict'
          )
            throw error;
          const refreshed = await source.line(id);
          if (!refreshed) throw error;
          current = refreshed;
        }
      }
    }
    last = total;
    lastKnown = true;
  }
  return result;
}

/** Read one caller-selected file and propagate file errors. */
export async function readFile(
  path: string,
  source: RecordSink,
): Promise<ReadSummary> {
  const lines = createInterface({
    input: createReadStream(path),
    crlfDelay: Infinity,
  });
  try {
    return await readLines(lines, source);
  } finally {
    lines.close();
  }
}

/** Discover rollout files beneath the caller's root without following symlinks. */
export async function readRoot(
  root: string,
  source: RecordSink,
): Promise<ReadSummary> {
  const summary: ReadSummary = {
    recorded: 0,
    superseded: 0,
    conflictingHints: 0,
    conflictingActivities: [],
    skipped: {},
  };
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const part = entry.isDirectory()
      ? await readRoot(path, source)
      : entry.isFile() && entry.name.endsWith('.jsonl')
        ? await readFile(path, source)
        : undefined;
    if (!part) continue;
    summary.recorded += part.recorded;
    summary.superseded += part.superseded;
    summary.conflictingHints += part.conflictingHints;
    for (const id of part.conflictingActivities)
      if (!summary.conflictingActivities.includes(id))
        summary.conflictingActivities.push(id);
    for (const [reason, count] of Object.entries(part.skipped))
      summary.skipped[reason] = (summary.skipped[reason] ?? 0) + count;
  }
  return summary;
}
