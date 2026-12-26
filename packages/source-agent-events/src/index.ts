/**
 * Record parsed agent events (docs/spec/agent-events.md section 5). Accounting
 * depends on the event contract only, never on a native log format.
 */
import {
  AccountingError,
  Decimal,
  activityId,
  instant,
  sourceId,
} from '@usage-accounting/core';
import type {
  ActivityFacts,
  MeterId,
  MeterRegistry,
  Quantity,
  RecordInput,
  SourceContext,
  SourceId,
} from '@usage-accounting/core';
import { checkEvent } from '@usage-accounting/agent-events';
import type { AgentEvent, TokenUsage } from '@usage-accounting/agent-events';
import * as agentTime from '@usage-accounting/vocabulary-agent-time';
import * as modelUsage from '@usage-accounting/vocabulary-model-usage';
import { createHash } from 'node:crypto';

/** The sink may wrap core so the composer can price both records and corrections. */
export type RecordSink = Pick<SourceContext, 'record' | 'correct' | 'line'>;

/** Counts of observations recorded, superseded, in conflict or skipped by reason. */
export interface ReadSummary {
  recorded: number;
  superseded: number;
  conflictingHints: number;
  conflictingActivities: string[];
  skipped: Record<string, number>;
}

/** The source id under which events from one producing tool are recorded. */
export function eventSourceId(source: string): SourceId {
  return sourceId(`agent-events:${source}`);
}

/** Declare every meter this consumer can emit. */
export function registerMeters(registry: MeterRegistry): void {
  for (const meter of [...modelUsage.meters, ...agentTime.meters])
    registry.register(meter);
}

/** Which observation of an activity best represents it, independent of read order. */
interface Order {
  readonly complete: boolean;
  readonly primary: bigint;
  readonly total: bigint;
  readonly measurementKey: string;
  readonly eventId: string;
  readonly factKey: string;
}

function compare(a: Order, b: Order): number {
  if (a.complete !== b.complete) return a.complete ? 1 : -1;
  if (a.primary !== b.primary) return a.primary > b.primary ? 1 : -1;
  if (a.total !== b.total) return a.total > b.total ? 1 : -1;
  for (const key of ['measurementKey', 'eventId', 'factKey'] as const) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  return 0;
}

function measurementKey(measurements: readonly Quantity[]): string {
  return JSON.stringify(
    measurements
      .map(({ meter, value }) => [String(meter), value.toString()])
      .sort(([a], [b]) => (a === b ? 0 : (a ?? '') < (b ?? '') ? -1 : 1)),
  );
}

function factKey(facts: Pick<ActivityFacts, 'occurredAt' | 'dimensions'>) {
  return JSON.stringify([facts.occurredAt, facts.dimensions]);
}

function evidenceRef(order: Order): string {
  return JSON.stringify({
    version: 1,
    eventId: order.eventId,
    complete: order.complete,
    primary: order.primary.toString(),
    total: order.total.toString(),
    measurementKey: order.measurementKey,
    factKey: order.factKey,
  });
}

/** Recover this consumer's ordering data from an effective line, or undefined if it is not ours. */
function readEvidence(
  facts: ActivityFacts,
  source: SourceId,
): Order | undefined {
  try {
    const evidence = facts.evidence[0];
    if (facts.evidence.length !== 1 || evidence?.source !== source)
      return undefined;
    const data = JSON.parse(evidence.ref) as Record<string, unknown>;
    if (
      data.version !== 1 ||
      typeof data.eventId !== 'string' ||
      typeof data.complete !== 'boolean' ||
      typeof data.primary !== 'string' ||
      typeof data.total !== 'string' ||
      !/^(?:0|[1-9][0-9]{0,31})$/.test(data.primary) ||
      !/^(?:0|[1-9][0-9]{0,31})$/.test(data.total) ||
      data.measurementKey !== measurementKey(facts.measurements) ||
      data.factKey !== factKey(facts) ||
      facts.evidenceRank !== (data.complete ? 1 : 0)
    )
      return undefined;
    const order: Order = {
      complete: data.complete,
      primary: BigInt(data.primary),
      total: BigInt(data.total),
      measurementKey: data.measurementKey,
      eventId: data.eventId,
      factKey: data.factKey,
    };
    return evidenceRef(order) === evidence.ref ? order : undefined;
  } catch {
    return undefined;
  }
}

function hintFingerprint(hints: RecordInput['hints']): string {
  const values = hints.map(({ kind, value, at }) => [kind, value, at]);
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

type Prepared =
  | {
      kind: 'record';
      input: RecordInput;
      order: Order;
      source: SourceId;
    }
  | { kind: 'skip'; reason: string };

const usageMeters: readonly [keyof TokenUsage, MeterId][] = [
  ['input', modelUsage.names.input],
  ['output', modelUsage.names.output],
  ['cacheRead', modelUsage.names.cacheRead],
  ['cacheWrite', modelUsage.names.cacheWrite],
  ['cacheWrite5m', modelUsage.names.cacheWrite5m],
  ['cacheWrite1h', modelUsage.names.cacheWrite1h],
  ['reasoningOutput', modelUsage.names.reasoning],
  ['webSearchRequests', modelUsage.names.webSearch],
  ['webFetchRequests', modelUsage.names.webFetch],
];

function hintsOf(event: AgentEvent): RecordInput['hints'] {
  const at = instant(event.occurredAt);
  const { id, cwd, branch } = event.session;
  return [
    { kind: `${event.source}:session`, value: id, at },
    ...(cwd === undefined
      ? []
      : [{ kind: `${event.source}:project`, value: cwd, at }]),
    ...(branch === undefined
      ? []
      : [{ kind: `${event.source}:branch`, value: branch, at }]),
  ];
}

function seconds(ms: number): Decimal {
  const whole = Math.floor(ms / 1000);
  const fraction = String(ms % 1000).padStart(3, '0');
  return Decimal.parse(`${String(whole)}.${fraction}`);
}

/** Map a checked event to a record input; `checkEvent` has already bounded every typed field. */
function prepare(event: AgentEvent): Prepared {
  const source = eventSourceId(event.source);
  const base = {
    occurredAt: instant(event.occurredAt),
    cost: { kind: 'unknown', reason: 'not priced by source' },
    funding: { kind: 'unknown', reason: 'not observed' },
  } as const;
  let id: RecordInput['id'];
  let measurements: Quantity[];
  let dimensions: Record<string, string>;
  let complete: boolean;
  let primary: bigint;
  if (event.kind === 'model-response') {
    const { response, usage } = event;
    id = activityId(`${event.source}:${response.id}`);
    measurements = usageMeters.flatMap(([field, meter]) => {
      const value = usage[field];
      // A zero cache write carries no consumption, and some cards leave the meter unpriced.
      return value === undefined || (field === 'cacheWrite' && value === 0)
        ? []
        : [{ meter, value: Decimal.parse(String(value)) }];
    });
    dimensions = {
      [modelUsage.dimensions.vendor]: response.vendor.normalize('NFC'),
      [modelUsage.dimensions.model]: response.model.normalize('NFC'),
    };
    complete = response.complete;
    primary = BigInt(usage.output);
  } else {
    const { turn } = event;
    // Scoped by session: a tool's turn ids need not be unique across sessions.
    id = activityId(`${event.source}:turn/${event.session.id}/${turn.id}`);
    measurements = [
      { meter: agentTime.names.wallSeconds, value: seconds(turn.durationMs) },
    ];
    dimensions = { [agentTime.dimensions.agent]: event.source };
    complete = true;
    primary = BigInt(turn.durationMs);
  }
  const total =
    event.kind === 'model-response'
      ? BigInt(
          event.usage.input +
            event.usage.output +
            event.usage.cacheRead +
            event.usage.cacheWrite,
        )
      : primary;
  const order: Order = {
    complete,
    primary,
    total,
    measurementKey: measurementKey(measurements),
    eventId: event.id,
    factKey: factKey({ occurredAt: base.occurredAt, dimensions }),
  };
  return {
    kind: 'record',
    source,
    order,
    input: {
      id,
      hints: hintsOf(event),
      facts: {
        ...base,
        measurements,
        dimensions,
        evidenceRank: complete ? 1 : 0,
        evidence: [{ source, ref: evidenceRef(order) }],
      },
    },
  };
}

function validateSink(sink: RecordSink): void {
  const candidate: unknown = sink;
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

function skip(result: ReadSummary, reason: string): void {
  result.skipped[reason] = (result.skipped[reason] ?? 0) + 1;
}

/**
 * Record events in any order and chunking. Effective facts converge to the
 * highest-ranked observation of each activity; I/O and ledger failures
 * propagate.
 */
export async function recordEvents(
  events: Iterable<unknown> | AsyncIterable<unknown>,
  sink: RecordSink,
): Promise<ReadSummary> {
  validateSink(sink);
  const result: ReadSummary = {
    recorded: 0,
    superseded: 0,
    conflictingHints: 0,
    conflictingActivities: [],
    skipped: {},
  };
  for await (const value of events) {
    const checked = checkEvent(value);
    if (!checked.ok) {
      skip(result, checked.reason);
      continue;
    }
    let prepared: Prepared;
    try {
      prepared = prepare(checked.event);
    } catch (error) {
      if (!(error instanceof AccountingError)) throw error;
      prepared = { kind: 'skip', reason: 'unsafe-identifier' };
    }
    if (prepared.kind === 'skip') {
      skip(result, prepared.reason);
      continue;
    }
    await recordOne(prepared, sink, result);
  }
  return result;
}

async function recordOne(
  prepared: Extract<Prepared, { kind: 'record' }>,
  sink: RecordSink,
  result: ReadSummary,
): Promise<void> {
  const { input, order, source } = prepared;
  const existing = await sink.line(input.id);
  if (existing && !readEvidence(existing.facts, source)) {
    skip(result, 'unsupported-evidence');
    return;
  }
  let outcome: Awaited<ReturnType<RecordSink['record']>>;
  try {
    outcome = await sink.record(input, {
      acceptIntent: (intent) => !!readEvidence(intent, source),
    });
  } catch (error) {
    if (!(error instanceof AccountingError) || error.code !== 'RejectedIntent')
      throw error;
    skip(result, 'unsupported-evidence');
    return;
  }
  if (outcome.status === 'ambiguous')
    throw new Error('Ambiguous activity identity');
  const fingerprint = hintFingerprint(input.hints);
  let current = outcome.line;
  let conflictCounted = false;
  for (;;) {
    const previous = readEvidence(current.facts, source);
    if (!previous) {
      skip(result, 'unsupported-evidence');
      return;
    }
    if (hintFingerprint(current.hints) !== fingerprint && !conflictCounted) {
      result.conflictingHints++;
      if (!result.conflictingActivities.includes(current.id))
        result.conflictingActivities.push(current.id);
      conflictCounted = true;
    }
    if (compare(order, previous) <= 0) {
      if (outcome.status === 'created') result.recorded++;
      else result.superseded++;
      return;
    }
    const revision = current.revision + 1;
    const correctionKey = createHash('sha256')
      .update(
        JSON.stringify({ revision, facts: input.facts }, (_key, v: unknown) =>
          typeof v === 'bigint' ? v.toString() : v,
        ),
      )
      .digest('hex');
    try {
      await sink.correct({
        lineId: current.id,
        revision,
        correctionKey,
        facts: input.facts,
      });
      result.recorded++;
      return;
    } catch (error) {
      if (
        !(error instanceof AccountingError) ||
        error.code !== 'RevisionConflict'
      )
        throw error;
      const refreshed = await sink.line(current.id);
      if (!refreshed) throw error;
      current = refreshed;
    }
  }
}
