/** Record local Codex usage, one activity per model response. */
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { readFile as readBytes, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import { AccountingError } from '@usage-accounting/core';
import type {
  ActivityFacts,
  MeterRegistry,
  RecordInput,
  SourceContext,
} from '@usage-accounting/core';
import { meters, names } from '@usage-accounting/vocabulary-model-usage';
import { SOURCE, createRolloutParser } from './parse.js';
import { isCompleteFrame } from './zstd.js';

export { createRolloutParser } from './parse.js';
export type { ParseResult } from './parse.js';

/** What a read did with each row, so gaps in coverage stay visible. */
export interface ReadSummary {
  /** Lines created and corrections made. */
  recorded: number;
  /** Observations that added nothing to a line already recorded. */
  superseded: number;
  /** Observations whose posting inputs differ from the line's first ones. */
  conflictingHints: number;
  /** The lines those conflicts concern, for the composer to reassign. */
  conflictingActivities: string[];
  /** Labels left out of recorded observations as unusable, by name. */
  omitted: Record<string, number>;
  /** Rows that yielded no observation, by reason. */
  skipped: Record<string, number>;
}

/** The sink may wrap core so the composer can price records and corrections. */
export type RecordSink = Pick<SourceContext, 'record' | 'correct' | 'line'>;

/** Declare the meters this source emits to the composer's registry. */
export function registerMeters(registry: MeterRegistry): void {
  const emitted: readonly string[] = [
    names.input,
    names.cacheRead,
    names.cacheWrite,
    names.output,
    names.reasoning,
  ];
  for (const meter of meters)
    if (emitted.includes(meter.id)) registry.register(meter);
}

function emptySummary(): ReadSummary {
  return {
    recorded: 0,
    superseded: 0,
    conflictingHints: 0,
    conflictingActivities: [],
    omitted: {},
    skipped: {},
  };
}

function count(tally: Record<string, number>, key: string): void {
  tally[key] = (tally[key] ?? 0) + 1;
}

/** Whether a line's effective facts are this reader's observation of the activity. */
function isOwn(facts: ActivityFacts, input: RecordInput): boolean {
  const [evidence, ...others] = facts.evidence;
  return (
    others.length === 0 &&
    evidence?.source === SOURCE &&
    evidence.ref === input.facts.evidence[0]?.ref
  );
}

/** The ordering key of sources.md section 3: total tokens first, then the rest. */
function rank(facts: ActivityFacts): (bigint | string)[] {
  const quantity = (meter: string) =>
    BigInt(
      facts.measurements.find((m) => m.meter === meter)?.value.toString() ?? 0,
    );
  const output = quantity(names.output);
  const written = quantity(names.cacheWrite);
  const cached = quantity(names.cacheRead);
  return [
    quantity(names.input) + cached + written + output,
    output,
    quantity(names.reasoning),
    written,
    cached,
    facts.occurredAt,
    facts.dimensions.model ?? '',
    facts.dimensions.vendor ?? '',
  ];
}

/**
 * Order observations of one response by their content alone, so that every
 * read order settles on the same facts. Copies normally agree exactly.
 */
function compareFacts(a: ActivityFacts, b: ActivityFacts): number {
  const right = rank(b);
  for (const [index, left] of rank(a).entries()) {
    const other = right[index] ?? '';
    if (left !== other) return left > other ? 1 : -1;
  }
  return 0;
}

function hintKey(hints: RecordInput['hints']): string {
  return JSON.stringify(
    hints.map(({ kind, value, at }) => [kind, value, at] as const),
  );
}

/** Converge one line on the highest-ranked observation of its response. */
async function reconcile(
  input: RecordInput,
  source: RecordSink,
  summary: ReadSummary,
): Promise<void> {
  const existing = await source.line(input.id);
  if (existing && !isOwn(existing.facts, input)) {
    count(summary.skipped, 'unsupported-evidence');
    return;
  }
  let outcome: Awaited<ReturnType<RecordSink['record']>>;
  try {
    outcome = await source.record(input, {
      acceptIntent: (facts) => isOwn(facts, input),
    });
  } catch (error) {
    if (!(error instanceof AccountingError) || error.code !== 'RejectedIntent')
      throw error;
    count(summary.skipped, 'unsupported-evidence');
    return;
  }
  if (outcome.status === 'ambiguous')
    throw new Error('Ambiguous activity identity');
  let current = outcome.line;
  if (hintKey(current.hints) !== hintKey(input.hints)) {
    summary.conflictingHints++;
    if (!summary.conflictingActivities.includes(current.id))
      summary.conflictingActivities.push(current.id);
  }
  for (;;) {
    if (!isOwn(current.facts, input)) {
      count(summary.skipped, 'unsupported-evidence');
      return;
    }
    if (compareFacts(input.facts, current.facts) <= 0) {
      if (outcome.status === 'created') summary.recorded++;
      else summary.superseded++;
      return;
    }
    const revision = current.revision + 1;
    try {
      await source.correct({
        lineId: current.id,
        revision,
        correctionKey: createHash('sha256')
          .update(JSON.stringify([revision, ...rank(input.facts).map(String)]))
          .digest('hex'),
        facts: input.facts,
      });
      summary.recorded++;
      return;
    } catch (error) {
      if (
        !(error instanceof AccountingError) ||
        error.code !== 'RevisionConflict'
      )
        throw error;
      const refreshed = await source.line(current.id);
      if (!refreshed) throw error;
      current = refreshed;
    }
  }
}

async function readInto(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
  summary: ReadSummary,
): Promise<void> {
  const parse = createRolloutParser();
  for await (const line of lines) {
    if (line.trim() === '') continue;
    const parsed = parse(line);
    if (parsed.kind === 'skip') {
      count(summary.skipped, parsed.reason);
      continue;
    }
    for (const label of parsed.omitted) count(summary.omitted, label);
    await reconcile(parsed.input, source, summary);
  }
}

/** Split decoded text on newlines; characters may span chunks. */
async function* splitLines(chunks: AsyncIterable<Buffer>) {
  const decoder = new TextDecoder();
  let parts: string[] = [];
  for await (const chunk of chunks) {
    const [first = '', ...rest] = decoder
      .decode(chunk, { stream: true })
      .split('\n');
    parts.push(first);
    for (const next of rest) {
      yield parts.join('');
      parts = [next];
    }
  }
  yield parts.join('') + decoder.decode();
}

/** Decode a rollout file, closing it whether or not reading completes. */
async function readFileInto(
  path: string,
  source: RecordSink,
  summary: ReadSummary,
): Promise<void> {
  const consume = (input: AsyncIterable<Buffer>) =>
    readInto(splitLines(input), source, summary);
  if (!path.endsWith('.zst')) {
    await pipeline(createReadStream(path), consume);
    return;
  }
  const bytes = await readBytes(path);
  if (!isCompleteFrame(bytes))
    throw new Error(`Incomplete or damaged compressed rollout: ${path}`);
  await pipeline([bytes], createZstdDecompress(), consume);
}

/** Read the lines of one whole rollout, in file order. */
export async function readLines(
  lines: Iterable<string> | AsyncIterable<string>,
  source: RecordSink,
): Promise<ReadSummary> {
  const summary = emptySummary();
  await readInto(lines, source, summary);
  return summary;
}

/** Read one rollout file, `.jsonl` or compressed `.jsonl.zst`. */
export async function readFile(
  path: string,
  source: RecordSink,
): Promise<ReadSummary> {
  const summary = emptySummary();
  await readFileInto(path, source, summary);
  return summary;
}

/** Read every rollout file below a directory; symbolic links are not followed. */
export async function readRoot(
  root: string,
  source: RecordSink,
): Promise<ReadSummary> {
  const summary = emptySummary();
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const paths = entries
    .filter((entry) => entry.isFile() && /\.jsonl(?:\.zst)?$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  for (const path of paths) await readFileInto(path, source, summary);
  return summary;
}
