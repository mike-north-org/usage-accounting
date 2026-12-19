/** Controllable time for accounting tests. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import { instant } from '../src/instant.js';
import { FakeClock } from '../src/testing/clock.js';

// core.md 1 and 12: the injected clock supplies deterministic time.
it('returns a caller-controlled instant', () => {
  const clock = new FakeClock(instant('2024-01-01T00:00:00Z'));
  expect(clock.now()).toBe('2024-01-01T00:00:00.000Z');
  clock.set(instant('2024-01-02T00:00:00Z'));
  expect(clock.now()).toBe('2024-01-02T00:00:00.000Z');
});
