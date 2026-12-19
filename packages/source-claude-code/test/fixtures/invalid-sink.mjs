/** Exercise stream error behavior in a fresh process. */
import { readFile } from '../../dist/index.js';
import process from 'node:process';

try {
  await readFile(process.argv[2], { record: () => Promise.resolve() });
  process.exitCode = 2;
} catch {
  process.stdout.write('handled\n');
}
