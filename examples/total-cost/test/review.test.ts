/** Replay counterexamples for corrections, visibility and line partitions. */
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '../../..');
it('keeps corrections and separates line buckets from cost components', () => {
  const dir = mkdtempSync(join(tmpdir(), 'composer-'));
  try {
    mkdirSync(join(dir, 'logs'));
    const sample = readFileSync(
      join(root, 'examples/total-cost/sample/claude-code/transcript.jsonl'),
      'utf8',
    ).split('\n')[0];
    if (!sample) throw new Error('missing fixture');
    const completed = JSON.parse(sample) as {
      message: {
        usage: { output_tokens: number; server_tool_use?: object };
        stop_reason?: string;
      };
    };
    completed.message.usage.server_tool_use = {
      web_search_requests: 2,
      web_fetch_requests: 1,
    };
    const partial = JSON.parse(JSON.stringify(completed)) as typeof completed;
    partial.message.usage.output_tokens = 30;
    delete partial.message.stop_reason;
    const job = {
      id: 202,
      run_id: 101,
      status: 'completed',
      conclusion: 'success',
      started_at: '2026-12-20T00:00:00Z',
      completed_at: '2026-12-20T00:01:00Z',
      head_branch: 'feature/example',
      labels: ['ubuntu-latest'],
    };
    writeFileSync(
      join(dir, 'jobs.json'),
      JSON.stringify([
        { job, runId: 101, attempt: 1, repositoryVisibility: 'public' },
        {
          job: { ...job, id: 203, completed_at: '2026-12-20T00:01:01Z' },
          runId: 101,
          attempt: 1,
          repositoryVisibility: 'private',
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
        ],
      }),
    );
    for (const records of [
      [partial, completed],
      [completed, partial],
    ]) {
      writeFileSync(
        join(dir, 'logs', 'sample.jsonl'),
        records.map((r) => JSON.stringify(r)).join('\n') + '\n',
      );
      const report = JSON.parse(
        execFileSync(
          'node',
          [
            'examples/total-cost/compose.ts',
            join(dir, 'config.json'),
            '--json',
          ],
          { cwd: root, encoding: 'utf8' },
        ),
      ) as {
        tasks: {
          planning: unknown;
          execution: unknown;
          breakdown: {
            key: string;
            buckets: { lines: number; money: unknown[] }[];
          }[];
          toolComponents: unknown;
        }[];
      };
      const task = report.tasks[0];
      expect(task?.planning).toMatchObject({
        lines: 1,
        money: [{ exact: '0.0281' }],
      });
      expect(task?.execution).toMatchObject({
        lines: 2,
        unknownCost: 0,
        money: [{ exact: '0.012' }],
      });
      const buckets =
        task?.breakdown.find((b) => b.key === 'tool')?.buckets ?? [];
      expect(buckets.reduce((sum, bucket) => sum + bucket.lines, 0)).toBe(3);
      expect(task?.toolComponents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'web-search', exact: '0.02' }),
        ]),
      );
    }
    writeFileSync(
      join(dir, 'logs', 'sample.jsonl'),
      sample.replace('claude-sonnet-4-5', 'unknown-example') + '\n',
    );
    writeFileSync(
      join(dir, 'jobs.json'),
      JSON.stringify([
        { job, runId: 101, attempt: 1, repositoryVisibility: 'public' },
      ]),
    );
    const zero = JSON.parse(
      execFileSync(
        'node',
        ['examples/total-cost/compose.ts', join(dir, 'config.json'), '--json'],
        { cwd: root, encoding: 'utf8' },
      ),
    ) as { tasks: { breakdown: { key: string; buckets: unknown[] }[] }[] };
    expect(
      zero.tasks[0]?.breakdown.find((b) => b.key === 'tool')?.buckets,
    ).toMatchObject([{ lines: 2, unknownCost: 1, money: [{ exact: '0' }] }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
