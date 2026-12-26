/** Synthetic evidence for driving the example as a user would: by its command. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = join(import.meta.dirname, '../../..');

/** Matches the example's `--json` amounts. */
export interface Totals {
  lines: number;
  unknownCost: number;
  money: { currency: string; basis: string; exact: string }[];
}
/** The parts of the `--json` report that tests rely on. */
export interface Report {
  tasks: {
    id: string;
    total: Totals;
    planning: Totals;
    execution: Totals;
    toolComponents: { name: string; exact: string }[];
    breakdown: {
      key: string;
      buckets: (Totals & { value: { kind: string; value?: string } })[];
    }[];
  }[];
  suspense: Totals & {
    ages: Record<string, number>;
    oldestOccurredAt?: string;
    laterThanAsOf: number;
  };
  reads: {
    source: string;
    skipped: Record<string, number>;
    files?: { skipped: Record<string, number> }[];
  }[];
}

/** One completed assistant message; usage overrides replace the zero counts. */
export function message(
  id: string,
  fields: {
    model?: string;
    session?: string;
    branch?: string;
    at?: string;
    usage?: Record<string, unknown>;
  } = {},
) {
  return {
    type: 'assistant',
    uuid: `record-${id}`,
    sessionId: fields.session ?? 'session-work',
    timestamp: fields.at ?? '2026-12-20T00:00:00Z',
    gitBranch: fields.branch ?? 'feature/a',
    message: {
      id: `message-${id}`,
      model: fields.model ?? 'claude-sonnet-5',
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 0,
        output_tokens: 0,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
        ...fields.usage,
      },
    },
  };
}

/** One Codex rollout holding a single response; `input` includes `cached` and `written`. */
export function rollout(
  id: string,
  fields: {
    model?: string;
    provider?: string;
    session?: string;
    branch?: string;
    at?: string;
    input?: number;
    cached?: number;
    written?: number;
    output?: number;
    reasoning?: number;
  } = {},
) {
  const timestamp = fields.at ?? '2026-12-20T00:00:00Z';
  const session = fields.session ?? 'session-work';
  const {
    input = 0,
    cached = 0,
    written = 0,
    output = 0,
    reasoning = 0,
  } = fields;
  return [
    {
      timestamp,
      type: 'session_meta',
      payload: {
        id: `thread-${id}`,
        session_id: session,
        cwd: '/work/example',
        model_provider: fields.provider ?? 'openai',
        git: { branch: fields.branch ?? 'feature/a' },
      },
    },
    {
      timestamp,
      type: 'token_usage_record',
      payload: {
        thread_id: `thread-${id}`,
        session_id: session,
        response_id: `response-${id}`,
        model: fields.model ?? 'gpt-6.2-sol',
        usage: {
          input_tokens: input,
          cached_input_tokens: cached,
          cache_write_input_tokens: written,
          output_tokens: output,
          reasoning_output_tokens: reasoning,
          total_tokens: input + output,
        },
      },
    },
  ];
}

/** A task whose rules default to matching nothing. */
export function task(id: string, rules: Record<string, unknown> = {}) {
  return {
    id,
    branches: [],
    pullRequests: [],
    planningSessions: [],
    ...rules,
  };
}

/** A config directory that can be rewritten and rerun, then removed. */
export class Workspace {
  readonly dir = mkdtempSync(join(tmpdir(), 'total-cost-'));
  constructor() {
    mkdirSync(join(this.dir, 'logs'));
    this.jobs([]);
  }
  write(path: string, content: string) {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), content);
  }
  transcript(path: string, records: unknown[]) {
    this.write(path, records.map((r) => JSON.stringify(r) + '\n').join(''));
  }
  jobs(observations: unknown[]) {
    this.write('jobs.json', JSON.stringify(observations));
  }
  config(tasks: unknown[], overrides: Record<string, unknown> = {}) {
    this.write(
      'config.json',
      JSON.stringify({
        asOf: '2026-12-25T00:00:00Z',
        repository: {
          owner: 'example-owner',
          repository: 'example-repo',
          repositoryId: 303,
        },
        transcriptRoots: ['logs'],
        jobs: 'jobs.json',
        tasks,
        ...overrides,
      }),
    );
  }
  run(...flags: string[]): string {
    return execFileSync(
      'node',
      [
        'examples/total-cost/compose.ts',
        join(this.dir, 'config.json'),
        ...flags,
      ],
      { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
  }
  report(): Report {
    return JSON.parse(this.run('--json')) as Report;
  }
  remove() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
