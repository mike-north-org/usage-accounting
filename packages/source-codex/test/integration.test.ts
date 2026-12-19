/** Exercise replay and corrections through the real in-memory accounting ports. */
import { expect, it } from 'vitest';
import {
  createBooks,
  activityId,
  Decimal,
  costObjectId,
  instant,
  ledgerId,
  MeterRegistry,
  sourceId,
} from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import { readLines, registerMeters } from '../src/index.js';

/** A fresh accounting system for comparing effective reports. */
function booksFixture() {
  const meters = new MeterRegistry();
  registerMeters(meters);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new MemoryCostObjectDirectory();
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  return {
    books,
    directory,
    source: books.source({
      sources: [sourceId('codex:session-log')],
      namespaces: ['codex'],
    }),
  };
}
/** A synthetic cumulative snapshot with a distinct native observation rank. */
function event(ordinal: number, input: number) {
  return JSON.stringify({
    type: 'event_msg',
    ordinal,
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
}
const header = [
  JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-a', model_provider: 'vendor-a' },
  }),
  JSON.stringify({
    type: 'turn_context',
    ordinal: 1,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-a', model: 'model-a' },
  }),
];

// An early file and its later complete copy must lead to the same effective report.
it('reconciles overlapping rollout snapshots in either order and on replay', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const early = [...header, event(2, 10)];
  const complete = [...early, event(3, 15)];
  await readLines(early, a.source);
  await readLines(complete, a.source);
  await readLines(complete, b.source);
  await readLines(early, b.source);
  await readLines(complete, b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  const left = await a.books.report(await a.books.cut(), { asOf });
  const right = await b.books.report(await b.books.cut(), { asOf });
  expect(left).toEqual(right);
  expect(left.suspense.lines).toBe(1);
  expect(
    left.suspense.quantities
      .find((q) => q.meter === 'model-usage:input-tokens')
      ?.value.toString(),
  ).toBe('15');
});

it('uses stable attribution time when a later observation is encountered first', async () => {
  const a = booksFixture();
  const b = booksFixture();
  for (const fixture of [a, b]) {
    await fixture.directory.create(costObjectId('project:one'));
    await fixture.directory.mapHint(
      'codex:session',
      'session-a',
      costObjectId('project:one'),
      instant('2024-01-01T00:00:30Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const stable = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session-a', model_provider: 'vendor-a' },
    }),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 1,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    }),
  ];
  const earlier = [...stable, event(2, 10)];
  const later = [...earlier, event(3, 15).replace('00:00:00Z', '00:01:00Z')];
  await readLines(earlier, a.source);
  await readLines(later, a.source);
  await readLines(later, b.source);
  await readLines(earlier, b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
});

it('handles conflicting copies of the same ranked observation independently of arrival order', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const left = [...header, event(2, 10)];
  const right = [...header, event(2, 20)];
  await readLines(left, a.source);
  await readLines(right, a.source);
  await readLines(right, b.source);
  await readLines(left, b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
});

it('prefers a larger token count when same-rank observations differ', async () => {
  const fixture = booksFixture();
  await readLines([...header, event(2, 9)], fixture.source);
  await readLines([...header, event(2, 10)], fixture.source);
  const line = await fixture.source.line(activityId('codex:session-a/turn-a'));
  expect(line?.facts.measurements[0]?.value.toString()).toBe('10');
});

it('does not append another correction when a complete rollout is replayed', async () => {
  const fixture = booksFixture();
  const full = [...header, event(2, 10), event(3, 15)];
  await readLines(full, fixture.source);
  const before = await fixture.source.line(
    activityId('codex:session-a/turn-a'),
  );
  await readLines(full, fixture.source);
  const after = await fixture.source.line(activityId('codex:session-a/turn-a'));
  expect(before?.revision).toBe(1);
  expect(after?.revision).toBe(before?.revision);
});

it('converges on the larger observation in either arrival order', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const early = [...header, event(2, 10)];
  const complete = [...header, event(2, 20)];
  await readLines(early, a.source);
  await readLines(complete, a.source);
  await readLines(complete, b.source);
  await readLines(early, b.source);
  for (const fixture of [a, b]) {
    const line = await fixture.source.line(
      activityId('codex:session-a/turn-a'),
    );
    expect(line?.facts.measurements[0]?.value.toString()).toBe('20');
    expect(line?.destination).toEqual({ kind: 'suspense' });
  }
});

it('names conflicting metadata while preserving the first destination', async () => {
  const a = booksFixture();
  const b = booksFixture();
  for (const fixture of [a, b]) {
    await fixture.directory.create(costObjectId('project:one'));
    await fixture.directory.mapHint(
      'codex:project',
      '/work/project-a',
      costObjectId('project:one'),
      instant('2023-01-01T00:00:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const absent = [...header, event(2, 10)];
  const present = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: {
        id: 'session-a',
        model_provider: 'vendor-a',
        cwd: '/work/project-a',
      },
    }),
    ...header.slice(1),
    event(2, 10),
  ];
  await readLines(absent, a.source);
  const conflictA = await readLines(present, a.source);
  await readLines(present, b.source);
  const conflictB = await readLines(absent, b.source);
  for (const conflict of [conflictA, conflictB]) {
    expect(conflict.conflictingHints).toBe(1);
    expect(conflict.conflictingActivities).toEqual(['codex:session-a/turn-a']);
  }
  const lineA = await a.source.line(activityId('codex:session-a/turn-a'));
  const lineB = await b.source.line(activityId('codex:session-a/turn-a'));
  expect(lineA?.destination).toEqual({ kind: 'suspense' });
  expect(lineB?.destination).toEqual({
    kind: 'cost-object',
    id: costObjectId('project:one'),
  });
  expect(lineA?.facts.measurements[0]?.value.toString()).toBe('10');
  expect(lineB?.facts.measurements[0]?.value.toString()).toBe('10');
});

it('reports per-turn deltas once for distinct turns and a rollout replay', async () => {
  const fixture = booksFixture();
  const context = (ordinal: number, id: string) =>
    JSON.stringify({
      type: 'turn_context',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: id, model: 'model-a' },
    });
  const usage = (
    ordinal: number,
    input: number,
    cached: number,
    output: number,
    reasoning: number,
  ) =>
    JSON.stringify({
      type: 'event_msg',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 1,
            reasoning_output_tokens: 0,
          },
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: output,
            reasoning_output_tokens: reasoning,
          },
        },
      },
    });
  const rows = [
    header[0] as string,
    context(1, 'turn-a'),
    usage(2, 10, 2, 4, 1),
    context(3, 'turn-b'),
    usage(4, 25, 5, 10, 3),
  ];
  await readLines(rows, fixture.source);
  await readLines(rows, fixture.source);
  const report = await fixture.books.report(await fixture.books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(2);
  expect(
    Object.fromEntries(
      report.suspense.quantities.map((q) => [q.meter, q.value.toString()]),
    ),
  ).toEqual({
    'model-usage:input-tokens': '25',
    'model-usage:cache-read-input-tokens': '5',
    'model-usage:output-tokens': '10',
    'model-usage:reasoning-output-tokens': '3',
  });
});

it('lets a composer price initial facts and replacement facts before writing', async () => {
  const fixture = booksFixture();
  const price = (
    facts: import('@usage-accounting/core').ActivityFacts,
  ): import('@usage-accounting/core').ActivityFacts => ({
    ...facts,
    cost: {
      kind: 'priced',
      amounts: [
        {
          amount: Decimal.parse(facts.measurements[0]?.value.toString() ?? '0'),
          currency: 'USD',
          basis: 'estimate',
        },
      ],
    },
  });
  const sink = {
    line: fixture.source.line,
    record: (input: import('@usage-accounting/core').RecordInput) =>
      fixture.source.record({ ...input, facts: price(input.facts) }),
    correct: (input: import('@usage-accounting/core').CorrectInput) =>
      fixture.source.correct({ ...input, facts: price(input.facts) }),
  };
  await readLines([...header, event(2, 10), event(3, 15)], sink);
  const line = await fixture.source.line(activityId('codex:session-a/turn-a'));
  expect(line?.facts.cost.kind).toBe('priced');
  if (line?.facts.cost.kind !== 'priced')
    throw new Error('expected priced facts');
  expect(line.facts.cost.amounts[0]?.amount.toString()).toBe('15');
});
