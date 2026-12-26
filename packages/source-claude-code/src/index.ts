/** Translate Claude Code session evidence into scoped accounting records. */
import {
  AccountingError,
  Decimal,
  activityId,
  instant,
  sourceId,
} from '@usage-accounting/core';
import type {
  MeterRegistry,
  MeterId,
  ActivityFacts,
  RecordInput,
  SourceContext,
} from '@usage-accounting/core';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { isDeepStrictEqual } from 'node:util';
import {
  dimensions,
  meters,
  names,
} from '@usage-accounting/vocabulary-model-usage';

/** Distinguishes an observation from an input that could not be interpreted. */
export type ParseResult =
  | {
      kind: 'record';
      input: RecordInput;
      order: ObservationOrder;
      /** Attribution labels whose values are not usable, by name. */
      omitted: readonly string[];
      /** Usage fields present but not measured, by name. */
      unreadUsage: readonly string[];
    }
  | { kind: 'skip'; reason: string };

/** Provider fields that determine which observation best represents a message. */
export interface ObservationOrder {
  readonly complete: boolean;
  readonly output: number;
  readonly total: bigint;
  readonly measurementKey?: string;
  readonly factKey?: string;
  readonly uuid: string;
}

/** Values that mean a request was billed the ordinary way. */
const ordinaryUsage: Readonly<Record<string, readonly unknown[]>> = {
  service_tier: ['standard'],
  speed: ['standard'],
  inference_geo: ['global', 'not_available', ''],
};
const countFields: readonly string[] = [
  'input_tokens',
  'output_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
];
const stepLabels: readonly string[] = [
  'service_tier',
  'speed',
  'inference_geo',
];
/**
 * Steps of one request that provably add nothing to its totals. Anything else
 * a step says must match the request's own usage, which is read separately.
 */
function restatesTotals(
  steps: unknown,
  totals: Record<string, unknown>,
): boolean {
  if (!Array.isArray(steps)) return false;
  const sums = new Map(countFields.map((key) => [key, 0]));
  for (const step of steps as unknown[]) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return false;
    const fields = step as Record<string, unknown>;
    if (fields.type !== 'message') return false;
    for (const key of countFields) {
      const count = fields[key];
      if (
        typeof count !== 'number' ||
        !Number.isSafeInteger(count) ||
        count < 0
      )
        return false;
      sums.set(key, (sums.get(key) ?? 0) + count);
    }
    for (const [key, value] of Object.entries(fields)) {
      if (key === 'type' || countFields.includes(key)) continue;
      if (value === null || value === 0) continue;
      // Amounts repeated by several steps would add up to more than the total.
      if (steps.length > 1 && !stepLabels.includes(key)) return false;
      if (!Object.hasOwn(totals, key) || !sameValue(value, totals[key]))
        return false;
    }
  }
  return (
    steps.length === 0 ||
    countFields.every((key) => sums.get(key) === totals[key])
  );
}
/** Values too deep to compare are not the same. */
function sameValue(a: unknown, b: unknown): boolean {
  try {
    return isDeepStrictEqual(a, b);
  } catch {
    return false;
  }
}
/** Absent, zero and standard values, and restatements of measured counts. */
function isOrdinaryUsage(
  key: string,
  value: unknown,
  totals: Record<string, unknown>,
): boolean {
  return (
    (key === 'iterations' && restatesTotals(value, totals)) ||
    value === null ||
    value === 0 ||
    key === 'output_tokens_details' ||
    (Object.hasOwn(ordinaryUsage, key) &&
      ordinaryUsage[key]?.includes(value) === true)
  );
}
/** A field name safe to report; anything else could be content. */
function fieldToken(name: string): string {
  // Inherited names such as `constructor` would corrupt a tally.
  return /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name) && !(name in {})
    ? name
    : 'other';
}

/** Restrict provider identifiers to short, single-token ASCII values. */
function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  );
}

/** A project path is an absolute path made of unambiguous identifier segments. */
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

/** Branch hints admit only bounded ref-like identifiers, without Git's reserved sequences. */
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

/** Compare observations without depending on the order in which they were read. */
export function compareObservations(
  a: ObservationOrder,
  b: ObservationOrder,
): number {
  if (a.complete !== b.complete) return a.complete ? 1 : -1;
  if (a.output !== b.output) return a.output > b.output ? 1 : -1;
  if (a.total !== b.total) return a.total > b.total ? 1 : -1;
  const am = a.measurementKey ?? '';
  const bm = b.measurementKey ?? '';
  if (am !== bm) return am > bm ? 1 : -1;
  if (a.uuid !== b.uuid) return a.uuid > b.uuid ? 1 : -1;
  const af = a.factKey ?? '';
  const bf = b.factKey ?? '';
  return af === bf ? 0 : af > bf ? 1 : -1;
}

/** Counts observations sent to core and records that could not be interpreted. */
export interface ReadSummary {
  recorded: number;
  superseded: number;
  conflictingHints: number;
  conflictingActivities: string[];
  /** Labels left out as unusable, by name, counting every copy read. */
  omitted: Record<string, number>;
  /**
   * Usage fields that no meter covers, by name, counting every copy read. They
   * may change what the usage cost.
   */
  unreadUsage: Record<string, number>;
  skipped: Record<string, number>;
}

/** The sink may wrap core so the composer can price both records and corrections. */
export type RecordSink = Pick<SourceContext, 'record' | 'correct' | 'line'>;

/** The first hints are fingerprinted to compare copies without storing their values in facts. */
function hintFingerprint(hints: RecordInput['hints']): string {
  const values = hints.map(({ kind, value, at }) => [kind, value, at]);
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

/** Canonical meter-ordered facts break ties without depending on read order. */
function measurementKey(
  measurements: RecordInput['facts']['measurements'],
): string {
  return JSON.stringify(
    measurements
      .map(({ meter, value }) => [meter, value.toString()])
      .sort(([a], [b]) => (a === b ? 0 : String(a) < String(b) ? -1 : 1)),
  );
}

/** Evidence carries only the winning observation's ordering tuple. */
function evidenceRef(order: ObservationOrder): string {
  return JSON.stringify({
    version: 1,
    uuid: order.uuid,
    complete: order.complete,
    output: order.output,
    total: order.total.toString(),
    measurementKey: order.measurementKey,
    factKey: order.factKey,
  });
}

/** Recover reader-owned comparison data from an effective core line. */
function readEvidence(facts: ActivityFacts): ObservationOrder | undefined {
  try {
    const ref = facts.evidence[0]?.ref;
    if (
      !ref ||
      facts.evidence[0]?.source !== sourceId('claude-code:session-log')
    )
      return undefined;
    const data = JSON.parse(ref) as {
      version: number;
      uuid: string;
      complete: boolean;
      output: number;
      total: string;
      measurementKey?: string;
      factKey?: string;
    };
    if (data.version !== 1) return undefined;
    if (
      !identifier(data.uuid) ||
      typeof data.complete !== 'boolean' ||
      !Number.isSafeInteger(data.output) ||
      data.output < 0 ||
      typeof data.total !== 'string' ||
      !/^(?:0|[1-9][0-9]{0,31})$/.test(data.total) ||
      typeof data.measurementKey !== 'string' ||
      typeof data.factKey !== 'string'
    )
      return undefined;
    const baseMeters = [
      names.input,
      names.output,
      names.cacheRead,
      names.cacheWrite,
    ];
    const values = baseMeters.map((meter) =>
      facts.measurements
        .find((quantity) => quantity.meter === meter)
        ?.value.toString(),
    );
    if (
      values.some(
        (value) => value === undefined || !/^(?:0|[1-9][0-9]*)$/.test(value),
      )
    )
      return undefined;
    const [input, output, cacheRead, cacheWrite] = values as [
      string,
      string,
      string,
      string,
    ];
    if (
      data.measurementKey !== measurementKey(facts.measurements) ||
      data.factKey !== JSON.stringify([facts.occurredAt, facts.dimensions]) ||
      BigInt(data.output) !== BigInt(output) ||
      BigInt(data.total) !==
        BigInt(input) +
          BigInt(output) +
          BigInt(cacheRead) +
          BigInt(cacheWrite) ||
      facts.evidenceRank !== (data.complete ? 1 : 0)
    )
      return undefined;
    const order: ObservationOrder = {
      uuid: data.uuid,
      complete: data.complete,
      output: data.output,
      total: BigInt(data.total),
      measurementKey: data.measurementKey,
      factKey: data.factKey,
    };
    if (evidenceRef(order) !== ref) return undefined;
    return order;
  } catch {
    return undefined;
  }
}

/** The original posting fingerprint is a scoped alias, independent of facts. */
function postingAlias(
  id: string,
  hints: RecordInput['hints'],
): ReturnType<typeof activityId> {
  return activityId(
    `claude-code:posting/${id.slice('claude-code:'.length)}/${hintFingerprint(hints)}`,
  );
}

/** Declare the measurements needed by this source to the composer's registry. */
export function registerMeters(registry: MeterRegistry): void {
  const emitted = new Set<MeterId>([
    names.input,
    names.output,
    names.cacheRead,
    names.cacheWrite,
    names.cacheWrite5m,
    names.cacheWrite1h,
    names.webSearch,
    names.webFetch,
  ]);
  for (const meter of meters) {
    if (emitted.has(meter.id)) registry.register(meter);
  }
}

/** Reject incomplete sinks before any I/O or accounting write. */
function validateSink(source: RecordSink): void {
  // Runtime consumers can pass an incomplete sink despite the TypeScript contract.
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
}

/** Feed lines to core; I/O and accounting failures propagate to the caller. */
export async function readLines(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
): Promise<ReadSummary> {
  validateSink(source);
  const result: ReadSummary = {
    recorded: 0,
    superseded: 0,
    conflictingHints: 0,
    conflictingActivities: [],
    omitted: {},
    unreadUsage: {},
    skipped: {},
  };
  for await (const line of lines) {
    const parsed = parseLine(line);
    if (parsed.kind === 'skip') {
      result.skipped[parsed.reason] = (result.skipped[parsed.reason] ?? 0) + 1;
      continue;
    }
    for (const name of parsed.omitted)
      result.omitted[name] = (result.omitted[name] ?? 0) + 1;
    for (const name of parsed.unreadUsage)
      result.unreadUsage[name] = (result.unreadUsage[name] ?? 0) + 1;
    const existing = await source.line(parsed.input.id);
    if (existing && !readEvidence(existing.facts)) {
      result.skipped['unsupported-evidence'] =
        (result.skipped['unsupported-evidence'] ?? 0) + 1;
      continue;
    }
    const order = {
      ...parsed.order,
      measurementKey: measurementKey(parsed.input.facts.measurements),
      factKey: JSON.stringify([
        parsed.input.facts.occurredAt,
        parsed.input.facts.dimensions,
      ]),
    };
    const fingerprint = hintFingerprint(parsed.input.hints);
    const facts = {
      ...parsed.input.facts,
      evidenceRank: parsed.order.complete ? 1 : 0,
      evidence: [
        {
          source: sourceId('claude-code:session-log'),
          ref: evidenceRef(order),
        },
      ],
    };
    let outcome: Awaited<ReturnType<RecordSink['record']>>;
    try {
      outcome = await source.record(
        { id: parsed.input.id, hints: parsed.input.hints, facts },
        { acceptIntent: (intent) => !!readEvidence(intent) },
      );
    } catch (error) {
      if (
        !(error instanceof AccountingError) ||
        error.code !== 'RejectedIntent'
      )
        throw error;
      result.skipped['unsupported-evidence'] =
        (result.skipped['unsupported-evidence'] ?? 0) + 1;
      continue;
    }
    if (outcome.status === 'ambiguous')
      throw new Error('Ambiguous activity identity');
    let current = outcome.line;
    let conflictCounted = false;
    for (;;) {
      const previous = readEvidence(current.facts);
      if (!previous) {
        result.skipped['unsupported-evidence'] =
          (result.skipped['unsupported-evidence'] ?? 0) + 1;
        break;
      }
      if (hintFingerprint(current.hints) !== fingerprint && !conflictCounted) {
        result.conflictingHints++;
        if (!result.conflictingActivities.includes(current.id))
          result.conflictingActivities.push(current.id);
        conflictCounted = true;
      }
      if (compareObservations(order, previous) <= 0) {
        if (outcome.status === 'created') result.recorded++;
        else result.superseded++;
        break;
      }
      const correctedFacts = {
        ...facts,
        evidence: [
          {
            source: sourceId('claude-code:session-log'),
            ref: evidenceRef(order),
          },
        ],
      };
      const revision = current.revision + 1;
      const correctionKey = createHash('sha256')
        .update(
          JSON.stringify(
            { revision, facts: correctedFacts },
            (_key, value: unknown) =>
              typeof value === 'bigint' ? value.toString() : value,
          ),
        )
        .digest('hex');
      try {
        await source.correct({
          lineId: current.id,
          revision,
          correctionKey,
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
        const refreshed = await source.line(current.id);
        if (!refreshed) throw error;
        current = refreshed;
      }
    }
  }
  return result;
}

/** Read a JSONL file without including its path in evidence. */
export async function readFile(
  path: string,
  source: RecordSink,
): Promise<ReadSummary> {
  validateSink(source);
  const stream = createReadStream(path);
  // A late open error must remain handled until the stream has closed.
  const absorbLateError = () => {};
  stream.on('error', absorbLateError);
  stream.once('close', () => {
    stream.off('error', absorbLateError);
  });
  let lines: ReturnType<typeof createInterface> | undefined;
  try {
    lines = createInterface({ input: stream, crlfDelay: Infinity });
    return await readLines(lines, source);
  } finally {
    lines?.close();
    stream.destroy();
  }
}

/** Interpret one JSONL record without copying conversation content. */
export function parseLine(line: string): ParseResult {
  let value: unknown;
  const invalidNumbers = new WeakMap<object, Set<string>>();
  const measurementFields = new Set([
    'input_tokens',
    'output_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
    'ephemeral_5m_input_tokens',
    'ephemeral_1h_input_tokens',
    'web_search_requests',
    'web_fetch_requests',
  ]);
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
          measurementFields.has(key) &&
          typeof item === 'number' &&
          (typeof context?.source !== 'string' ||
            !/^(?:0|[1-9][0-9]*)$/.test(context.source))
        ) {
          const keys = invalidNumbers.get(this) ?? new Set<string>();
          keys.add(key);
          invalidNumbers.set(this, keys);
        }
        return item;
      },
    ) as unknown;
  } catch {
    return { kind: 'skip', reason: 'malformed-json' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { kind: 'skip', reason: 'malformed-record' };
  const record = value as Record<string, unknown>;
  if (record.type !== 'assistant')
    return { kind: 'skip', reason: 'unsupported-type' };
  const message = record.message;
  if (!message || typeof message !== 'object' || Array.isArray(message))
    return { kind: 'skip', reason: 'malformed-record' };
  const msg = message as Record<string, unknown>;
  const stopReasons = [
    'end_turn',
    'max_tokens',
    'stop_sequence',
    'tool_use',
    'pause_turn',
    'refusal',
    'model_context_window_exceeded',
  ];
  if (
    msg.stop_reason !== undefined &&
    msg.stop_reason !== null &&
    (typeof msg.stop_reason !== 'string' ||
      !stopReasons.includes(msg.stop_reason))
  )
    return { kind: 'skip', reason: 'malformed-record' };
  const usage = msg.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage))
    return { kind: 'skip', reason: 'missing-usage' };
  const counts = usage as Record<string, unknown>;
  const fields = [
    'input_tokens',
    'output_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
  ] as const;
  if (fields.some((key) => invalidNumbers.get(counts)?.has(key)))
    return { kind: 'skip', reason: 'malformed-record' };
  // Usage this reader does not measure can carry its own charge, so name it.
  const unreadUsage = Object.entries(counts)
    .filter(
      ([key, item]) =>
        key !== 'cache_creation' &&
        key !== 'server_tool_use' &&
        !fields.some((field) => field === key) &&
        !isOrdinaryUsage(key, item, counts),
    )
    .map(([key]) => fieldToken(key));
  const serverUse = counts.server_tool_use;
  const serverCounts: Array<{ meter: MeterId; value: number }> = [];
  if (serverUse !== undefined && serverUse !== null) {
    if (typeof serverUse !== 'object' || Array.isArray(serverUse))
      return { kind: 'skip', reason: 'malformed-record' };
    const tools = serverUse as Record<string, unknown>;
    const toolFields = ['web_search_requests', 'web_fetch_requests'];
    if (toolFields.some((key) => invalidNumbers.get(tools)?.has(key)))
      return { kind: 'skip', reason: 'malformed-record' };
    if (Object.keys(tools).some((key) => !toolFields.includes(key)))
      return { kind: 'skip', reason: 'unknown-usage-field' };
    for (const name of toolFields) {
      const count = tools[name];
      if (count === undefined) continue;
      if (
        typeof count !== 'number' ||
        !Number.isSafeInteger(count) ||
        count < 0
      )
        return { kind: 'skip', reason: 'malformed-record' };
      serverCounts.push({
        meter:
          name === 'web_search_requests' ? names.webSearch : names.webFetch,
        value: count,
      });
    }
  }
  const breakdown = counts.cache_creation;
  let cacheParts: number[] = [];
  if (breakdown !== undefined && breakdown !== null) {
    if (typeof breakdown !== 'object' || Array.isArray(breakdown))
      return { kind: 'skip', reason: 'malformed-record' };
    const parts = breakdown as Record<string, unknown>;
    const keys = ['ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens'];
    if (keys.some((key) => invalidNumbers.get(parts)?.has(key)))
      return { kind: 'skip', reason: 'malformed-record' };
    if (Object.keys(parts).some((key) => !keys.includes(key)))
      return { kind: 'skip', reason: 'unknown-usage-field' };
    if (
      keys.some(
        (key) =>
          typeof parts[key] !== 'number' ||
          !Number.isSafeInteger(parts[key]) ||
          parts[key] < 0,
      )
    )
      return { kind: 'skip', reason: 'malformed-record' };
    cacheParts = keys.map((key) => parts[key] as number);
    if (
      (cacheParts[0] ?? 0) + (cacheParts[1] ?? 0) !==
      counts.cache_creation_input_tokens
    )
      return { kind: 'skip', reason: 'malformed-record' };
  }
  if (
    typeof msg.id !== 'string' ||
    typeof msg.model !== 'string' ||
    typeof record.timestamp !== 'string' ||
    fields.some(
      (key) =>
        typeof counts[key] !== 'number' ||
        !Number.isSafeInteger(counts[key]) ||
        counts[key] < 0,
    )
  )
    return { kind: 'skip', reason: 'malformed-record' };
  if (typeof record.sessionId !== 'string' || record.sessionId.length === 0)
    return { kind: 'skip', reason: 'missing-session' };
  if (typeof record.uuid !== 'string' || record.uuid.length === 0)
    return { kind: 'skip', reason: 'missing-native-uuid' };
  if (
    !identifier(msg.id) ||
    !identifier(msg.model) ||
    !identifier(record.uuid) ||
    !identifier(record.sessionId)
  )
    return { kind: 'skip', reason: 'unsafe-identifier' };
  // Losing a label is better than losing the usage it describes. Outside a
  // repository the branch is empty, which is not an omission.
  const cwd = projectPath(record.cwd) ? record.cwd : undefined;
  const branch = branchName(record.gitBranch) ? record.gitBranch : undefined;
  const blank = (item: unknown) =>
    item === undefined || item === null || item === '';
  const omitted = [
    ...(cwd === undefined && !blank(record.cwd) ? ['project'] : []),
    ...(branch === undefined && !blank(record.gitBranch) ? ['branch'] : []),
  ];
  try {
    const id = activityId(`claude-code:${msg.id}`);
    const at = instant(record.timestamp);
    const hints = [
      { kind: 'claude-code:session', value: record.sessionId, at },
      ...(cwd === undefined
        ? []
        : [{ kind: 'claude-code:project', value: cwd, at }]),
      ...(branch === undefined
        ? []
        : [{ kind: 'claude-code:branch', value: branch, at }]),
    ];
    const parsed: Extract<ParseResult, { kind: 'record' }> = {
      kind: 'record',
      omitted,
      unreadUsage,
      order: {
        complete: msg.stop_reason !== undefined && msg.stop_reason !== null,
        output: counts.output_tokens as number,
        total: fields.reduce(
          (sum, field) => sum + BigInt(counts[field] as number),
          0n,
        ),
        uuid: record.uuid,
      },
      input: {
        id,
        hints,
        facts: {
          occurredAt: at,
          evidence: [
            { source: sourceId('claude-code:session-log'), ref: msg.id },
          ],
          measurements: [
            ...fields.map((field) => ({
              meter: {
                input_tokens: names.input,
                output_tokens: names.output,
                cache_read_input_tokens: names.cacheRead,
                cache_creation_input_tokens: names.cacheWrite,
              }[field],
              value: Decimal.parse(String(counts[field])),
            })),
            ...cacheParts.map((value, index) => ({
              meter: index === 0 ? names.cacheWrite5m : names.cacheWrite1h,
              value: Decimal.parse(String(value)),
            })),
            ...serverCounts.map(({ meter, value }) => ({
              meter,
              value: Decimal.parse(String(value)),
            })),
          ],
          dimensions: { [dimensions.model]: msg.model.normalize('NFC') },
          cost: { kind: 'unknown', reason: 'not priced by source' },
          funding: { kind: 'unknown', reason: 'not observed' },
          evidenceRank:
            msg.stop_reason !== undefined && msg.stop_reason !== null ? 1 : 0,
        },
      },
    };
    const order = {
      ...parsed.order,
      measurementKey: measurementKey(parsed.input.facts.measurements),
      factKey: JSON.stringify([
        parsed.input.facts.occurredAt,
        parsed.input.facts.dimensions,
      ]),
    };
    return {
      ...parsed,
      order,
      input: {
        ...parsed.input,
        aliases: [postingAlias(id, hints)],
        facts: {
          ...parsed.input.facts,
          evidence: [
            {
              source: sourceId('claude-code:session-log'),
              ref: evidenceRef(order),
            },
          ],
        },
      },
    };
  } catch {
    return { kind: 'skip', reason: 'malformed-record' };
  }
}
