/** Effective facts must converge across repeats and observation order. */
import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  createBooks,
  Decimal,
  instant,
  ledgerId,
  MeterRegistry,
  sourceId,
  activityId,
} from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import {
  parseJob,
  readObservations,
  readRepository,
  registerMeters,
} from '../src/index.js';

/** Isolated in-memory books give each ordering the same initial state. */
function fixture() {
  const meters = new MeterRegistry();
  registerMeters(meters);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2026-01-02T00:00:00Z') },
  });
  return books.source({
    sources: [sourceId('github-actions:workflow-jobs')],
    namespaces: ['github-actions'],
  });
}

const context = {
  owner: 'example-owner',
  repository: 'example-repo',
  runId: 101,
  attempt: 1,
};
const job = {
  id: 202,
  run_id: 101,
  status: 'completed',
  conclusion: 'success',
  started_at: '2026-01-01T00:00:00Z',
  completed_at: '2026-01-01T00:00:01Z',
  labels: ['ubuntu-latest'],
};

it('accepts a public parser input recorded before a replay', async () => {
  const source = fixture();
  const parsed = parseJob(job, context);
  if (parsed.kind !== 'record') throw new Error('expected record');
  await source.record(parsed.input);
  expect(await readObservations([{ job, context }], source)).toMatchObject({
    superseded: 1,
    skipped: {},
  });
});

it('reports conflicting hints and preserves the first posting', async () => {
  const source = fixture();
  const first = { job: { ...job, head_branch: 'branch-a' }, context };
  const second = { job: { ...job, head_branch: 'branch-b' }, context };
  const result = await readObservations([first, second], source);
  expect(result).toMatchObject({
    conflictingHints: 1,
    conflictingActivities: ['github-actions:example-owner/example-repo/202/1'],
  });
});

it('allows the composer to price both creations and corrections', async () => {
  const source = fixture();
  const cost = {
    kind: 'priced' as const,
    amounts: [
      {
        amount: Decimal.parse('2'),
        currency: 'USD',
        basis: 'estimate' as const,
      },
    ],
  };
  const sink = {
    ...source,
    record: (input: Parameters<typeof source.record>[0]) =>
      source.record({ ...input, facts: { ...input.facts, cost } }),
    correct: (input: Parameters<typeof source.correct>[0]) =>
      source.correct({ ...input, facts: { ...input.facts, cost } }),
  };
  await readObservations(
    [
      { job, context },
      { job: { ...job, completed_at: '2026-01-01T00:00:09Z' }, context },
    ],
    sink,
  );
  expect(
    (
      await source.line(
        activityId('github-actions:example-owner/example-repo/202/1'),
      )
    )?.facts.cost,
  ).toEqual(cost);
  expect(
    (
      await source.line(
        activityId('github-actions:example-owner/example-repo/202/1'),
      )
    )?.revision,
  ).toBe(1);
});

it('skips unsupported evidence and continues with later jobs', async () => {
  const source = fixture();
  const parsed = parseJob(job, context);
  if (parsed.kind !== 'record') throw new Error('expected record');
  await source.record({
    ...parsed.input,
    facts: {
      ...parsed.input.facts,
      evidence: [
        {
          source: sourceId('github-actions:workflow-jobs'),
          ref: '{"version":99}',
        },
      ],
    },
  });
  const result = await readObservations(
    [
      { job, context },
      { job: { ...job, id: 203 }, context },
    ],
    source,
  );
  expect(result).toMatchObject({
    skipped: { 'unsupported-evidence': 1 },
    recorded: 1,
  });
});

it('treats an invalid version-one ordering tuple as unsupported evidence', async () => {
  const source = fixture();
  const parsed = parseJob(job, context);
  if (parsed.kind !== 'record') throw new Error('expected record');
  await source.record({
    ...parsed.input,
    facts: {
      ...parsed.input.facts,
      evidence: [
        {
          source: sourceId('github-actions:workflow-jobs'),
          ref: '{"version":1,"key":"invalid"}',
        },
      ],
    },
  });
  expect(await readObservations([{ job, context }], source)).toMatchObject({
    skipped: { 'unsupported-evidence': 1 },
  });
});

it('converges for corrected copies and replay in either order', async () => {
  const first = { job, context };
  const second = {
    job: { ...job, completed_at: '2026-01-01T00:00:10Z' },
    context,
  };
  const a = fixture();
  const b = fixture();
  await readObservations([first, second, first], a);
  await readObservations([second, first], b);
  const id = activityId('github-actions:example-owner/example-repo/202/1');
  expect((await a.line(id))?.facts).toEqual((await b.line(id))?.facts);
});

it('counts skipped jobs without creating an activity', async () => {
  const source = fixture();
  expect(
    await readObservations(
      [{ job: { ...job, status: 'in_progress' }, context }],
      source,
    ),
  ).toMatchObject({ skipped: { incomplete: 1 } });
  expect(
    await source.line(
      activityId('github-actions:example-owner/example-repo/202/1'),
    ),
  ).toBeUndefined();
});

it('passes API jobs to the supplied accounting sink', async () => {
  const source = fixture();
  const responses = [
    new Response(
      JSON.stringify({
        total_count: 1,
        workflow_runs: [{ id: 101, run_attempt: 1, pull_requests: [] }],
      }),
    ),
    new Response(JSON.stringify({ jobs: [job] })),
  ];
  const fetch: typeof globalThis.fetch = () => {
    const response = responses.shift();
    if (!response) throw new Error('unexpected fetch');
    return Promise.resolve(response);
  };
  const result = await readRepository(
    {
      owner: context.owner,
      repository: context.repository,
      token: 'test-token',
      from: '2026-01-01T00:00:00Z',
      to: '2026-01-02T00:00:00Z',
      fetch,
    },
    source,
  );
  expect(result).toMatchObject({ kind: 'complete', summary: { recorded: 1 } });
  expect(
    await source.line(
      activityId('github-actions:example-owner/example-repo/202/1'),
    ),
  ).toBeDefined();
});

it('records both attempts from documented response fixtures', async () => {
  const source = fixture();
  const runs = readFileSync(
    new URL('./fixtures/runs.json', import.meta.url),
    'utf8',
  );
  const jobs = readFileSync(
    new URL('./fixtures/jobs.json', import.meta.url),
    'utf8',
  );
  const responses = [runs, jobs, jobs];
  const fetch: typeof globalThis.fetch = () => {
    const body = responses.shift();
    if (body === undefined) throw new Error('unexpected fetch');
    return Promise.resolve(new Response(body));
  };
  const result = await readRepository(
    {
      owner: context.owner,
      repository: context.repository,
      token: 'test-token',
      from: '2026-01-01T00:00:00Z',
      to: '2026-01-02T00:00:00Z',
      fetch,
    },
    source,
  );
  expect(result).toMatchObject({ kind: 'complete', summary: { recorded: 2 } });
  const first = await source.line(
    activityId('github-actions:example-owner/example-repo/202/1'),
  );
  const second = await source.line(
    activityId('github-actions:example-owner/example-repo/202/2'),
  );
  expect(first?.facts.measurements[0]?.value.toString()).toBe('59');
  expect(second).toBeDefined();
});
