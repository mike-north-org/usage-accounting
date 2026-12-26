/** Codex rollout lines to parsed events (docs/spec/agent-events.md section 8). */
import { createHash } from 'node:crypto';
import {
  SCHEMA,
  asObject,
  canonicalInstant,
  canonicalJson,
  isBranchName,
  isCount,
  isModelName,
  isNativeId,
  isProjectPath,
  type AgentEvent,
  type SessionRef,
  type UnidentifiedEvent,
} from './contract.js';
import type { LineOutcome, LineParser } from './parse.js';
import { contentFreeRaw } from './raw.js';

const SOURCE = 'codex';

function skipped(reason: string): LineOutcome {
  return { kind: 'skipped', reason };
}

/** Rollout timestamps may carry more than millisecond precision; extra digits are truncated. */
function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const match = /^(.{19})(?:\.(\d+))?Z$/.exec(value);
  if (!match) return undefined;
  return canonicalInstant(
    `${match[1] ?? ''}.${(match[2] ?? '').slice(0, 3).padEnd(3, '0')}Z`,
  );
}

function withId(event: UnidentifiedEvent, local: string): AgentEvent {
  const digest = createHash('sha256')
    .update(canonicalJson(event))
    .digest('hex')
    .slice(0, 16);
  return { ...event, id: `${SOURCE}:${local}/${digest}` };
}

/** Session facts from the rollout header that later rows need. */
interface Header {
  readonly session: SessionRef;
  readonly vendor: string;
}

function header(payload: Record<string, unknown>): Header | string {
  const id = payload.session_id ?? payload.id;
  if (!isNativeId(id)) return 'missing-session';
  const git = asObject(payload.git);
  const cwd = isProjectPath(payload.cwd) ? payload.cwd : undefined;
  const branch = isBranchName(git?.branch) ? git.branch : undefined;
  const provider = payload.model_provider;
  return {
    session: {
      id,
      ...(cwd === undefined ? {} : { cwd }),
      ...(branch === undefined ? {} : { branch }),
    },
    vendor: isNativeId(provider) ? provider.toLowerCase() : 'openai',
  };
}

/**
 * Create a parser for one rollout file, read whole and in order. The
 * `session_meta` header supplies the session, working directory, branch and
 * vendor for the rows after it.
 */
export function createCodexLineParser(): LineParser {
  let current: Header | undefined;
  return (line) => {
    if (line.trim() === '') return { kind: 'ignored', reason: 'blank' };
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return skipped('malformed-json');
    }
    const row = asObject(value);
    if (!row) return skipped('not-an-object');
    const payload = asObject(row.payload);
    if (row.type === 'session_meta') {
      if (!payload) return skipped('invalid-header');
      const parsed = header(payload);
      if (typeof parsed === 'string') return skipped(parsed);
      if (current && current.session.id !== parsed.session.id)
        return skipped('conflicting-header');
      current = parsed;
      return { kind: 'ignored', reason: 'session_meta' };
    }
    const isUsage = row.type === 'token_usage_record';
    const isComplete =
      row.type === 'event_msg' && payload?.type === 'task_complete';
    if (!isUsage && !isComplete)
      return {
        kind: 'ignored',
        reason:
          typeof row.type === 'string' && /^[a-z_]{1,32}$/.test(row.type)
            ? row.type
            : 'other',
      };
    if (!payload) return skipped('invalid-payload');
    const occurredAt = timestamp(row.timestamp);
    if (!occurredAt) return skipped('invalid-timestamp');
    if (!current) return skipped('missing-session');
    if (isUsage) {
      const rowSession = payload.session_id;
      if (rowSession !== undefined && rowSession !== current.session.id)
        return skipped('conflicting-session');
      const usage = asObject(payload.usage);
      const counts = [
        'input_tokens',
        'cached_input_tokens',
        'output_tokens',
        'reasoning_output_tokens',
      ].map((key) => usage?.[key]);
      const write = usage?.cache_write_input_tokens ?? 0;
      if (!counts.every(isCount) || !isCount(write))
        return skipped('invalid-usage');
      const [input, cached, output, reasoning] = counts;
      if (
        (cached ?? 0) + write > (input ?? 0) ||
        (reasoning ?? 0) > (output ?? 0)
      )
        return skipped('invalid-usage');
      if (!isNativeId(payload.response_id) || !isModelName(payload.model))
        return skipped('unsafe-identifier');
      const event: UnidentifiedEvent = {
        schema: SCHEMA,
        source: SOURCE,
        kind: 'model-response',
        occurredAt,
        session: current.session,
        response: {
          id: payload.response_id,
          vendor: current.vendor,
          model: payload.model,
          stopReason: null,
          complete: true,
        },
        usage: {
          // Provisional: native input is taken to include cached reads and cache
          // writes (total_tokens = input_tokens + output_tokens); the contract's
          // classes are disjoint.
          input: (input ?? 0) - (cached ?? 0) - write,
          output: output ?? 0,
          cacheRead: cached ?? 0,
          cacheWrite: write,
          reasoningOutput: reasoning ?? 0,
        },
        raw: contentFreeRaw(row),
      };
      return {
        kind: 'events',
        events: [withId(event, payload.response_id)],
      };
    }
    if (!isNativeId(payload.turn_id)) return skipped('unsafe-identifier');
    if (!isCount(payload.duration_ms)) return skipped('invalid-duration');
    const event: UnidentifiedEvent = {
      schema: SCHEMA,
      source: SOURCE,
      kind: 'turn-duration',
      occurredAt,
      session: current.session,
      turn: { id: payload.turn_id, durationMs: payload.duration_ms },
      raw: contentFreeRaw(row),
    };
    return {
      kind: 'events',
      events: [withId(event, `turn/${payload.turn_id}`)],
    };
  };
}
