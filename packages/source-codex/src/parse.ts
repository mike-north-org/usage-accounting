/** Interpret Codex rollout rows without copying transcript content. */
import { Decimal, activityId, instant, sourceId } from '@usage-accounting/core';
import type { Instant, RecordInput } from '@usage-accounting/core';
import { dimensions, names } from '@usage-accounting/vocabulary-model-usage';

/** The evidence source this reader writes under. */
export const SOURCE = sourceId('codex:session-log');

/** An observation ready to record, or the reason a row yields none. */
export type ParseResult =
  | {
      readonly kind: 'record';
      readonly input: RecordInput;
      /** Labels the rollout carried whose values are not usable, by name. */
      readonly omitted: readonly string[];
    }
  | { readonly kind: 'skip'; readonly reason: string };

type Row = Record<string, unknown>;

/** Session facts from the rollout's own header, applied to the rows after it. */
interface Header {
  readonly thread: string;
  readonly session: unknown;
  readonly provider: unknown;
  readonly forked: boolean;
  readonly attribution: readonly { kind: string; value: string }[];
  readonly omitted: readonly string[];
}

const usageFields = [
  'input_tokens',
  'cached_input_tokens',
  'cache_write_input_tokens',
  'output_tokens',
  'reasoning_output_tokens',
] as const;

/** A provider the rollout names without saying for which thread; no usable label. */
const ambiguous = Symbol('ambiguous provider');

const skip = (reason: string): ParseResult => ({ kind: 'skip', reason });

function object(value: unknown): Row | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Row)
    : undefined;
}

/** Native identifiers are bounded single ASCII tokens, never free text. */
function identifier(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
  );
}

/** Gateways issue long opaque response IDs, so only free text is excluded. */
function responseId(value: unknown): value is string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,1024}$/.test(value);
}

/** Model names may also be qualified by a provider path. */
function modelName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    /^@?[A-Za-z0-9][A-Za-z0-9._:/@-]*$/.test(value)
  );
}

/** An absolute POSIX or Windows path on one line; spaces are ordinary in paths. */
function absolutePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 1024 &&
    /^(?:\/|\\\\|[A-Za-z]:[\\/])/.test(value) &&
    !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  );
}

/** The rules of `git check-ref-format` for a branch name. */
function branchName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 255 &&
    !/[\s\p{Cc}~^:?*[\\]|\.\.|@\{|\/\/|^[-/]|[/.]$|^@$/u.test(value) &&
    !value
      .split('/')
      .some((part) => part.startsWith('.') || part.endsWith('.lock'))
  );
}

function commitHash(value: unknown): value is string {
  return (
    typeof value === 'string' && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(value)
  );
}

function parseHeader(payload: Row | undefined): Header | undefined {
  if (!payload || !identifier(payload.id)) return undefined;
  const git = object(payload.git);
  const attribution: { kind: string; value: string }[] = [];
  const omitted: string[] = [];
  const candidates: [string, unknown, (value: unknown) => value is string][] = [
    ['project', payload.cwd, absolutePath],
    ['branch', git?.branch, branchName],
    ['commit', git?.commit_hash, commitHash],
  ];
  for (const [name, value, valid] of candidates) {
    if (value === undefined || value === null) continue;
    if (valid(value)) attribution.push({ kind: `codex:${name}`, value });
    else omitted.push(name);
  }
  return {
    thread: payload.id,
    session: payload.session_id ?? payload.id,
    provider: payload.model_provider,
    forked: typeof payload.forked_from_id === 'string',
    attribution,
    omitted,
  };
}

/** Read counts from their literals, so a rounded number is never recorded. */
function exactCounts(line: string): number[] | undefined {
  const inexact = new WeakMap<object, Set<string>>();
  const row = object(
    JSON.parse(
      line,
      function (
        this: object,
        key: string,
        item: unknown,
        context?: { source?: string },
      ) {
        if (
          typeof item === 'number' &&
          !/^(?:0|[1-9][0-9]*)$/.test(context?.source ?? '')
        )
          inexact.set(this, (inexact.get(this) ?? new Set()).add(key));
        return item;
      },
    ) as unknown,
  );
  const usage = object(object(row?.payload)?.usage);
  if (!usage) return undefined;
  const counts: number[] = [];
  for (const field of usageFields) {
    // Rollouts written before cache writes were reported lack this counter.
    const value =
      field === 'cache_write_input_tokens' ? (usage[field] ?? 0) : usage[field];
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      inexact.get(usage)?.has(field)
    )
      return undefined;
    counts.push(value);
  }
  return counts;
}

function parseUsage(
  line: string,
  row: Row,
  payload: Row,
  header: Header,
  provider: unknown,
  model: unknown,
): ParseResult {
  if (payload.response_id === undefined || payload.thread_id === undefined)
    return skip('missing-native-id');
  if (!responseId(payload.response_id) || !identifier(payload.thread_id))
    return skip('unsafe-identifier');
  // A fork can begin with its parent's rows; the parent's own rollout has them.
  if (payload.thread_id !== header.thread) return skip('inherited-record');
  const session = payload.session_id ?? header.session;
  if (!identifier(session)) return skip('unsafe-identifier');
  // Losing a label is better than losing the usage it describes.
  const omitted = [...header.omitted];
  const labels: Record<string, string> = {};
  if (identifier(provider)) labels[dimensions.vendor] = provider;
  else if (provider !== undefined && provider !== null) omitted.push('vendor');
  if (modelName(model)) labels[dimensions.model] = model;
  else if (model !== undefined && model !== null) omitted.push('model');
  let at: Instant;
  try {
    at = instant(row.timestamp as string);
  } catch {
    return skip('malformed-record');
  }
  const counts = exactCounts(line);
  if (!counts) return skip('invalid-usage');
  const [input = 0, cached = 0, written = 0, output = 0, reasoning = 0] =
    counts;
  // Cached and written tokens are disjoint parts of input; reasoning of output.
  const ordinary = input - cached - written;
  if (ordinary < 0 || reasoning > output) return skip('invalid-usage');
  const local = [payload.thread_id, payload.response_id]
    .map(encodeURIComponent)
    .join('/');
  return {
    kind: 'record',
    omitted,
    input: {
      id: activityId(`codex:${local}`),
      hints: [
        { kind: 'codex:session', value: session },
        ...header.attribution,
      ].map((hint) => ({ ...hint, at })),
      facts: {
        occurredAt: at,
        measurements: (
          [
            [names.input, ordinary],
            [names.cacheRead, cached],
            // Zero is also what a rollout reports when the provider says nothing.
            ...(written === 0 ? [] : [[names.cacheWrite, written] as const]),
            [names.output, output],
            [names.reasoning, reasoning],
          ] as const
        ).map(([meter, value]) => ({
          meter,
          value: Decimal.parse(String(value)),
        })),
        dimensions: labels,
        cost: { kind: 'unknown', reason: 'not priced by source' },
        funding: { kind: 'unknown', reason: 'not observed' },
        evidence: [{ source: SOURCE, ref: local }],
        evidenceRank: 1,
      },
    },
  };
}

/** Input plus output, loosely: this only detects usage no record explains. */
function spent(usage: unknown): number | undefined {
  const { input_tokens: input, output_tokens: output } = object(usage) ?? {};
  return typeof input === 'number' && typeof output === 'number'
    ? input + output
    : undefined;
}

/**
 * Create a parser for one rollout, fed its lines in file order. The first
 * `session_meta` row is the rollout's own header; later ones, such as a fork
 * parent's, do not replace it.
 */
export function createRolloutParser(): (line: string) => ParseResult {
  let header: Header | undefined;
  let headerSeen = false;
  let provider: unknown;
  // Context is scoped by turn and retained even when its model is unusable.
  const models = new Map<string, unknown>();
  // The running counter's last value, and the records seen since then.
  let counter = 0;
  let explained = 0;
  return (line) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return skip('malformed-json');
    }
    const row = object(value);
    if (!row || typeof row.type !== 'string') return skip('malformed-record');
    const payload = object(row.payload);
    if (row.type === 'session_meta') {
      if (headerSeen) return skip('context-record');
      headerSeen = true;
      header = parseHeader(payload);
      provider = header?.provider;
      return skip(header ? 'context-record' : 'malformed-context');
    }
    if (row.type === 'turn_context') {
      if (typeof payload?.turn_id === 'string' && payload.turn_id.length > 0)
        models.set(payload.turn_id, payload.model);
      return skip('context-record');
    }
    if (row.type === 'token_usage_record') {
      if (!payload) return skip('malformed-record');
      // Skipped records count too: their own skip already shows them.
      explained += spent(payload.usage) ?? 0;
      if (!header) return skip('missing-session');
      const model =
        payload.model ??
        (typeof payload.turn_id === 'string'
          ? models.get(payload.turn_id)
          : undefined);
      return parseUsage(line, row, payload, header, provider, model);
    }
    if (row.type !== 'event_msg' || !payload) return skip('unsupported-type');
    if (payload.type === 'token_count' && object(payload.info)) {
      // A record is written before the counter that includes it. Growth beyond
      // the records is usage that cannot be tied to a response.
      const total = spent(object(payload.info)?.total_token_usage);
      const covered = total !== undefined && total - counter <= explained;
      counter = total ?? counter;
      explained = 0;
      return skip(covered ? 'unsupported-type' : 'cumulative-usage');
    }
    if (payload.type === 'raw_response_completed' && object(payload.guardian))
      return skip('guardian-usage');
    if (payload.type === 'thread_settings_applied' && header) {
      // Resuming can change the provider. A fork also holds its parent's rows,
      // and older rows do not say whose they are.
      const owner = payload.thread_id ?? undefined;
      const settings = object(payload.thread_settings);
      if (owner === header.thread || (owner === undefined && !header.forked))
        provider = settings?.model_provider_id;
      else if (owner === undefined && settings?.model_provider_id !== provider)
        provider = ambiguous;
      return skip('context-record');
    }
    return skip('unsupported-type');
  };
}
