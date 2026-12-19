/** Exercise an interface setup failure while a missing file is opening. */
import { createRequire, syncBuiltinESMExports } from 'node:module';
import process from 'node:process';

const require = createRequire(import.meta.url);
// The built-in CommonJS export must be patched before loading the reader.
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
const readline = /** @type {typeof import('node:readline')} */ (
  require('node:readline')
);
readline.createInterface = () => {
  throw new Error('setup failed');
};
syncBuiltinESMExports();
const { readFile } = await import('../../dist/index.js');
try {
  await readFile(process.argv[2], { record() {}, correct() {}, line() {} });
  process.exitCode = 2;
} catch {
  process.stdout.write('handled\n');
}
