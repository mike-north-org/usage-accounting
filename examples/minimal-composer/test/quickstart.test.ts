/** Every command in the README quickstart is either run here or run by CI. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
  return execFileSync(process.execPath, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

it('documents exactly the commands that are exercised', () => {
  // CI exercises the environment setup; this test exercises the remaining commands.
  expect(quickstartCommands()).toEqual([
    'git clone https://github.com/mike-north-org/usage-accounting.git',
    'cd usage-accounting',
    'corepack enable',
    'pnpm install',
    'pnpm build',
    'cp examples/total-cost/config.json examples/total-cost/quickstart.json',
    'node examples/total-cost/compose.ts examples/total-cost/quickstart.json',
  ]);
});

const sample = 'examples/minimal-composer/sample';
const report = (repeated: number, unsupported = 1) =>
  [
    `read  3 recorded  ${String(repeated)} repeated  skipped: unsupported-type ${String(unsupported)}`,
    'task:login    2 lines  $0.90 list  0 unknown',
    'suspense      1 line  $0.01 list  0 unknown',
    '',
  ].join('\n');

it('prints the report shown in the README from the sample transcript', () => {
  const command = quickstartCommands().find((line) => line.startsWith('node '));
  if (!command) throw new Error('README has no node command');
  const fixture = mkdtempSync(join(tmpdir(), 'quickstart-'));
  try {
    const commands = quickstartCommands();
    const clone = commands[0]?.split(/\s+/);
    const cd = commands[1]?.split(/\s+/);
    if (
      !clone ||
      !cd ||
      clone[0] !== 'git' ||
      clone[1] !== 'clone' ||
      cd[0] !== 'cd' ||
      !cd[1]
    )
      throw new Error('README has no clone and cd commands');
    execFileSync(clone[0], [clone[1], root, cd[1]], { cwd: fixture });
    const checkout = join(fixture, cd[1]);
    // Reuse installed packages and their built outputs; setup and builds belong to CI,
    // and must not rebuild the workspace while this test is running.
    symlinkSync(
      join(root, 'examples/total-cost/node_modules'),
      join(checkout, 'examples/total-cost/node_modules'),
      'dir',
    );
    const copyCommand = quickstartCommands().find((line) =>
      line.startsWith('cp '),
    );
    if (!copyCommand) throw new Error('README has no copy command');
    const [program, ...args] = copyCommand.split(/\s+/);
    if (!program) throw new Error('README has an empty copy command');
    execFileSync(program, args, { cwd: checkout });
    const [node, ...nodeArgs] = command.split(/\s+/);
    expect(node).toBe('node');
    const output = execFileSync(process.execPath, nodeArgs, {
      cwd: checkout,
      encoding: 'utf8',
    });
    const readme = readFileSync(join(root, 'README.md'), 'utf8');
    expect(readme).toContain('```text\n' + output + '```');
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it('counts a message once when it appears in another file or is read again', () => {
  const output = run(
    `node examples/minimal-composer/compose.ts --task login=feature/login ${sample}/transcript.jsonl ${sample}/copy-of-message-1.jsonl ${sample}/transcript.jsonl`,
  );
  expect(output).toBe(report(6, 2));
});

it('rejects a task without a branch', () => {
  expect(() =>
    run(
      `node examples/minimal-composer/compose.ts --task login ${sample}/transcript.jsonl`,
    ),
  ).toThrow(/--task must be <name>=<git branch>/);
});
