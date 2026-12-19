/** Exercise the public root reader with one synthetic whole rollout. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readRoot } from '../src/index.js';
import type { RecordSink } from '../src/index.js';

export async function readLines(
  lines: Iterable<string> | AsyncIterable<string>,
  sink: RecordSink,
) {
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  try {
    const rows: string[] = [];
    for await (const line of lines) rows.push(line);
    await writeFile(join(root, 'rollout.jsonl'), rows.join('\n'));
    return await readRoot(root, sink);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
