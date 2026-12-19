/** Translate GitHub Actions job observations into unpriced accounting inputs. */
import {
  activityId,
  AccountingError,
  Decimal,
  instant,
  sourceId,
} from '@usage-accounting/core';
import type {
  MeterRegistry,
  RecordInput,
  SourceContext,
} from '@usage-accounting/core';
import { createHash } from 'node:crypto';
import { listJobs } from './http.js';
import type { ListOptions, ListResult } from './http.js';

export type { ListOptions } from './http.js';

/** Read a repository and submit complete observations to a caller-owned sink. */
export async function readRepository(
  options: ListOptions,
  source: RecordSink,
): Promise<
  | { kind: 'complete'; summary: ReadSummary }
  | Extract<ListResult, { kind: 'rate-limited' }>
> {
  const result = await listJobs(options);
  if (result.kind === 'rate-limited') return result;
  return {
    kind: 'complete',
    summary: await readObservations(result.jobs, source),
  };
}
import { dimensions, meters, names } from '@usage-accounting/vocabulary-ci';

/** Request context supplies the repository and the attempt omitted from job records. */
export interface JobContext {
  owner: string;
  repository: string;
  runId: number;
  attempt: number;
  pullRequests?: number[];
}

/** A native job is either usable evidence or a visible coverage gap. */
export type ParseResult =
  { kind: 'record'; input: RecordInput } | { kind: 'skip'; reason: string };

/** Expose the source's measurement definition to the composer's registry. */
export function registerMeters(registry: MeterRegistry): void {
  for (const meter of meters) registry.register(meter);
}

/** The composer may wrap both writes to price creation and replacement facts. */
export type RecordSink = Pick<SourceContext, 'record' | 'correct' | 'line'>;

/** Summarize successful observations and visible coverage or attribution gaps. */
export interface ReadSummary {
  recorded: number;
  superseded: number;
  conflictingHints: number;
  conflictingActivities: string[];
  skipped: Record<string, number>;
}

/** Hash posting inputs without placing attribution values in facts. */
function postingAlias(input: RecordInput): ReturnType<typeof activityId> {
  const hash = createHash('sha256')
    .update(JSON.stringify(input.hints))
    .digest('hex');
  return activityId(`${input.id}/posting/${hash}`);
}

/** Evidence orders complete observations by a canonical facts tuple. */
function observationKey(input: RecordInput): string {
  return JSON.stringify([
    input.facts.occurredAt,
    input.facts.measurements.map((m) => [m.meter, m.value.toString()]),
    input.facts.dimensions,
  ]);
}

/** Extract only evidence written by this reader version. */
function readKey(ref: string | undefined): string | undefined {
  try {
    const data: unknown = JSON.parse(ref ?? '');
    if (
      data &&
      typeof data === 'object' &&
      'version' in data &&
      data.version === 1 &&
      'key' in data &&
      typeof data.key === 'string'
    ) {
      const tuple: unknown = JSON.parse(data.key);
      if (
        !Array.isArray(tuple) ||
        tuple.length !== 3 ||
        typeof tuple[0] !== 'string' ||
        !Array.isArray(tuple[1]) ||
        tuple[1].length !== 1 ||
        !Array.isArray(tuple[1][0]) ||
        tuple[1][0][0] !== names.wallSeconds ||
        typeof tuple[1][0][1] !== 'string' ||
        !/^(0|[1-9][0-9]*)$/.test(tuple[1][0][1]) ||
        !tuple[2] ||
        typeof tuple[2] !== 'object' ||
        Array.isArray(tuple[2]) ||
        JSON.stringify(tuple) !== data.key
      )
        return undefined;
      instant(tuple[0]);
      const dims = tuple[2] as Record<string, unknown>;
      if (
        Object.keys(dims).sort().join(',') !==
          'os,runner-class,runner-vendor' ||
        Object.values(dims).some(
          (value) => typeof value !== 'string' || !safe(value),
        )
      )
        return undefined;
      return data.key;
    }
  } catch {
    /* Unknown evidence cannot be reconciled safely. */
  }
  return undefined;
}

/** Reconcile observations while preserving the first posting and retrying revision races. */
export async function readObservations(
  observations:
    | Iterable<{ job: unknown; context: JobContext }>
    | AsyncIterable<{ job: unknown; context: JobContext }>,
  source: RecordSink,
): Promise<ReadSummary> {
  const summary: ReadSummary = {
    recorded: 0,
    superseded: 0,
    conflictingHints: 0,
    conflictingActivities: [],
    skipped: {},
  };
  for await (const { job, context } of observations) {
    const parsed = parseJob(job, context);
    if (parsed.kind === 'skip') {
      summary.skipped[parsed.reason] =
        (summary.skipped[parsed.reason] ?? 0) + 1;
      continue;
    }
    const input = parsed.input;
    const existing = await source.line(input.id);
    if (existing && readKey(existing.facts.evidence[0]?.ref) === undefined) {
      summary.skipped['unsupported-evidence'] =
        (summary.skipped['unsupported-evidence'] ?? 0) + 1;
      continue;
    }
    const key = observationKey(input);
    const alias = postingAlias(input);
    const facts = {
      ...input.facts,
      evidence: [
        {
          source: sourceId('github-actions:workflow-jobs'),
          ref: JSON.stringify({ version: 1, key }),
        },
      ],
    };
    const outcome = await source.record({ ...input, aliases: [alias], facts });
    if (outcome.status === 'ambiguous')
      throw new Error('Ambiguous activity identity');
    let current = outcome.line;
    let conflict = false;
    for (;;) {
      const previous = readKey(current.facts.evidence[0]?.ref);
      if (previous === undefined)
        throw new Error('Unsupported observation evidence');
      if (!conflict && !current.aliases.includes(alias)) {
        conflict = true;
        summary.conflictingHints++;
        if (!summary.conflictingActivities.includes(current.id))
          summary.conflictingActivities.push(current.id);
      }
      if (key <= previous) {
        if (outcome.status === 'created') summary.recorded++;
        else summary.superseded++;
        break;
      }
      const revision = current.revision + 1;
      const correctionKey = createHash('sha256')
        .update(JSON.stringify([revision, key]))
        .digest('hex');
      try {
        await source.correct({
          lineId: current.id,
          revision,
          correctionKey,
          facts,
        });
        summary.recorded++;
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
      }
    }
  }
  return summary;
}

/** Reject unsafe identifiers rather than copying arbitrary text to the books. */
function safe(value: string): boolean {
  return value.length <= 100 && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

/** Whole-second UTC timestamps prevent silent rounding of observed duration. */
function seconds(value: unknown): number | undefined {
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)
  )
    return undefined;
  const time = Date.parse(value);
  if (
    !Number.isFinite(time) ||
    new Date(time).toISOString() !== value.replace('Z', '.000Z')
  )
    return undefined;
  return time / 1000;
}

/** Parse only the documented fields needed to identify and measure a job. */
export function parseJob(value: unknown, context: JobContext): ParseResult {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { kind: 'skip', reason: 'malformed-record' };
  const job = value as Record<string, unknown>;
  if (job.status !== 'completed') return { kind: 'skip', reason: 'incomplete' };
  if (job.conclusion === 'skipped') return { kind: 'skip', reason: 'skipped' };
  if (
    typeof job.conclusion !== 'string' ||
    ![
      'success',
      'failure',
      'cancelled',
      'neutral',
      'timed_out',
      'action_required',
      'stale',
      'startup_failure',
    ].includes(job.conclusion)
  )
    return { kind: 'skip', reason: 'invalid-conclusion' };
  const start = seconds(job.started_at);
  const end = seconds(job.completed_at);
  if (start === undefined || end === undefined || end < start)
    return { kind: 'skip', reason: 'invalid-timestamp' };
  if (
    !safe(context.owner) ||
    !safe(context.repository) ||
    !Number.isSafeInteger(context.runId) ||
    context.runId <= 0 ||
    !Number.isSafeInteger(context.attempt) ||
    context.attempt <= 0 ||
    !Number.isSafeInteger(job.id) ||
    (job.id as number) <= 0 ||
    job.run_id !== context.runId
  )
    return { kind: 'skip', reason: 'invalid-identity' };
  const repo = `${context.owner.toLowerCase()}/${context.repository.toLowerCase()}`;
  const native = `${repo}/${String(job.id)}/${String(context.attempt)}`;
  const at = instant(job.started_at as string);
  const labels = Array.isArray(job.labels)
    ? job.labels
        .filter((x): x is string => typeof x === 'string' && safe(x))
        .sort()
    : [];
  const thirdParty = labels.find((label) => /^buildjet-/i.test(label));
  const runnerClass =
    thirdParty ??
    labels.find((label) => /^(ubuntu|windows|macos)-/i.test(label)) ??
    'unknown';
  const vendor = thirdParty
    ? 'buildjet'
    : labels.includes('self-hosted')
      ? 'self-hosted'
      : runnerClass !== 'unknown'
        ? 'github-hosted'
        : 'unknown';
  const os =
    /^ubuntu-/i.test(runnerClass) ||
    /^buildjet-.*-ubuntu-/i.test(runnerClass) ||
    labels.includes('Linux')
      ? 'linux'
      : /^windows-/i.test(runnerClass) || labels.includes('Windows')
        ? 'windows'
        : /^macos-/i.test(runnerClass) || labels.includes('macOS')
          ? 'macos'
          : 'unknown';
  const metadata: Array<{ kind: string; value: string; at: typeof at }> = [];
  if (
    typeof job.head_branch === 'string' &&
    job.head_branch.length <= 255 &&
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(job.head_branch) &&
    !job.head_branch.includes('..') &&
    !job.head_branch.includes('//')
  )
    metadata.push({
      kind: 'github-actions:branch',
      value: job.head_branch,
      at,
    });
  if (
    typeof job.head_sha === 'string' &&
    /^[a-fA-F0-9]{40}$/.test(job.head_sha)
  )
    metadata.push({
      kind: 'github-actions:commit',
      value: job.head_sha.toLowerCase(),
      at,
    });
  if (
    typeof job.workflow_name === 'string' &&
    job.workflow_name.length <= 100 &&
    /^[A-Za-z0-9][A-Za-z0-9 ._-]*$/.test(job.workflow_name)
  )
    metadata.push({
      kind: 'github-actions:workflow',
      value: job.workflow_name,
      at,
    });
  for (const number of [...new Set(context.pullRequests ?? [])].sort(
    (a, b) => a - b,
  ))
    if (Number.isSafeInteger(number) && number > 0)
      metadata.push({
        kind: 'github-actions:pull-request',
        value: String(number),
        at,
      });
  const input: RecordInput = {
    id: activityId(`github-actions:${native}`),
    hints: [
      { kind: 'github-actions:repository', value: repo, at },
      { kind: 'github-actions:run', value: String(context.runId), at },
      ...metadata,
    ],
    facts: {
      occurredAt: at,
      evidence: [
        { source: sourceId('github-actions:workflow-jobs'), ref: native },
      ],
      measurements: [
        { meter: names.wallSeconds, value: Decimal.parse(String(end - start)) },
      ],
      dimensions: {
        [dimensions.runnerVendor]: vendor,
        [dimensions.runnerClass]: runnerClass,
        [dimensions.os]: os,
      },
      cost: { kind: 'unknown', reason: 'not priced by source' },
      funding: { kind: 'unknown', reason: 'not observed' },
      evidenceRank: 1,
    },
  };
  return {
    kind: 'record',
    input: {
      ...input,
      aliases: [postingAlias(input)],
      facts: {
        ...input.facts,
        evidence: [
          {
            source: sourceId('github-actions:workflow-jobs'),
            ref: JSON.stringify({ version: 1, key: observationKey(input) }),
          },
        ],
      },
    },
  };
}
