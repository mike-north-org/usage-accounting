/** Verify runtime exports and declarations of a packed package in a clean consumer. */
// @ts-check
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import process from 'node:process';

const archive = resolve(process.argv[2] ?? '');
/** @type {{ devDependencies?: { typescript?: string } }} */
// The compiler field is checked before it is used.
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
const manifest = JSON.parse(
  execFileSync('tar', ['-xOf', archive, 'package/package.json'], {
    encoding: 'utf8',
  }),
);
const compiler = manifest.devDependencies?.typescript;
if (typeof compiler !== 'string' || !compiler)
  throw new Error('Package compiler range is missing');
const directory = mkdtempSync(join(tmpdir(), 'consumer-smoke-'));
try {
  writeFileSync(
    join(directory, 'package.json'),
    '{"private":true,"type":"module"}',
  );
  execFileSync(
    'npm',
    ['install', '--no-save', archive, `typescript@${compiler}`],
    { cwd: directory, stdio: 'inherit' },
  );
  const entries = [
    '@usage-accounting/core',
    '@usage-accounting/core/pricing',
    '@usage-accounting/core/funding',
    '@usage-accounting/core/testing',
  ];
  const source = entries
    .map((entry, index) => `import * as entry${String(index)} from '${entry}';`)
    .join('\n');
  writeFileSync(join(directory, 'consumer.ts'), source);
  writeFileSync(join(directory, 'consumer.mjs'), source);
  execFileSync(process.execPath, [join(directory, 'consumer.mjs')], {
    cwd: directory,
    stdio: 'inherit',
  });
  execFileSync(
    process.execPath,
    [
      join(directory, 'node_modules/typescript/bin/tsc'),
      '--noEmit',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--target',
      'ES2022',
      join(directory, 'consumer.ts'),
    ],
    { cwd: directory, stdio: 'inherit' },
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
