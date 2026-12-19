/** Cost-object directory contract. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import { costObjectId, sourceId } from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MemoryCostObjectDirectory } from '../src/testing/directory.js';

// core.md 11: mapping ranges compare normalized instants and reject invalid bounds atomically.
it('normalizes mapping endpoints and event times before comparison', async () => {
  const d = new MemoryCostObjectDirectory();
  const id = costObjectId('project:a');
  await d.create(id);
  const start = '2024-01-01T00:00:00Z' as ReturnType<typeof instant>;
  const end = '2024-02-01T00:00:00Z' as ReturnType<typeof instant>;
  await d.mapHint('source-a:session', 'one', id, start, end);
  const version = await d.version();
  const hint = { kind: 'source-a:session', value: 'one', at: instant(start) };
  expect(
    await d.resolve([hint], instant(start), version, sourceId('source-a:log')),
  ).toBe(id);
  expect(
    await d.resolve([hint], end, version, sourceId('source-a:log')),
  ).toBeUndefined();
  await expect(
    d.mapHint(
      'source-a:session',
      'two',
      id,
      'invalid' as ReturnType<typeof instant>,
      end,
    ),
  ).rejects.toMatchObject({ code: 'InvalidInstant' });
  expect(await d.version()).toBe(version);
});

// core.md 11: directory changes create consecutive readable versions starting at zero.
it('keeps consecutive historical versions readable', async () => {
  const d = new MemoryCostObjectDirectory();
  const id = costObjectId('project:one');
  expect(await d.version()).toBe(0);
  await d.create(id);
  expect(await d.version()).toBe(1);
  await d.retire(id);
  expect(await d.version()).toBe(2);
  expect(await d.get(id, 0)).toBeUndefined();
  expect((await d.get(id, 1))?.retired).toBe(false);
  expect((await d.get(id, 2))?.retired).toBe(true);
});

// core.md 11: parent links are versioned and cycles are rejected.
it('preserves parent history and rejects cycles', async () => {
  const d = new MemoryCostObjectDirectory();
  const a = costObjectId('project:a');
  const b = costObjectId('project:b');
  await d.create(a);
  await d.create(b);
  const before = await d.version();
  await d.setParent(b, a);
  expect(await d.parentAt(b, before)).toBeUndefined();
  expect(await d.parentAt(b, await d.version())).toBe(a);
  await expect(d.setParent(a, b)).rejects.toThrow();
});

// core.md 11: retired objects remain available in later directory versions.
it('retains objects after retirement', async () => {
  const d = new MemoryCostObjectDirectory();
  const a = costObjectId('project:a');
  await d.create(a);
  const before = await d.version();
  await d.retire(a);
  expect((await d.get(a, before))?.retired).toBe(false);
  expect((await d.get(a, await d.version()))?.retired).toBe(true);
});

// core.md 11: hint resolution follows event-time membership, including reused hints.
it('resolves hints in their registered time ranges', async () => {
  const d = new MemoryCostObjectDirectory();
  const a = costObjectId('project:a');
  const b = costObjectId('project:b');
  const boundary = instant('2024-02-01T00:00:00Z');
  await d.create(a);
  await d.create(b);
  await d.mapHint(
    'source-a:session',
    'session-1',
    a,
    instant('2024-01-01T00:00:00Z'),
    boundary,
  );
  await d.mapHint(
    'source-a:session',
    'session-1',
    b,
    boundary,
    instant('2024-03-01T00:00:00Z'),
  );
  const hint = { kind: 'source-a:session', value: 'session-1', at: boundary };
  expect(
    await d.resolve(
      [hint],
      instant('2024-01-15T00:00:00Z'),
      await d.version(),
      sourceId('source-a:log'),
    ),
  ).toBe(a);
  expect(
    await d.resolve(
      [hint],
      boundary,
      await d.version(),
      sourceId('source-a:log'),
    ),
  ).toBe(b);
  expect(
    await d.resolve([hint], boundary, 3, sourceId('source-a:log')),
  ).toBeUndefined();
});
