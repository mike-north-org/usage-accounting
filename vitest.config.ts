/** Runs package and tooling tests together. */
import { defineConfig } from 'vitest/config';
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'vendor-anthropic',
          include: ['packages/vendor-anthropic/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'vendor-github',
          include: ['packages/vendor-github/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'agent-events',
          include: ['packages/agent-events/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'source-agent-events',
          include: ['packages/source-agent-events/test/**/*.test.ts'],
        },
      },
      { test: { name: 'core', include: ['packages/core/test/**/*.test.ts'] } },
      {
        test: {
          name: 'vocabularies',
          include: ['packages/vocabulary-*/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'vendor-openai',
          include: ['packages/vendor-openai/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'source-claude-code',
          include: ['packages/source-claude-code/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'source-codex',
          include: ['packages/source-codex/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'source-claude-projects',
          include: ['packages/source-claude-projects/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'source-github-actions',
          include: ['packages/source-github-actions/test/**/*.test.ts'],
        },
      },
      {
        test: {
          name: 'examples',
          include: ['examples/*/test/**/*.test.ts'],
        },
      },
      { test: { name: 'scripts', include: ['scripts/test/**/*.test.ts'] } },
    ],
  },
});
