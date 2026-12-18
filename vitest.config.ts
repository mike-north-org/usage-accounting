/** Runs package and tooling tests together. */
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    projects: [
      { test: { name: 'core', include: ['packages/core/test/**/*.test.ts'] } },
      { test: { name: 'scripts', include: ['scripts/test/**/*.test.ts'] } },
    ],
  },
});
