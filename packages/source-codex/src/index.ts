/** Read Codex rollout evidence without retaining transcript content. */
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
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

/** Assemble one caller-identified rollout from overlapping ordinal fragments. */
export function createStreamReader(streamKey: string, source: RecordSink) {
  if (!identifier(streamKey)) throw new TypeError('Invalid stream key');
  const records = new Map<number, string>();
  let processed = -1;
  let parserState = createParserState();
  let pending: Promise<unknown> = Promise.resolve();
  return {
    /** Supply another fragment; missing earlier ordinals remain buffered. */
    read(
      lines: Iterable<string> | AsyncIterable<string>,
    ): Promise<ReadSummary> {
      const operation = pending.then(async () => {
        const fragmentSkipped: Record<string, number> = {};
        const staged = new Map<number, string>();
        for await (const line of lines) {
          let ordinal: number | undefined;
          const invalidNumbers = new WeakMap<object, Set<string>>();
          let value: unknown;
          try {
            value = JSON.parse(
              line,
              function (
                this: object,
                key: string,
                item: unknown,
                context?: { source?: string },
              ) {
                if (
                  (key === 'ordinal' ||
                    fields.some((field) => field === key)) &&
                  typeof item === 'number' &&
                  (typeof context?.source !== 'string' ||
                    !/^(?:0|[1-9][0-9]*)$/.test(context.source) ||
                    !Number.isSafeInteger(item))
                )
                  invalidNumbers.set(
                    this,
                    new Set([...(invalidNumbers.get(this) ?? []), key]),
                  );
                return item;
              },
            );
          } catch {
            fragmentSkipped['malformed-json'] =
              (fragmentSkipped['malformed-json'] ?? 0) + 1;
            continue;
          }
          const row = obj(value);
          if (
            typeof row?.ordinal === 'number' &&
            Number.isSafeInteger(row.ordinal) &&
            row.ordinal >= 0
          )
            ordinal = row.ordinal;
          if (
            (row && invalidNumbers.get(row)?.has('ordinal')) ||
            ordinal === undefined
          ) {
            fragmentSkipped['malformed-record'] =
              (fragmentSkipped['malformed-record'] ?? 0) + 1;
            continue;
          }
          const payload = obj(row?.payload);
          const usage =
            row?.type === 'event_msg' && payload?.type === 'token_count'
              ? obj(obj(payload.info)?.total_token_usage)
              : undefined;
          const invalidUsage =
            usage !== undefined &&
            fields.some((field) => invalidNumbers.get(usage)?.has(field));
          if (invalidUsage && (records.has(ordinal) || staged.has(ordinal))) {
            fragmentSkipped['malformed-record'] =
              (fragmentSkipped['malformed-record'] ?? 0) + 1;
            continue;
          }
          const previous = staged.get(ordinal) ?? records.get(ordinal);
          if (
            previous !== undefined &&
            !isDeepStrictEqual(JSON.parse(previous) as unknown, value)
          )
            throw new Error('Conflicting fragment ordinal');
          if (previous === undefined) staged.set(ordinal, line);
        }
        for (const [ordinal, line] of staged) records.set(ordinal, line);
        let end = 0;
        while (records.has(end)) end++;
        if (end - 1 <= processed)
          return {
            recorded: 0,
            superseded: 0,
            conflictingHints: 0,
            conflictingActivities: [],
            skipped: fragmentSkipped,
          };
        const prefix: string[] = [];
        for (let i = processed + 1; i < end; i++)
          prefix.push(records.get(i) as string);
        const parsed = await readWithState(prefix, source, parserState);
        const result = parsed.summary;
        parserState = parsed.state;
        for (const [reason, count] of Object.entries(fragmentSkipped))
          result.skipped[reason] = (result.skipped[reason] ?? 0) + count;
        processed = end - 1;
        return result;
      });
      pending = operation.catch(() => undefined);
      return operation;
    },
  };
}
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
/** Hash immutable posting inputs without copying their values into fact evidence. */
function hintFingerprint(
  hints: readonly import('@usage-accounting/core').AttributionHint[],
): string {
  return createHash('sha256')
    .update(
      JSON.stringify(hints.map(({ kind, value, at }) => [kind, value, at])),
    )
    .digest('hex');
}
/** Project hints are absolute paths with unambiguous identifier segments. */
function projectPath(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length > 1024 ||
    !value.startsWith('/')
  )
    return false;
  const segments = value.slice(1).split('/');
  if (segments.at(-1) === '') segments.pop();
  return (
    segments.length > 0 &&
    segments.every((segment) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(segment))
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
  'cache_write_input_tokens',
] as const;
/** A cumulative snapshot is usable only when every supported count is exact. */
function counts(value: unknown): number[] | undefined {
  const row = obj(value);
  if (
    !row ||
    fields.some((key) =>
      key === 'cache_write_input_tokens' && row[key] === undefined
        ? false
        : typeof row[key] !== 'number' ||
          !Number.isSafeInteger(row[key]) ||
          row[key] < 0,
    )
  )
    return undefined;
  return fields.map((key) =>
    key === 'cache_write_input_tokens' && row[key] === undefined
      ? 0
      : (row[key] as number),
  );
}

/** Order equally ranked observations by token values, then stable metadata. */
function compareFacts(left: ActivityFacts, right: ActivityFacts): number {
  for (const meter of [
    names.input,
    names.cacheRead,
    names.output,
    names.reasoning,
    names.cacheWrite,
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

/** Interpret only evidence owned by this reader and bound to the same activity. */
function readEvidence(
  facts: ActivityFacts,
  id: string,
): { fingerprint: string } | undefined {
  try {
    if (
      facts.evidence.length !== 1 ||
      facts.evidence[0]?.source !== 'codex:session-log'
    )
      return undefined;
    const item = obj(JSON.parse(facts.evidence[0].ref) as unknown);
    if (
      !item ||
      Object.keys(item).sort().join(',') !== 'fingerprint,id,ordinal,version' ||
      item.version !== 1 ||
      item.id !== id ||
      item.ordinal !== facts.evidenceRank ||
      typeof item.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.fingerprint)
    )
      return undefined;
    return { fingerprint: item.fingerprint };
  } catch {
    return undefined;
  }
}

/** State required to interpret a contiguous ordered rollout. */
export interface ParserState {
  session: Record<string, unknown> | undefined;
  turn: Record<string, unknown> | undefined;
  turnTime: unknown;
  modelChanged: boolean;
  last: number[];
  baseline: number[];
  lastKnown: boolean;
  baselineKnown: boolean;
  lastCacheKnown: boolean;
  baselineCacheKnown: boolean;
  expectedOrdinal: number | undefined;
}
/** Begin interpreting a rollout without retaining any transcript content. */
export function createParserState(): ParserState {
  return {
    session: undefined,
    turn: undefined,
    turnTime: undefined,
    modelChanged: false,
    last: [0, 0, 0, 0, 0],
    baseline: [0, 0, 0, 0, 0],
    lastKnown: true,
    baselineKnown: true,
    lastCacheKnown: true,
    baselineCacheKnown: true,
    expectedOrdinal: undefined,
  };
}
/** A sanitized record or an explicit reason the native record was skipped. */
export type ParsedObservation =
  | { kind: 'skip'; reason: string }
  | {
      kind: 'record';
      input: import('@usage-accounting/core').RecordInput;
      fingerprint: string;
      ref: string;
    };
/** Parse ordered lines with explicit state; neither the input state nor a ledger is mutated. */
export function parseLines(
  lines: Iterable<string>,
  state: ParserState,
): { state: ParserState; observations: ParsedObservation[] } {
  let {
    session,
    turn,
    turnTime,
    modelChanged,
    lastKnown,
    baselineKnown,
    lastCacheKnown,
    baselineCacheKnown,
    expectedOrdinal,
  } = state;
  let last = [...state.last];
  let baseline = [...state.baseline];
  const observations: ParsedObservation[] = [];
  const skip = (reason: string) => {
    observations.push({ kind: 'skip', reason });
  };
  for (const line of lines) {
    let row: Record<string, unknown> | undefined;
    const invalidNumbers = new WeakMap<object, Set<string>>();
    try {
      row = obj(
        JSON.parse(
          line,
          function (
            this: object,
            key: string,
            value: unknown,
            context?: { source?: string },
          ) {
            if (
              (key === 'ordinal' || fields.some((field) => field === key)) &&
              typeof value === 'number' &&
              (typeof context?.source !== 'string' ||
                !/^(?:0|[1-9][0-9]*)$/.test(context.source) ||
                !Number.isSafeInteger(value))
            )
              invalidNumbers.set(
                this,
                new Set([...(invalidNumbers.get(this) ?? []), key]),
              );
            return value;
          },
        ) as unknown,
      );
    } catch {
      skip('malformed-json');
      continue;
    }
    if (!row) {
      skip('malformed-record');
      continue;
    }
    if (invalidNumbers.get(row)?.has('ordinal')) {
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
      session = payload
        ? {
            id: payload.id,
            model_provider: payload.model_provider,
            cwd: payload.cwd,
            git: obj(payload.git)
              ? {
                  branch: obj(payload.git)?.branch,
                  commit_hash: obj(payload.git)?.commit_hash,
                }
              : undefined,
          }
        : undefined;
      turn = undefined;
      turnTime = undefined;
      modelChanged = false;
      last = [0, 0, 0, 0, 0];
      baseline = last;
      lastKnown = row.ordinal === 0;
      baselineKnown = lastKnown;
      lastCacheKnown = row.ordinal === 0;
      baselineCacheKnown = lastCacheKnown;
      skip('context-record');
      continue;
    }
    if (row.type === 'turn_context') {
      let validTime = false;
      if (typeof row.timestamp === 'string') {
        try {
          instant(row.timestamp);
          validTime = true;
        } catch {
          /* Invalid native time cannot establish a turn. */
        }
      }
      if (
        !payload ||
        typeof payload.turn_id !== 'string' ||
        !payload.turn_id.trim() ||
        typeof payload.model !== 'string' ||
        !payload.model.trim() ||
        !validTime
      ) {
        skip('malformed-context');
        continue;
      }
      if (!identifier(payload.turn_id) || !identifier(payload.model)) {
        skip('unsafe-identifier');
        continue;
      }
      if (payload.turn_id !== turn?.turn_id) {
        baseline = last;
        baselineKnown = lastKnown;
        baselineCacheKnown = lastCacheKnown;
        turnTime = row.timestamp;
        modelChanged = false;
      } else if (
        typeof turn.model === 'string' &&
        payload.model.normalize('NFC') !== turn.model.normalize('NFC')
      ) {
        // The cumulative total has no per-model breakdown within this turn.
        modelChanged = true;
      }
      turn = { turn_id: payload.turn_id, model: payload.model };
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
    const usageObject = obj(obj(payload.info)?.total_token_usage);
    if (
      usageObject &&
      fields.some((field) => invalidNumbers.get(usageObject)?.has(field))
    ) {
      skip('malformed-record');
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
    const hasCache = usageObject?.cache_write_input_tokens !== undefined;
    if (hasCache && !baselineCacheKnown) {
      lastKnown = false;
      skip('unknown-cache-baseline');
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
      (git?.commit_hash !== undefined &&
        (typeof git.commit_hash !== 'string' ||
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(git.commit_hash)))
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
      lastCacheKnown = hasCache;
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
        ...(obj(obj(payload.info)?.total_token_usage)
          ?.cache_write_input_tokens !== undefined
          ? [names.cacheWrite]
          : []),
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
    const fingerprint = hintFingerprint(hints);
    facts.evidence = [
      {
        source: sourceId('codex:session-log'),
        ref: JSON.stringify({
          version: 1,
          id,
          ordinal: row.ordinal,
          fingerprint,
        }),
      },
    ];
    observations.push({
      kind: 'record',
      input: { id, hints, facts },
      fingerprint,
      ref,
    });
    last = total;
    lastKnown = true;
    lastCacheKnown = hasCache;
  }
  return {
    state: {
      session,
      turn,
      turnTime,
      modelChanged,
      last,
      baseline,
      lastKnown,
      baselineKnown,
      lastCacheKnown,
      baselineCacheKnown,
      expectedOrdinal,
    },
    observations,
  };
}
/** Interpret ordered evidence and reconcile it through the caller's sink. */
async function readWithState(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
  initialState: ParserState,
): Promise<{ summary: ReadSummary; state: ParserState }> {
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
  let state = initialState;
  for await (const line of lines) {
    const parsed = parseLines([line], state);
    state = parsed.state;
    const observation = parsed.observations[0];
    if (!observation) continue;
    if (observation.kind === 'skip') {
      skip(observation.reason);
      continue;
    }
    const { id, hints, facts } = observation.input;
    const { fingerprint, ref } = observation;
    const existing = await source.line(id);
    if (existing && !readEvidence(existing.facts, id)) {
      skip('unsupported-evidence');
      continue;
    }
    const recorded = await source.record({
      id,
      hints,
      facts,
    });
    if (recorded.status === 'ambiguous')
      throw new Error('Ambiguous activity identity');
    const previousEvidence =
      recorded.status === 'existing'
        ? readEvidence(recorded.line.facts, id)
        : undefined;
    if (recorded.status === 'existing' && !previousEvidence) {
      skip('unsupported-evidence');
      continue;
    }
    if (
      previousEvidence &&
      hintFingerprint(recorded.line.hints) !== fingerprint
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
        const evidence = readEvidence(current.facts, id);
        if (!evidence) {
          skip('unsupported-evidence');
          break;
        }
        const factOrder =
          facts.evidenceRank === current.facts.evidenceRank
            ? compareFacts(facts, current.facts)
            : 0;
        if (
          facts.evidenceRank < current.facts.evidenceRank ||
          (facts.evidenceRank === current.facts.evidenceRank &&
            (factOrder < 0 ||
              (factOrder === 0 && fingerprint <= evidence.fingerprint)))
        ) {
          result.superseded++;
          break;
        }
        const revision = current.revision + 1;
        try {
          const correctedFacts = {
            ...facts,
            evidence: [
              {
                source: sourceId('codex:session-log'),
                ref: JSON.stringify({
                  version: 1,
                  id,
                  ordinal: facts.evidenceRank,
                  fingerprint,
                }),
              },
            ],
          };
          await source.correct({
            lineId: id,
            revision,
            correctionKey: `${ref}/${String(facts.evidenceRank)}/${String(revision)}/${order(facts)}`,
            facts: correctedFacts,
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
  }
  return { summary: result, state };
}

/** Read one ordered rollout from its beginning. */
export async function readLines(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
): Promise<ReadSummary> {
  return (await readWithState(lines, source, createParserState())).summary;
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
