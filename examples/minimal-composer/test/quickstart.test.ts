/** Every command in the README quickstart is either run here or run by CI. */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

const root = join(import.meta.dirname, '..', '..', '..');

/** The quickstart's shell lines, without comments or blank lines. */
function quickstartCommands(): string[] {
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  const section = readme.split('\n## Quickstart\n')[1]?.split('\n## ')[0];
  const block = section?.match(/```sh\n([\s\S]*?)```/)?.[1];
  if (!block) throw new Error('README has no quickstart shell block');
  return block
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

/** Run one documented `node` command from the repository root. */
function run(command: string): string {
  const [program, ...args] = command.split(/\s+/);
  expect(program).toBe('node');
  return execFileSync(process.execPath, args, { cwd: root, encoding: 'utf8' });
}

it('documents exactly the commands that are exercised', () => {
  // Clone and cd are the reader's own; CI runs corepack, install and build on every change.
  expect(quickstartCommands()).toEqual([
    'git clone https://github.com/mike-north-org/usage-accounting.git',
    'cd usage-accounting',
    'corepack enable',
    'pnpm install',
    'pnpm build',
    'node examples/minimal-composer/compose.ts --task login=feature/login examples/minimal-composer/sample/transcript.jsonl',
  ]);
});

it('prints the report shown in the README from the sample transcript', () => {
  const command = quickstartCommands().find((line) => line.startsWith('node '));
  if (!command) throw new Error('README has no node command');
  const output = run(command);
  expect(output).toBe(
    [
      'task:login    2 lines  $0.90 list  0 unknown',
      'suspense      1 lines  $0.01 list  0 unknown',
      '',
    ].join('\n'),
  );
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  expect(readme).toContain(output.trimEnd());
});

it('counts a replayed transcript once', () => {
  const output = run(
    'node examples/minimal-composer/compose.ts --task login=feature/login examples/minimal-composer/sample/transcript.jsonl examples/minimal-composer/sample/transcript.jsonl',
  );
  expect(output).toContain('task:login    2 lines  $0.90 list');
});
