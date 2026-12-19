/** The documented Codex identity must match the reader's native turn identity. */
import { readFile } from 'node:fs/promises';
import { expect, it } from 'vitest';

it('states one Codex identity rule', async () => {
  const text = await readFile(
    new URL('../../../docs/spec/sources.md', import.meta.url),
    'utf8',
  );
  const section =
    text.split('## 3. Codex local sessions')[1]?.split('## 4.')[0] ?? '';
  expect(section).toContain('<session-id>/response-<ordinal>');
  expect(section).not.toContain('<session-id>/<event-id>');
  expect(section).toContain('colons percent-encoded');
});
