/** Traverse documented GitHub Actions pages without choosing credentials or transport. */
import type { JobContext } from './index.js';

/** The caller controls repository, creation-time interval, credentials and transport. */
export interface ListOptions {
  owner: string;
  repository: string;
  from: string;
  to: string;
  token: string;
  fetch: typeof globalThis.fetch;
}

/** Rate limits are explicit so callers can decide when to resume. */
export type ListResult =
  | { kind: 'complete'; jobs: Array<{ job: unknown; context: JobContext }> }
  | { kind: 'rate-limited'; retryAfter: string | null; reset: string | null };

/** A rate limit interrupts traversal instead of retrying in a tight loop. */
class RateLimit extends Error {
  constructor(
    readonly retryAfter: string | null,
    readonly reset: string | null,
  ) {
    super('GitHub rate limit');
  }
}

/** Fetch all pages while refusing cycles and credential forwarding across origins. */
async function pages(
  url: string,
  key: string,
  options: ListOptions,
): Promise<unknown[]> {
  const values: unknown[] = [];
  const visited = new Set<string>();
  let next: string | undefined = url;
  while (next) {
    const parsed = new URL(next);
    if (parsed.origin !== 'https://api.github.com' || visited.has(parsed.href))
      throw new Error('Invalid pagination link');
    visited.add(parsed.href);
    const response = await options.fetch(parsed.href, {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: `Bearer ${options.token}`,
        'x-github-api-version': '2022-11-28',
      },
    });
    if (
      response.status === 429 ||
      (response.status === 403 &&
        (response.headers.has('retry-after') ||
          response.headers.get('x-ratelimit-remaining') === '0'))
    )
      throw new RateLimit(
        response.headers.get('retry-after'),
        response.headers.get('x-ratelimit-reset'),
      );
    if (response.status === 403) {
      const body: unknown = await response.json().catch(() => undefined);
      if (
        body &&
        typeof body === 'object' &&
        'message' in body &&
        typeof body.message === 'string' &&
        /rate limit/i.test(body.message)
      )
        throw new RateLimit(
          response.headers.get('retry-after'),
          response.headers.get('x-ratelimit-reset'),
        );
    }
    if (!response.ok)
      throw new Error(`GitHub API returned ${String(response.status)}`);
    const body: unknown = await response.json();
    if (
      !body ||
      typeof body !== 'object' ||
      !Array.isArray((body as Record<string, unknown>)[key])
    )
      throw new Error('Malformed API response');
    const record = body as Record<string, unknown>;
    if (
      key === 'workflow_runs' &&
      typeof record.total_count === 'number' &&
      record.total_count >= 1000
    )
      throw new Error('Run search may exceed GitHub coverage limit');
    values.push(...(record[key] as unknown[]));
    const link = response.headers.get('link');
    const match = link
      ?.split(',')
      .map((part) => part.trim())
      .find((part) => /;\s*rel="next"/.test(part))
      ?.match(/^<([^>]+)>/);
    next = match?.[1];
  }
  return values;
}

/** Enumerate all attempts for each run created in the requested interval. */
export async function listJobs(options: ListOptions): Promise<ListResult> {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(options.owner) ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(options.repository) ||
    !Number.isFinite(Date.parse(options.from)) ||
    !Number.isFinite(Date.parse(options.to)) ||
    Date.parse(options.from) > Date.parse(options.to)
  )
    throw new Error('Invalid repository or interval');
  const base = `https://api.github.com/repos/${options.owner}/${options.repository}/actions/runs`;
  const query = new URLSearchParams({
    per_page: '100',
    created: `${options.from}..${options.to}`,
  });
  try {
    const runs = await pages(
      `${base}?${query.toString()}`,
      'workflow_runs',
      options,
    );
    const jobs: Array<{ job: unknown; context: JobContext }> = [];
    for (const item of runs) {
      if (!item || typeof item !== 'object') throw new Error('Malformed run');
      const run = item as Record<string, unknown>;
      if (
        !Number.isSafeInteger(run.id) ||
        !Number.isSafeInteger(run.run_attempt) ||
        (run.id as number) <= 0 ||
        (run.run_attempt as number) <= 0
      )
        throw new Error('Malformed run');
      for (let attempt = 1; attempt <= (run.run_attempt as number); attempt++) {
        const context = {
          owner: options.owner,
          repository: options.repository,
          runId: run.id as number,
          attempt,
          pullRequests: Array.isArray(run.pull_requests)
            ? run.pull_requests.flatMap((pr: unknown) =>
                pr &&
                typeof pr === 'object' &&
                'number' in pr &&
                typeof pr.number === 'number'
                  ? [pr.number]
                  : [],
              )
            : [],
        };
        for (const job of await pages(
          `${base}/${String(run.id)}/attempts/${String(attempt)}/jobs?per_page=100`,
          'jobs',
          options,
        ))
          jobs.push({ job, context });
      }
    }
    return { kind: 'complete', jobs };
  } catch (error) {
    if (error instanceof RateLimit)
      return {
        kind: 'rate-limited',
        retryAfter: error.retryAfter,
        reset: error.reset,
      };
    throw error;
  }
}
