/** The documented example must retain unknown and unattributed evidence on replay. */
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  writeFileSync,
  rmSync,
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
          lines: 3,
          unknownCost: 2,
          money: [{ exact: '0.0081', formatted: '0.01' }],
        },
        planning: { lines: 1 },
        execution: { lines: 2, unknownCost: 2 },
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
      join(root, 'examples/total-cost/sample/transcript.jsonl'),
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
