/** Pricing, coverage and presentation rules owned by the example itself. */
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { message, rollout, task, Workspace } from './fixture.ts';

let workspace: Workspace;
beforeEach(() => {
  workspace = new Workspace();
});
afterEach(() => {
  workspace.remove();
});
const cells = (text: string) =>
  text.split('\n').map((line) => line.trim().split(/\s{2,}/));

describe('prompt-length tiers', () => {
  it.each([
    // A flat-priced model keeps its price however long the prompt is.
    ['claude-haiku-4-5', { input_tokens: 150_000 }, '0.15'],
    ['claude-sonnet-4-5', { cache_read_input_tokens: 1_000_000 }, '0.3'],
    // The boundary itself is standard; cached tokens count toward it.
    ['claude-haiku-5-5', { input_tokens: 100_000 }, '0.01'],
    ['claude-haiku-5-5', { input_tokens: 100_001 }, '0.0500005'],
    [
      'claude-haiku-5-5',
      { input_tokens: 1, cache_read_input_tokens: 100_000 },
      '0.0050005',
    ],
    [
      'claude-haiku-5-5',
      { input_tokens: 1, cache_creation_input_tokens: 100_000 },
      '0.0625005',
    ],
  ])('prices %s with %j at %s', (model, usage, exact) => {
    workspace.transcript('logs/a.jsonl', [message('a', { model, usage })]);
    workspace.config([task('task-a', { branches: ['feature/a'] })]);
    expect(workspace.report().tasks[0]?.total).toMatchObject({
      lines: 1,
      unknownCost: 0,
      money: [{ exact }],
    });
  });
});

describe('Codex rollouts', () => {
  const roots = { codexRoots: ['codex/sessions', 'codex/archived'] };
  const total = () => workspace.report().tasks[0]?.total;
  beforeEach(() => {
    workspace.transcript('codex/archived/empty.jsonl', []);
    workspace.config([task('task-a', { branches: ['feature/a'] })], roots);
  });

  it.each([
    // 272k is still the short rate: 2/M. Reasoning is part of the output.
    [{ input: 272_000 }, '0.544'],
    [{ input: 0, output: 1_000, reasoning: 900 }, '0.01'],
    // One more token, cached or not, moves the whole request to 4/M in,
    // 0.20/M cached and 15/M out.
    [{ input: 272_001 }, '1.088004'],
    [{ input: 272_001, cached: 272_000, output: 1_000 }, '0.069404'],
    // 900 ordinary at 2/M and 100 written to the cache at 2.50/M.
    [{ input: 1_000, written: 100 }, '0.00205'],
    // Written tokens count toward the long rate too: 5/M.
    [{ input: 272_001, written: 272_001 }, '1.360005'],
    // No published long rate, so the only rate applies: 1.75/M.
    [{ input: 300_000, model: 'gpt-5.2' }, '0.525'],
  ])('prices %j at %s', (fields, exact) => {
    workspace.transcript('codex/sessions/a.jsonl', rollout('a', fields));
    expect(total()).toMatchObject({
      lines: 1,
      unknownCost: 0,
      money: [{ exact }],
    });
  });

  it.each([
    ['through another provider', { provider: 'example-gateway' }],
    ['from before the rate card', { at: '2026-12-01T00:00:00Z' }],
  ])('leaves usage %s unknown', (_, fields) => {
    workspace.transcript(
      'codex/sessions/a.jsonl',
      rollout('a', { input: 1_000, ...fields }),
    );
    expect(total()).toMatchObject({ unknownCost: 1, money: [] });
  });

  it('reads compressed rollouts and counts a root that does not exist', () => {
    const rows = rollout('a', { input: 1_000 });
    writeFileSync(
      join(workspace.dir, 'codex/archived/a.jsonl.zst'),
      zstdCompressSync(rows.map((row) => JSON.stringify(row) + '\n').join('')),
    );
    expect(total()).toMatchObject({ lines: 1, money: [{ exact: '0.002' }] });
    expect(workspace.run()).toMatch(/read codex .*missing-root 1/);
  });

  it('counts an archived copy once and shows labels it had to omit', () => {
    const rows = rollout('a', { input: 1_000_000, branch: 'not a branch' });
    workspace.transcript('codex/sessions/2026/a.jsonl', rows);
    workspace.transcript('codex/archived/a.jsonl', rows);
    expect(workspace.report().suspense.lines).toBe(1);
    expect(workspace.run()).toMatch(
      /read codex +1 recorded {2}1 repeated {2}labels omitted: branch 2 {2}skipped: context-record 2/,
    );
  });
});

it('prices records that carry fields the reader does not know', () => {
  const known = message('a', {
    usage: {
      input_tokens: 1_000_000,
      service_tier: 'priority',
      future_tokens: 5,
    },
  });
  workspace.transcript('logs/a.jsonl', [
    {
      ...known,
      futureRecordField: { nested: true },
      message: { ...known.message, futureMessageField: 'x' },
    },
  ]);
  workspace.config([task('task-a', { branches: ['feature/a'] })]);
  expect(workspace.report().tasks[0]?.total).toMatchObject({
    lines: 1,
    money: [{ exact: '2' }],
  });
  expect(workspace.run()).toContain(
    'usage not priced: service_tier 1, future_tokens 1',
  );
});

it('leaves usage from before the first rate card unknown', () => {
  workspace.transcript('logs/a.jsonl', [
    message('a', { at: '2026-12-01T00:00:00Z', usage: { input_tokens: 1000 } }),
  ]);
  workspace.config([task('task-a', { branches: ['feature/a'] })]);
  expect(workspace.report().tasks[0]?.total).toMatchObject({
    unknownCost: 1,
    money: [],
  });
});

it('counts symbolic links found inside a root', () => {
  workspace.transcript('elsewhere/b.jsonl', [message('b')]);
  workspace.transcript('logs/a.jsonl', [message('a')]);
  symlinkSync(
    join(workspace.dir, 'elsewhere'),
    join(workspace.dir, 'logs/linked'),
  );
  symlinkSync(
    join(workspace.dir, 'elsewhere/b.jsonl'),
    join(workspace.dir, 'logs/b.jsonl'),
  );
  workspace.config([task('task-a', { branches: ['feature/a'] })]);
  expect(workspace.report()).toMatchObject({
    tasks: [{ total: { lines: 1 } }],
    reads: [{ source: 'claude-code', skipped: { symlink: 2 } }, {}, {}],
  });
  expect(workspace.run()).toContain('skipped: symlink 2');
});

it('prints breakdowns, tools, conflicts and skips in the text report', () => {
  workspace.transcript('logs/a.jsonl', [
    message('a', {
      usage: {
        input_tokens: 1_000_000,
        server_tool_use: { web_search_requests: 100, web_fetch_requests: 0 },
      },
    }),
    // The same message copied into a session with another branch.
    message('a', { branch: 'feature/b' }),
  ]);
  workspace.write('logs/broken.jsonl', '{\n');
  workspace.jobs([
    {
      job: {
        id: 1,
        run_id: 2,
        status: 'completed',
        conclusion: 'success',
        started_at: '2026-12-20T00:00:00Z',
        completed_at: '2026-12-20T00:10:00Z',
        head_branch: 'feature/a',
        labels: ['ubuntu-latest'],
      },
      runId: 2,
      attempt: 1,
      repositoryVisibility: 'private',
    },
  ]);
  workspace.config([task('Fix login', { branches: ['feature/a'] })]);
  const rows = cells(workspace.run());
  expect(rows).toEqual(
    expect.arrayContaining([
      ['Fix login', '2 lines', '3.06 USD list'],
      ['claude-sonnet-5', '1 line', '3.00 USD list'],
      ['actions_linux', '1 line', '0.06 USD list'],
      ['web-search', '1.00 USD list'],
      ['non-tool', '2.06 USD list'],
    ]),
  );
  expect(rows.flat()).not.toContain('web-fetch');
  const read = rows.find((row) => row[0] === 'read claude-code');
  expect(read).toContain('1 conflicting hints');
  expect(read?.at(-1)).toMatch(/^skipped: \S+ 1$/);
});

it('names suspense that is later than the report instant', () => {
  workspace.transcript('logs/a.jsonl', [
    message('a', { at: '2026-12-26T00:00:00Z' }),
    message('b', { at: '2026-12-24T23:30:00Z' }),
  ]);
  workspace.config([]);
  expect(workspace.run()).toContain(
    'age: 1 later than asOf, 1 under an hour; oldest 2026-12-24T23:30',
  );
});

it('holds a session claimed by two tasks, even when its branch matches', () => {
  workspace.transcript('logs/a.jsonl', [
    message('a', { session: 'session-shared' }),
  ]);
  workspace.config([
    task('task-a', {
      branches: ['feature/a'],
      planningSessions: ['session-shared'],
    }),
    task('task-b', { planningSessions: ['session-shared'] }),
  ]);
  expect(workspace.report()).toMatchObject({
    tasks: [{ total: { lines: 0 } }, { total: { lines: 0 } }],
    suspense: { lines: 1 },
  });
});

it('names an invalid report instant', () => {
  workspace.config([], { asOf: '2026-12-25' });
  expect(() => workspace.run()).toThrow('asOf must be a UTC timestamp');
});

it.each([
  [[{ id: 'task-a' }], 'tasks[0].branches must be an array of strings'],
  [[task('x'), task('x')], 'tasks[1].id must be a unique, non-empty string'],
])('names the invalid config field', (tasks, expected) => {
  workspace.config(tasks);
  expect(() => workspace.run()).toThrow(expected);
});
