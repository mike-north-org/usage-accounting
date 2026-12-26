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
  readonly thread: string;
  readonly forked: boolean;
  readonly session: SessionRef;
}

function header(payload: Record<string, unknown>): Header | string {
  const thread = payload.id;
  const id = payload.session_id ?? payload.id;
  if (!isNativeId(thread) || !isNativeId(id)) return 'missing-session';
  const git = asObject(payload.git);
  const cwd = isProjectPath(payload.cwd) ? payload.cwd : undefined;
  const branch = isBranchName(git?.branch) ? git.branch : undefined;
  return {
    thread,
    forked: typeof payload.forked_from_id === 'string',
    session: {
      id,
      ...(cwd === undefined ? {} : { cwd }),
      ...(branch === undefined ? {} : { branch }),
    },
  };
}

/** A provider id, lowercased; anything else is unknown. */
function providerOf(value: unknown): string | undefined {
  return isNativeId(value) ? value.toLowerCase() : undefined;
}

/**
 * Create a parser for one rollout file, read whole and in order. The
 * `session_meta` header supplies the session, working directory, branch and
 * vendor for the rows after it.
 */
export function createCodexLineParser(): LineParser {
  let current: Header | undefined;
  let headerSeen = false;
  // Undefined until a header or settings row names it; null once it is ambiguous.
  let provider: string | undefined | null;
  // Each turn retains its latest context, including an unusable model.
  const models = new Map<string, unknown>();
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
      // The first header is the file's own; a fork then repeats its parent's.
      if (headerSeen) return { kind: 'ignored', reason: 'inherited-header' };
      // Even a malformed first header is the file's own: no later one replaces it.
      headerSeen = true;
      if (!payload) return skipped('invalid-header');
      const parsed = header(payload);
      if (typeof parsed === 'string') return skipped(parsed);
      current = parsed;
      provider = providerOf(payload.model_provider);
      return { kind: 'ignored', reason: 'session_meta' };
    }
    if (row.type === 'turn_context') {
      if (typeof payload?.turn_id === 'string' && payload.turn_id.length > 0)
        models.set(payload.turn_id, payload.model);
      return { kind: 'ignored', reason: 'turn_context' };
    }
    if (
      current &&
      payload &&
      (row.type === 'thread_settings_applied' ||
        payload.type === 'thread_settings_applied')
    ) {
      // Resuming can change the provider. Rows that do not name their thread
      // are the file's own only when it is not a fork.
      const owner = payload.thread_id;
      const named = providerOf(
        asObject(payload.thread_settings)?.model_provider_id ??
          payload.model_provider_id,
      );
      if (
        owner === current.thread ||
        (owner === undefined && !current.forked)
      ) {
        // A settings row that names no provider keeps the one already known.
        if (named !== undefined) provider = named;
      } else if (
        owner === undefined &&
        named !== undefined &&
        named !== provider
      )
        provider = null;
      return { kind: 'ignored', reason: 'thread_settings_applied' };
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
      // A fork holds its parent's usage rows; only the file's own thread counts.
      if (payload.thread_id === undefined || payload.thread_id === null)
        return skipped('missing-thread');
      if (payload.thread_id !== current.thread)
        return skipped('inherited-record');
      const model =
        payload.model ??
        (typeof payload.turn_id === 'string'
          ? models.get(payload.turn_id)
          : undefined);
      if (model === undefined || model === null)
        return skipped('missing-model');
      if (typeof provider !== 'string') return skipped('unknown-provider');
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
      if (!isNativeId(payload.response_id) || !isModelName(model))
        return skipped('unsafe-identifier');
      const event: UnidentifiedEvent = {
        schema: SCHEMA,
        source: SOURCE,
        kind: 'model-response',
        occurredAt,
        session: current.session,
        response: {
          id: payload.response_id,
          vendor: provider,
          model,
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
    // task_complete rows do not say whose turn they are; in a fork they may be the parent's.
    if (payload.thread_id !== undefined && payload.thread_id !== current.thread)
      return skipped('inherited-record');
    if (payload.thread_id === undefined && current.forked)
      return skipped('unattributable-turn');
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
