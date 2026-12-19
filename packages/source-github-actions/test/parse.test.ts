/** Contract examples for translating individual workflow job attempts. */
import { describe, expect, it } from 'vitest';
import { parseJob } from '../src/index.js';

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

describe('workflow job observations', () => {
  it('preserves a workflow name containing ordinary spaces', () => {
    const result = parseJob(
      { ...job, workflow_name: 'Build and test' },
      context,
    );
    expect(result.kind).toBe('record');
    if (result.kind !== 'record') return;
    expect(result.input.hints).toContainEqual(
      expect.objectContaining({
        kind: 'github-actions:workflow',
        value: 'Build and test',
      }),
    );
  });
  it('recognises a third-party runner label on a self-hosted runner', () => {
    const result = parseJob(
      { ...job, labels: ['self-hosted', 'buildjet-2vcpu-ubuntu-2204'] },
      context,
    );
    expect(result.kind).toBe('record');
    if (result.kind !== 'record') return;
    expect(result.input.facts.dimensions).toMatchObject({
      'runner-vendor': 'buildjet',
      'runner-class': 'buildjet-2vcpu-ubuntu-2204',
      os: 'linux',
    });
  });
  it('records exact elapsed seconds and keeps attempts distinct', () => {
    const first = parseJob(job, context);
    const second = parseJob(job, { ...context, attempt: 2 });
    expect(first.kind).toBe('record');
    expect(second.kind).toBe('record');
    if (first.kind !== 'record' || second.kind !== 'record') return;
    expect(first.input.id).not.toBe(second.input.id);
    expect(first.input.facts.measurements[0]?.value.toString()).toBe('1');
  });

  it('counts skipped and in-progress jobs without recording them', () => {
    expect(parseJob({ ...job, conclusion: null }, context).kind).toBe('skip');
    expect(parseJob({ ...job, conclusion: 'skipped' }, context).kind).toBe(
      'skip',
    );
    expect(parseJob({ ...job, status: 'in_progress' }, context).kind).toBe(
      'skip',
    );
  });

  it('records cancelled jobs only when their wall time is known', () => {
    expect(parseJob({ ...job, conclusion: 'cancelled' }, context).kind).toBe(
      'record',
    );
    expect(
      parseJob({ ...job, conclusion: 'cancelled', completed_at: null }, context)
        .kind,
    ).toBe('skip');
  });

  it('rejects malformed, reversed, or fractional timestamps', () => {
    for (const completed_at of [
      'invalid',
      '2025-12-31T23:59:59Z',
      '2026-01-01T00:00:01.500Z',
    ]) {
      expect(parseJob({ ...job, completed_at }, context).kind).toBe('skip');
    }
  });

  it('does not copy job or step content into the observation', () => {
    const result = parseJob(
      { ...job, name: 'private content', steps: [{ name: 'private command' }] },
      context,
    );
    const serialized = JSON.stringify(result, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value,
    );
    expect(serialized).not.toContain('private content');
    expect(serialized).not.toContain('private command');
  });

  it('records validated attribution and operating system without copying arbitrary labels', () => {
    const result = parseJob(
      {
        ...job,
        head_branch: 'feature/example',
        head_sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        workflow_name: 'build',
        labels: ['ubuntu-latest', 'secret command'],
      },
      { ...context, pullRequests: [4] },
    );
    expect(result.kind).toBe('record');
    if (result.kind !== 'record') return;
    expect(result.input.facts.dimensions.os).toBe('linux');
    expect(result.input.hints.map((hint) => [hint.kind, hint.value])).toEqual(
      expect.arrayContaining([
        ['github-actions:branch', 'feature/example'],
        ['github-actions:commit', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
        ['github-actions:workflow', 'build'],
        ['github-actions:pull-request', '4'],
      ]),
    );
    expect(JSON.stringify(result.input.hints)).not.toContain('secret command');
  });
});
