/** Reader accounting for replay and malformed input. */
import { expect, it, vi } from 'vitest';
import { readFile, readLines, registerMeters } from '../src/index.js';
import { Decimal, MeterRegistry, meterId } from '@usage-accounting/core';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SourceContext } from '@usage-accounting/core';
import type { RecordSink } from '../src/index.js';

// sources.md pricing hand-off: reconciliation requires record, correct and line.
it('requires a correction-capable sink in the public type', () => {
  const incomplete = { record: () => Promise.reject(new Error('unused')) };
  // @ts-expect-error A record-only sink cannot reconcile later observations.
  const sink: RecordSink = incomplete;
  expect(sink).toBe(incomplete);
});

// sources.md 1: a malformed sink is rejected before any accounting write.
it('rejects a record-only sink before recording', async () => {
  const record = vi.fn();
  await expect(
    readLines([], { record } as unknown as RecordSink),
  ).rejects.toThrow('correction-capable');
  expect(record).not.toHaveBeenCalled();
});

// sources.md 1: each line is recorded or counted with a reason.
it('counts skipped lines and submits each observation', async () => {
  const record = vi
    .fn()
    .mockImplementation((input: import('@usage-accounting/core').RecordInput) =>
      Promise.resolve({
        status: 'created',
        line: {
          facts: input.facts,
          aliases: input.aliases,
          hints: input.hints,
        },
      }),
    );
  const source = {
    record,
    correct: () => Promise.reject(new Error('unused')),
    line: () => Promise.resolve(undefined),
  } as unknown as SourceContext;
  const valid = JSON.stringify({
    type: 'assistant',
    uuid: 'record-1',
    sessionId: 'session-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 10,
        output_tokens: 3,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 4,
      },
    },
  });
  expect(await readLines([valid, '{', valid], source)).toEqual({
    recorded: 2,
    superseded: 0,
    conflictingHints: 0,
    conflictingActivities: [],
    omitted: {},
    unreadUsage: {},
    skipped: { 'malformed-json': 1 },
  });
  expect(record).toHaveBeenCalledTimes(2);
});

// sources.md 1: ledger failures are errors rather than successful skips.
it('propagates failures from the source handle', async () => {
  const failure = new Error('ledger unavailable');
  const source = {
    record: vi.fn().mockRejectedValue(failure),
    correct: () => Promise.reject(new Error('unused')),
    line: () => Promise.resolve(undefined),
  } as unknown as SourceContext;
  const valid = JSON.stringify({
    type: 'assistant',
    uuid: 'record-1',
    sessionId: 'session-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
  await expect(readLines([valid], source)).rejects.toBe(failure);
});

// sources.md pricing hand-off: the composer can transform an input before recording it.
it('allows a composer record sink to price an observation', async () => {
  let forwarded: import('@usage-accounting/core').RecordInput | undefined;
  const record = (
    input: import('@usage-accounting/core').RecordInput,
  ): Promise<never> => {
    forwarded = input;
    return Promise.reject(new Error('observed'));
  };
  const received: unknown[] = [];
  const sink = {
    correct: () => Promise.reject(new Error('unused')),
    line: () => Promise.resolve(undefined),
    record: (input: import('@usage-accounting/core').RecordInput) => {
      received.push(input.facts.cost);
      return record({
        ...input,
        facts: {
          ...input.facts,
          cost: {
            kind: 'priced',
            amounts: [
              {
                amount: Decimal.parse('1'),
                currency: 'USD',
                basis: 'estimate',
              },
            ],
          },
        },
      });
    },
  };
  const line = JSON.stringify({
    type: 'assistant',
    uuid: 'record-1',
    sessionId: 'session-1',
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: 'message-1',
      model: 'model-a',
      usage: {
        input_tokens: 1,
        output_tokens: 1,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
  await expect(readLines([line], sink)).rejects.toThrow('observed');
  expect(received).toEqual([
    { kind: 'unknown', reason: 'not priced by source' },
  ]);
  expect(forwarded?.facts.cost.kind).toBe('priced');
});

// sources.md 1: the I/O boundary counts malformed lines and propagates I/O failures.
it('reads JSONL and reports missing files as errors', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'usage-source-'));
  try {
    const path = join(directory, 'session.jsonl');
    await writeFile(path, '{\n{"type":"future"}\n');
    const source = {
      record: vi.fn(),
      correct: () => Promise.reject(new Error('unused')),
      line: () => Promise.resolve(undefined),
    } as unknown as SourceContext;
    expect(await readFile(path, source)).toEqual({
      recorded: 0,
      superseded: 0,
      conflictingHints: 0,
      conflictingActivities: [],
      omitted: {},
      unreadUsage: {},
      skipped: { 'malformed-json': 1, 'unsupported-type': 1 },
    });
    await expect(
      readFile(join(directory, 'missing'), source),
    ).rejects.toThrow();
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

// sources.md 2: the source declares integral token meters.
it('registers the documented meter definitions idempotently', () => {
  const registry = new MeterRegistry();
  registerMeters(registry);
  registerMeters(registry);
  expect(registry.get(meterId('model-usage:input-tokens'))).toEqual({
    id: 'model-usage:input-tokens',
    unit: 'tokens',
    maxScale: 0,
  });
  expect(
    registry.get(meterId('model-usage:cache-creation-input-tokens')),
  ).toEqual({
    id: 'model-usage:cache-creation-input-tokens',
    unit: 'tokens',
    maxScale: 0,
  });
});

// sources.md 2: unrelated reasoning meters cannot prevent Claude registration.
it('does not register model meters the reader cannot emit', () => {
  const registry = new MeterRegistry();
  registry.register({
    id: meterId('model-usage:reasoning-output-tokens'),
    unit: 'other',
    maxScale: 0,
  });
  expect(() => {
    registerMeters(registry);
  }).not.toThrow();
});
