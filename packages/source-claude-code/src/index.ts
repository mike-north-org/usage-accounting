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
  RecordInput,
  SourceContext,
} from '@usage-accounting/core';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import {
  dimensions,
  meters,
  names,
} from '@usage-accounting/vocabulary-model-usage';

/** Distinguishes an observation from an input that could not be interpreted. */
export type ParseResult =
  | { kind: 'record'; input: RecordInput; order: ObservationOrder }
  | { kind: 'skip'; reason: string };

/** Provider fields that determine which observation best represents a message. */
export interface ObservationOrder {
  readonly complete: boolean;
  readonly output: number;
  readonly total: bigint;
  readonly uuid: string;
}

/** Compare observations without depending on the order in which they were read. */
export function compareObservations(
  a: ObservationOrder,
  b: ObservationOrder,
): number {
  if (a.complete !== b.complete) return a.complete ? 1 : -1;
  if (a.output !== b.output) return a.output > b.output ? 1 : -1;
  if (a.total !== b.total) return a.total > b.total ? 1 : -1;
  return a.uuid === b.uuid ? 0 : a.uuid > b.uuid ? 1 : -1;
}

/** Counts observations sent to core and records that could not be interpreted. */
export interface ReadSummary {
  recorded: number;
  superseded: number;
  conflictingHints: number;
  skipped: Record<string, number>;
}

/** The sink may wrap core so the composer can price both records and corrections. */
export type RecordSink = Pick<SourceContext, 'record'> &
  Partial<Pick<SourceContext, 'correct' | 'line'>>;

/** The first hints are fingerprinted to compare copies without storing their values in facts. */
function hintFingerprint(hints: RecordInput['hints']): string {
  const values = hints.map(({ kind, value }) => [kind, value]);
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

/** Evidence carries the winner's ordering tuple and the original hint fingerprint. */
function evidenceRef(order: ObservationOrder, firstHints: string): string {
  return JSON.stringify({
    uuid: order.uuid,
    complete: order.complete,
    output: order.output,
    total: order.total.toString(),
    firstHints,
  });
}

/** Recover reader-owned comparison data from an effective core line. */
function readEvidence(ref: string): {
  order: ObservationOrder;
  firstHints: string;
} {
  const data = JSON.parse(ref) as {
    uuid: string;
    complete: boolean;
    output: number;
    total: string;
    firstHints: string;
  };
  return {
    order: {
      uuid: data.uuid,
      complete: data.complete,
      output: data.output,
      total: BigInt(data.total),
    },
    firstHints: data.firstHints,
  };
}

/** Declare the measurements needed by this source to the composer's registry. */
export function registerMeters(registry: MeterRegistry): void {
  for (const meter of meters) registry.register(meter);
}

/** Feed lines to core; I/O and accounting failures propagate to the caller. */
export async function readLines(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
): Promise<ReadSummary> {
  const result: ReadSummary = {
    recorded: 0,
    superseded: 0,
    conflictingHints: 0,
    skipped: {},
  };
  for await (const line of lines) {
    const parsed = parseLine(line);
    if (parsed.kind === 'skip') {
      result.skipped[parsed.reason] = (result.skipped[parsed.reason] ?? 0) + 1;
      continue;
    }
    const fingerprint = hintFingerprint(parsed.input.hints);
    const facts = {
      ...parsed.input.facts,
      evidenceRank: parsed.order.complete ? 1 : 0,
      evidence: [
        {
          source: sourceId('claude-code:session-log'),
          ref: evidenceRef(parsed.order, fingerprint),
        },
      ],
    };
    const outcome = await source.record({ ...parsed.input, facts });
    if (outcome.status === 'ambiguous')
      throw new Error('Ambiguous activity identity');
    if (outcome.status === 'created') {
      result.recorded++;
      continue;
    }
    let current = outcome.line;
    for (;;) {
      const ref = current.facts.evidence[0]?.ref;
      if (!ref) throw new Error('Missing observation evidence');
      const previous = readEvidence(ref);
      if (previous.firstHints !== fingerprint) result.conflictingHints++;
      if (compareObservations(parsed.order, previous.order) <= 0) {
        result.superseded++;
        break;
      }
      if (!source.correct || !source.line)
        throw new Error('Correction-capable source required');
      const correctedFacts = {
        ...facts,
        evidence: [
          {
            source: sourceId('claude-code:session-log'),
            ref: evidenceRef(parsed.order, previous.firstHints),
          },
        ],
      };
      const correctionKey = createHash('sha256')
        .update(evidenceRef(parsed.order, ''))
        .digest('hex');
      try {
        await source.correct({
          lineId: current.id,
          revision: current.revision + 1,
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
        if (previous.firstHints !== fingerprint) result.conflictingHints--;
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

/** Interpret one JSONL record without copying conversation content. */
export function parseLine(line: string): ParseResult {
  let value: unknown;
  try {
    value = JSON.parse(line) as unknown;
  } catch {
    return { kind: 'skip', reason: 'malformed-json' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { kind: 'skip', reason: 'malformed-record' };
  const record = value as Record<string, unknown>;
  if (record.type !== 'assistant')
    return { kind: 'skip', reason: 'unsupported-type' };
  // Unrecognized record fields may describe evidence this reader cannot interpret.
  const recordFields = [
    'type',
    'message',
    'uuid',
    'timestamp',
    'sessionId',
    'cwd',
    'gitBranch',
    'parentUuid',
    'isSidechain',
    'userType',
    'version',
    'requestId',
  ];
  if (Object.keys(record).some((key) => !recordFields.includes(key)))
    return { kind: 'skip', reason: 'unknown-record-field' };
  const message = record.message;
  if (!message || typeof message !== 'object' || Array.isArray(message))
    return { kind: 'skip', reason: 'malformed-record' };
  const msg = message as Record<string, unknown>;
  // Content is recognized but never copied to accounting records.
  const messageFields = [
    'id',
    'type',
    'role',
    'model',
    'content',
    'stop_reason',
    'stop_sequence',
    'usage',
    'container',
    'diagnostics',
    'stop_details',
  ];
  if (Object.keys(msg).some((key) => !messageFields.includes(key)))
    return { kind: 'skip', reason: 'unknown-message-field' };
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
  if (
    Object.keys(counts).some(
      (key) =>
        key !== 'cache_creation' &&
        key !== 'server_tool_use' &&
        !fields.some((field) => field === key),
    )
  )
    return { kind: 'skip', reason: 'unknown-usage-field' };
  const serverUse = counts.server_tool_use;
  const serverCounts: Array<{ meter: MeterId; value: number }> = [];
  if (serverUse !== undefined && serverUse !== null) {
    if (typeof serverUse !== 'object' || Array.isArray(serverUse))
      return { kind: 'skip', reason: 'malformed-record' };
    const tools = serverUse as Record<string, unknown>;
    const toolFields = ['web_search_requests', 'web_fetch_requests'];
    if (Object.keys(tools).some((key) => !toolFields.includes(key)))
      return { kind: 'skip', reason: 'unknown-usage-field' };
    for (const name of toolFields) {
      const count = tools[name];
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
  if (typeof record.uuid !== 'string' || record.uuid.length === 0)
    return { kind: 'skip', reason: 'missing-native-uuid' };
  try {
    const id = activityId(`claude-code:${msg.id}`);
    const at = instant(record.timestamp);
    const hints = (['sessionId', 'cwd', 'gitBranch'] as const).flatMap((key) =>
      typeof record[key] === 'string'
        ? [
            {
              kind: `claude-code:${key === 'sessionId' ? 'session' : key === 'cwd' ? 'project' : 'branch'}`,
              value: record[key],
              at,
            },
          ]
        : [],
    );
    return {
      kind: 'record',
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
          evidenceRank: 0,
        },
      },
    };
  } catch {
    return { kind: 'skip', reason: 'malformed-record' };
  }
}
