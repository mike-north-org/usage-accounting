/** Effective facts must converge across repeats and observation order. */
import { expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  createBooks,
  Decimal,
  instant,
  ledgerId,
  MeterRegistry,
  meterId,
  sourceId,
  activityId,
} from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import { derive, price } from '@usage-accounting/core/pricing';
import {
  billableMinutes,
  card,
  conversion,
  meters as githubMeters,
} from '../../vendor-github/src/index.js';
import {
  parseJob,
  readObservations,
  readRepository,
  registerMeters,
} from '../src/index.js';

/** Isolated in-memory books give each ordering the same initial state. */
function fixtureBooks(ledger = new MemoryLedger(ledgerId('ledger-a'))) {
  const meters = new MeterRegistry();
  registerMeters(meters);
  meters.register({
    id: meterId('ci:billable-minutes'),
    unit: 'minutes',
    maxScale: 0,
  });
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new MemoryCostObjectDirectory(),
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2026-01-02T00:00:00Z') },
  });
  const source = books.source({
    sources: [sourceId('github-actions:workflow-jobs')],
    namespaces: ['github-actions'],
  });
  return { books, source };
}

/** Most examples require only the scoped source. */
function fixture(ledger = new MemoryLedger(ledgerId('ledger-a'))) {
  return fixtureBooks(ledger).source;
}

const context = {
  owner: 'example-owner',
  repository: 'example-repo',
  repositoryId: 303,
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

it('captures a synchronous batch before the first ledger read', async () => {
  const source = fixture();
  const next = { ...job, id: 203, labels: ['ubuntu-latest'] };
  const sink = {
    ...source,
    line: async (id: Parameters<typeof source.line>[0]) => {
      next.labels[0] = 'windows-latest';
      return source.line(id);
    },
  };
  await readObservations(
    [
      { job, context },
      { job: next, context },
    ],
    sink,
  );
  expect(
    (await source.line(activityId('github-actions:303/203/1')))?.facts
      .dimensions['runner-class'],
  ).toBe('actions_linux');
});

it('skips a sparse label array and records the next job', async () => {
  const source = fixture();
  const labels = new Array<string>(2);
  labels[1] = 'ubuntu-latest';
  const result = await readObservations(
    [
      { job: { ...job, labels }, context },
      { job: { ...job, id: 203 }, context },
    ],
    source,
  );
  expect(result).toMatchObject({
    recorded: 1,
    skipped: { 'invalid-labels': 1 },
  });
  expect(
    await source.line(activityId('github-actions:303/203/1')),
  ).toBeDefined();
});

it('writes version two and counts version one evidence as unsupported', async () => {
  const source = fixture();
  const parsed = parseJob(job, context);
  if (parsed.kind !== 'record') throw new Error('expected record');
  expect(JSON.parse(parsed.input.facts.evidence[0]?.ref ?? '{}')).toMatchObject(
    { version: 2 },
  );
  await source.record({
    ...parsed.input,
    facts: {
      ...parsed.input.facts,
      evidence: [
        {
          source: sourceId('github-actions:workflow-jobs'),
          ref: JSON.stringify({ version: 1, job: '202', attempt: '1' }),
        },
      ],
    },
  });
  expect(await readObservations([{ job, context }], source)).toMatchObject({
    skipped: { 'unsupported-evidence': 1 },
  });
});

it('skips malformed labels while processing the next job', async () => {
  const source = fixture();
  const result = await readObservations(
    [
      { job: { ...job, labels: [{ toString: null }] }, context },
      { job: { ...job, id: 203 }, context },
    ],
    source,
  );
  expect(result).toMatchObject({
    recorded: 1,
    skipped: { 'invalid-labels': 1 },
  });
  expect(
    await source.line(activityId('github-actions:303/203/1')),
  ).toBeDefined();
});

it('treats label duplicates and ordering as the same set', async () => {
  const source = fixture();
  await readObservations(
    [
      { job, context },
      { job: { ...job, labels: ['ubuntu-latest', 'ubuntu-latest'] }, context },
    ],
    source,
  );
  expect(
    (await source.line(activityId('github-actions:303/202/1')))?.facts
      .dimensions['runner-class'],
  ).toBe('actions_linux');
});

it('keeps the same label set stable regardless of order and duplicates', async () => {
  const source = fixture();
  const first = ['ubuntu-latest', 'ubuntu-24.04'];
  const second = ['ubuntu-24.04', 'ubuntu-latest', 'ubuntu-24.04'];
  const pricedJob = {
    ...job,
    started_at: '2026-12-19T00:00:00Z',
    completed_at: '2026-12-19T00:03:12Z',
  };
  const privateContext = {
    ...context,
    repositoryVisibility: 'private' as const,
  };
  await readObservations(
    [
      { job: { ...pricedJob, labels: first }, context: privateContext },
      { job: { ...pricedJob, labels: second }, context: privateContext },
    ],
    source,
  );
  const line = await source.line(activityId('github-actions:303/202/1'));
  expect(line?.facts.dimensions['runner-class']).toBe('actions_linux');
  expect(line?.revision).toBe(0);
  if (!line) throw new Error('expected line');
  const registry = new MeterRegistry();
  for (const meter of githubMeters) registry.register(meter);
  const measurements = derive(
    line.facts.measurements,
    line.facts.dimensions,
    [conversion],
    registry,
  );
  expect(
    measurements
      .find((item) => item.meter === billableMinutes)
      ?.value.toString(),
  ).toBe('4');
  const cost = price({ ...line.facts, measurements }, card);
  expect(cost.kind).toBe('priced');
  if (cost.kind === 'priced')
    expect(cost.amounts[0]?.amount.toString()).toBe('0.024');
});

it('continues an API import after a job with a non-string label', async () => {
  const source = fixture();
  const responses = [
    new Response(
      JSON.stringify({
        total_count: 1,
        workflow_runs: [
          { id: 101, run_attempt: 1, repository: { id: 303, private: true } },
        ],
      }),
    ),
    new Response(
      JSON.stringify({
        total_count: 2,
        jobs: [
          { ...job, labels: [{ toString: null }] },
          { ...job, id: 203 },
        ],
      }),
    ),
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
  expect(result).toMatchObject({
    kind: 'complete',
    summary: { recorded: 1, skipped: { 'invalid-labels': 1 } },
  });
  expect(
    await source.line(activityId('github-actions:303/203/1')),
  ).toBeDefined();
});

it('keeps visibility unknown after contradictory replays', async () => {
  const source = fixture();
  let second = 1;
  for (const visibility of ['public', 'private', 'public'] as const) {
    await readObservations(
      [
        {
          job: {
            ...job,
            completed_at: `2026-01-01T00:00:0${String(second++)}Z`,
          },
          context: { ...context, repositoryVisibility: visibility },
        },
      ],
      source,
    );
  }
  expect(
    (await source.line(activityId('github-actions:303/202/1')))?.facts
      .dimensions['repository-visibility'],
  ).toBe('unknown');
});

it('keeps the class unknown when label observations disagree in either order', async () => {
  for (const labels of [
    ['ubuntu-latest', 'windows-latest'],
    ['windows-latest', 'ubuntu-latest'],
  ]) {
    const source = fixture();
    for (const label of labels)
      await readObservations(
        [{ job: { ...job, labels: [label] }, context }],
        source,
      );
    const line = await source.line(activityId('github-actions:303/202/1'));
    expect(line?.facts.dimensions['runner-class']).toBe('unknown');
  }
});

it('converges when ledger returns dimension keys in canonical order', async () => {
  const run = async (labels: string[]) => {
    const source = fixture();
    const reorder = <
      T extends { facts: { dimensions: Record<string, string> } },
    >(
      line: T,
    ): T => ({
      ...line,
      facts: {
        ...line.facts,
        dimensions: Object.fromEntries(
          Object.entries(line.facts.dimensions).sort(([a], [b]) =>
            a.localeCompare(b),
          ),
        ),
      },
    });
    const sink = {
      ...source,
      line: async (id: Parameters<typeof source.line>[0]) => {
        const line = await source.line(id);
        return line ? reorder(line) : line;
      },
      record: async (...args: Parameters<typeof source.record>) => {
        const result = await source.record(...args);
        return result.status === 'ambiguous'
          ? result
          : { ...result, line: reorder(result.line) };
      },
    };
    for (const label of labels)
      await readObservations(
        [{ job: { ...job, labels: [label] }, context }],
        sink,
      );
    const before = await source.line(activityId('github-actions:303/202/1'));
    await readObservations(
      [{ job: { ...job, labels: [labels.at(-1)] }, context }],
      sink,
    );
    const after = await source.line(activityId('github-actions:303/202/1'));
    expect(after?.revision).toBe(before?.revision);
    return after?.facts.dimensions;
  };
  expect(await run(['ubuntu-latest', 'windows-latest'])).toEqual(
    await run(['windows-latest', 'ubuntu-latest']),
  );
});

it('does not report hint conflicts when stored hint object keys are reordered', async () => {
  const source = fixture();
  const sink = {
    ...source,
    record: async (...args: Parameters<typeof source.record>) => {
      const result = await source.record(...args);
      return result.status === 'ambiguous'
        ? result
        : {
            ...result,
            line: {
              ...result.line,
              hints: result.line.hints.map(({ kind, value, at }) => ({
                at,
                kind,
                value,
              })),
            },
          };
    },
  };
  expect(await readObservations([{ job, context }], sink)).toMatchObject({
    recorded: 1,
    conflictingHints: 0,
  });
});

it('rederives billing facts from fresh source facts on correction', async () => {
  const source = fixture();
  const meter = meterId('ci:billable-minutes');
  const price = (facts: Parameters<typeof source.record>[0]['facts']) => {
    if (facts.measurements.some((m) => m.meter === meter))
      throw new Error('ConversionConflict');
    expect(facts.cost.kind).toBe('unknown');
    expect(facts.funding.kind).toBe('unknown');
    expect(Object.keys(facts.dimensions).sort()).toEqual([
      'github-actions:label-digest',
      'os',
      'repository-visibility',
      'runner-class',
      'runner-vendor',
    ]);
    const seconds = facts.measurements
      .find((m) => m.meter === meterId('ci:wall-seconds'))
      ?.value.toString();
    if (seconds === undefined) throw new Error('missing wall time');
    const minutes = Math.ceil(Number(seconds) / 60);
    return {
      ...facts,
      dimensions: { ...facts.dimensions, 'pricing-card': 'card-a' },
      measurements: [
        ...facts.measurements,
        { meter, value: Decimal.parse(String(minutes)) },
      ],
      cost: {
        kind: 'priced' as const,
        amounts: [
          {
            amount: Decimal.parse(String(minutes)),
            currency: 'USD',
            basis: 'estimate' as const,
          },
        ],
      },
    };
  };
  const sink = {
    ...source,
    record: (
      input: Parameters<typeof source.record>[0],
      options?: Parameters<typeof source.record>[1],
    ) => source.record({ ...input, facts: price(input.facts) }, options),
    correct: (input: Parameters<typeof source.correct>[0]) =>
      source.correct({ ...input, facts: price(input.facts) }),
  };
  await readObservations(
    [{ job: { ...job, completed_at: '2026-01-01T00:00:59Z' }, context }],
    sink,
  );
  expect(
    await readObservations(
      [{ job: { ...job, completed_at: '2026-01-01T00:01:01Z' }, context }],
      sink,
    ),
  ).toMatchObject({ recorded: 1 });
  const line = await source.line(activityId('github-actions:303/202/1'));
  expect(line?.revision).toBe(1);
  expect(
    line?.facts.measurements.find((m) => m.meter === meter)?.value.toString(),
  ).toBe('2');
  expect(line?.facts.cost).toEqual({
    kind: 'priced',
    amounts: [
      { amount: Decimal.parse('2'), currency: 'USD', basis: 'estimate' },
    ],
  });
  await readObservations(
    [{ job: { ...job, labels: ['windows-latest'] }, context }],
    sink,
  );
  const conflicted = await source.line(activityId('github-actions:303/202/1'));
  expect(conflicted?.facts.dimensions['runner-class']).toBe('unknown');
});

it('accepts composer-derived measurements on recording and correction', async () => {
  const source = fixture();
  const derived = {
    meter: meterId('ci:billable-minutes'),
    value: Decimal.parse('1'),
  };
  const price = (facts: Parameters<typeof source.record>[0]['facts']) => ({
    ...facts,
    measurements: [
      derived,
      ...facts.measurements.filter((m) => m.meter !== derived.meter),
    ],
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('2'),
          currency: 'USD',
          basis: 'estimate' as const,
        },
      ],
    },
  });
  const sink = {
    ...source,
    record: (
      input: Parameters<typeof source.record>[0],
      opts?: Parameters<typeof source.record>[1],
    ) => source.record({ ...input, facts: price(input.facts) }, opts),
    correct: (input: Parameters<typeof source.correct>[0]) =>
      source.correct({ ...input, facts: price(input.facts) }),
  };
  expect(await readObservations([{ job, context }], sink)).toMatchObject({
    recorded: 1,
    skipped: {},
  });
  expect(
    await readObservations(
      [{ job: { ...job, completed_at: '2026-01-01T00:00:10Z' }, context }],
      sink,
    ),
  ).toMatchObject({ recorded: 1, skipped: {} });
  const line = await source.line(activityId('github-actions:303/202/1'));
  expect(
    line?.facts.measurements.map((m) => [m.meter, m.value.toString()]),
  ).toEqual(
    expect.arrayContaining([
      ['ci:billable-minutes', '1'],
      ['ci:wall-seconds', '10'],
    ]),
  );
  expect(line?.facts.cost.kind).toBe('priced');
});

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

it('leaves an unsupported pending intent untouched and continues', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const source = fixture(ledger);
  const parsed = parseJob(job, context);
  if (parsed.kind !== 'record') throw new Error('expected record');
  const append = ledger.appendIfAbsent.bind(ledger);
  vi.spyOn(ledger, 'appendIfAbsent')
    .mockRejectedValueOnce(new Error('append failed'))
    .mockImplementation(append);
  await expect(
    source.record({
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
    }),
  ).rejects.toThrow('append failed');
  expect(
    await readObservations(
      [
        { job, context },
        { job: { ...job, id: 203 }, context },
      ],
      source,
    ),
  ).toMatchObject({ recorded: 1, skipped: { 'unsupported-evidence': 1 } });
  expect(
    await source.line(activityId('github-actions:303/202/1')),
  ).toBeUndefined();
  expect(
    await source.line(activityId('github-actions:303/203/1')),
  ).toBeDefined();
});

it('reports conflicting hints and preserves the first posting', async () => {
  const source = fixture();
  const first = { job: { ...job, head_branch: 'branch-a' }, context };
  const second = { job: { ...job, head_branch: 'branch-b' }, context };
  const result = await readObservations([first, second], source);
  expect(result).toMatchObject({
    conflictingHints: 1,
    conflictingActivities: ['github-actions:303/202/1'],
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
    record: (
      input: Parameters<typeof source.record>[0],
      options?: Parameters<typeof source.record>[1],
    ) => source.record({ ...input, facts: { ...input.facts, cost } }, options),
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
    (await source.line(activityId('github-actions:303/202/1')))?.facts.cost,
  ).toEqual(cost);
  expect(
    (await source.line(activityId('github-actions:303/202/1')))?.revision,
  ).toBe(1);
});

it('uses the corrected observation time to select a synthetic price card', async () => {
  const source = fixture();
  const price = (facts: Parameters<typeof source.record>[0]['facts']) => ({
    ...facts,
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse(
            facts.occurredAt < instant('2026-01-01T01:00:00Z') ? '1' : '2',
          ),
          currency: 'USD',
          basis: 'estimate' as const,
        },
      ],
    },
  });
  const sink = {
    ...source,
    record: (
      input: Parameters<typeof source.record>[0],
      options?: Parameters<typeof source.record>[1],
    ) => source.record({ ...input, facts: price(input.facts) }, options),
    correct: (input: Parameters<typeof source.correct>[0]) =>
      source.correct({ ...input, facts: price(input.facts) }),
  };
  await readObservations(
    [
      { job, context },
      {
        job: {
          ...job,
          started_at: '2026-01-01T01:00:00Z',
          completed_at: '2026-01-01T01:00:01Z',
        },
        context,
      },
    ],
    sink,
  );
  const line = await source.line(activityId('github-actions:303/202/1'));
  expect(line?.revision).toBe(1);
  expect(line?.facts.cost).toEqual({
    kind: 'priced',
    amounts: [
      { amount: Decimal.parse('2'), currency: 'USD', basis: 'estimate' },
    ],
  });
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

it('treats malformed current evidence as unsupported', async () => {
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
          ref: '{"version":2,"key":"invalid"}',
        },
      ],
    },
  });
  expect(await readObservations([{ job, context }], source)).toMatchObject({
    skipped: { 'unsupported-evidence': 1 },
  });
});

it('rejects evidence for a different job even when its format is valid', async () => {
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
          ref: '{"version":2,"job":"203","attempt":"1"}',
        },
      ],
    },
  });
  expect(await readObservations([{ job, context }], source)).toMatchObject({
    skipped: { 'unsupported-evidence': 1 },
  });
});

it('keeps distinct native evidence stable across a correction', async () => {
  const source = fixture();
  await readObservations(
    [
      { job, context },
      { job: { ...job, id: 203 }, context },
    ],
    source,
  );
  const first = await source.line(activityId('github-actions:303/202/1'));
  const twin = await source.line(activityId('github-actions:303/203/1'));
  expect(first?.facts.evidence[0]?.ref).not.toBe(twin?.facts.evidence[0]?.ref);
  await readObservations(
    [{ job: { ...job, completed_at: '2026-01-01T00:00:09Z' }, context }],
    source,
  );
  const corrected = await source.line(activityId('github-actions:303/202/1'));
  expect(corrected?.facts.evidence[0]?.ref).toBe(first?.facts.evidence[0]?.ref);
});

it('converges for corrected copies and replay in either order', async () => {
  const first = {
    job: { ...job, completed_at: '2026-01-01T00:00:09Z' },
    context,
  };
  const second = {
    job: { ...job, completed_at: '2026-01-01T00:00:10Z' },
    context,
  };
  const a = fixture();
  const b = fixture();
  await readObservations([first, second, first], a);
  await readObservations([second, first], b);
  const id = activityId('github-actions:303/202/1');
  expect((await a.line(id))?.facts).toEqual((await b.line(id))?.facts);
  expect((await a.line(id))?.facts.measurements[0]?.value.toString()).toBe(
    '10',
  );
});

it('reports ten seconds in both orders and overlapping chunks', async () => {
  const a = fixtureBooks();
  const b = fixtureBooks();
  const nine = {
    job: { ...job, completed_at: '2026-01-01T00:00:09Z' },
    context,
  };
  const ten = {
    job: { ...job, completed_at: '2026-01-01T00:00:10Z' },
    context,
  };
  await readObservations([nine, ten], a.source);
  await readObservations([ten], b.source);
  await readObservations([nine, ten], b.source);
  const asOf = instant('2026-01-02T01:00:00Z');
  const left = await a.books.report(await a.books.cut(), { asOf });
  const right = await b.books.report(await b.books.cut(), { asOf });
  expect(left).toEqual(right);
  expect(left.suspense.lines).toBe(1);
  expect(
    left.suspense.quantities
      .find((entry) => entry.meter === 'ci:wall-seconds')
      ?.value.toString(),
  ).toBe('10');
});

it('reads and records a dot-prefixed repository through the API', async () => {
  const source = fixture();
  const pages = [
    JSON.stringify({
      total_count: 1,
      workflow_runs: [{ id: 101, run_attempt: 1, repository: { id: 303 } }],
    }),
    JSON.stringify({ total_count: 1, jobs: [job] }),
  ];
  const fetch: typeof globalThis.fetch = (url) => {
    if (
      typeof url !== 'string' ||
      !url.includes('/example-owner/.github/actions/runs')
    )
      throw new Error('unexpected URL');
    const body = pages.shift();
    if (!body) throw new Error('unexpected request');
    return Promise.resolve(new Response(body));
  };
  expect(
    await readRepository(
      {
        owner: 'example-owner',
        repository: '.github',
        from: '2026-01-01T00:00:00Z',
        to: '2026-01-02T00:00:00Z',
        token: 'test-token',
        fetch,
      },
      source,
    ),
  ).toMatchObject({ kind: 'complete', summary: { recorded: 1 } });
  expect(
    await source.line(activityId('github-actions:303/202/1')),
  ).toBeDefined();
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
    await source.line(activityId('github-actions:303/202/1')),
  ).toBeUndefined();
});

it('passes API jobs to the supplied accounting sink', async () => {
  const source = fixture();
  const responses = [
    new Response(
      JSON.stringify({
        total_count: 1,
        workflow_runs: [
          {
            id: 101,
            run_attempt: 1,
            repository: { id: 303, private: false },
            pull_requests: [],
          },
        ],
      }),
    ),
    new Response(JSON.stringify({ total_count: 1, jobs: [job] })),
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
    await source.line(activityId('github-actions:303/202/1')),
  ).toBeDefined();
  expect(
    (await source.line(activityId('github-actions:303/202/1')))?.facts
      .dimensions['repository-visibility'],
  ).toBe('public');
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
  const first = await source.line(activityId('github-actions:303/202/1'));
  const second = await source.line(activityId('github-actions:303/202/2'));
  expect(first?.facts.measurements[0]?.value.toString()).toBe('59');
  expect(second).toBeDefined();
});
