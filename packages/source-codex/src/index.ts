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
  const match =
    /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(token);
  if (!match) return false;
  const digits = (match[2] ?? '') + (match[3] ?? '');
  if (/^0+$/.test(digits)) return true;
  if (match[1] === '-') return false;
  const exponent = Number(match[4] ?? '0');
  if (!Number.isSafeInteger(exponent)) return false;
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
          (key === 'ordinal' ||
            key === 'total_tokens' ||
            fields.some((field) => field === key)) &&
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
  const cumulative =
    row.type === 'event_msg' && payload?.type === 'token_count'
      ? obj(obj(payload.info)?.total_token_usage)
      : undefined;
  return {
    kind: 'row',
    row: row as Record<string, unknown> & { ordinal: number },
    invalidUsage:
      cumulative !== undefined &&
      (fields.some((field) => invalid.get(cumulative)?.has(field)) ||
        invalid.get(cumulative)?.has('total_tokens') === true),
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

/** Canonical identity includes each supported cumulative counter and its presence. */
function cumulativeKey(value: unknown): string | undefined {
  const row = obj(value);
  const tuple = counts(row);
  if (!row || !tuple) return undefined;
  if (
    row.total_tokens !== undefined &&
    (typeof row.total_tokens !== 'number' ||
      !Number.isSafeInteger(row.total_tokens) ||
      row.total_tokens < 0)
  )
    return undefined;
  const components: unknown[] = [
    tuple,
    row.cache_write_input_tokens !== undefined,
  ];
  if (row.total_tokens !== undefined) components.push(row.total_tokens);
  return JSON.stringify(components);
}

/** Rank accounting quantities consistently in native and stored evidence. */
function compareRank(
  left: {
    ordinal: number;
    timestamp: string;
    quantities: readonly bigint[];
    metadata: string;
    fingerprint: string;
  },
  right: {
    ordinal: number;
    timestamp: string;
    quantities: readonly bigint[];
    metadata: string;
    fingerprint: string;
  },
): number {
  const leftTotal = left.quantities[5] ?? -1n;
  const rightTotal = right.quantities[5] ?? -1n;
  if (leftTotal !== rightTotal) return leftTotal > rightTotal ? 1 : -1;
  for (
    let i = 0;
    i < Math.max(left.quantities.length, right.quantities.length);
    i++
  ) {
    const a = left.quantities[i] ?? -1n;
    const b = right.quantities[i] ?? -1n;
    if (a !== b) return a > b ? 1 : -1;
  }
  if (left.timestamp !== right.timestamp)
    return left.timestamp > right.timestamp ? 1 : -1;
  if (left.metadata !== right.metadata)
    return left.metadata > right.metadata ? 1 : -1;
  if (left.fingerprint !== right.fingerprint)
    return left.fingerprint > right.fingerprint ? 1 : -1;
  return 0;
}

/** Prefer the root session identifier, falling back only when it is absent. */
function sessionIdentifier(
  payload: Record<string, unknown> | undefined,
): string | undefined {
  const value =
    payload?.session_id === undefined ? payload?.id : payload.session_id;
  return identifier(value) ? value : undefined;
}

/** Validate only the session metadata that can enter accounting facts or hints. */
function usableHeader(row: Record<string, unknown>): boolean {
  const payload = obj(row.payload);
  const git = obj(payload?.git);
  return (
    row.ordinal === 0 &&
    payload !== undefined &&
    sessionIdentifier(payload) !== undefined &&
    identifier(payload.model_provider) &&
    (payload.cwd === undefined || projectPath(payload.cwd)) &&
    (git?.branch === undefined || branchName(git.branch)) &&
    (git?.commit_hash === undefined ||
      (typeof git.commit_hash === 'string' &&
        /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(git.commit_hash)))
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
      return usableHeader(row);
    }
    if (row.type === 'turn_context') {
      if (
        (payload?.turn_id !== undefined && !identifier(payload.turn_id)) ||
        !identifier(payload?.model) ||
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
      typeof payload?.type === 'string' &&
      ['task_started', 'task_complete', 'turn_aborted'].includes(
        payload.type,
      ) &&
      identifier(payload.turn_id)
    );
  };
  const l = usable(left);
  const r = usable(right);
  if (l !== r) return l ? 1 : -1;
  const nativeCounts = (row: Record<string, unknown>) => {
    const payload = obj(row.payload);
    if (row.type !== 'event_msg' || payload?.type !== 'token_count')
      return undefined;
    const usage = obj(obj(payload.info)?.total_token_usage);
    const values = counts(usage)?.map((n, i) =>
      i === 4 && usage?.cache_write_input_tokens === undefined
        ? -1n
        : BigInt(n),
    );
    if (values)
      values.push(
        typeof usage?.total_tokens === 'number' &&
          Number.isSafeInteger(usage.total_tokens) &&
          usage.total_tokens >= 0
          ? BigInt(usage.total_tokens)
          : -1n,
      );
    return values;
  };
  const lc = nativeCounts(left);
  const rc = nativeCounts(right);
  if (lc && rc) {
    const timestamp = (row: Record<string, unknown>) => {
      try {
        return typeof row.timestamp === 'string' ? instant(row.timestamp) : '';
      } catch {
        return '';
      }
    };
    return compareRank(
      {
        ordinal: 0,
        timestamp: timestamp(left),
        quantities: lc,
        metadata: '',
        fingerprint: '',
      },
      {
        ordinal: 0,
        timestamp: timestamp(right),
        quantities: rc,
        metadata: '',
        fingerprint: '',
      },
    );
  }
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
      typeof payload?.type === 'string' &&
      ['task_started', 'task_complete', 'turn_aborted'].includes(payload.type)
    )
      return [3, row.type, payload.type, payload.turn_id];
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
function factsRank(
  facts: ActivityFacts,
  evidence: { fingerprint: string; tuple: number[] },
) {
  const meterOrder = [
    names.input,
    names.cacheRead,
    names.output,
    names.reasoning,
    names.cacheWrite,
  ];
  const quantities = meterOrder.map((meter) =>
    BigInt(
      facts.measurements
        .find((entry) => entry.meter === meter)
        ?.value.toString() ?? '-1',
    ),
  );
  // Input facts exclude cache reads; restore the vendor total for tuple ordering.
  if ((quantities[0] ?? -1n) >= 0n && (quantities[1] ?? -1n) >= 0n)
    quantities[0] = (quantities[0] ?? 0n) + (quantities[1] ?? 0n);
  quantities.push(BigInt(evidence.tuple[5] ?? -1));
  return {
    ordinal: facts.evidenceRank,
    timestamp: facts.occurredAt,
    quantities,
    fingerprint: evidence.fingerprint,
    metadata: JSON.stringify({
      dimensions: Object.entries(facts.dimensions)
        .filter(([key]) => key !== dimensions.model)
        .sort(),
      occurredAt: facts.occurredAt,
    }),
  };
}

/** Compare the common rank fields before inspecting complete fact details. */
function compareEvidence(
  left: ActivityFacts,
  le: { fingerprint: string; tuple: number[] },
  right: ActivityFacts,
  re: { fingerprint: string; tuple: number[] },
): number {
  return compareRank(factsRank(left, le), factsRank(right, re));
}

/** Interpret only evidence owned by this reader and bound to the same activity. */
function readEvidence(
  facts: ActivityFacts,
  id: string,
):
  | { fingerprint: string; tuple: number[]; values: Record<string, string[]> }
  | undefined {
  try {
    if (
      facts.evidence.length !== 1 ||
      facts.evidence[0]?.source !== 'codex:session-log'
    )
      return undefined;
    const item = obj(JSON.parse(facts.evidence[0].ref) as unknown);
    if (
      !item ||
      (item.version !== 5 && item.version !== 6 && item.version !== 7) ||
      Object.keys(item).sort().join(',') !==
        (item.version === 5
          ? 'fingerprint,id,tuple,version'
          : item.version === 6
            ? 'fingerprint,id,models,tuple,version'
            : 'fingerprint,id,tuple,values,version') ||
      item.id !== id ||
      typeof item.fingerprint !== 'string' ||
      !/^[a-f0-9]{64}$/.test(item.fingerprint) ||
      !Array.isArray(item.tuple) ||
      item.tuple.length !== 6 ||
      !item.tuple.every(
        (n: unknown) =>
          typeof n === 'number' && Number.isSafeInteger(n) && n >= -1,
      )
    )
      return undefined;
    const tuple = item.tuple as number[];
    if (
      tuple.slice(0, 5).some((n) => n < 0) ||
      (tuple[1] ?? 0) > (tuple[0] ?? 0)
    )
      return undefined;
    const expected = [
      [names.input, (tuple[0] ?? 0) - (tuple[1] ?? 0)],
      [names.cacheRead, tuple[1]],
      [names.output, tuple[2]],
      [names.reasoning, tuple[3]],
    ] as const;
    if (
      expected.some(
        ([meter, value]) =>
          facts.measurements
            .find((m) => m.meter === meter)
            ?.value.toString() !== String(value),
      )
    )
      return undefined;
    const cacheWrite = facts.measurements.find(
      (m) => m.meter === names.cacheWrite,
    );
    if (
      cacheWrite
        ? cacheWrite.value.toString() !== String(tuple[4])
        : tuple[4] !== 0
    )
      return undefined;
    const models =
      item.version === 5
        ? facts.dimensions[dimensions.model]
          ? [facts.dimensions[dimensions.model]]
          : []
        : item.version === 6
          ? item.models
          : (obj(item.values)?.[dimensions.model] ?? []);
    if (
      !Array.isArray(models) ||
      !models.every(
        (model: unknown) => typeof model === 'string' && identifier(model),
      ) ||
      new Set(models).size !== models.length ||
      [...models].sort().join('\0') !== models.join('\0')
    )
      return undefined;
    if (
      (models.length === 1 ? models[0] : undefined) !==
      facts.dimensions[dimensions.model]
    )
      return undefined;
    if (item.version === 7 && !obj(item.values)) return undefined;
    const values: Record<string, string[]> =
      item.version === 7
        ? (obj(item.values) as Record<string, string[]>)
        : {
            ...Object.fromEntries(
              Object.entries(facts.dimensions)
                .filter(([key]) => key !== dimensions.model)
                .map(([key, value]) => [key, [value]]),
            ),
            [dimensions.model]: models,
          };
    if (
      !Object.entries(values).every(
        ([key, entries]) =>
          Array.isArray(entries) &&
          entries.every(
            (value: unknown) => typeof value === 'string' && identifier(value),
          ) &&
          new Set(entries).size === entries.length &&
          [...entries].sort().join('\0') === entries.join('\0') &&
          (entries.length === 1 ? entries[0] : undefined) ===
            facts.dimensions[key],
      )
    )
      return undefined;
    return {
      fingerprint: item.fingerprint,
      tuple: item.tuple as number[],
      values,
    };
  } catch {
    return undefined;
  }
}

/** Union every observed dimension independently; sorted sets make replay deterministic. */
function mergeDimensionValues(
  a: Record<string, string[]>,
  b: Record<string, string[]>,
): Record<string, string[]> {
  return Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])]
      .sort()
      .map((key) => [
        key,
        [...new Set([...(a[key] ?? []), ...(b[key] ?? [])])].sort(),
      ]),
  );
}

/** Combine valid cumulative counters without allowing any component to decrease. */
function mergeCumulative(
  left: ActivityFacts,
  right: ActivityFacts,
  id: string,
): ActivityFacts | undefined {
  const a = readEvidence(left, id);
  const b = readEvidence(right, id);
  if (!a || !b) return undefined;
  const tuple = a.tuple.map((n, index) => Math.max(n, b.tuple[index] ?? -1));
  if ((tuple[1] ?? 0) > (tuple[0] ?? 0)) return undefined;
  const preferLeft = compareEvidence(left, a, right, b) >= 0;
  const base = preferLeft ? left : right;
  const fingerprint =
    [a.fingerprint, b.fingerprint].sort().at(-1) ?? a.fingerprint;
  const hasCache = [left, right].some((facts) =>
    facts.measurements.some((m) => m.meter === names.cacheWrite),
  );
  const quantities = [
    (tuple[0] ?? 0) - (tuple[1] ?? 0),
    tuple[1] ?? 0,
    tuple[2] ?? 0,
    tuple[3] ?? 0,
    tuple[4] ?? 0,
  ];
  const meters = [
    names.input,
    names.cacheRead,
    names.output,
    names.reasoning,
    ...(hasCache ? [names.cacheWrite] : []),
  ];
  const values = mergeDimensionValues(a.values, b.values);
  const mergedDimensions = Object.fromEntries(
    Object.entries(values).flatMap(([key, entries]) =>
      entries.length === 1 && entries[0] !== undefined
        ? [[key, entries[0]]]
        : [],
    ),
  );
  return {
    ...base,
    dimensions: mergedDimensions,
    occurredAt:
      left.occurredAt > right.occurredAt ? left.occurredAt : right.occurredAt,
    cost: { kind: 'unknown', reason: 'not priced by source' },
    funding: { kind: 'unknown', reason: 'not observed' },
    measurements: meters.map((meter, index) => ({
      meter,
      value: Decimal.parse(String(quantities[index] ?? 0)),
    })),
    evidence: [
      {
        source: sourceId('codex:session-log'),
        ref: JSON.stringify({ version: 7, id, fingerprint, tuple, values }),
      },
    ],
  };
}

/** Session context retained while interpreting an ordered rollout. */
interface ParserState {
  session: Record<string, unknown> | undefined;
}
/** Begin interpreting a rollout without retaining any transcript content. */
function createParserState(): ParserState {
  return {
    session: undefined,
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
export function parseLines(lines: Iterable<string>): {
  state: ParserState;
  observations: ParsedObservation[];
} {
  const state = createParserState();
  let { session } = state;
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
  const sessions = new Set<string>();
  for (const item of ordered) {
    if (
      item.kind === 'row' &&
      item.row.type === 'session_meta' &&
      usableHeader(item.row)
    ) {
      const id = sessionIdentifier(obj(item.row.payload));
      if (typeof id === 'string') sessions.add(id);
    }
  }
  if (sessions.size > 1)
    return {
      state,
      observations: [{ kind: 'skip', reason: 'conflicting-sessions' }],
    };
  // A session has a model dimension only when all valid contexts agree.
  const models = new Set<string>();
  for (const item of ordered) {
    if (item.kind !== 'row' || item.row.type !== 'turn_context') continue;
    const payload = obj(item.row.payload);
    if (
      (payload?.turn_id !== undefined && !identifier(payload.turn_id)) ||
      !identifier(payload?.model) ||
      typeof item.row.timestamp !== 'string'
    )
      continue;
    try {
      instant(item.row.timestamp);
      models.add(payload.model.normalize('NFC'));
    } catch {
      /* Invalid context contributes no model evidence. */
    }
  }
  const sessionModel = models.size === 1 ? [...models][0] : undefined;
  const validOrdinals = new Set(
    ordered.flatMap((item) =>
      item.kind === 'row' && !item.invalidUsage ? [item.row.ordinal] : [],
    ),
  );
  const winners = new Map<
    string,
    Extract<ReturnType<typeof decodeWire>, { kind: 'row' }>
  >();
  const invalidCandidates = new Set<
    Extract<ReturnType<typeof decodeWire>, { kind: 'row' }>
  >();
  const invalidTimes = new Set<
    Extract<ReturnType<typeof decodeWire>, { kind: 'row' }>
  >();
  const groups = new Map<
    string,
    Extract<ReturnType<typeof decodeWire>, { kind: 'row' }>[]
  >();
  // An ordinal orders context; it is not an identity for usage observations.
  const groupKey = (row: Record<string, unknown> & { ordinal: number }) => {
    const payload = obj(row.payload);
    const usage = obj(obj(payload?.info)?.total_token_usage);
    const key = cumulativeKey(usage);
    return row.type === 'event_msg' && payload?.type === 'token_count' && key
      ? JSON.stringify([row.ordinal, key, row.timestamp])
      : String(row.ordinal);
  };
  for (const item of ordered) {
    if (item.kind !== 'row' || item.invalidUsage) continue;
    const key = groupKey(item.row);
    const group = groups.get(key) ?? [];
    group.push(item);
    groups.set(key, group);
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
    const key = groupKey(decoded.row);
    if (!decoded.invalidUsage && !winners.has(key)) {
      const group = groups.get(key) ?? [];
      const usable = group.filter((item) => {
        const payload = obj(item.row.payload);
        if (item.row.type !== 'event_msg' || payload?.type !== 'token_count')
          return true;
        try {
          if (typeof item.row.timestamp !== 'string')
            throw new Error('missing timestamp');
          instant(item.row.timestamp);
        } catch {
          invalidTimes.add(item);
          return false;
        }
        const total = counts(obj(payload.info)?.total_token_usage);
        const valid = !!total && (total[1] ?? 0) <= (total[0] ?? 0);
        if (!valid) invalidCandidates.add(item);
        return valid;
      });
      const pool = usable.length ? usable : group;
      const winner = pool.reduce((a, b) =>
        compareNativeRows(a.row, b.row) >= 0 ? a : b,
      );
      winners.set(key, winner);
    }
    if (!decoded.invalidUsage && winners.get(key) !== decoded) {
      const payload = obj(decoded.row.payload);
      if (invalidTimes.has(decoded)) {
        skip('malformed-record');
        continue;
      }
      if (decoded.row.type === 'session_meta' && !usableHeader(decoded.row)) {
        skip('unsafe-identifier');
        continue;
      }
      if (invalidCandidates.has(decoded)) {
        skip('invalid-usage');
        continue;
      }
      if (
        decoded.row.type === 'event_msg' &&
        payload?.type === 'token_count' &&
        !counts(obj(payload.info)?.total_token_usage)
      ) {
        skip('invalid-usage');
        continue;
      }
      if (
        decoded.row.type !== 'session_meta' &&
        decoded.row.type !== 'turn_context' &&
        !(
          decoded.row.type === 'event_msg' &&
          typeof payload?.type === 'string' &&
          [
            'token_count',
            'task_started',
            'task_complete',
            'turn_aborted',
          ].includes(payload.type)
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
    if (row.type === 'session_meta') {
      if (!payload || row.ordinal !== 0) {
        skip('malformed-context');
        continue;
      }
      session = {
        id: payload.session_id === undefined ? payload.id : payload.session_id,
        model_provider: payload.model_provider,
        cwd: payload.cwd,
        git: obj(payload.git)
          ? {
              branch: obj(payload.git)?.branch,
              commit_hash: obj(payload.git)?.commit_hash,
            }
          : undefined,
      };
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
        (payload.turn_id !== undefined &&
          (typeof payload.turn_id !== 'string' || !payload.turn_id.trim())) ||
        typeof payload.model !== 'string' ||
        !payload.model.trim() ||
        !validTime
      ) {
        skip('malformed-context');
        continue;
      }
      if (
        (payload.turn_id !== undefined && !identifier(payload.turn_id)) ||
        !identifier(payload.model)
      ) {
        skip('unsafe-identifier');
        continue;
      }
      skip('context-record');
      continue;
    }
    if (row.type === 'event_msg' && payload?.type === 'task_started') {
      if (!identifier(payload.turn_id)) {
        skip('malformed-context');
        continue;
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
      skip('context-record');
      continue;
    }
    if (row.type !== 'event_msg' || payload?.type !== 'token_count') {
      skip('unsupported-type');
      continue;
    }
    const cumulativeObject = obj(obj(payload.info)?.total_token_usage);
    if (decoded.invalidUsage) {
      skip('malformed-record');
      continue;
    }
    const cumulative = counts(cumulativeObject);
    const cumulativeIdentity = cumulativeKey(cumulativeObject);
    const hasCache = cumulativeObject?.cache_write_input_tokens !== undefined;
    if (
      !cumulative ||
      !cumulativeIdentity ||
      (cumulative[1] ?? 0) > (cumulative[0] ?? 0)
    ) {
      skip('invalid-usage');
      continue;
    }
    if (typeof session?.id !== 'string' || session.id.length === 0) {
      skip('missing-session');
      continue;
    }
    if (
      session.id.trim().length === 0 ||
      typeof session.model_provider !== 'string' ||
      session.model_provider.trim().length === 0 ||
      typeof row.timestamp !== 'string' ||
      typeof row.ordinal !== 'number' ||
      !Number.isSafeInteger(row.ordinal) ||
      row.ordinal < 0
    ) {
      skip('missing-context');
      continue;
    }
    const git = obj(session.git);
    if (
      !identifier(session.id) ||
      !identifier(session.model_provider) ||
      (session.cwd !== undefined && !projectPath(session.cwd)) ||
      (git?.branch !== undefined && !branchName(git.branch)) ||
      (git?.commit_hash !== undefined &&
        (typeof git.commit_hash !== 'string' ||
          !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(git.commit_hash)))
    ) {
      skip('unsafe-identifier');
      continue;
    }
    let id: ReturnType<typeof activityId>;
    let at: ReturnType<typeof instant>;
    try {
      id = activityId(`codex:${encodeURIComponent(session.id)}`);
      instant(row.timestamp);
      at = instant(row.timestamp);
    } catch {
      skip('malformed-record');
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
    const ref: string = id;
    const facts = {
      occurredAt: at,
      evidence: [{ source: sourceId('codex:session-log'), ref }],
      measurements: [
        names.input,
        names.cacheRead,
        names.output,
        names.reasoning,
        ...(hasCache ? [names.cacheWrite] : []),
      ].map((meter, i) => ({
        meter,
        value: Decimal.parse(
          String(
            i === 0
              ? (cumulative[0] ?? 0) - (cumulative[1] ?? 0)
              : (cumulative[i] ?? 0),
          ),
        ),
      })),
      dimensions: {
        [dimensions.vendor]: session.model_provider.normalize('NFC'),
        ...(sessionModel ? { [dimensions.model]: sessionModel } : {}),
      },
      cost: { kind: 'unknown' as const, reason: 'not priced by source' },
      funding: { kind: 'unknown' as const, reason: 'not observed' },
      evidenceRank: 0,
    };
    const fingerprint = hintFingerprint(hints);
    facts.evidence = [
      {
        source: sourceId('codex:session-log'),
        ref: JSON.stringify({
          version: 7,
          id,
          fingerprint,
          tuple: [
            ...cumulative,
            typeof cumulativeObject?.total_tokens === 'number'
              ? cumulativeObject.total_tokens
              : -1,
          ],
          values: mergeDimensionValues(
            {},
            {
              [dimensions.vendor]: [session.model_provider.normalize('NFC')],
              [dimensions.model]: [...models].sort(),
            },
          ),
        }),
      },
    ];
    observations.push({
      kind: 'record',
      input: { id, hints, facts },
      fingerprint,
      ref,
    });
  }
  // Offer only the highest-ranked cumulative observation for each session.
  const canonical: ParsedObservation[] = [];
  const sessionsById = new Map<string, number>();
  for (const observation of observations) {
    if (observation.kind === 'skip') {
      canonical.push(observation);
      continue;
    }
    const index = sessionsById.get(observation.input.id);
    if (index === undefined) {
      sessionsById.set(observation.input.id, canonical.length);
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
    const merged = mergeCumulative(
      observation.input.facts,
      current.input.facts,
      observation.input.id,
    );
    if (!merged) {
      canonical.push({ kind: 'skip', reason: 'invalid-usage' });
      continue;
    }
    const winner =
      observation.input.hints[0] &&
      current.input.hints[0] &&
      observation.input.hints[0].at < current.input.hints[0].at
        ? observation
        : current;
    canonical[index] = { ...winner, input: { ...winner.input, facts: merged } };
  }
  return {
    state: {
      session,
    },
    observations: canonical,
  };
}
/** Interpret ordered evidence and reconcile it through the caller's sink. */
async function readWithState(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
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
  const parsed = parseLines(input);
  const state = parsed.state;
  for (const observation of parsed.observations) {
    if (observation.kind === 'skip') {
      skip(observation.reason);
      continue;
    }
    for (const reason of observation.warnings ?? []) skip(reason);
    const { id, hints, facts } = observation.input;
    const existing = await source.line(id);
    if (existing && !readEvidence(existing.facts, id)) {
      skip('unsupported-evidence');
      continue;
    }
    const recorded = await source.record({
      id,
      hints,
      facts,
      resolutionAt: hints[0]?.at ?? facts.occurredAt,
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
      hintFingerprint(recorded.line.hints) !== hintFingerprint(hints)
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
        if (
          !current.facts.dimensions[dimensions.model] &&
          (incomingEvidence.values[dimensions.model]?.length ?? 0) === 1
        ) {
          skip('model-conflict');
          if (!result.conflictingActivities.includes(current.id))
            result.conflictingActivities.push(current.id);
          break;
        }
        const merged = mergeCumulative(facts, current.facts, id);
        if (!merged) {
          skip('invalid-usage');
          break;
        }
        const mergedEvidence = readEvidence(merged, id);
        if (!mergedEvidence) throw new Error('Invalid merged evidence');
        if (
          compareEvidence(merged, mergedEvidence, current.facts, evidence) <=
            0 &&
          JSON.stringify(merged.dimensions) ===
            JSON.stringify(current.facts.dimensions) &&
          JSON.stringify(mergedEvidence.values) ===
            JSON.stringify(evidence.values)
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
            facts: merged,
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
async function readLines(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
): Promise<ReadSummary> {
  return (await readWithState(lines, source)).summary;
}

/** Read one caller-selected file and propagate file errors. */
async function readFile(
  path: string,
  source: RecordSink,
): Promise<ReadSummary> {
  const lines = createInterface({
    input: createReadStream(path),
    crlfDelay: Infinity,
  });
  try {
    const rows: string[] = [];
    for await (const line of lines) rows.push(line);
    return await readLines(rows, source);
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
  const entries = await readdir(root, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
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
