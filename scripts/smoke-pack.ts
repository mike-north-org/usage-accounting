/** Verify the published core artifact from an isolated consumer. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = resolve('.');
const temporary = mkdtempSync(join(tmpdir(), 'package-smoke-'));
try {
  execFileSync('pnpm', ['pack', '--pack-destination', temporary], {
    cwd: join(root, 'packages/core'),
    stdio: 'inherit',
  });
  const tarball = readdirSync(temporary).find((name) => name.endsWith('.tgz'));
  if (!tarball) throw new Error('Package archive was not created');
  writeFileSync(
    join(temporary, 'package.json'),
    '{"private":true,"type":"module"}',
  );
  execFileSync('npm', ['install', '--no-save', join(temporary, tarball)], {
    cwd: temporary,
    stdio: 'inherit',
  });
  const entries = [
    '@usage-accounting/core',
    '@usage-accounting/core/pricing',
    '@usage-accounting/core/funding',
    '@usage-accounting/core/testing',
  ];
  const source = entries
    .map(
      (entry) =>
        `import * as entry${String(entries.indexOf(entry))} from '${entry}';`,
    )
    .join('\n');
  writeFileSync(join(temporary, 'consumer.ts'), source);
  writeFileSync(join(temporary, 'consumer.mjs'), source);
  execFileSync(process.execPath, [join(temporary, 'consumer.mjs')], {
    stdio: 'inherit',
  });
  execFileSync(
    process.execPath,
    [
      join(root, 'node_modules/typescript/bin/tsc'),
      '--noEmit',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--target',
      'ES2022',
      join(temporary, 'consumer.ts'),
    ],
    { cwd: temporary, stdio: 'inherit' },
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
