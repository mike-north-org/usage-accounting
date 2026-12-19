/** The parsed agent event contract (docs/spec/agent-events.md section 2). Provisional. */

/** Contract version carried by every event. */
export const SCHEMA = 'agent-events/0';

/** A JSON value, as kept in an event's raw fields. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

/** A JSON object. */
export type JsonObject = { readonly [key: string]: JsonValue };

/** The native session an event belongs to. */
export interface SessionRef {
  readonly id: string;
  readonly parentId?: string;
  readonly cwd?: string;
  readonly branch?: string;
}

/** Fields every event carries. */
export interface EventBase {
  readonly schema: typeof SCHEMA;
  readonly id: string;
  readonly source: string;
  readonly occurredAt: string;
  readonly session: SessionRef;
  readonly raw: JsonObject;
}

/** Token and paid-request counts of one model response. */
export interface TokenUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly cacheWrite5m?: number;
  readonly cacheWrite1h?: number;
  readonly reasoningOutput?: number;
  readonly webSearchRequests?: number;
  readonly webFetchRequests?: number;
}

/** One observation of one model response. */
export interface ModelResponseEvent extends EventBase {
  readonly kind: 'model-response';
  readonly response: {
    readonly id: string;
    readonly requestId?: string;
    readonly vendor: string;
    readonly model: string;
    readonly stopReason: string | null;
    readonly complete: boolean;
    readonly sidechain?: boolean;
  };
  readonly usage: TokenUsage;
}

/** Wall-clock time the tool reports for one agent turn. */
export interface TurnDurationEvent extends EventBase {
  readonly kind: 'turn-duration';
  readonly turn: { readonly id: string; readonly durationMs: number };
}

/** Every event kind this contract version defines. */
export type AgentEvent = ModelResponseEvent | TurnDurationEvent;

/** Why a value is not a valid event. */
export type EventCheck =
  | { readonly ok: true; readonly event: AgentEvent }
  | {
      readonly ok: false;
      readonly reason:
        'invalid-event' | 'unsupported-schema' | 'unsupported-kind';
    };

const optionalUsage = [
  'cacheWrite5m',
  'cacheWrite1h',
  'reasoningOutput',
  'webSearchRequests',
  'webFetchRequests',
] as const;

/** Returns the value as a plain object, or undefined. */
export function asObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A non-negative integer that JSON and JavaScript represent exactly. */
export function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/** Canonical UTC instant with exactly three fractional digits, or undefined. */
export function canonicalInstant(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(
      value,
    );
  if (!match) return undefined;
  const canonical = `${value.slice(0, 19)}.${(match[7] ?? '').padEnd(3, '0')}Z`;
  const time = new Date(canonical);
  return Number.isFinite(time.valueOf()) && time.toISOString() === canonical
    ? canonical
    : undefined;
}

function isJson(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string')
    return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((v) => isJson(v, depth + 1));
  const object = asObject(value);
  if (!object || Object.getPrototypeOf(object) !== Object.prototype)
    return false;
  return Object.values(object).every((v) => isJson(v, depth + 1));
}

function validSession(value: unknown): boolean {
  const session = asObject(value);
  if (!session || !nonEmpty(session.id)) return false;
  for (const key of ['parentId', 'cwd', 'branch'] as const) {
    if (session[key] !== undefined && !nonEmpty(session[key])) return false;
  }
  return true;
}

/**
 * Check a value received from any producer against the contract. The event
 * must already be canonical: `occurredAt` in canonical form and `id` scoped
 * to `source`.
 */
export function checkEvent(value: unknown): EventCheck {
  const event = asObject(value);
  if (!event) return { ok: false, reason: 'invalid-event' };
  if (event.schema !== SCHEMA)
    return { ok: false, reason: 'unsupported-schema' };
  if (
    !nonEmpty(event.source) ||
    !/^[a-z0-9][a-z0-9-]*$/.test(event.source) ||
    !nonEmpty(event.id) ||
    !event.id.startsWith(`${event.source}:`) ||
    event.id.length === event.source.length + 1 ||
    typeof event.occurredAt !== 'string' ||
    canonicalInstant(event.occurredAt) !== event.occurredAt ||
    !validSession(event.session) ||
    !asObject(event.raw) ||
    !isJson(event.raw)
  )
    return { ok: false, reason: 'invalid-event' };
  if (event.kind === 'model-response') {
    const response = asObject(event.response);
    const usage = asObject(event.usage);
    if (
      !response ||
      !usage ||
      !nonEmpty(response.id) ||
      (response.requestId !== undefined && !nonEmpty(response.requestId)) ||
      !nonEmpty(response.vendor) ||
      !nonEmpty(response.model) ||
      !(response.stopReason === null || nonEmpty(response.stopReason)) ||
      response.complete !== (response.stopReason !== null) ||
      (response.sidechain !== undefined &&
        typeof response.sidechain !== 'boolean') ||
      !isCount(usage.input) ||
      !isCount(usage.output) ||
      !isCount(usage.cacheRead) ||
      !isCount(usage.cacheWrite) ||
      optionalUsage.some((k) => usage[k] !== undefined && !isCount(usage[k]))
    )
      return { ok: false, reason: 'invalid-event' };
    const write5m = usage.cacheWrite5m as number | undefined;
    const write1h = usage.cacheWrite1h as number | undefined;
    if ((write5m ?? 0) + (write1h ?? 0) > usage.cacheWrite)
      return { ok: false, reason: 'invalid-event' };
    return { ok: true, event: event as unknown as AgentEvent };
  }
  if (event.kind === 'turn-duration') {
    const turn = asObject(event.turn);
    if (!turn || !nonEmpty(turn.id) || !isCount(turn.durationMs))
      return { ok: false, reason: 'invalid-event' };
    return { ok: true, event: event as unknown as AgentEvent };
  }
  return { ok: false, reason: 'unsupported-kind' };
}
