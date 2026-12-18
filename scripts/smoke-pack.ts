/** Pack the core package and delegate validation to the standalone consumer. */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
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
  execFileSync(
    process.execPath,
    [join(root, 'scripts/smoke-consumer.mjs'), join(temporary, tarball)],
    { stdio: 'inherit' },
  );
} finally {
  rmSync(temporary, { recursive: true, force: true });
}
