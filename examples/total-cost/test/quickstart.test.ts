/** The documented example must retain unknown and unattributed evidence on replay. */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  writeFileSync,
  rmSync,
  symlinkSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');
const run = () =>
  execFileSync('node', ['examples/total-cost/compose.ts', '--json'], {
    cwd: root,
    encoding: 'utf8',
  });

it('replays deterministically and reports attribution and uncertainty', () => {
  const first = run();
  expect(run()).toBe(first);
  const report: unknown = JSON.parse(first);
  expect(report).toMatchObject({
    tasks: [
      {
        id: 'task-a',
        total: {
          lines: 4,
          unknownCost: 2,
          money: [{ exact: '0.0381', formatted: '0.04' }],
        },
        planning: { lines: 1 },
        execution: { lines: 3, unknownCost: 2, money: [{ exact: '0.03' }] },
      },
    ],
    suspense: { lines: 1, ages: { older: 1 } },
  });
});

it('discovers nested transcript roots and attributes pull requests', () => {
  const dir = mkdtempSync(join(tmpdir(), 'total-cost-'));
  try {
    mkdirSync(join(dir, 'logs', 'nested'), { recursive: true });
    copyFileSync(
      join(root, 'examples/total-cost/sample/claude-code/transcript.jsonl'),
      join(dir, 'logs', 'nested', 'sample.jsonl'),
    );
    writeFileSync(
      join(dir, 'jobs.json'),
      JSON.stringify([
        {
          job: {
            id: 202,
            run_id: 101,
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-20T00:00:00Z',
            completed_at: '2026-12-20T00:01:00Z',
            labels: ['ubuntu-latest'],
          },
          runId: 101,
          attempt: 1,
          pullRequests: [7],
        },
      ]),
    );
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        asOf: '2027-01-01T00:00:00Z',
        repository: {
          owner: 'example-owner',
          repository: 'example-repo',
          repositoryId: 303,
        },
        transcriptRoots: ['logs'],
        jobs: 'jobs.json',
        tasks: [
          {
            id: 'task-a',
            branches: ['feature/example'],
            pullRequests: [7],
            planningSessions: ['session-plan'],
          },
        ],
      }),
    );
    const report: unknown = JSON.parse(
      execFileSync(
        'node',
        ['examples/total-cost/compose.ts', join(dir, 'config.json'), '--json'],
        { cwd: root, encoding: 'utf8' },
      ),
    );
    expect(report).toMatchObject({
      tasks: [{ planning: { lines: 1 }, execution: { lines: 2 } }],
      suspense: { lines: 1 },
    });
    const transcript = readFileSync(
      join(dir, 'logs', 'nested', 'sample.jsonl'),
      'utf8',
    )
      .replace('claude-sonnet-4-5', 'claude-haiku-5-5')
      .replace('"input_tokens":1200', '"input_tokens":200000');
    writeFileSync(join(dir, 'logs', 'nested', 'sample.jsonl'), transcript);
    const long: unknown = JSON.parse(
      execFileSync(
        'node',
        ['examples/total-cost/compose.ts', join(dir, 'config.json'), '--json'],
        { cwd: root, encoding: 'utf8' },
      ),
    );
    expect(long).toMatchObject({
      tasks: [{ planning: { money: [{ exact: '0.10075' }] } }],
    });
    writeFileSync(
      join(dir, 'logs', 'nested', 'sample.jsonl'),
      transcript.replace(
        '"output_tokens":300',
        '"server_tool_use":{"web_search_requests":2,"web_fetch_requests":1},"output_tokens":300',
      ),
    );
    const toolsReport = JSON.parse(
      execFileSync(
        'node',
        ['examples/total-cost/compose.ts', join(dir, 'config.json'), '--json'],
        { cwd: root, encoding: 'utf8' },
      ),
    ) as { tasks: { toolComponents: unknown[] }[] };
    expect(toolsReport.tasks[0]?.toolComponents).toContainEqual(
      expect.objectContaining({
        name: 'web-search',
        exact: '0.02',
      }),
    );
    writeFileSync(
      join(dir, 'jobs.json'),
      JSON.stringify([
        {
          job: {
            id: 202,
            run_id: 101,
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-20T00:00:00Z',
            completed_at: '2026-12-20T00:01:00Z',
            head_branch: 'feature/example',
            labels: ['ubuntu-latest'],
          },
          runId: 101,
          attempt: 1,
          pullRequests: [7],
        },
      ]),
    );
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        asOf: '2027-01-01T00:00:00Z',
        repository: {
          owner: 'example-owner',
          repository: 'example-repo',
          repositoryId: 303,
        },
        transcriptRoots: ['logs'],
        jobs: 'jobs.json',
        tasks: [
          {
            id: 'task-a',
            branches: ['feature/example'],
            pullRequests: [],
            planningSessions: ['session-plan'],
          },
          {
            id: 'task-b',
            branches: [],
            pullRequests: [7],
            planningSessions: [],
          },
        ],
      }),
    );
    const conflict: unknown = JSON.parse(
      execFileSync(
        'node',
        ['examples/total-cost/compose.ts', join(dir, 'config.json'), '--json'],
        { cwd: root, encoding: 'utf8' },
      ),
    );
    expect(conflict).toMatchObject({
      tasks: [
        { planning: { lines: 1 }, execution: { lines: 1 } },
        { total: { lines: 0 } },
      ],
      suspense: { lines: 2 },
    });
    const parsed = conflict as { tasks: { breakdown: { key: string }[] }[] };
    expect(parsed.tasks[1]?.breakdown.map((part) => part.key)).toEqual([
      'model',
      'tool',
      'runner-vendor',
      'runner-class',
    ]);
    symlinkSync(join(dir, 'logs'), join(dir, 'linked'));
    writeFileSync(
      join(dir, 'jobs.json'),
      JSON.stringify([
        { job: {}, runId: 1, attempt: 1, pullRequests: { number: 7 } },
        {
          job: {
            id: 202,
            run_id: 101,
            status: 'completed',
            conclusion: 'success',
            started_at: '2026-12-20T00:00:00Z',
            completed_at: '2026-12-20T00:01:00Z',
            head_branch: 'feature/example',
            labels: ['ubuntu-latest'],
          },
          runId: 101,
          attempt: 1,
          pullRequests: [7],
        },
      ]),
    );
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        asOf: '2027-01-01T00:00:00Z',
        repository: {
          owner: 'example-owner',
          repository: 'example-repo',
          repositoryId: 303,
        },
        transcriptRoots: ['linked'],
        jobs: 'jobs.json',
        tasks: [
          {
            id: 'task-a',
            branches: [],
            pullRequests: [7],
            planningSessions: [],
          },
        ],
      }),
    );
    const skipped: unknown = JSON.parse(
      execFileSync(
        'node',
        ['examples/total-cost/compose.ts', join(dir, 'config.json'), '--json'],
        { cwd: root, encoding: 'utf8' },
      ),
    );
    expect(skipped).toMatchObject({
      tasks: [{ total: { lines: 1 } }],
      suspense: { lines: 0 },
      reads: [
        { skipped: { symlink: 1 } },
        { source: 'codex', files: [] },
        { skipped: { 'malformed-envelope': 1 } },
      ],
    });
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        asOf: '2027-01-01T00:00:00Z',
        repository: {
          owner: 'example-owner',
          repository: 'example-repo',
          repositoryId: 303,
        },
        transcriptRoots: ['logs'],
        jobs: 'jobs.json',
        tasks: [
          {
            id: 'task-a',
            branches: ['feature/example'],
            pullRequests: [],
            planningSessions: ['session-plan'],
          },
          {
            id: 'task-a/planning',
            branches: ['feature/example'],
            pullRequests: [7],
            planningSessions: [],
          },
        ],
      }),
    );
    const shared: unknown = JSON.parse(
      execFileSync(
        'node',
        ['examples/total-cost/compose.ts', join(dir, 'config.json'), '--json'],
        { cwd: root, encoding: 'utf8' },
      ),
    );
    expect(shared).toMatchObject({
      tasks: [
        { planning: { lines: 1 }, execution: { lines: 0 } },
        { total: { lines: 0 } },
      ],
      suspense: { lines: 3 },
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('prints a readable report without folding unknown cost or suspense', () => {
  const text = execFileSync('node', ['examples/total-cost/compose.ts'], {
    cwd: root,
    encoding: 'utf8',
  });
  const rows = text.split('\n').map((line) => line.trim().split(/\s{2,}/));
  expect(rows).toContainEqual([
    'task-a',
    '4 lines',
    '0.04 USD list',
    '2 unknown cost',
  ]);
  expect(rows).toContainEqual(['planning', '1 line', '0.01 USD list']);
  expect(rows).toContainEqual([
    'execution',
    '3 lines',
    '0.03 USD list',
    '2 unknown cost',
  ]);
  expect(rows).toContainEqual([
    'suspense (no single task)',
    '1 line',
    'no known cost',
    '1 unknown cost',
  ]);
  expect(text).toContain('age: 1 a week or more; oldest 2026-12-20');
  expect(rows).toContainEqual(['read claude-code', '3 recorded', '0 repeated']);
});
