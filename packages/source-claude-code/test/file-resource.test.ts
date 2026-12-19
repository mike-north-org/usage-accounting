/** File reader ownership on early accounting failures. */
import { expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { ReadStream } from 'node:fs';
import type { RecordSink } from '../src/index.js';

const state = vi.hoisted(() => ({
  streams: [] as ReadStream[],
  closed: [] as Promise<void>[],
  failSetup: false,
}));
vi.mock('node:fs', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs')>();
  return {
    ...original,
    createReadStream: (
      ...args: Parameters<typeof original.createReadStream>
    ) => {
      const stream = original.createReadStream(...args);
      state.streams.push(stream);
      state.closed.push(
        new Promise<void>((resolve) => stream.once('close', resolve)),
      );
      return stream;
    },
  };
});
vi.mock('node:readline', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:readline')>();
  return {
    ...original,
    createInterface: (...args: Parameters<typeof original.createInterface>) => {
      if (state.failSetup) throw new Error('setup failed');
      return original.createInterface(...args);
    },
  };
});
import { readFile } from '../src/index.js';

// sources.md 1: a failed sink cannot leave its source file open.
it('destroys the file stream after an early sink failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'usage-reader-'));
  try {
    const path = join(directory, 'session.jsonl');
    const row = JSON.stringify({
      type: 'assistant',
      uuid: 'record-1',
      sessionId: 'session-1',
      timestamp: '2024-01-01T00:00:00Z',
      message: {
        id: 'message-1',
        model: 'model-a',
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
    await writeFile(path, `${row}\n${'x'.repeat(1024 * 1024)}`);
    const sink: RecordSink = {
      record: () => Promise.reject(new Error('sink failed')),
      correct: () => Promise.reject(new Error('unused')),
      line: () => Promise.resolve(undefined),
    };
    await expect(readFile(path, sink)).rejects.toThrow('sink failed');
    await state.closed.at(-1);
    expect(state.streams.at(-1)?.destroyed).toBe(true);
    expect(state.streams.at(-1)?.closed).toBe(true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// sources.md 1: stream ownership also covers a failure during interface setup.
it('destroys the file stream when interface setup throws', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'usage-reader-'));
  try {
    const path = join(directory, 'session.jsonl');
    await writeFile(path, '');
    const sink: RecordSink = {
      record: () => Promise.reject(new Error('unused')),
      correct: () => Promise.reject(new Error('unused')),
      line: () => Promise.resolve(undefined),
    };
    state.failSetup = true;
    await expect(readFile(path, sink)).rejects.toThrow('setup failed');
    await state.closed.at(-1);
    expect(state.streams.at(-1)?.closed).toBe(true);
  } finally {
    state.failSetup = false;
    await rm(directory, { recursive: true, force: true });
  }
});

// sources.md: an invalid sink and missing file must not trigger an uncaught stream error.
it.each(['invalid-sink.mjs', 'setup-failure.mjs'])(
  'exits normally after a handled %s rejection',
  async (fixture) => {
    const directory = await mkdtemp(join(tmpdir(), 'usage-reader-'));
    try {
      const script = fileURLToPath(
        new URL(`./fixtures/${fixture}`, import.meta.url),
      );
      const child = spawn(process.execPath, [
        script,
        join(directory, 'missing'),
      ]);
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
        stderr += chunk;
      });
      const code = await new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      expect({ code, stdout, stderr }).toEqual({
        code: 0,
        stdout: 'handled\n',
        stderr: '',
      });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  },
);
