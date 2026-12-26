/**
 * The first usable version is done when this passes: two tasks, local Claude
 * Code and Codex sessions and recorded CI jobs in, one report out. Expected amounts are
 * worked out by hand from the published list prices, beside each fixture.
 */
import { Decimal } from '@usage-accounting/core';
import { afterEach, beforeEach, expect, it } from 'vitest';
import {
  message,
  rollout,
  task,
  Workspace,
  type Report,
  type Totals,
} from './fixture.ts';

let workspace: Workspace;
beforeEach(() => {
  workspace = new Workspace();
  writeEvidence(workspace);
});
afterEach(() => {
  workspace.remove();
});

/** A recorded workflow job with the context a caller keeps beside it. */
function job(
  id: number,
  seconds: number,
  fields: Record<string, unknown> = {},
  context: Record<string, unknown> = {},
) {
  const started = Date.parse('2026-12-24T23:30:00Z');
  const at = (ms: number) => new Date(ms).toISOString().replace('.000Z', 'Z');
  return {
    job: {
      id,
      run_id: 900 + id,
      status: 'completed',
      conclusion: 'success',
      started_at: at(started),
      completed_at: at(started + seconds * 1000),
      labels: ['ubuntu-latest'],
      ...fields,
    },
    runId: 900 + id,
    attempt: 1,
    repositoryVisibility: 'private',
    ...context,
  };
}

const workB = [
  // No published price: unknown, never zero.
  message('b-work', {
    model: 'example-unlisted',
    session: 'session-b-work',
    branch: 'feature/b',
    usage: { input_tokens: 40_000, output_tokens: 4_000 },
  }),
];

function writeEvidence(target: Workspace) {
  const planned = message('a-plan', {
    // 100k in at 4/M + 10k out at 20/M = 0.40 + 0.20 = 0.60
    model: 'claude-opus-5-5',
    session: 'session-a-plan',
    usage: { input_tokens: 100_000, output_tokens: 10_000 },
  });
  const partial = message('a-plan', {
    model: 'claude-opus-5-5',
    session: 'session-a-plan',
    usage: { input_tokens: 100_000, output_tokens: 12 },
  });
  target.transcript('logs/project/a-plan.jsonl', [
    { ...partial, message: { ...partial.message, stop_reason: null } },
    planned,
  ]);
  // A resumed session copies earlier messages into a new file. It is read
  // later, so the partial message above is corrected first.
  target.transcript('logs/project/a-resumed.jsonl', [planned]);
  target.transcript('logs/project/a-work.jsonl', [
    message('a-work-1', {
      // 500k in at 2/M + 20k out at 10/M + 1M cache read at 0.20/M
      // + 100k cache write at 2.50/M + 3 searches at 10/1000
      // = 1.00 + 0.20 + 0.20 + 0.25 + 0.03 = 1.68
      model: 'claude-sonnet-5',
      session: 'session-a-work',
      usage: {
        input_tokens: 500_000,
        output_tokens: 20_000,
        cache_read_input_tokens: 1_000_000,
        cache_creation_input_tokens: 100_000,
        server_tool_use: { web_search_requests: 3, web_fetch_requests: 0 },
      },
    }),
    message('a-work-2', {
      // Over 100k of prompt: 200k in at 0.50/M + 1k out at 2.50/M = 0.1025
      model: 'claude-haiku-5-5',
      session: 'session-a-work',
      usage: { input_tokens: 200_000, output_tokens: 1_000 },
    }),
  ]);
  target.transcript('logs/project/b-plan.jsonl', [
    message('b-plan', {
      // 50k in at 2/M + 5k out at 10/M = 0.10 + 0.05 = 0.15
      model: 'claude-sonnet-5',
      session: 'session-b-plan',
      branch: 'feature/b',
      usage: { input_tokens: 50_000, output_tokens: 5_000 },
    }),
  ]);
  target.transcript('logs/project/b-work.jsonl', workB);
  target.transcript(
    'codex/sessions/a-work.jsonl',
    rollout('a-work', {
      // Over 272k of prompt, so all at the long rate: 100k in at 4/M
      // + 200k cached at 0.20/M + 10k out at 15/M = 0.40 + 0.04 + 0.15 = 0.59
      model: 'gpt-6.2-sol',
      session: 'session-a-codex',
      input: 300_000,
      cached: 200_000,
      output: 10_000,
    }),
  );
  target.transcript(
    'codex/archived/b-plan.jsonl',
    rollout('b-plan', {
      // 100k in at 1/M + 4k out at 5/M = 0.10 + 0.02 = 0.12
      model: 'gpt-6.1-terra',
      session: 'session-b-codex-plan',
      branch: 'feature/b',
      input: 100_000,
      output: 4_000,
      reasoning: 1_000,
    }),
  );
  target.transcript(
    'codex/sessions/unclaimed.jsonl',
    rollout('unclaimed', {
      // 10k in at 0.10/M = 0.001, half an hour before the report
      model: 'gpt-6-luna',
      session: 'session-other-codex',
      branch: 'main',
      at: '2026-12-24T23:30:00Z',
      input: 10_000,
    }),
  );
  target.transcript('logs/other/unclaimed.jsonl', [
    message('other', {
      // 100k in at 2/M = 0.20, half a day before the report
      model: 'claude-sonnet-5',
      session: 'session-other',
      branch: 'feature/other',
      at: '2026-12-24T12:00:00Z',
      usage: { input_tokens: 100_000 },
    }),
    message('older', {
      // 1k in at 0.10/M = 0.0001, five and a half days before the report
      model: 'claude-haiku-5-5',
      session: 'session-other',
      branch: 'feature/other',
      at: '2026-12-19T12:00:00Z',
      usage: { input_tokens: 1_000 },
    }),
  ]);
  target.jobs([
    // 125 s bills as 3 minutes at 0.006 = 0.018
    job(1, 125, { head_branch: 'feature/a' }),
    // Matched only by pull request: 1 minute at 0.010
    job(2, 60, { labels: ['windows-latest'] }, { pullRequests: [12] }),
    // Standard runners are free for public repositories: a known zero.
    job(
      3,
      600,
      { head_branch: 'feature/b' },
      { repositoryVisibility: 'public' },
    ),
    // No task: 30 s bills as 1 minute at 0.006, half an hour before the report
    job(4, 30, { head_branch: 'main' }),
    job(5, 30, {
      head_branch: 'feature/a',
      status: 'in_progress',
      conclusion: null,
      completed_at: null,
    }),
  ]);
  target.config(
    [
      task('task-a', {
        branches: ['feature/a'],
        pullRequests: [11],
        planningSessions: ['session-a-plan'],
      }),
      task('task-b', {
        branches: ['feature/b'],
        pullRequests: [12],
        planningSessions: ['session-b-plan', 'session-b-codex-plan'],
      }),
    ],
    { codexRoots: ['codex/sessions', 'codex/archived'] },
  );
}

/** Exact sum of list-price USD, the only money these fixtures produce. */
function usd(...parts: Totals[]): string {
  return parts
    .flatMap((part) => part.money)
    .reduce((sum, { currency, basis, exact }) => {
      expect([currency, basis]).toEqual(['USD', 'list']);
      return sum.add(Decimal.parse(exact));
    }, Decimal.parse('0'))
    .toString();
}
const summary = (totals: Totals) => ({
  lines: totals.lines,
  unknownCost: totals.unknownCost,
  usd: usd(totals),
});
const byValue = (item: Report['tasks'][number] | undefined, key: string) =>
  Object.fromEntries(
    (item?.breakdown.find((part) => part.key === key)?.buckets ?? []).map(
      (bucket) => [bucket.value.value ?? '(absent)', summary(bucket)],
    ),
  );

it('reports what each task cost, split into planning and execution', () => {
  const report = workspace.report();
  expect(
    report.tasks.map(({ id, total, planning, execution }) => ({
      id,
      total: summary(total),
      planning: summary(planning),
      execution: summary(execution),
    })),
  ).toEqual([
    {
      id: 'task-a',
      total: { lines: 5, unknownCost: 0, usd: '2.9905' },
      // The planning session ran on the task's own branch.
      planning: { lines: 1, unknownCost: 0, usd: '0.6' },
      execution: { lines: 4, unknownCost: 0, usd: '2.3905' },
    },
    {
      id: 'task-b',
      total: { lines: 5, unknownCost: 1, usd: '0.28' },
      planning: { lines: 2, unknownCost: 0, usd: '0.27' },
      execution: { lines: 3, unknownCost: 1, usd: '0.01' },
    },
  ]);
  expect(byValue(report.tasks[0], 'model')).toEqual({
    '(absent)': { lines: 1, unknownCost: 0, usd: '0.018' },
    'claude-haiku-5-5': { lines: 1, unknownCost: 0, usd: '0.1025' },
    'claude-opus-5-5': { lines: 1, unknownCost: 0, usd: '0.6' },
    'claude-sonnet-5': { lines: 1, unknownCost: 0, usd: '1.68' },
    'gpt-6.2-sol': { lines: 1, unknownCost: 0, usd: '0.59' },
  });
  expect(byValue(report.tasks[1], 'model')).toMatchObject({
    'example-unlisted': { lines: 1, unknownCost: 1, usd: '0' },
  });
  expect(
    report.tasks[1]?.breakdown
      .find((part) => part.key === 'model')
      ?.buckets.find((bucket) => bucket.value.value === 'example-unlisted')
      ?.money,
  ).toEqual([]);
  expect(byValue(report.tasks[1], 'runner-class')).toEqual({
    '(absent)': { lines: 3, unknownCost: 1, usd: '0.27' },
    actions_linux: { lines: 1, unknownCost: 0, usd: '0' },
    actions_windows: { lines: 1, unknownCost: 0, usd: '0.01' },
  });
});

it('adds up exactly along every split', () => {
  for (const item of workspace.report().tasks) {
    const whole = summary(item.total);
    const splits = [
      [item.planning, item.execution],
      ...item.breakdown.map((part) => part.buckets),
    ];
    expect(splits).toHaveLength(5);
    for (const parts of splits)
      expect({
        lines: parts.reduce((sum, part) => sum + part.lines, 0),
        unknownCost: parts.reduce((sum, part) => sum + part.unknownCost, 0),
        usd: usd(...parts),
      }).toEqual(whole);
  }
});

it('holds evidence that matches no task in suspense, with its age', () => {
  const { suspense, reads } = workspace.report();
  expect(summary(suspense)).toEqual({
    lines: 4,
    unknownCost: 0,
    usd: '0.2071',
  });
  expect(suspense.ages).toEqual({
    underHour: 2,
    underDay: 1,
    underWeek: 1,
    older: 0,
  });
  expect(suspense.oldestOccurredAt).toBe('2026-12-19T12:00:00.000Z');
  // Nothing went missing: Codex session headers carry no usage, and the
  // unfinished job is not yet a cost.
  expect(
    reads.map((read) => [
      read.source,
      [read, ...(read.files ?? [])]
        .flatMap(({ skipped }) => Object.values(skipped))
        .reduce((sum, n) => sum + n, 0),
    ]),
  ).toEqual([
    ['claude-code', 0],
    ['codex', 3],
    ['github-actions', 1],
  ]);
});

it('prints the same figures for a person to read', () => {
  const rows = workspace
    .run()
    .split('\n')
    .map((line) => line.trim().split(/\s{2,}/));
  for (const row of [
    ['task-a', '5 lines', '2.99 USD list'],
    ['task-b', '5 lines', '0.28 USD list', '1 unknown cost'],
    ['example-unlisted', '1 line', 'no known cost', '1 unknown cost'],
    ['suspense (no single task)', '4 lines', '0.21 USD list'],
  ])
    expect(rows).toContainEqual(row);
});

it('replays to identical bytes, and new evidence moves only its task', () => {
  const before = workspace.run('--json');
  expect(workspace.run('--json')).toBe(before);
  workspace.transcript('logs/project/b-work.jsonl', [
    ...workB,
    message('b-work-2', {
      // 10k in at 2/M = 0.02
      model: 'claude-sonnet-5',
      session: 'session-b-work',
      branch: 'feature/b',
      usage: { input_tokens: 10_000 },
    }),
  ]);
  const first = JSON.parse(before) as Report;
  const second = workspace.report();
  expect(second.tasks[0]).toEqual(first.tasks[0]);
  expect(second.suspense).toEqual(first.suspense);
  expect(second.tasks[1]?.planning).toEqual(first.tasks[1]?.planning);
  expect(second.tasks.slice(1).map((t) => summary(t.execution))).toEqual([
    { lines: 4, unknownCost: 1, usd: '0.03' },
  ]);
}, 30_000);
