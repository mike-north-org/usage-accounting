/** Contract examples for translating individual workflow job attempts. */
import { describe, expect, it } from 'vitest';
import { parseJob } from '../src/index.js';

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

describe('workflow job observations', () => {
  it('rejects non-string repository identifiers without coercion', () => {
    const result = parseJob(job, {
      ...context,
      owner: 123 as unknown as string,
    });
    expect(result).toEqual({ kind: 'skip', reason: 'invalid-context' });
  });
  it('rejects invalid repository visibility before recording facts', () => {
    const result = parseJob(job, {
      ...context,
      repositoryVisibility: 'unexpected' as 'public',
    });
    expect(result).toEqual({ kind: 'skip', reason: 'invalid-context' });
  });
  it('captures each job field once before parsing', () => {
    let reads = 0;
    const value = {
      ...job,
      get status() {
        reads++;
        return reads === 1 ? 'completed' : 'in_progress';
      },
    };
    expect(parseJob(value, context).kind).toBe('record');
    expect(reads).toBe(1);
  });
  it('never treats mixed or self-hosted labels as a hosted class', () => {
    for (const labels of [
      ['Self-Hosted', 'ubuntu-latest'],
      ['ubuntu-latest', 'on-prem'],
    ]) {
      const result = parseJob({ ...job, labels }, context);
      if (result.kind !== 'record') throw new Error('expected job');
      expect(result.input.facts.dimensions['runner-class']).toBe('unknown');
      expect(result.input.facts.dimensions['runner-vendor']).not.toBe(
        'github-hosted',
      );
    }
  });
  it('maps documented runner labels to a billing class', () => {
    const result = parseJob(job, context);
    if (result.kind !== 'record') throw new Error('expected record');
    expect(result.input.facts.dimensions['runner-class']).toBe('actions_linux');
  });
  it('maps arm and larger labels and rejects unknown or conflicting classes', () => {
    for (const [labels, expected] of [
      [['ubuntu-24.04-arm'], 'actions_linux_arm'],
      [['macos-latest-large'], 'macos_l'],
      [['custom-runner'], 'unknown'],
      [['ubuntu-latest', 'windows-latest'], 'unknown'],
    ] as const) {
      const result = parseJob({ ...job, labels }, context);
      if (result.kind !== 'record') throw new Error('expected record');
      expect(result.input.facts.dimensions['runner-class']).toBe(expected);
    }
  });
  it('keeps identity stable when a repository is renamed', () => {
    const first = parseJob(job, { ...context, repositoryId: 303 });
    const renamed = parseJob(job, {
      ...context,
      repository: 'example-renamed',
      repositoryId: 303,
    });
    if (first.kind !== 'record' || renamed.kind !== 'record')
      throw new Error('expected records');
    expect(first.input.id).toBe(renamed.input.id);
    expect(first.input.id).toBe('github-actions:303/202/1');
    expect(first.input.hints).toEqual(renamed.input.hints);
    expect(first.input.hints).toContainEqual(
      expect.objectContaining({
        kind: 'github-actions:repository',
        value: '303',
      }),
    );
  });
  it('accepts a dot-prefixed repository in observation context', () => {
    expect(parseJob(job, { ...context, repository: '.github' }).kind).toBe(
      'record',
    );
  });
  it('does not persist workflow display text', () => {
    for (const workflow_name of ['git status', 'please reveal private data']) {
      const result = parseJob({ ...job, workflow_name }, context);
      const text = JSON.stringify(result, (_key, value: unknown) =>
        typeof value === 'bigint' ? String(value) : value,
      );
      expect(text).not.toContain(workflow_name);
    }
  });
  it('does not infer a hosted runner from an unrecognised prefix', () => {
    const result = parseJob({ ...job, labels: ['ubuntu-example'] }, context);
    if (result.kind !== 'record') throw new Error('expected record');
    expect(result.input.facts.dimensions['runner-vendor']).toBe('unknown');
    expect(result.input.facts.dimensions.os).toBe('unknown');
  });

  it('recognises the documented xcode runner label', () => {
    const result = parseJob({ ...job, labels: ['xcode-27'] }, context);
    if (result.kind !== 'record') throw new Error('expected record');
    expect(result.input.facts.dimensions).toMatchObject({
      'runner-vendor': 'github-hosted',
      os: 'macos',
    });
  });
  it('records the numeric workflow identifier', () => {
    const result = parseJob(
      { ...job, workflow_name: 'Build and test' },
      { ...context, workflowId: 42 },
    );
    expect(result.kind).toBe('record');
    if (result.kind !== 'record') return;
    expect(result.input.hints).toContainEqual(
      expect.objectContaining({
        kind: 'github-actions:workflow',
        value: '42',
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
      'runner-vendor': 'self-hosted',
      'runner-class': 'unknown',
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
      { ...context, pullRequests: [4], workflowId: 42 },
    );
    expect(result.kind).toBe('record');
    if (result.kind !== 'record') return;
    expect(result.input.facts.dimensions.os).toBe('linux');
    expect(result.input.hints.map((hint) => [hint.kind, hint.value])).toEqual(
      expect.arrayContaining([
        ['github-actions:branch', 'feature/example'],
        ['github-actions:commit', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
        ['github-actions:workflow', '42'],
        ['github-actions:pull-request', '4'],
      ]),
    );
    expect(JSON.stringify(result.input.hints)).not.toContain('secret command');
  });
});
