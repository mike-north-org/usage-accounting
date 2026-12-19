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
  ActivityFacts,
  RecordInput,
  SourceContext,
} from '@usage-accounting/core';
import { createHash } from 'node:crypto';
import { listJobs, validRepository } from './http.js';
import type { ListOptions, ListResult } from './http.js';

export type { ListOptions } from './http.js';

/** Read a repository and submit complete observations to a caller-owned sink. */
export async function readRepository(
  options: ListOptions,
  source: RecordSink,
): Promise<
  | { kind: 'complete'; summary: ReadSummary }
  | Exclude<ListResult, { kind: 'complete' }>
> {
  const result = await listJobs(options);
  if (result.kind !== 'complete') return result;
  return {
    kind: 'complete',
    summary: await readObservations(result.jobs, source),
  };
}
import { dimensions, meters, names } from '@usage-accounting/vocabulary-ci';

/** Digest of the observed label set; a disagreement remains unknown on replay. */
const labelDigest = 'github-actions:label-digest';

/** Request context supplies the repository and the attempt omitted from job records. */
export interface JobContext {
  /** Visibility observed on the workflow run's repository. */
  repositoryVisibility?: 'public' | 'private' | 'unknown';
  owner: string;
  repository: string;
  repositoryId: number;
  runId: number;
  attempt: number;
  pullRequests?: number[];
  workflowId?: number;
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
function hintKey(hints: RecordInput['hints']): string {
  return JSON.stringify(hints.map(({ kind, value, at }) => [kind, value, at]));
}

/** Hash posting inputs without placing attribution values in facts. */
function postingAlias(input: RecordInput): ReturnType<typeof activityId> {
  const hash = createHash('sha256').update(hintKey(input.hints)).digest('hex');
  return activityId(`${input.id}/posting/${hash}`);
}

/** Project only the facts owned by this reader, in a stable field order. */
function observationKey(input: RecordInput): string {
  const facts = input.facts;
  return JSON.stringify([
    facts.occurredAt,
    facts.measurements
      .filter((m) => m.meter === names.wallSeconds)
      .map((m) => [m.meter, m.value.toString()]),
    [
      facts.dimensions[dimensions.runnerVendor],
      facts.dimensions[dimensions.runnerClass],
      facts.dimensions[dimensions.os],
      facts.dimensions[dimensions.repositoryVisibility],
      facts.dimensions[labelDigest],
    ],
  ]);
}

/** Later event time wins, then larger exact duration, then canonical dimensions. */
function compareFacts(a: ActivityFacts, b: ActivityFacts): number {
  if (a.occurredAt !== b.occurredAt)
    return a.occurredAt > b.occurredAt ? 1 : -1;
  const leftDuration = a.measurements.find(
    (m) => m.meter === names.wallSeconds,
  )?.value;
  const rightDuration = b.measurements.find(
    (m) => m.meter === names.wallSeconds,
  )?.value;
  if (!leftDuration || !rightDuration) throw new Error('Missing wall time');
  const duration = leftDuration.compare(rightDuration);
  if (duration !== 0) return duration;
  const left = JSON.stringify([
    a.dimensions[dimensions.runnerVendor],
    a.dimensions[dimensions.runnerClass],
    a.dimensions[dimensions.os],
  ]);
  const right = JSON.stringify([
    b.dimensions[dimensions.runnerVendor],
    b.dimensions[dimensions.runnerClass],
    b.dimensions[dimensions.os],
  ]);
  return left === right ? 0 : left > right ? 1 : -1;
}

/** Extract only evidence written by this reader version. */
function readKey(facts: ActivityFacts, id: string): string | undefined {
  try {
    const ref = facts.evidence[0]?.ref;
    const data: unknown = JSON.parse(ref ?? '');
    if (facts.evidence[0]?.source !== sourceId('github-actions:workflow-jobs'))
      return undefined;
    if (
      data &&
      typeof data === 'object' &&
      'version' in data &&
      data.version === 2 &&
      'job' in data &&
      typeof data.job === 'string' &&
      /^[1-9][0-9]*$/.test(data.job) &&
      'attempt' in data &&
      typeof data.attempt === 'string' &&
      /^[1-9][0-9]*$/.test(data.attempt) &&
      id.endsWith(`/${data.job}/${data.attempt}`) &&
      JSON.stringify({ version: 2, job: data.job, attempt: data.attempt }) ===
        ref
    ) {
      const key = observationKey({ facts } as RecordInput);
      const tuple: unknown = JSON.parse(key);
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
        !Array.isArray(tuple[2]) ||
        tuple[2].length !== 5 ||
        tuple[2].some(
          (value: unknown) => typeof value !== 'string' || !safe(value),
        ) ||
        JSON.stringify(tuple) !== key
      )
        return undefined;
      instant(tuple[0]);
      return key;
    }
  } catch {
    /* Unknown evidence cannot be reconciled safely. */
  }
  return undefined;
}

/** Capture one yielded observation without allowing malformed data to abort its batch. */
function captureObservation(observation: {
  job: unknown;
  context: JobContext;
}): ParseResult {
  try {
    const input: unknown = observation;
    if (!input || typeof input !== 'object') throw new Error();
    return parseJob(observation.job, observation.context);
  } catch {
    return { kind: 'skip', reason: 'malformed-record' };
  }
}

/** Capture synchronous batches before the first ledger operation; streams are captured on arrival. */
async function* capturedObservations(
  observations:
    | Iterable<{ job: unknown; context: JobContext }>
    | AsyncIterable<{ job: unknown; context: JobContext }>,
): AsyncIterable<ParseResult> {
  if (Symbol.iterator in observations) {
    const captured = Array.from(
      observations as Iterable<{ job: unknown; context: JobContext }>,
      captureObservation,
    );
    yield* captured;
  } else {
    for await (const observation of observations)
      yield captureObservation(observation);
  }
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
  for await (const parsed of capturedObservations(observations)) {
    if (parsed.kind === 'skip') {
      summary.skipped[parsed.reason] =
        (summary.skipped[parsed.reason] ?? 0) + 1;
      continue;
    }
    const input = parsed.input;
    const existing = await source.line(input.id);
    if (existing && readKey(existing.facts, input.id) === undefined) {
      summary.skipped['unsupported-evidence'] =
        (summary.skipped['unsupported-evidence'] ?? 0) + 1;
      continue;
    }
    const key = observationKey(input);
    const facts = input.facts;
    let outcome: Awaited<ReturnType<RecordSink['record']>>;
    try {
      outcome = await source.record(
        { id: input.id, hints: input.hints, facts },
        { acceptIntent: (intent) => readKey(intent, input.id) !== undefined },
      );
    } catch (error) {
      if (
        !(error instanceof AccountingError) ||
        error.code !== 'RejectedIntent'
      )
        throw error;
      summary.skipped['unsupported-evidence'] =
        (summary.skipped['unsupported-evidence'] ?? 0) + 1;
      continue;
    }
    if (outcome.status === 'ambiguous')
      throw new Error('Ambiguous activity identity');
    let current = outcome.line;
    let conflict = false;
    for (;;) {
      const previous = readKey(current.facts, input.id);
      if (previous === undefined) {
        summary.skipped['unsupported-evidence'] =
          (summary.skipped['unsupported-evidence'] ?? 0) + 1;
        break;
      }
      if (!conflict && hintKey(current.hints) !== hintKey(input.hints)) {
        conflict = true;
        summary.conflictingHints++;
        if (!summary.conflictingActivities.includes(current.id))
          summary.conflictingActivities.push(current.id);
      }
      const labelsDisagree =
        current.facts.dimensions[labelDigest] !== facts.dimensions[labelDigest];
      const visibilityDisagrees =
        current.facts.dimensions[dimensions.repositoryVisibility] !==
        facts.dimensions[dimensions.repositoryVisibility];
      const priorConflict =
        current.facts.dimensions[labelDigest] === 'conflict';
      const shouldMark =
        (labelsDisagree && !priorConflict) ||
        (visibilityDisagrees &&
          current.facts.dimensions[dimensions.repositoryVisibility] !==
            'unknown');
      if (!shouldMark && compareFacts(facts, current.facts) <= 0) {
        if (outcome.status === 'created') summary.recorded++;
        else summary.superseded++;
        break;
      }
      const revision = current.revision + 1;
      const selected =
        compareFacts(facts, current.facts) > 0 ? facts : current.facts;
      const corrected = {
        ...selected,
        measurements: selected.measurements.filter(
          (quantity) => quantity.meter === names.wallSeconds,
        ),
        dimensions: {
          [labelDigest]: selected.dimensions[labelDigest] ?? 'conflict',
          [dimensions.runnerVendor]:
            selected.dimensions[dimensions.runnerVendor] ?? 'unknown',
          [dimensions.runnerClass]:
            selected.dimensions[dimensions.runnerClass] ?? 'unknown',
          [dimensions.os]: selected.dimensions[dimensions.os] ?? 'unknown',
          [dimensions.repositoryVisibility]:
            selected.dimensions[dimensions.repositoryVisibility] ?? 'unknown',
          ...(labelsDisagree || priorConflict
            ? { [labelDigest]: 'conflict', [dimensions.runnerClass]: 'unknown' }
            : {}),
          ...(visibilityDisagrees
            ? { [dimensions.repositoryVisibility]: 'unknown' }
            : {}),
        },
        cost: {
          kind: 'unknown' as const,
          reason: 'not priced by source',
        },
        funding: { kind: 'unknown' as const, reason: 'not observed' },
      };
      const correctionKey = createHash('sha256')
        .update(JSON.stringify([revision, key]))
        .digest('hex');
      try {
        await source.correct({
          lineId: current.id,
          revision,
          correctionKey,
          facts: corrected,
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

/** Capture only documented fields before interpreting caller-owned data. */
export function parseJob(value: unknown, context: JobContext): ParseResult {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value))
      return { kind: 'skip', reason: 'malformed-record' };
    const source = value as Record<string, unknown>;
    const job: Record<string, unknown> = Object.create(null) as Record<
      string,
      unknown
    >;
    for (const key of [
      'id',
      'run_id',
      'status',
      'conclusion',
      'started_at',
      'completed_at',
      'labels',
      'head_branch',
      'head_sha',
    ]) {
      if (Object.hasOwn(source, key)) job[key] = source[key];
    }
    if (job.labels !== undefined && !Array.isArray(job.labels))
      return { kind: 'skip', reason: 'invalid-labels' };
    if (Array.isArray(job.labels)) {
      const captured: string[] = [];
      for (let i = 0; i < job.labels.length; i++) {
        if (!Object.hasOwn(job.labels, i))
          return { kind: 'skip', reason: 'invalid-labels' };
        const item: unknown = job.labels[i];
        if (typeof item !== 'string')
          return { kind: 'skip', reason: 'invalid-labels' };
        captured.push(item);
      }
      job.labels = captured;
    }
    const c = context;
    const capturedContext: JobContext = {
      owner: c.owner,
      repository: c.repository,
      repositoryId: c.repositoryId,
      runId: c.runId,
      attempt: c.attempt,
    };
    if (
      typeof capturedContext.owner !== 'string' ||
      typeof capturedContext.repository !== 'string'
    )
      return { kind: 'skip', reason: 'invalid-context' };
    const visibility = c.repositoryVisibility;
    const workflowId = c.workflowId;
    const pullRequests = c.pullRequests;
    if (
      visibility !== undefined &&
      !['public', 'private', 'unknown'].includes(visibility)
    )
      return { kind: 'skip', reason: 'invalid-context' };
    if (visibility !== undefined)
      capturedContext.repositoryVisibility = visibility;
    if (workflowId !== undefined) capturedContext.workflowId = workflowId;
    if (pullRequests !== undefined) {
      if (!Array.isArray(pullRequests))
        return { kind: 'skip', reason: 'invalid-context' };
      const captured: number[] = [];
      for (let i = 0; i < pullRequests.length; i++) {
        if (!Object.hasOwn(pullRequests, i))
          return { kind: 'skip', reason: 'invalid-context' };
        const item: unknown = pullRequests[i];
        if (typeof item !== 'number')
          return { kind: 'skip', reason: 'invalid-context' };
        captured.push(item);
      }
      capturedContext.pullRequests = captured;
    }
    return parseCapturedJob(job, capturedContext);
  } catch {
    return { kind: 'skip', reason: 'malformed-record' };
  }
}

/** Translate a detached job and context into accounting facts. */
function parseCapturedJob(value: unknown, context: JobContext): ParseResult {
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
    !validRepository(context.owner, context.repository) ||
    !Number.isSafeInteger(context.repositoryId) ||
    context.repositoryId <= 0 ||
    !Number.isSafeInteger(context.runId) ||
    context.runId <= 0 ||
    !Number.isSafeInteger(context.attempt) ||
    context.attempt <= 0 ||
    !Number.isSafeInteger(job.id) ||
    (job.id as number) <= 0 ||
    job.run_id !== context.runId
  )
    return { kind: 'skip', reason: 'invalid-identity' };
  const native = `${String(context.repositoryId)}/${String(job.id)}/${String(context.attempt)}`;
  const at = instant(job.started_at as string);
  if (
    Array.isArray(job.labels) &&
    (job.labels as unknown[]).some((label) => typeof label !== 'string')
  )
    return { kind: 'skip', reason: 'invalid-labels' };
  const observedLabels: string[] = Array.isArray(job.labels)
    ? (job.labels as string[])
    : [];
  const labelSet = [...new Set(observedLabels)].sort();
  const labels = labelSet.filter(safe);
  const digest = createHash('sha256')
    .update(JSON.stringify(Array.isArray(job.labels) ? labelSet : null))
    .digest('hex');
  // https://docs.github.com/en/actions/reference/runners/github-hosted-runners checked 2026-12-19.
  // https://docs.github.com/en/actions/reference/runners/larger-runners checked 2026-12-19.
  // Only documented labels identify standard runner billing classes.
  const standard: Readonly<Record<string, string>> = {
    'ubuntu-slim': 'actions_linux_slim',
    'ubuntu-latest': 'actions_linux',
    'ubuntu-22.04': 'actions_linux',
    'ubuntu-24.04': 'actions_linux',
    'ubuntu-26.04': 'actions_linux',
    'ubuntu-22.04-arm': 'actions_linux_arm',
    'ubuntu-24.04-arm': 'actions_linux_arm',
    'ubuntu-26.04-arm': 'actions_linux_arm',
    'windows-latest': 'actions_windows',
    'windows-2022': 'actions_windows',
    'windows-2025': 'actions_windows',
    'windows-2025-vs2026': 'actions_windows',
    'windows-11-arm': 'actions_windows_arm',
    'windows-11-vs2026-arm': 'actions_windows_arm',
    'macos-latest': 'actions_macos',
    'macos-15': 'actions_macos',
    'macos-26': 'actions_macos',
    'macos-15-intel': 'actions_macos',
    'macos-26-intel': 'actions_macos',
    'xcode-27': 'actions_macos',
    'macos-latest-large': 'macos_l',
    'macos-15-large': 'macos_l',
    'macos-26-large': 'macos_l',
    'macos-latest-xlarge': 'macos_xl',
    'macos-15-xlarge': 'macos_xl',
    'macos-26-xlarge': 'macos_xl',
    'xcode-27-xlarge': 'macos_xl',
  };
  const matchedClasses = [
    ...new Set(
      labels.flatMap((label) =>
        Object.hasOwn(standard, label) && standard[label]
          ? [standard[label]]
          : [],
      ),
    ),
  ];
  const thirdParty = labels.find((label) =>
    ['buildjet-2vcpu-ubuntu-2204'].includes(label),
  );
  const runnerClass =
    thirdParty ??
    labels.find((label) =>
      [
        'ubuntu-latest',
        'ubuntu-24.04',
        'ubuntu-22.04',
        'windows-latest',
        'windows-2022',
        'windows-2025',
        'macos-latest',
        'macos-15',
        'macos-14',
        'xcode-27',
      ].includes(label),
    ) ??
    'unknown';
  const vendor = labels.some((label) => label.toLowerCase() === 'self-hosted')
    ? 'self-hosted'
    : thirdParty
      ? 'buildjet'
      : matchedClasses.length === 1 &&
          Array.isArray(job.labels) &&
          labelSet.length === labels.length &&
          labels.every((label) => Object.hasOwn(standard, label))
        ? 'github-hosted'
        : 'unknown';
  const os =
    /^ubuntu-/i.test(runnerClass) ||
    /^buildjet-.*-ubuntu-/i.test(runnerClass) ||
    labels.includes('Linux')
      ? 'linux'
      : /^windows-/i.test(runnerClass) || labels.includes('Windows')
        ? 'windows'
        : /^macos-/i.test(runnerClass) ||
            runnerClass === 'xcode-27' ||
            labels.includes('macOS')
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
  if (Number.isSafeInteger(context.workflowId) && (context.workflowId ?? 0) > 0)
    metadata.push({
      kind: 'github-actions:workflow',
      value: String(context.workflowId),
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
      {
        kind: 'github-actions:repository',
        value: String(context.repositoryId),
        at,
      },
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
        [labelDigest]: digest,
        [dimensions.runnerVendor]: vendor,
        [dimensions.repositoryVisibility]:
          context.repositoryVisibility ?? 'unknown',
        [dimensions.runnerClass]:
          vendor === 'self-hosted' || thirdParty
            ? 'unknown'
            : vendor === 'github-hosted' && matchedClasses.length === 1
              ? (matchedClasses[0] ?? 'unknown')
              : 'unknown',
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
            ref: JSON.stringify({
              version: 2,
              job: String(job.id),
              attempt: String(context.attempt),
            }),
          },
        ],
      },
    },
  };
}
