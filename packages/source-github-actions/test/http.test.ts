/** API traversal uses only supplied responses and exposes incomplete coverage. */
import { expect, it, vi } from 'vitest';
import { listJobs } from '../src/http.js';

const options = {
  owner: 'example-owner',
  repository: 'example-repo',
  token: 'test-token',
  from: '2026-01-01T00:00:00Z',
  to: '2026-01-02T00:00:00Z',
};

it('captures request options before awaiting responses', async () => {
  const input = {
    ...options,
    fetch: undefined as unknown as typeof globalThis.fetch,
  };
  let calls = 0;
  input.fetch = () => {
    calls++;
    if (calls === 1) {
      input.owner = 'changed';
      input.token = 'changed';
      return Promise.resolve(
        new Response(
          JSON.stringify({
            total_count: 1,
            workflow_runs: [
              { id: 101, run_attempt: 1, repository: { id: 303 } },
            ],
          }),
        ),
      );
    }
    return Promise.resolve(
      new Response(JSON.stringify({ total_count: 1, jobs: [{ id: 202 }] })),
    );
  };
  const result = await listJobs(input);
  expect(result.kind).toBe('complete');
  if (result.kind === 'complete')
    expect(result.jobs[0]?.context.owner).toBe('example-owner');
});

it('rejects a timezone-less interval without making a request', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  await expect(
    listJobs({ ...options, from: '2026-01-01T00:00:00', fetch }),
  ).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it('reports incomplete coverage for a truncated jobs page', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [{ id: 101, run_attempt: 1, repository: { id: 303 } }],
        }),
      ),
    )
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          total_count: 101,
          jobs: Array.from({ length: 100 }, (_, id) => ({ id })),
        }),
      ),
    );
  expect(await listJobs({ ...options, fetch })).toMatchObject({
    kind: 'incomplete',
  });
});

it('reports incomplete coverage for a missing run count', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(new Response(JSON.stringify({ workflow_runs: [] })));
  expect(await listJobs({ ...options, fetch })).toMatchObject({
    kind: 'incomplete',
  });
});

it('accepts the dot-prefixed repository path', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(
      new Response(JSON.stringify({ total_count: 0, workflow_runs: [] })),
    );
  expect(
    await listJobs({ ...options, repository: '.github', fetch }),
  ).toMatchObject({ kind: 'complete' });
});

it('follows run and job pages and requests every attempt', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          total_count: 1,
          workflow_runs: [{ id: 101, run_attempt: 2, repository: { id: 303 } }],
        }),
      ),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ total_count: 2, jobs: [{ id: 201 }] }), {
        headers: {
          link: '<https://api.github.com/repos/example-owner/example-repo/actions/runs/101/attempts/1/jobs?per_page=100&page=2>; rel="next"',
        },
      }),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ total_count: 2, jobs: [{ id: 202 }] })),
    )
    .mockResolvedValueOnce(
      new Response(JSON.stringify({ total_count: 1, jobs: [{ id: 203 }] })),
    );
  const result = await listJobs({ ...options, fetch });
  expect(result.kind).toBe('complete');
  if (result.kind === 'complete')
    expect(result.jobs.map((entry) => entry.context.attempt)).toEqual([
      1, 1, 2,
    ]);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it('requests the exact run and attempt-job continuation URLs', async () => {
  const base =
    'https://api.github.com/repos/example-owner/example-repo/actions/runs';
  const start = `${base}?per_page=100&created=2026-01-01T00%3A00%3A00Z..2026-01-02T00%3A00%3A00Z`;
  const nextRun = `${base}?page=2`;
  const firstJobs = `${base}/101/attempts/1/jobs?per_page=100`;
  const nextJobs = `${base}/101/attempts/1/jobs?page=2`;
  const pages = new Map<string, Response>([
    [
      start,
      new Response(
        JSON.stringify({
          total_count: 2,
          workflow_runs: [{ id: 101, run_attempt: 1, repository: { id: 303 } }],
        }),
        { headers: { link: `<${nextRun}>; rel="next"` } },
      ),
    ],
    [
      nextRun,
      new Response(
        JSON.stringify({
          total_count: 2,
          workflow_runs: [{ id: 102, run_attempt: 1, repository: { id: 303 } }],
        }),
      ),
    ],
    [
      firstJobs,
      new Response(JSON.stringify({ total_count: 2, jobs: [{ id: 201 }] }), {
        headers: { link: `<${nextJobs}>; rel="next"` },
      }),
    ],
    [
      nextJobs,
      new Response(JSON.stringify({ total_count: 2, jobs: [{ id: 202 }] })),
    ],
    [
      `${base}/102/attempts/1/jobs?per_page=100`,
      new Response(JSON.stringify({ total_count: 0, jobs: [] })),
    ],
  ]);
  const fetch: typeof globalThis.fetch = (url) => {
    if (typeof url !== 'string') throw new Error('Expected a URL string');
    const response = pages.get(url);
    if (!response) throw new Error(`unexpected URL ${url}`);
    pages.delete(url);
    return Promise.resolve(response);
  };
  expect(await listJobs({ ...options, fetch })).toMatchObject({
    kind: 'complete',
    jobs: [{ job: { id: 201 } }, { job: { id: 202 } }],
  });
  expect(pages.size).toBe(0);
});

it('surfaces rate limiting without retrying', async () => {
  const fetch = vi
    .fn<typeof globalThis.fetch>()
    .mockResolvedValue(
      new Response(null, { status: 429, headers: { 'retry-after': '30' } }),
    );
  expect(await listJobs({ ...options, fetch })).toMatchObject({
    kind: 'rate-limited',
    retryAfter: '30',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('surfaces a secondary rate limit even without retry headers', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response(
      JSON.stringify({
        message: 'You have exceeded a secondary rate limit.',
      }),
      { status: 403 },
    ),
  );
  expect(await listJobs({ ...options, fetch })).toMatchObject({
    kind: 'rate-limited',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('rejects a pagination link to another origin before forwarding credentials', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(
    new Response(JSON.stringify({ total_count: 1, workflow_runs: [] }), {
      headers: { link: '<https://example.invalid/next>; rel="next"' },
    }),
  );
  await expect(listJobs({ ...options, fetch })).rejects.toThrow();
  expect(fetch).toHaveBeenCalledTimes(1);
});
