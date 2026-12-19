/** A thin helper that streams a JSONL file through a format parser (docs/spec/agent-events.md section 6). */
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import type { AgentEvent } from './contract.js';
import type { LineParser } from './parse.js';

/** Counts of lines that gave no event, by reason. */
export interface LineCounts {
  lines: number;
  events: number;
  ignored: Record<string, number>;
  skipped: Record<string, number>;
}

/** An empty set of counts. Reason maps have no prototype, so any reason string is an ordinary key. */
export function emptyCounts(): LineCounts {
  return {
    lines: 0,
    events: 0,
    ignored: Object.create(null) as Record<string, number>,
    skipped: Object.create(null) as Record<string, number>,
  };
}

/** Parse lines into events, adding to `counts`. */
export async function* eventsFromLines(
  lines: Iterable<string> | AsyncIterable<string>,
  parser: LineParser,
  counts: LineCounts = emptyCounts(),
): AsyncGenerator<AgentEvent> {
  for await (const line of lines) {
    counts.lines++;
    const outcome = parser(line);
    if (outcome.kind === 'events') {
      counts.events += outcome.events.length;
      yield* outcome.events;
    } else {
      const bucket =
        outcome.kind === 'ignored' ? counts.ignored : counts.skipped;
      const previous = Object.hasOwn(bucket, outcome.reason)
        ? bucket[outcome.reason]
        : undefined;
      // defineProperty never reaches an inherited setter such as __proto__.
      Object.defineProperty(bucket, outcome.reason, {
        value: (previous ?? 0) + 1,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
}

/** Stream one JSONL file's events. The path is never placed in an event. */
export async function* readJsonlFile(
  path: string,
  parser: LineParser,
  counts: LineCounts = emptyCounts(),
): AsyncGenerator<AgentEvent> {
  const stream = createReadStream(path);
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    yield* eventsFromLines(lines, parser, counts);
  } finally {
    lines.close();
    stream.destroy();
  }
}
