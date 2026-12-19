/** File discovery stays inside the caller's root and propagates I/O errors. */
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { readRoot } from '../src/index.js';
import type { SourceContext } from '@usage-accounting/core';

it('deduplicates identical headers in a rollout', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  const sink = {
    record: vi.fn(),
    correct: vi.fn(),
    line: vi.fn(),
  } as unknown as Pick<SourceContext, 'record' | 'correct' | 'line'>;
  const header = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-a', model_provider: 'vendor-a' },
  });
  try {
    await writeFile(join(root, 'rollout.jsonl'), `${header}\n${header}\n`);
    const result = await readRoot(root, sink);
    expect(result.skipped['context-record']).toBe(1);
    expect(sink.record).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('counts invalid records in nested JSONL files and propagates missing roots', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  const sink = {
    record: vi.fn(),
    correct: vi.fn(),
    line: vi.fn(),
  } as unknown as Pick<SourceContext, 'record' | 'correct' | 'line'>;
  try {
    await mkdir(join(root, 'nested'));
    await writeFile(
      join(root, 'nested', 'rollout.jsonl'),
      '{\n{"type":"future"}\n',
    );
    await writeFile(join(root, 'ignored.txt'), '{\n');
    expect(await readRoot(root, sink)).toEqual({
      recorded: 0,
      superseded: 0,
      conflictingHints: 0,
      conflictingActivities: [],
      skipped: { 'malformed-json': 1, 'malformed-record': 1 },
    });
    await expect(readRoot(join(root, 'absent'), sink)).rejects.toThrow();
    expect(sink.record).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('propagates accounting failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  const failure = new Error('accounting unavailable');
  const sink = {
    record: vi.fn().mockRejectedValue(failure),
    correct: vi.fn(),
    line: vi.fn(),
  } as unknown as Pick<SourceContext, 'record' | 'correct' | 'line'>;
  try {
    const lines = [
      {
        type: 'session_meta',
        ordinal: 0,
        payload: { id: 'session-a', model_provider: 'vendor-a' },
      },
      {
        type: 'turn_context',
        ordinal: 1,
        timestamp: '2024-01-01T00:00:00Z',
        payload: { turn_id: 'turn-a', model: 'model-a' },
      },
      {
        type: 'event_msg',
        ordinal: 2,
        timestamp: '2024-01-01T00:00:00Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: {
              input_tokens: 100,
              cached_input_tokens: 0,
              output_tokens: 0,
              reasoning_output_tokens: 0,
            },
            last_token_usage: {
              input_tokens: 1,
              cached_input_tokens: 0,
              output_tokens: 0,
              reasoning_output_tokens: 0,
            },
          },
        },
      },
    ];
    const path = join(root, 'rollout.jsonl');
    await writeFile(path, lines.map((x) => JSON.stringify(x)).join('\n'));
    await expect(readRoot(root, sink)).rejects.toBe(failure);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('does not follow a symlink outside the caller-supplied root', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'codex-source-'));
  const root = join(parent, 'root');
  const other = join(parent, 'other');
  const sink = {
    record: vi.fn(),
    correct: vi.fn(),
    line: vi.fn(),
  } as unknown as Pick<SourceContext, 'record' | 'correct' | 'line'>;
  try {
    await mkdir(root);
    await mkdir(other);
    await writeFile(join(other, 'outside.jsonl'), '{\n');
    await symlink(other, join(root, 'link'));
    expect(await readRoot(root, sink)).toEqual({
      recorded: 0,
      superseded: 0,
      conflictingHints: 0,
      conflictingActivities: [],
      skipped: {},
    });
    expect(sink.record).not.toHaveBeenCalled();
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
