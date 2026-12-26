/** The parsed agent event contract (docs/spec/agent-events.md section 2). Provisional. */

import { MAX_RAW_DEPTH, MAX_RAW_STRING, isContentKey } from './raw.js';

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

/** An event before its id is assigned. */
export type UnidentifiedEvent = AgentEvent extends infer E
  ? E extends AgentEvent
    ? Omit<E, 'id'>
    : never
  : never;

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

/** A native identifier: a short single-token ASCII value. */
export function isNativeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  );
}

/** A model name; tools also write bracketed markers such as a synthetic model. */
export function isModelName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    /^[A-Za-z0-9<[][A-Za-z0-9._:/<>[\]-]*$/.test(value)
  );
}

/** A stop reason is a short lowercase marker, never free text. */
export function isStopReason(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z0-9_]{0,31}$/.test(value);
}

/** An absolute path made of unambiguous segments: no spaces, quotes or free text. */
export function isProjectPath(value: unknown): value is string {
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

/** A bounded ref-like branch name, without Git's reserved sequences. */
export function isBranchName(value: unknown): value is string {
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

/** JSON with object keys sorted by UTF-16 code unit at every level: one encoding per value. */
export function canonicalJson(value: unknown): string {
  const plain = JSON.parse(JSON.stringify(value)) as unknown;
  const encode = (member: unknown): string => {
    if (Array.isArray(member)) return `[${member.map(encode).join(',')}]`;
    const object = asObject(member);
    if (!object) return JSON.stringify(member);
    const keys = Object.keys(object).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${encode(object[k])}`).join(',')}}`;
  };
  return encode(plain);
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

function isDepthMarker(value: unknown): boolean {
  const object = asObject(value);
  return (
    !!object &&
    Object.keys(object).length === 1 &&
    object.$omitted === 'too-deep'
  );
}

/**
 * JSON data that raw may hold: no content keys, no long strings. Raw's own
 * fields are at depth 1; an object or array at depth MAX_RAW_DEPTH must be
 * the omission marker.
 */
function isRawValue(value: unknown, depth: number): boolean {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'string') return value.length <= MAX_RAW_STRING;
  if (typeof value === 'number') return Number.isFinite(value);
  if (depth >= MAX_RAW_DEPTH) return isDepthMarker(value);
  if (Array.isArray(value)) return value.every((v) => isRawValue(v, depth + 1));
  const object = asObject(value);
  if (!object) return false;
  return Object.entries(object).every(
    ([key, v]) => !isContentKey(key, v) && isRawValue(v, depth + 1),
  );
}

/** A plain-data copy: getters run once, non-index array members drop, and non-finite numbers or bigints fail. */
function snapshot(value: unknown): unknown {
  try {
    const text = JSON.stringify(value, (_key, member: unknown) => {
      if (typeof member === 'number' && !Number.isFinite(member))
        throw new TypeError('not JSON');
      return member;
    });
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function sessionOf(value: unknown): SessionRef | undefined {
  const session = asObject(value);
  if (!session || !isNativeId(session.id)) return undefined;
  const out: { -readonly [K in keyof SessionRef]: SessionRef[K] } = {
    id: session.id,
  };
  for (const key of ['parentId', 'cwd', 'branch'] as const) {
    const field = session[key];
    if (field === undefined) continue;
    const valid =
      key === 'parentId'
        ? isNativeId(field)
        : key === 'cwd'
          ? isProjectPath(field)
          : isBranchName(field);
    if (!valid) return undefined;
    out[key] = field as string;
  }
  return out;
}

const usageKeys = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  ...optionalUsage,
] as const;

/**
 * Check a value received from any producer against the contract. The event
 * must already be canonical: `occurredAt` in canonical form and `id` scoped
 * to `source`. The value is first copied to plain JSON data, so a valid result
 * is a fresh copy holding only contract fields.
 */
export function checkEvent(value: unknown): EventCheck {
  const event = asObject(snapshot(value));
  if (!event) return { ok: false, reason: 'invalid-event' };
  if (event.schema !== SCHEMA)
    return { ok: false, reason: 'unsupported-schema' };
  if (event.kind !== 'model-response' && event.kind !== 'turn-duration')
    return { ok: false, reason: 'unsupported-kind' };
  const invalid = { ok: false, reason: 'invalid-event' } as const;
  const session = sessionOf(event.session);
  if (
    typeof event.source !== 'string' ||
    !/^[a-z0-9][a-z0-9-]{0,31}$/.test(event.source) ||
    typeof event.id !== 'string' ||
    event.id.length > 300 ||
    !event.id.startsWith(`${event.source}:`) ||
    // eslint-disable-next-line no-control-regex
    !/^[^\s\u0000-\u001f\u007f]+$/.test(
      event.id.slice(event.source.length + 1),
    ) ||
    typeof event.occurredAt !== 'string' ||
    canonicalInstant(event.occurredAt) !== event.occurredAt ||
    !session ||
    !asObject(event.raw) ||
    !isRawValue(event.raw, 0)
  )
    return invalid;
  const base = {
    schema: SCHEMA as typeof SCHEMA,
    id: event.id,
    source: event.source,
    occurredAt: event.occurredAt,
    session,
    raw: event.raw as JsonObject,
  };
  if (event.kind === 'model-response') {
    const response = asObject(event.response);
    const usage = asObject(event.usage);
    if (
      !response ||
      !usage ||
      !isNativeId(response.id) ||
      (response.requestId !== undefined && !isNativeId(response.requestId)) ||
      !isNativeId(response.vendor) ||
      !isModelName(response.model) ||
      !(response.stopReason === null || isStopReason(response.stopReason)) ||
      typeof response.complete !== 'boolean' ||
      // Claude Code marks completion only with a stop reason.
      (event.source === 'claude-code' &&
        response.complete !== (response.stopReason !== null)) ||
      (response.sidechain !== undefined &&
        typeof response.sidechain !== 'boolean') ||
      !isCount(usage.input) ||
      !isCount(usage.output) ||
      !isCount(usage.cacheRead) ||
      !isCount(usage.cacheWrite) ||
      optionalUsage.some((k) => usage[k] !== undefined && !isCount(usage[k]))
    )
      return invalid;
    const counts: Record<string, number> = {};
    for (const key of usageKeys) {
      if (usage[key] !== undefined) counts[key] = usage[key] as number;
    }
    if (
      (counts.cacheWrite5m ?? 0) + (counts.cacheWrite1h ?? 0) >
      usage.cacheWrite
    )
      return invalid;
    return {
      ok: true,
      event: {
        ...base,
        kind: 'model-response',
        response: {
          id: response.id,
          ...(response.requestId === undefined
            ? {}
            : { requestId: response.requestId }),
          vendor: response.vendor,
          model: response.model,
          stopReason: response.stopReason,
          complete: response.complete,
          ...(response.sidechain === undefined
            ? {}
            : { sidechain: response.sidechain }),
        },
        usage: counts as unknown as TokenUsage,
      },
    };
  }
  const turn = asObject(event.turn);
  if (!turn || !isNativeId(turn.id) || !isCount(turn.durationMs))
    return invalid;
  return {
    ok: true,
    event: {
      ...base,
      kind: 'turn-duration',
      turn: { id: turn.id, durationMs: turn.durationMs },
    },
  };
}
