/** Recording behaviour with real in-memory books. */
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';
import fc from 'fast-check';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AccountingError, activityId, sourceId } from '@usage-accounting/core';
import { createRolloutParser, readLines, readRoot } from '../src/index.js';
import type { RecordSink } from '../src/index.js';
import { counter, fixture, header, usage } from './rollout.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'codex-source-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** The input the reader would record for one response. */
function observation(line: string) {
  const parse = createRolloutParser();
  parse(header());
  const result = parse(line);
  if (result.kind !== 'record') throw new Error(result.reason);
  return result.input;
}

// Two responses, by hand: input 40+40, cached 50+50, written 10+10, output 30+30.
it('totals per-response usage, not the running counter', async () => {
  const { source, totals } = fixture();
  const summary = await readLines(
    [header(), usage('resp_1'), counter(130), usage('resp_2'), counter(260)],
    source,
  );
  expect(summary).toEqual({
    recorded: 2,
    superseded: 0,
    conflictingHints: 0,
    conflictingActivities: [],
    omitted: {},
    skipped: { 'context-record': 1, 'unsupported-type': 2 },
  });
  expect(await totals()).toEqual({
    'input-tokens': '80',
    'cache-read-input-tokens': '100',
    'cache-creation-input-tokens': '20',
    'output-tokens': '60',
    'reasoning-output-tokens': '10',
  });
});

it('attributes each response to the model that served it', async () => {
  const { source, report } = fixture();
  await readLines(
    [
      header(),
      usage('resp_1'),
      usage('resp_2', { model: 'model-b' }, { output_tokens: 7 }),
    ],
    source,
  );
  const lines = await Promise.all(
    ['resp_1', 'resp_2'].map((id) =>
      source.line(activityId(`codex:thread-a/${id}`)),
    ),
  );
  expect(lines.map((line) => line?.facts.dimensions.model)).toEqual([
    'model-a',
    'model-b',
  ]);
  expect((await report()).suspense.lines).toBe(2);
});

it('adds nothing when the same rollout is read again', async () => {
  const { source, totals } = fixture();
  const rollout = [header(), usage('resp_1'), usage('resp_2')];
  await readLines(rollout, source);
  const before = await totals();
  expect(await readLines(rollout, source)).toMatchObject({
    recorded: 0,
    superseded: 2,
    conflictingHints: 0,
  });
  expect(await totals()).toEqual(before);
});

it('counts a fork parent’s rows once, whichever rollout is read first', async () => {
  const parent = [header(), usage('resp_1')];
  const fork = [
    header({ id: 'thread-b', cwd: '/work/fork' }),
    ...parent,
    usage('resp_2', { thread_id: 'thread-b' }),
  ];
  for (const order of [
    [parent, fork],
    [fork, parent],
  ]) {
    const { source, totals } = fixture();
    const conflicts = [];
    for (const rollout of order)
      conflicts.push((await readLines(rollout, source)).conflictingHints);
    expect(conflicts).toEqual([0, 0]);
    expect((await totals())['output-tokens']).toBe('60');
    const line = await source.line(activityId('codex:thread-a/resp_1'));
    expect(line?.hints[1]?.value).toBe('/work/example');
  }
});

it('settles disagreeing copies on the same facts in every read order', async () => {
  const copies = [
    usage('resp_1', {}, { output_tokens: 10 }),
    usage('resp_1', {}, { output_tokens: 20 }),
    // Equal totals, split differently between ordinary and cached input.
    usage('resp_1', {}, { output_tokens: 20, cached_input_tokens: 60 }),
    usage('resp_1', { model: 'model-b' }, { output_tokens: 20 }),
    usage('resp_1', {}, { output_tokens: 20 }, '2024-01-01T00:00:09.000Z'),
    // Numerically larger but lexically smaller than 20.
    usage('resp_1', {}, { output_tokens: 100 }),
  ];
  const facts = async (lines: string[]) => {
    const { source } = fixture();
    for (const line of lines) await readLines([header(), line], source);
    return (await source.line(activityId('codex:thread-a/resp_1')))?.facts;
  };
  // Copies that differ in one quantity or label only, against the first.
  const pairs = [
    { counts: { reasoning_output_tokens: 6 } },
    { counts: { cache_write_input_tokens: 11 } },
    { counts: { cached_input_tokens: 51 } },
    { payload: { model: 'model-b' } },
    { provider: 'vendor-b' },
  ].map(({ counts, payload, provider }) => [
    [header(), usage('resp_1')],
    [
      header(provider ? { model_provider: provider } : {}),
      usage('resp_1', payload, counts),
    ],
  ]);
  for (const [a = [], b = []] of pairs) {
    const outcome = async (...rollouts: string[][]) => {
      const { source } = fixture();
      for (const rollout of rollouts) await readLines(rollout, source);
      return (await source.line(activityId('codex:thread-a/resp_1')))?.facts;
    };
    expect(await outcome(a, b)).toEqual(await outcome(b, a));
  }
  for (const size of [5, 6]) {
    const pool = copies.slice(0, size);
    const expected = await facts(pool);
    await fc.assert(
      fc.asyncProperty(
        fc.shuffledSubarray(pool, { minLength: size, maxLength: size }),
        async (order) => {
          expect(await facts(order)).toEqual(expected);
        },
      ),
      { numRuns: 40 },
    );
  }
});

it('names a line whose copies disagree on attribution', async () => {
  const { source } = fixture();
  await readLines([header(), usage('resp_1')], source);
  expect(
    await readLines([header({ cwd: '/work/other' }), usage('resp_1')], source),
  ).toMatchObject({
    superseded: 1,
    conflictingHints: 1,
    conflictingActivities: ['codex:thread-a/resp_1'],
  });
});

it('leaves a line with evidence it does not own untouched', async () => {
  const { source } = fixture();
  const input = observation(usage('resp_1'));
  await source.record({
    ...input,
    facts: {
      ...input.facts,
      evidence: [{ source: sourceId('codex:session-log'), ref: 'other' }],
    },
  });
  expect(await readLines([header(), usage('resp_1')], source)).toMatchObject({
    recorded: 0,
    skipped: { 'unsupported-evidence': 1 },
  });
});

it('compares again when another writer corrects the line first', async () => {
  const { source } = fixture();
  await readLines([header(), usage('resp_1')], source);
  const better = observation(usage('resp_1', {}, { output_tokens: 90 }));
  let raced = false;
  const sink: RecordSink = {
    ...source,
    correct: async (input) => {
      if (!raced) {
        raced = true;
        await source.correct({
          ...input,
          correctionKey: 'other-writer',
          facts: better.facts,
        });
      }
      return source.correct(input);
    },
  };
  const summary = await readLines(
    [header(), usage('resp_1', {}, { output_tokens: 60 })],
    sink,
  );
  expect(summary).toMatchObject({ recorded: 0, superseded: 1 });
  const line = await source.line(better.id);
  expect(line?.facts.measurements).toEqual(better.facts.measurements);
});

it('hands both records and corrections to a pricing sink', async () => {
  const { source } = fixture();
  const cost = { kind: 'unknown', reason: 'priced by test' } as const;
  const sink: RecordSink = {
    record: (input, options) =>
      source.record({ ...input, facts: { ...input.facts, cost } }, options),
    correct: (input) =>
      source.correct({ ...input, facts: { ...input.facts, cost } }),
    line: (id) => source.line(id),
  };
  for (const output_tokens of [10, 20])
    await readLines([header(), usage('resp_1', {}, { output_tokens })], sink);
  const line = await source.line(activityId('codex:thread-a/resp_1'));
  expect(line).toMatchObject({ revision: 1, facts: { cost } });
});

it('propagates accounting failures', async () => {
  const { source } = fixture();
  const failure = new AccountingError('InvalidActivity');
  await expect(
    readLines([header(), usage('resp_1')], {
      ...source,
      record: () => Promise.reject(failure),
    }),
  ).rejects.toBe(failure);
});

it('reads plain and compressed rollouts below a root and nothing else', async () => {
  const outside = await mkdtemp(join(tmpdir(), 'codex-outside-'));
  try {
    await mkdir(join(root, '2024', '01'), { recursive: true });
    const plain = [header(), usage('resp_1')].join('\n');
    await writeFile(join(root, '2024', '01', 'a.jsonl'), `${plain}\r\n`);
    // The compressed copy repeats one response and adds another.
    await writeFile(
      join(root, '2024', 'a.jsonl.zst'),
      zstdCompressSync(`${plain}\n${usage('resp_2')}\n`),
    );
    await writeFile(join(root, 'notes.txt'), '{');
    await writeFile(
      join(outside, 'b.jsonl'),
      `${header()}\n${usage('resp_3')}`,
    );
    await symlink(outside, join(root, 'linked'));
    const { source, totals } = fixture();
    expect(await readRoot(root, source)).toMatchObject({
      recorded: 2,
      superseded: 1,
      skipped: { 'context-record': 2 },
    });
    expect((await totals())['output-tokens']).toBe('60');
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});

it('reads a multi-byte character that spans file chunks', async () => {
  const { source } = fixture();
  const cwd = `/work/${'é'.repeat(500)}`;
  // Pad so that the default 64 KiB chunk ends inside the path's characters.
  const start = 65_536 - Buffer.byteLength(header({ cwd }).split('é')[0] ?? '');
  const filler = JSON.stringify({ type: 'filler', text: '' });
  const pad = filler.replace(
    '""',
    `"${'x'.repeat(start - filler.length - 1 - 101)}"`,
  );
  await writeFile(
    join(root, 'a.jsonl'),
    [pad, header({ cwd }), usage('resp_1')].join('\n'),
  );
  await readRoot(root, source);
  const line = await source.line(activityId('codex:thread-a/resp_1'));
  expect(line?.hints[1]?.value).toBe(cwd);
});

it('reports I/O failures rather than an empty result', async () => {
  const { source } = fixture();
  await expect(readRoot(join(root, 'absent'), source)).rejects.toThrow(
    /ENOENT/,
  );
});

it('rejects a damaged compressed rollout instead of reading less of it', async () => {
  const path = join(root, 'a.jsonl.zst');
  const text = [header(), usage('resp_1'), usage('resp_2')].join('\n');
  for (const params of [
    {},
    { [constants.ZSTD_c_checksumFlag]: 1 },
    { [constants.ZSTD_c_contentSizeFlag]: 0 },
  ]) {
    const whole = zstdCompressSync(text, { params });
    await writeFile(path, whole);
    const complete = fixture();
    expect(await readRoot(root, complete.source)).toMatchObject({
      recorded: 2,
    });
    const damaged = [
      ...Array.from({ length: whole.length }, (_, end) =>
        whole.subarray(0, end),
      ),
      Buffer.concat([whole, whole]),
      Buffer.from('not compressed'),
    ];
    for (const bytes of damaged) {
      await writeFile(path, bytes);
      const { source, totals } = fixture();
      await expect(readRoot(root, source)).rejects.toThrow(
        /compressed rollout: .*a\.jsonl\.zst$/,
      );
      expect(await totals()).toEqual({});
    }
  }
});

it('reads a compressed rollout of many blocks', async () => {
  const { source } = fixture();
  // Repetitive filler gives run-length blocks among the ordinary ones.
  const lines = Array.from({ length: 300 }, (_, i) =>
    usage(`resp_${String(i)}`),
  );
  const filler = JSON.stringify({ type: 'filler', text: 'x'.repeat(400_000) });
  await writeFile(
    join(root, 'a.jsonl.zst'),
    zstdCompressSync([header(), filler, ...lines, filler].join('\n')),
  );
  expect(await readRoot(root, source)).toMatchObject({ recorded: 300 });
});
