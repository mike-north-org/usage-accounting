/** Read Codex rollout evidence without retaining transcript content. */
import { createReadStream } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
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

/** Check the mathematical JSON number before its conversion can lose precision. */
function exactNonnegativeInteger(token: string): boolean {
  if (token.length > 1024) return false;
  const match =
    /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(token);
  if (!match) return false;
  const digits = (match[2] ?? '') + (match[3] ?? '');
  if (/^0+$/.test(digits)) return true;
  if (match[1] === '-') return false;
  const exponent = Number(match[4] ?? '0');
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 10000)
    return false;
  const shift = exponent - (match[3]?.length ?? 0);
  let integral = digits;
  if (shift < 0) {
    const remove = -shift;
    if (
      remove > digits.length ||
      !/^0*$/.test(digits.slice(digits.length - remove))
    )
      return false;
    integral = digits.slice(0, digits.length - remove) || '0';
  } else {
    if (shift > 16) return false;
    integral += '0'.repeat(shift);
  }
  return BigInt(integral) <= BigInt(Number.MAX_SAFE_INTEGER);
}

/** Decode one native row and retain exact-token failures only for modeled fields. */
function decodeWire(line: string):
  | { kind: 'skip'; reason: string }
  | {
      kind: 'row';
      row: Record<string, unknown> & { ordinal: number };
      invalidUsage: boolean;
    } {
  const invalid = new WeakMap<object, Set<string>>();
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
          (key === 'ordinal' || fields.some((field) => field === key)) &&
          typeof item === 'number' &&
          (typeof context?.source !== 'string' ||
            !exactNonnegativeInteger(context.source) ||
            !Number.isSafeInteger(item))
        )
          invalid.set(this, new Set([...(invalid.get(this) ?? []), key]));
        return item;
      },
    ) as unknown;
  } catch {
    return { kind: 'skip', reason: 'malformed-json' };
  }
  const row = obj(value);
  if (
    !row ||
    invalid.get(row)?.has('ordinal') ||
    typeof row.ordinal !== 'number' ||
    !Number.isSafeInteger(row.ordinal) ||
    row.ordinal < 0
  )
    return { kind: 'skip', reason: 'malformed-record' };
  const payload = obj(row.payload);
  const usage =
    row.type === 'event_msg' && payload?.type === 'token_count'
      ? obj(obj(payload.info)?.total_token_usage)
      : undefined;
  return {
    kind: 'row',
    row: row as Record<string, unknown> & { ordinal: number },
    invalidUsage:
      usage !== undefined &&
      fields.some((field) => invalid.get(usage)?.has(field)),
  };
}

/** Collect a caller-identified rollout until its canonical candidate set is complete. */
export function createStreamReader(streamKey: string, source: RecordSink) {
  if (!identifier(streamKey)) throw new TypeError('Invalid stream key');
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
  const lines: string[] = [];
  let finished = false;
  let pending: Promise<unknown> = Promise.resolve();
  return {
    /** Accumulate fragments without committing a provisional candidate. */
    read(
      fragment: Iterable<string> | AsyncIterable<string>,
    ): Promise<ReadSummary> {
      if (finished) return Promise.reject(new Error('Stream is finalized'));
      const operation = pending.then(async () => {
        const staged: string[] = [];
        for await (const line of fragment) staged.push(line);
        lines.push(...staged);
        return {
          recorded: 0,
          superseded: 0,
          conflictingHints: 0,
          conflictingActivities: [],
          skipped: {},
        };
      });
      pending = operation.catch(() => undefined);
      return operation;
    },
    /** Canonicalize the complete input before making any ledger writes. */
    finish(): Promise<ReadSummary> {
      if (finished) return Promise.reject(new Error('Stream is finalized'));
      finished = true;
      return pending.then(
        async () =>
          (await readWithState(lines, source, createParserState())).summary,
      );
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

/** Compare native candidates by modeled values, never by JSON spelling or content fields. */
function compareNativeRows(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): number {
  const usable = (row: Record<string, unknown>): boolean => {
    const payload = obj(row.payload);
    if (row.type === 'session_meta') {
      const git = obj(payload?.git);
      return (
        row.ordinal === 0 &&
        identifier(payload?.id) &&
        identifier(payload.model_provider) &&
        (payload.cwd === undefined || projectPath(payload.cwd)) &&
        (git?.branch === undefined || branchName(git.branch)) &&
        (git?.commit_hash === undefined ||
          (typeof git.commit_hash === 'string' &&
            /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(git.commit_hash)))
      );
    }
    if (row.type === 'turn_context') {
      if (
        !identifier(payload?.turn_id) ||
        !identifier(payload.model) ||
        typeof row.timestamp !== 'string'
      )
        return false;
      try {
        instant(row.timestamp);
        return true;
      } catch {
        return false;
      }
    }
    if (row.type === 'event_msg' && payload?.type === 'token_count') {
      const value = counts(obj(payload.info)?.total_token_usage);
      if (
        !value ||
        (value[1] ?? 0) > (value[0] ?? 0) ||
        typeof row.timestamp !== 'string'
      )
        return false;
      try {
        instant(row.timestamp);
        return true;
      } catch {
        return false;
      }
    }
    return (
      row.type === 'event_msg' &&
      ['task_started', 'task_complete', 'turn_aborted'].includes(
        String(payload?.type),
      ) &&
      identifier(payload?.turn_id)
    );
  };
  const l = usable(left);
  const r = usable(right);
  if (l !== r) return l ? 1 : -1;
  const projection = (row: Record<string, unknown>) => {
    const payload = obj(row.payload);
    const git = obj(payload?.git);
    if (row.type === 'session_meta')
      return [
        3,
        row.type,
        payload?.id,
        payload?.model_provider,
        payload?.cwd,
        git?.branch,
        git?.commit_hash,
      ];
    if (row.type === 'turn_context')
      return [3, row.type, payload?.turn_id, payload?.model, row.timestamp];
    if (row.type === 'event_msg' && payload?.type === 'token_count') {
      const usage = obj(obj(payload.info)?.total_token_usage);
      return [
        3,
        row.type,
        payload.type,
        row.timestamp,
        ...fields.map((field) => usage?.[field]),
      ];
    }
    if (
      row.type === 'event_msg' &&
      ['task_started', 'task_complete', 'turn_aborted'].includes(
        String(payload?.type),
      )
    )
      return [3, row.type, payload?.type, payload?.turn_id];
    return [0, row.type];
  };
  const a = projection(left);
  const b = projection(right);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (typeof x === 'number' && typeof y === 'number' && x !== y)
      return x > y ? 1 : -1;
    const sx = JSON.stringify([x]);
    const sy = JSON.stringify([y]);
    if (sx !== sy) return sx > sy ? 1 : -1;
  }
  return 0;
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
): { fingerprint: string; baselineOrdinal: number } | undefined {
  try {
    if (
      facts.evidence.length !== 1 ||
      facts.evidence[0]?.source !== 'codex:session-log'
    )
      return undefined;
    const item = obj(JSON.parse(facts.evidence[0].ref) as unknown);
    if (
      !item ||
      !(
        (item.version === 1 &&
          Object.keys(item).sort().join(',') ===
            'fingerprint,id,ordinal,version') ||
        (item.version === 2 &&
          Object.keys(item).sort().join(',') ===
            'baselineOrdinal,fingerprint,id,ordinal,version' &&
          typeof item.baselineOrdinal === 'number' &&
          Number.isSafeInteger(item.baselineOrdinal) &&
          item.baselineOrdinal >= -1 &&
          item.baselineOrdinal < facts.evidenceRank)
      ) ||
      item.id !== id ||
      item.ordinal !== facts.evidenceRank ||
      typeof item.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.fingerprint)
    )
      return undefined;
    return {
      fingerprint: item.fingerprint,
      baselineOrdinal:
        item.version === 2 ? (item.baselineOrdinal as number) : -1,
    };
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
  lastOrdinal: number;
  baselineOrdinal: number;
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
    lastOrdinal: -1,
    baselineOrdinal: -1,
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
      warnings?: string[];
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
    lastOrdinal,
    baselineOrdinal,
    expectedOrdinal,
  } = state;
  let last = [...state.last];
  let baseline = [...state.baseline];
  const observations: ParsedObservation[] = [];
  const skip = (reason: string) => {
    observations.push({ kind: 'skip', reason });
  };
  // A batch is folded in native ordinal order, independent of transport order.
  const ordered = [...lines].map(decodeWire).sort((a, b) => {
    if (a.kind === 'skip' || b.kind === 'skip')
      return a.kind === b.kind
        ? a.kind === 'skip' && b.kind === 'skip'
          ? a.reason.localeCompare(b.reason)
          : 0
        : a.kind === 'skip'
          ? -1
          : 1;
    return (
      a.row.ordinal - b.row.ordinal ||
      Number(b.invalidUsage) - Number(a.invalidUsage)
    );
  });
  const validOrdinals = new Set(
    ordered.flatMap((item) =>
      item.kind === 'row' && !item.invalidUsage ? [item.row.ordinal] : [],
    ),
  );
  const winners = new Map<
    number,
    Extract<ReturnType<typeof decodeWire>, { kind: 'row' }>
  >();
  for (const item of ordered) {
    if (item.kind !== 'row' || item.invalidUsage) continue;
    const current = winners.get(item.row.ordinal);
    if (!current || compareNativeRows(item.row, current.row) > 0)
      winners.set(item.row.ordinal, item);
  }
  const seen = new Map<number, Record<string, unknown>[]>();
  for (const decoded of ordered) {
    if (decoded.kind === 'skip') {
      skip(decoded.reason);
      continue;
    }
    if (decoded.invalidUsage && validOrdinals.has(decoded.row.ordinal)) {
      skip('malformed-record');
      continue;
    }
    if (!decoded.invalidUsage && winners.get(decoded.row.ordinal) !== decoded) {
      const payload = obj(decoded.row.payload);
      if (
        decoded.row.type !== 'session_meta' &&
        decoded.row.type !== 'turn_context' &&
        !(
          decoded.row.type === 'event_msg' &&
          [
            'token_count',
            'task_started',
            'task_complete',
            'turn_aborted',
          ].includes(String(payload?.type))
        )
      )
        skip('unsupported-type');
      continue;
    }
    if (!decoded.invalidUsage) {
      const copies = seen.get(decoded.row.ordinal) ?? [];
      if (copies.some((copy) => isDeepStrictEqual(copy, decoded.row))) continue;
      copies.push(decoded.row);
      seen.set(decoded.row.ordinal, copies);
    }
    const { row } = decoded;
    const payload = obj(row.payload);
    // A missing native ordinal can hide either a turn boundary or usage.
    // Once continuity is lost no later turn can safely inherit the baseline.
    if (row.type === 'session_meta' && row.ordinal === 0 && payload) {
      expectedOrdinal = 1;
    } else if (expectedOrdinal !== undefined) {
      if (row.ordinal !== expectedOrdinal) {
        lastKnown = false;
        baselineKnown = false;
      }
      if (typeof row.ordinal === 'number' && Number.isSafeInteger(row.ordinal))
        expectedOrdinal = row.ordinal + 1;
    }
    if (row.type === 'session_meta') {
      if (!payload || row.ordinal !== 0) {
        skip('malformed-context');
        continue;
      }
      session = {
        id: payload.id,
        model_provider: payload.model_provider,
        cwd: payload.cwd,
        git: obj(payload.git)
          ? {
              branch: obj(payload.git)?.branch,
              commit_hash: obj(payload.git)?.commit_hash,
            }
          : undefined,
      };
      turn = undefined;
      turnTime = undefined;
      modelChanged = false;
      last = [0, 0, 0, 0, 0];
      baseline = last;
      lastKnown = true;
      baselineKnown = lastKnown;
      lastCacheKnown = true;
      baselineCacheKnown = lastCacheKnown;
      lastOrdinal = -1;
      baselineOrdinal = -1;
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
        baselineOrdinal = lastOrdinal;
        // A new turn has no closing snapshot until usage is observed.
        lastKnown = false;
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
      if (!identifier(payload.turn_id)) {
        skip('malformed-context');
        continue;
      }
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
      if (!identifier(payload.turn_id)) {
        skip('malformed-context');
        continue;
      }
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
    if (decoded.invalidUsage) {
      skip('malformed-record');
      continue;
    }
    if (modelChanged) {
      lastKnown = false;
      skip('model-changed');
      continue;
    }
    const total = counts(obj(payload.info)?.total_token_usage);
    const hasCache = usageObject?.cache_write_input_tokens !== undefined;
    if (total && !hasCache) total[4] = last[4] ?? 0;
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
    const warning =
      hasCache && !baselineCacheKnown
        ? 'unknown-cache-baseline'
        : !hasCache && lastCacheKnown && (last[4] ?? 0) > (baseline[4] ?? 0)
          ? 'missing-cache-counter'
          : undefined;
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
    const hasKnownUsage =
      total.slice(0, 4).some((value, index) => value !== baseline[index]) ||
      (hasCache && baselineCacheKnown && total[4] !== baseline[4]);
    if (!hasKnownUsage) {
      last = total;
      lastKnown = true;
      lastCacheKnown = hasCache;
      lastOrdinal = row.ordinal;
      skip(warning ?? 'no-usage');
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
        ...(hasCache && baselineCacheKnown ? [names.cacheWrite] : []),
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
          version: 2,
          id,
          ordinal: row.ordinal,
          fingerprint,
          baselineOrdinal,
        }),
      },
    ];
    observations.push({
      kind: 'record',
      input: { id, hints, facts },
      fingerprint,
      ref,
      ...(warning ? { warnings: [warning] } : {}),
    });
    last = total;
    lastKnown = true;
    lastCacheKnown = hasCache;
    lastOrdinal = row.ordinal;
  }
  // Offer only the winning observation for each native turn to the ledger.
  const canonical: ParsedObservation[] = [];
  const turns = new Map<string, number>();
  for (const observation of observations) {
    if (observation.kind === 'skip') {
      canonical.push(observation);
      continue;
    }
    const index = turns.get(observation.input.id);
    if (index === undefined) {
      turns.set(observation.input.id, canonical.length);
      canonical.push(observation);
      continue;
    }
    const current = canonical[index];
    if (!current || current.kind !== 'record')
      throw new Error('Invalid canonical turn index');
    const incoming = readEvidence(
      observation.input.facts,
      observation.input.id,
    );
    const previous = readEvidence(current.input.facts, current.input.id);
    if (!incoming || !previous) throw new Error('Invalid parsed evidence');
    const rank =
      observation.input.facts.evidenceRank - current.input.facts.evidenceRank;
    const baseline = incoming.baselineOrdinal - previous.baselineOrdinal;
    const comparison = compareFacts(
      observation.input.facts,
      current.input.facts,
    );
    if (
      rank > 0 ||
      (rank === 0 &&
        (baseline > 0 ||
          (baseline === 0 &&
            (comparison > 0 ||
              (comparison === 0 &&
                incoming.fingerprint > previous.fingerprint)))))
    )
      canonical[index] = observation;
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
      lastOrdinal,
      baselineOrdinal,
      expectedOrdinal,
    },
    observations: canonical,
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
  const input: string[] = [];
  for await (const line of lines) input.push(line);
  const parsed = parseLines(input, initialState);
  const state = parsed.state;
  for (const observation of parsed.observations) {
    if (observation.kind === 'skip') {
      skip(observation.reason);
      continue;
    }
    for (const reason of observation.warnings ?? []) skip(reason);
    const { id, hints, facts } = observation.input;
    const { fingerprint } = observation;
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
    if (recorded.status === 'created') result.recorded++;
    else {
      let current = recorded.line;
      const incomingEvidence = readEvidence(facts, id);
      if (!incomingEvidence) throw new Error('Invalid parsed evidence');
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
            (incomingEvidence.baselineOrdinal < evidence.baselineOrdinal ||
              (incomingEvidence.baselineOrdinal === evidence.baselineOrdinal &&
                (factOrder < 0 ||
                  (factOrder === 0 && fingerprint <= evidence.fingerprint)))))
        ) {
          result.superseded++;
          break;
        }
        const revision = current.revision + 1;
        try {
          await source.correct({
            lineId: id,
            revision,
            correctionKey: randomUUID(),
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
  }
  return { summary: result, state };
}

/** Read one ordered rollout from its beginning. */
export async function readLines(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
): Promise<ReadSummary> {
  const reader = createStreamReader('rollout', source);
  const result = await reader.read(lines);
  const remaining = await reader.finish();
  result.recorded += remaining.recorded;
  result.superseded += remaining.superseded;
  result.conflictingHints += remaining.conflictingHints;
  result.conflictingActivities.push(...remaining.conflictingActivities);
  for (const [reason, count] of Object.entries(remaining.skipped))
    result.skipped[reason] = (result.skipped[reason] ?? 0) + count;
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
  options?: { streamKey: string },
): Promise<ReadSummary> {
  if (options) {
    /** The caller's key declares that discovered files belong to one stream. */
    async function* linesIn(directory: string): AsyncGenerator<string> {
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) yield* linesIn(path);
        else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
          const stream = createReadStream(path);
          const lines = createInterface({ input: stream, crlfDelay: Infinity });
          try {
            for await (const line of lines) yield line;
          } finally {
            lines.close();
            stream.destroy();
          }
        }
      }
    }
    const reader = createStreamReader(options.streamKey, source);
    const result = await reader.read(linesIn(root));
    const remaining = await reader.finish();
    result.recorded += remaining.recorded;
    result.superseded += remaining.superseded;
    result.conflictingHints += remaining.conflictingHints;
    result.conflictingActivities.push(...remaining.conflictingActivities);
    for (const [reason, count] of Object.entries(remaining.skipped))
      result.skipped[reason] = (result.skipped[reason] ?? 0) + count;
    return result;
  }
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
