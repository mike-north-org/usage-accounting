/** Claude Code and Cowork transcript lines to parsed events (docs/spec/agent-events.md section 7). */
import {
  SCHEMA,
  asObject,
  canonicalInstant,
  isCount,
  type AgentEvent,
  type SessionRef,
  type TokenUsage,
} from './contract.js';
import type { LineOutcome } from './parse.js';
import { contentFreeRaw } from './raw.js';

const SOURCE = 'claude-code';

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function skipped(reason: string): LineOutcome {
  return { kind: 'skipped', reason };
}

function session(record: Record<string, unknown>): SessionRef | undefined {
  const id = text(record.sessionId) ?? text(record.session_id);
  if (!id) return undefined;
  const cwd = text(record.cwd);
  const branch = text(record.gitBranch);
  return {
    id,
    ...(cwd === undefined ? {} : { cwd }),
    ...(branch === undefined ? {} : { branch }),
  };
}

/** Read optional counts; a present but invalid count makes the record unreadable. */
function optionalCount(value: unknown): number | undefined | null {
  if (value === undefined) return undefined;
  return isCount(value) ? value : null;
}

function usageOf(value: unknown): TokenUsage | undefined {
  const usage = asObject(value);
  if (!usage) return undefined;
  const input = usage.input_tokens;
  const output = usage.output_tokens;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite = usage.cache_creation_input_tokens ?? 0;
  if (
    !isCount(input) ||
    !isCount(output) ||
    !isCount(cacheRead) ||
    !isCount(cacheWrite)
  )
    return undefined;
  const lifetimes = asObject(usage.cache_creation);
  const tools = asObject(usage.server_tool_use);
  const details = asObject(usage.output_tokens_details);
  if (
    (usage.cache_creation !== undefined && !lifetimes) ||
    (usage.server_tool_use !== undefined && !tools)
  )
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

function modelResponse(
  record: Record<string, unknown>,
  occurredAt: string,
  uuid: string,
  ref: SessionRef,
): LineOutcome {
  const message = asObject(record.message);
  const responseId = text(message?.id);
  const model = text(message?.model);
  if (!message || !responseId || !model) return skipped('missing-response-id');
  const usage = usageOf(message.usage);
  if (!usage) return skipped('invalid-usage');
  const stop = message.stop_reason;
  if (stop !== undefined && stop !== null && !text(stop))
    return skipped('invalid-stop-reason');
  const stopReason = text(stop) ?? null;
  const requestId = text(record.requestId);
  const event: AgentEvent = {
    schema: SCHEMA,
    id: `${SOURCE}:${uuid}`,
    source: SOURCE,
    kind: 'model-response',
    occurredAt,
    session: ref,
    response: {
      id: responseId,
      ...(requestId === undefined ? {} : { requestId }),
      vendor: 'anthropic',
      model,
      stopReason,
      complete: stopReason !== null,
      ...(typeof record.isSidechain === 'boolean'
        ? { sidechain: record.isSidechain }
        : {}),
    },
    usage,
    raw: contentFreeRaw(record),
  };
  return { kind: 'events', events: [event] };
}

/** Parse one transcript line. Unknown fields stay in `raw` rather than making the line unreadable. */
export function parseClaudeCodeLine(line: string): LineOutcome {
  if (line.trim() === '') return { kind: 'ignored', reason: 'blank' };
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return skipped('malformed-json');
  }
  const record = asObject(value);
  if (!record) return skipped('not-an-object');
  const type = text(record.type) ?? 'untyped';
  const isUsage =
    type === 'assistant' && asObject(record.message)?.usage !== undefined;
  const isDuration = type === 'system' && record.subtype === 'turn_duration';
  if (!isUsage && !isDuration)
    return {
      kind: 'ignored',
      reason: type === 'system' ? `system:${String(record.subtype)}` : type,
    };
  const uuid = text(record.uuid);
  if (!uuid) return skipped('missing-uuid');
  const occurredAt = canonicalInstant(record.timestamp);
  if (!occurredAt) return skipped('invalid-timestamp');
  const ref = session(record);
  if (!ref) return skipped('missing-session');
  if (isUsage) return modelResponse(record, occurredAt, uuid, ref);
  if (!isCount(record.durationMs)) return skipped('invalid-duration');
  return {
    kind: 'events',
    events: [
      {
        schema: SCHEMA,
        id: `${SOURCE}:${uuid}`,
        source: SOURCE,
        kind: 'turn-duration',
        occurredAt,
        session: ref,
        turn: { id: uuid, durationMs: record.durationMs },
        raw: contentFreeRaw(record),
      },
    ],
  };
}
