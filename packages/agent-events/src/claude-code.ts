/** Claude Code and Cowork transcript lines to parsed events (docs/spec/agent-events.md section 7). */
import { createHash } from 'node:crypto';
import {
  SCHEMA,
  asObject,
  canonicalInstant,
  canonicalJson,
  isBranchName,
  isCount,
  isModelName,
  isProjectPath,
  isNativeId,
  type AgentEvent,
  type SessionRef,
  type TokenUsage,
  type UnidentifiedEvent,
} from './contract.js';
import type { LineOutcome } from './parse.js';
import { contentFreeRaw } from './raw.js';

const SOURCE = 'claude-code';

/** Stop reasons the Messages API documents; anything else is not trusted as a marker. */
const stopReasons: ReadonlySet<string> = new Set([
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
  'model_context_window_exceeded',
]);

/** Whether a member's native number was written as a plain integer literal. */
type Spelling = (holder: object | undefined, key: string) => boolean;

/** True when the JSON text has a number token with a fraction or exponent, outside strings. */
function hasNonIntegerToken(line: string): boolean {
  let inString = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
    } else if (c === '"') inString = true;
    else if (
      (c === '.' || c === 'e' || c === 'E') &&
      /[0-9]/.test(line[i - 1] ?? '')
    )
      return true;
  }
  return false;
}

/**
 * Parse JSON and remember which members held an integer-valued number not
 * written as an integer literal (`1.0`, `1e0`, or a literal that rounds), so
 * that it can never pass as a count. Raw values are left as parsed.
 */
function parseJson(line: string): { value: unknown; plainInteger: Spelling } {
  const flagged = new WeakMap<object, Set<string>>();
  let value: unknown;
  try {
    value = JSON.parse(
      line,
      function (
        this: object,
        key: string,
        member: unknown,
        context?: { source?: string },
      ): unknown {
        // Without the source text, a number's spelling is unknown: fail closed.
        if (
          typeof member === 'number' &&
          Number.isInteger(member) &&
          (context?.source === undefined ||
            !/^-?(?:0|[1-9][0-9]*)$/.test(context.source))
        ) {
          const keys = flagged.get(this) ?? new Set<string>();
          keys.add(key);
          flagged.set(this, keys);
        }
        return member;
      },
    );
  } catch (error) {
    // A reviver recurses; very deep native metadata can exhaust the stack.
    if (!(error instanceof RangeError)) throw error;
    value = JSON.parse(line);
    const unverifiable = hasNonIntegerToken(line);
    return { value, plainInteger: () => !unverifiable };
  }
  return {
    value,
    plainInteger: (holder, key) =>
      holder === undefined || !flagged.get(holder)?.has(key),
  };
}

/** A short ASCII token, safe to use as a count key. */
function reasonToken(value: unknown): string {
  return typeof value === 'string' &&
    /^[A-Za-z][A-Za-z0-9_-]{0,31}$/.test(value)
    ? value
    : 'other';
}

function skipped(reason: string): LineOutcome {
  return { kind: 'skipped', reason };
}

function absent(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

/** The session, or a skip reason. `cwd` and branch are kept only when they are plain bounded text. */
function session(record: Record<string, unknown>): SessionRef | string {
  const id = record.sessionId ?? record.session_id;
  if (absent(id)) return 'missing-session';
  if (!isNativeId(id)) return 'unsafe-identifier';
  const cwd = isProjectPath(record.cwd) ? record.cwd : undefined;
  const branch = isBranchName(record.gitBranch) ? record.gitBranch : undefined;
  return {
    id,
    ...(cwd === undefined ? {} : { cwd }),
    ...(branch === undefined ? {} : { branch }),
  };
}

/** A member that holds a count written as a plain integer literal, or undefined. */
function countAt(
  holder: Record<string, unknown> | undefined,
  key: string,
  spelling: Spelling,
): number | undefined {
  const value = holder?.[key];
  return isCount(value) && spelling(holder, key) ? value : undefined;
}

/** Read an optional count; a present but invalid count makes the record unreadable. */
function optionalCount(
  holder: Record<string, unknown> | undefined,
  key: string,
  spelling: Spelling,
): number | undefined | null {
  if (holder?.[key] === undefined) return undefined;
  return countAt(holder, key, spelling) ?? null;
}

/** An optional container; null means absent, any other non-object is invalid. */
function optionalObject(
  value: unknown,
): Record<string, unknown> | undefined | null {
  if (value === undefined || value === null) return undefined;
  return asObject(value) ?? null;
}

function usageOf(value: unknown, spelling: Spelling): TokenUsage | undefined {
  const usage = asObject(value);
  if (!usage) return undefined;
  const input = countAt(usage, 'input_tokens', spelling);
  const output = countAt(usage, 'output_tokens', spelling);
  const cacheRead = countAt(usage, 'cache_read_input_tokens', spelling);
  const cacheWrite = countAt(usage, 'cache_creation_input_tokens', spelling);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined
  )
    return undefined;
  const lifetimes = optionalObject(usage.cache_creation);
  const tools = optionalObject(usage.server_tool_use);
  const details = optionalObject(usage.output_tokens_details);
  if (lifetimes === null || tools === null || details === null)
    return undefined;
  const optional = {
    cacheWrite5m: optionalCount(
      lifetimes,
      'ephemeral_5m_input_tokens',
      spelling,
    ),
    cacheWrite1h: optionalCount(
      lifetimes,
      'ephemeral_1h_input_tokens',
      spelling,
    ),
    reasoningOutput: optionalCount(details, 'thinking_tokens', spelling),
    webSearchRequests: optionalCount(tools, 'web_search_requests', spelling),
    webFetchRequests: optionalCount(tools, 'web_fetch_requests', spelling),
  };
  if (Object.values(optional).includes(null)) return undefined;
  if ((optional.cacheWrite5m ?? 0) + (optional.cacheWrite1h ?? 0) > cacheWrite)
    return undefined;
  const result: Record<string, number> = {
    input,
    output,
    cacheRead,
    cacheWrite,
  };
  for (const [key, count] of Object.entries(optional)) {
    if (typeof count === 'number') result[key] = count;
  }
  return result as unknown as TokenUsage;
}

/**
 * Event id: the native record UUID plus a digest of everything else the event
 * says, so identical copies share an id and differing copies of one UUID do not.
 */
function withId(event: UnidentifiedEvent, uuid: string): AgentEvent {
  const digest = createHash('sha256')
    .update(canonicalJson(event))
    .digest('hex')
    .slice(0, 16);
  return { ...event, id: `${SOURCE}:${uuid}/${digest}` };
}

function modelResponse(
  record: Record<string, unknown>,
  occurredAt: string,
  uuid: string,
  ref: SessionRef,
  spelling: Spelling,
): LineOutcome {
  const message = asObject(record.message);
  if (!message || absent(message.id) || absent(message.model))
    return skipped('missing-response-id');
  const requestId = record.requestId;
  if (
    !isNativeId(message.id) ||
    !isModelName(message.model) ||
    (!absent(requestId) && !isNativeId(requestId))
  )
    return skipped('unsafe-identifier');
  const usage = usageOf(message.usage, spelling);
  if (!usage) return skipped('invalid-usage');
  const stop = message.stop_reason;
  if (stop !== undefined && stop !== null && !stopReasons.has(stop as string))
    return skipped('invalid-stop-reason');
  const stopReason =
    typeof stop === 'string' && stopReasons.has(stop) ? stop : null;
  const event: UnidentifiedEvent = {
    schema: SCHEMA,
    source: SOURCE,
    kind: 'model-response',
    occurredAt,
    session: ref,
    response: {
      id: message.id,
      ...(typeof requestId === 'string' && requestId !== ''
        ? { requestId }
        : {}),
      vendor: 'anthropic',
      model: message.model,
      stopReason,
      complete: stopReason !== null,
      ...(typeof record.isSidechain === 'boolean'
        ? { sidechain: record.isSidechain }
        : {}),
    },
    usage,
    raw: contentFreeRaw(record),
  };
  return { kind: 'events', events: [withId(event, uuid)] };
}

/** Parse one transcript line. Unknown fields stay in `raw` rather than making the line unreadable. */
export function parseClaudeCodeLine(line: string): LineOutcome {
  if (line.trim() === '') return { kind: 'ignored', reason: 'blank' };
  let value: unknown;
  let spelling: Spelling;
  try {
    ({ value, plainInteger: spelling } = parseJson(line));
  } catch {
    return skipped('malformed-json');
  }
  const record = asObject(value);
  if (!record) return skipped('not-an-object');
  const isUsage =
    record.type === 'assistant' &&
    asObject(record.message)?.usage !== undefined;
  const isDuration =
    record.type === 'system' && record.subtype === 'turn_duration';
  if (!isUsage && !isDuration)
    return {
      kind: 'ignored',
      reason:
        record.type === 'system'
          ? `system:${reasonToken(record.subtype)}`
          : reasonToken(record.type),
    };
  if (absent(record.uuid)) return skipped('missing-uuid');
  if (!isNativeId(record.uuid)) return skipped('unsafe-identifier');
  const uuid = record.uuid;
  const occurredAt = canonicalInstant(record.timestamp);
  if (!occurredAt) return skipped('invalid-timestamp');
  const ref = session(record);
  if (typeof ref === 'string') return skipped(ref);
  if (isUsage) return modelResponse(record, occurredAt, uuid, ref, spelling);
  const durationMs = countAt(record, 'durationMs', spelling);
  if (durationMs === undefined) return skipped('invalid-duration');
  const event: UnidentifiedEvent = {
    schema: SCHEMA,
    source: SOURCE,
    kind: 'turn-duration',
    occurredAt,
    session: ref,
    turn: { id: uuid, durationMs },
    raw: contentFreeRaw(record),
  };
  return { kind: 'events', events: [withId(event, uuid)] };
}
