/** Claude Code and Cowork transcript lines to parsed events (docs/spec/agent-events.md section 7). */
import { createHash } from 'node:crypto';
import {
  SCHEMA,
  asObject,
  canonicalInstant,
  isCount,
  isModelName,
  isNativeId,
  isStopReason,
  type AgentEvent,
  type SessionRef,
  type TokenUsage,
  type UnidentifiedEvent,
} from './contract.js';
import type { LineOutcome } from './parse.js';
import { contentFreeRaw } from './raw.js';

const SOURCE = 'claude-code';

/** Parse JSON; an integer-valued number whose text is not an integer literal is kept as text so it can never pass as a count. */
function parseJson(line: string): unknown {
  return JSON.parse(
    line,
    (_key, value: unknown, context?: { source?: string }): unknown => {
      if (
        typeof value === 'number' &&
        Number.isInteger(value) &&
        context?.source !== undefined &&
        !/^-?(?:0|[1-9][0-9]*)$/.test(context.source)
      )
        return { $nonCanonicalNumber: context.source.slice(0, 64) };
      return value;
    },
  );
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

/** Plain bounded text without control characters. */
function plain(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 1024 &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

/** The session, or a skip reason. `cwd` and branch are kept only when they are plain bounded text. */
function session(record: Record<string, unknown>): SessionRef | string {
  const id = record.sessionId ?? record.session_id;
  if (absent(id)) return 'missing-session';
  if (!isNativeId(id)) return 'unsafe-identifier';
  const cwd = plain(record.cwd) ? record.cwd : undefined;
  const branch = plain(record.gitBranch) ? record.gitBranch : undefined;
  return {
    id,
    ...(cwd === undefined ? {} : { cwd }),
    ...(branch === undefined ? {} : { branch }),
  };
}

/** Read an optional count; a present but invalid count makes the record unreadable. */
function optionalCount(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return isCount(value) ? value : null;
}

/** An optional container; null means absent, any other non-object is invalid. */
function optionalObject(
  value: unknown,
): Record<string, unknown> | undefined | null {
  if (value === undefined || value === null) return undefined;
  return asObject(value) ?? null;
}

function usageOf(value: unknown): TokenUsage | undefined {
  const usage = asObject(value);
  if (!usage) return undefined;
  const { input_tokens: input, output_tokens: output } = usage;
  const cacheRead = usage.cache_read_input_tokens;
  const cacheWrite = usage.cache_creation_input_tokens;
  if (
    !isCount(input) ||
    !isCount(output) ||
    !isCount(cacheRead) ||
    !isCount(cacheWrite)
  )
    return undefined;
  const lifetimes = optionalObject(usage.cache_creation);
  const tools = optionalObject(usage.server_tool_use);
  const details = optionalObject(usage.output_tokens_details);
  if (lifetimes === null || tools === null || details === null)
    return undefined;
  const optional = {
    cacheWrite5m: optionalCount(lifetimes?.ephemeral_5m_input_tokens),
    cacheWrite1h: optionalCount(lifetimes?.ephemeral_1h_input_tokens),
    reasoningOutput: optionalCount(details?.thinking_tokens),
    webSearchRequests: optionalCount(tools?.web_search_requests),
    webFetchRequests: optionalCount(tools?.web_fetch_requests),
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
    .update(JSON.stringify(event))
    .digest('hex')
    .slice(0, 16);
  return { ...event, id: `${SOURCE}:${uuid}/${digest}` };
}

function modelResponse(
  record: Record<string, unknown>,
  occurredAt: string,
  uuid: string,
  ref: SessionRef,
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
  const usage = usageOf(message.usage);
  if (!usage) return skipped('invalid-usage');
  const stop = message.stop_reason;
  if (stop !== undefined && stop !== null && !isStopReason(stop))
    return skipped('invalid-stop-reason');
  const stopReason = isStopReason(stop) ? stop : null;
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
  try {
    value = parseJson(line);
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
  if (isUsage) return modelResponse(record, occurredAt, uuid, ref);
  if (!isCount(record.durationMs)) return skipped('invalid-duration');
  const event: UnidentifiedEvent = {
    schema: SCHEMA,
    source: SOURCE,
    kind: 'turn-duration',
    occurredAt,
    session: ref,
    turn: { id: uuid, durationMs: record.durationMs },
    raw: contentFreeRaw(record),
  };
  return { kind: 'events', events: [withId(event, uuid)] };
}
