/** Exercise replay and corrections through the real in-memory accounting ports. */
import { expect, it } from 'vitest';
import { vi } from 'vitest';
import fc from 'fast-check';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import {
  createBooks,
  activityId,
  Decimal,
  costObjectId,
  instant,
  ledgerId,
  MeterRegistry,
  meterId,
  sourceId,
} from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import {
  createStreamReader,
  readFile,
  readLines,
  readRoot,
  registerMeters,
} from '../src/index.js';

/** A fresh accounting system for comparing effective reports. */
function booksFixture() {
  const meters = new MeterRegistry();
  registerMeters(meters);
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new MemoryCostObjectDirectory();
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  return {
    books,
    directory,
    source: books.source({
      sources: [sourceId('codex:session-log')],
      namespaces: ['codex'],
    }),
  };
}
/** A synthetic cumulative snapshot with a distinct native observation rank. */
function event(ordinal: number, input: number) {
  return JSON.stringify({
    type: 'event_msg',
    ordinal,
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: input,
          cached_input_tokens: 0,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
}
const header = [
  JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: { id: 'session-a', model_provider: 'vendor-a' },
  }),
  JSON.stringify({
    type: 'turn_context',
    ordinal: 1,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-a', model: 'model-a' },
  }),
];

// An early file and its later complete copy must lead to the same effective report.
it('reconciles overlapping rollout snapshots in either order and on replay', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const early = [...header, event(2, 10)];
  const complete = [...early, event(3, 15)];
  await readLines(early, a.source);
  await readLines(complete, a.source);
  await readLines(complete, b.source);
  await readLines(early, b.source);
  await readLines(complete, b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  const left = await a.books.report(await a.books.cut(), { asOf });
  const right = await b.books.report(await b.books.cut(), { asOf });
  expect(left).toEqual(right);
  expect(left.suspense.lines).toBe(1);
  expect(
    left.suspense.quantities
      .find((q) => q.meter === 'model-usage:input-tokens')
      ?.value.toString(),
  ).toBe('15');
});

it('does not resubmit an already processed overlapping ordinal', async () => {
  const fixture = booksFixture();
  const record = vi.fn((input: import('@usage-accounting/core').RecordInput) =>
    fixture.source.record(input),
  );
  const reader = createStreamReader('stream-a', { ...fixture.source, record });
  const rows = [
    ...header,
    event(2, 10),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  await reader.read(rows.slice(0, 3));
  await reader.read(rows.slice(2));
  await reader.finish();
  expect(record).toHaveBeenCalledTimes(2);
});

it('converges conflicting fragments without discarding later rows', async () => {
  for (const reverse of [false, true]) {
    const f = booksFixture();
    const reader = createStreamReader('stream-a', f.source);
    await reader.read([...header, event(2, 10)]);
    const added = event(3, 20);
    const conflict = event(2, 11);
    await reader.read(reverse ? [conflict, added] : [added, conflict]);
    await reader.finish();
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('20');
  }
});

it('accepts a differently formatted equivalent overlap and counts only new rows', async () => {
  const f = booksFixture();
  const reader = createStreamReader('stream-a', f.source);
  await reader.read([...header, event(2, 10)]);
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  await reader.read([' ' + event(2, 10), context, event(4, 25)]);
  const second = await reader.finish();
  expect(second).toMatchObject({
    recorded: 2,
    superseded: 0,
    skipped: { 'context-record': 3 },
  });
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-b'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('does not accept a lossy fractional counter as an equivalent overlapping row', async () => {
  const f = booksFixture();
  const reader = createStreamReader('stream-a', f.source);
  await reader.read([...header, event(2, 1)]);
  const fractional = event(2, 1).replace(
    '"input_tokens":1',
    '"input_tokens":1.00000000000000001',
  );
  await reader.read([fractional]);
  const result = await reader.finish();
  expect(result.skipped['malformed-record']).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('1');
});

it('lets a valid overlap repair a malformed snapshot in either arrival order', async () => {
  const valid = event(2, 10);
  const malformed = valid.replace(
    '"input_tokens":10',
    '"input_tokens":10.00000000000000001',
  );
  const next = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  for (const reverse of [false, true]) {
    const fixture = booksFixture();
    const reader = createStreamReader('stream-a', fixture.source);
    await reader.read(header);
    const candidates = reverse ? [valid, malformed] : [malformed, valid];
    for (const candidate of candidates) await reader.read([candidate]);
    await reader.read([next, event(4, 25)]);
    await reader.finish();
    expect(
      (
        await fixture.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('10');
    expect(
      (
        await fixture.source.line(activityId('codex:session-a/turn-b'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('15');
  }
});

it('recovers a dependent turn when its valid predecessor arrives after the turn', async () => {
  const valid = event(2, 10);
  const malformed = valid.replace(
    '"input_tokens":10',
    '"input_tokens":10.00000000000000001',
  );
  const next = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const f = booksFixture();
  const reader = createStreamReader('stream-a', f.source);
  await reader.read([...header, malformed, next, event(4, 25)]);
  expect(
    await f.source.line(activityId('codex:session-a/turn-b')),
  ).toBeUndefined();
  await reader.read([valid]);
  await reader.finish();
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-b'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('keeps skip counts invariant when a late valid copy repairs a dependent turn', async () => {
  const valid = event(2, 10);
  const malformed = valid.replace(
    '"input_tokens":10',
    '"input_tokens":10.00000000000000001',
  );
  const next = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const f = booksFixture();
  const reader = createStreamReader('stream-a', f.source);
  const first = await reader.read([...header, malformed, next, event(4, 25)]);
  await reader.read([valid]);
  const second = await reader.finish();
  const combined: Record<string, number> = { ...first.skipped };
  for (const [reason, count] of Object.entries(second.skipped))
    combined[reason] = (combined[reason] ?? 0) + count;
  expect(combined).toEqual({ 'context-record': 3, 'malformed-record': 1 });
});

it.each([false, true])(
  'accepts a valid and malformed copy of one ordinal in the same fragment',
  async (reverse) => {
    const f = booksFixture();
    const reader = createStreamReader('stream-a', f.source);
    const valid = event(2, 10);
    const bad = valid.replace(
      '"input_tokens":10',
      '"input_tokens":10.00000000000000001',
    );
    const next = JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    });
    await reader.read([
      ...header,
      ...(reverse ? [valid, bad] : [bad, valid]),
      next,
      event(4, 25),
    ]);
    const result = await reader.finish();
    expect(result.skipped['malformed-record']).toBe(1);
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('10');
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-b'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('15');
  },
);

it('ignores malformed usage without suppressing later turns in either ingestion path', async () => {
  const bad = event(3, 12).replace('"input_tokens":12', '"input_tokens":12.5');
  const next = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const rows = [...header, event(2, 10), bad, next, event(5, 25)];
  const a = booksFixture();
  const b = booksFixture();
  const whole = await readLines(rows, a.source);
  const reader = createStreamReader('stream-a', b.source);
  await reader.read(rows);
  const chunked = await reader.finish();
  expect(whole.skipped['malformed-record']).toBe(1);
  expect(chunked.skipped).toEqual(whole.skipped);
  for (const f of [a, b])
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-b'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('15');
});

it('reports unresolved gap coverage consistently when a stream is finalized', async () => {
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const rows = [...header, event(2, 10), context, event(5, 25)];
  const a = booksFixture();
  const b = booksFixture();
  const whole = await readLines(rows, a.source);
  const stream = createStreamReader('stream-a', b.source);
  const first = await stream.read(rows);
  const end = await stream.finish();
  const combined: Record<string, number> = { ...first.skipped };
  for (const [key, count] of Object.entries(end.skipped))
    combined[key] = (combined[key] ?? 0) + count;
  expect(combined).toEqual(whole.skipped);
  expect(whole.skipped['unknown-baseline']).toBe(1);
  expect(
    (
      await a.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
  expect(
    await a.source.line(activityId('codex:session-a/turn-b')),
  ).toBeUndefined();
});

it('reconciles a dependent turn when an omitted predecessor observation arrives later', async () => {
  const f = booksFixture();
  const reader = createStreamReader('stream-a', f.source);
  const malformed = event(3, 15).replace(
    '"input_tokens":15',
    '"input_tokens":15.00000000000000001',
  );
  const bContext = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  await reader.read([
    ...header,
    event(2, 10),
    malformed,
    bContext,
    event(5, 25),
  ]);
  await reader.read([event(3, 15)]);
  await reader.finish();
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-b'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
});

it('prefers the more complete baseline for the same native turn in either file order', async () => {
  const bad = event(3, 15).replace(
    '"input_tokens":15',
    '"input_tokens":15.00000000000000001',
  );
  const bContext = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const partial = [...header, event(2, 10), bad, bContext, event(5, 25)];
  const complete = [
    ...header,
    event(2, 10),
    event(3, 15),
    bContext,
    event(5, 25),
  ];
  for (const pair of [
    [partial, complete],
    [complete, partial],
  ]) {
    const f = booksFixture();
    for (const rows of pair) await readLines(rows, f.source);
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-b'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('10');
  }
});

it('accepts exact integer exponent spellings in whole and fragmented input', async () => {
  const f = booksFixture();
  const g = booksFixture();
  const raw = event(3, 15)
    .replace('"ordinal":3', '"ordinal":3e0')
    .replace('"input_tokens":15', '"input_tokens":1.5e1');
  const rows = [...header, event(2, 10), raw];
  await readLines(rows, f.source);
  const stream = createStreamReader('stream-a', g.source);
  await stream.read(rows);
  await stream.finish();
  for (const fixture of [f, g])
    expect(
      (
        await fixture.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('15');
});

it('uses percent-encoded colons for native session and turn identifiers', async () => {
  const f = booksFixture();
  const rows = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session:a', model_provider: 'vendor-a' },
    }),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 1,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn:b', model: 'model-a' },
    }),
    event(2, 10),
  ];
  await readLines(rows, f.source);
  expect(
    (
      await f.source.line(activityId('codex:session%3Aa/turn%3Ab'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
});

it('ignores unrelated numeric fields and recovers after an invalid usage snapshot', async () => {
  const f = booksFixture();
  const future = JSON.stringify({
    type: 'future',
    ordinal: 3,
    payload: { ordinal: 0.5, input_tokens: 0.5 },
  });
  const invalid = event(4, 11).replace(
    '"input_tokens":11',
    '"input_tokens":1.00000000000000001',
  );
  const rows = [...header, event(2, 10), future, invalid, event(5, 15)];
  const result = await readLines(rows, f.source);
  expect(result.skipped['unsupported-type']).toBe(1);
  expect(result.skipped['malformed-record']).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('keeps whole and fragmented ingestion equal around malformed JSON', async () => {
  const rows = [
    ...header,
    event(2, 10),
    '{',
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  const a = booksFixture();
  const b = booksFixture();
  const whole = await readLines(rows, a.source);
  const stream = createStreamReader('stream-a', b.source);
  await stream.read(rows);
  const fragment = await stream.finish();
  expect(whole.skipped['malformed-json']).toBe(1);
  expect(fragment.skipped['malformed-json']).toBe(1);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
  expect(
    (
      await a.source.line(activityId('codex:session-a/turn-b'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('preserves books and skip counts across ingestion APIs, chunk order and JSON formatting', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 1, max: 25 }), { minLength: 2, maxLength: 5 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 2 }),
      fc.boolean(),
      fc.integer({ min: 0, max: 31 }),
      fc.boolean(),
      async (amounts, reverse, badKind, badFirst, splitSeed, reorderKeys) => {
        const first = amounts[0] as number;
        const valid = event(2, first);
        const bad =
          badKind === 0
            ? '{'
            : badKind === 1
              ? JSON.stringify({ type: 'future' })
              : valid.replace(
                  `"input_tokens":${String(first)}`,
                  `"input_tokens":${String(first)}.00000000000000001`,
                );
        let cumulative = first;
        const tail = amounts.slice(1).flatMap((amount, index) => {
          cumulative += amount;
          return [
            JSON.stringify({
              type: 'turn_context',
              ordinal: 3 + 2 * index,
              timestamp: '2024-01-01T00:00:00Z',
              payload: {
                turn_id: `turn-${String(index + 1)}`,
                model: 'model-a',
              },
            }),
            event(4 + 2 * index, cumulative),
          ];
        });
        const rows = [
          ...header,
          ...(badFirst ? [bad, valid] : [valid, bad]),
          ...tail,
        ];
        const a = booksFixture();
        const b = booksFixture();
        const c = booksFixture();
        const d = booksFixture();
        const expected = await readLines(rows, a.source);
        const stream = createStreamReader('stream-a', b.source);
        const format = (row: string) => {
          if (row === '{' || (badKind === 2 && row === bad)) return ` ${row}`;
          if (!reorderKeys) return ` ${row}`;
          const value = JSON.parse(row) as Record<string, unknown>;
          return JSON.stringify(
            Object.fromEntries(Object.entries(value).reverse()),
          );
        };
        const split = 1 + (splitSeed % (rows.length - 1));
        const chunks = [rows.slice(0, split), rows.slice(split).map(format)];
        if (reverse) chunks.reverse();
        const summaries = [];
        for (const chunk of chunks) summaries.push(await stream.read(chunk));
        summaries.push(await stream.finish());
        const skips: Record<string, number> = {};
        for (const summary of summaries)
          for (const [reason, count] of Object.entries(summary.skipped))
            skips[reason] = (skips[reason] ?? 0) + count;
        expect(skips).toEqual(expected.skipped);
        const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
        try {
          const path = join(root, 'rollout.jsonl');
          await writeFile(path, rows.join('\n'));
          const fromFile = await readFile(path, c.source);
          const parts = join(root, 'parts');
          await mkdir(parts);
          await writeFile(
            join(parts, 'part-a.jsonl'),
            (chunks[0] ?? []).join('\n'),
          );
          await writeFile(
            join(parts, 'part-b.jsonl'),
            (chunks[1] ?? []).join('\n'),
          );
          const fromRoot = await readRoot(parts, d.source, {
            streamKey: 'stream-a',
          });
          expect(fromFile.skipped).toEqual(expected.skipped);
          expect(fromRoot.skipped).toEqual(expected.skipped);
          const asOf = instant('2024-01-01T01:00:00Z');
          const report = await a.books.report(await a.books.cut(), { asOf });
          expect(report.suspense.lines).toBe(amounts.length);
          const ids = amounts.map((_, index) =>
            index === 0 ? 'turn-a' : `turn-${String(index)}`,
          );
          for (const [index, id] of ids.entries())
            expect(
              (
                await a.source.line(activityId(`codex:session-a/${id}`))
              )?.facts.measurements[0]?.value.toString(),
            ).toBe(String(amounts[index]));
          for (const fixture of [b, c, d]) {
            expect(
              await fixture.books.report(await fixture.books.cut(), { asOf }),
            ).toEqual(report);
            for (const id of ids)
              expect(
                (await fixture.source.line(activityId(`codex:session-a/${id}`)))
                  ?.facts,
              ).toEqual(
                (await a.source.line(activityId(`codex:session-a/${id}`)))
                  ?.facts,
              );
          }
        } finally {
          await rm(root, { recursive: true, force: true });
        }
      },
    ),
    { numRuns: 100 },
  );
}, 30000);

it.each([undefined, null, '3'])(
  'keeps books equal across APIs when a row lacks a usable ordinal',
  async (ordinal) => {
    const malformed = JSON.stringify({
      type: 'future',
      ...(ordinal === undefined ? {} : { ordinal }),
    });
    const context = JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    });
    const rows = [...header, event(2, 10), malformed, context, event(4, 25)];
    const a = booksFixture();
    const b = booksFixture();
    const whole = await readLines(rows, a.source);
    const stream = createStreamReader('stream-a', b.source);
    await stream.read(rows);
    const chunked = await stream.finish();
    expect(whole.skipped).toEqual(chunked.skipped);
    const asOf = instant('2024-01-01T01:00:00Z');
    expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
      await b.books.report(await b.books.cut(), { asOf }),
    );
    expect(
      (
        await a.source.line(activityId('codex:session-a/turn-b'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('15');
  },
);

it.each([
  { turn_id: '  ', model: 'model-a', timestamp: '2024-01-01T00:00:00Z' },
  { turn_id: 'turn-a', model: '  ', timestamp: '2024-01-01T00:00:00Z' },
  { turn_id: 'turn-a', model: 'model-a', timestamp: 'invalid' },
])('does not rebase a turn after invalid context metadata', async (bad) => {
  const f = booksFixture();
  const badContext = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: bad.timestamp,
    payload: { turn_id: bad.turn_id, model: bad.model },
  });
  const goodContext = JSON.stringify({
    type: 'turn_context',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-a', model: 'model-a' },
  });
  const result = await readLines(
    [...header, event(2, 10), badContext, goodContext, event(5, 15)],
    f.source,
  );
  expect(result.skipped['malformed-context']).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('converges concurrent same-rank corrections with different winning evidence', async () => {
  const paths = ['/work/project-a', '/work/project-b', '/work/project-c']
    .map((path) => ({
      path,
      hash: createHash('sha256')
        .update(
          JSON.stringify([
            ['codex:session', 'session-a', '2024-01-01T00:00:00.000Z'],
            ['codex:project', path, '2024-01-01T00:00:00.000Z'],
          ]),
        )
        .digest('hex'),
    }))
    .sort((a, b) => a.hash.localeCompare(b.hash));
  const rows = (path: string) => [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session-a', model_provider: 'vendor-a', cwd: path },
    }),
    header[1] as string,
    event(2, 10),
  ];
  const f = booksFixture();
  await readLines(rows(paths[0]?.path ?? ''), f.source);
  let arrivals = 0;
  let release: (() => void) | undefined;
  const barrier = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sink = {
    line: f.source.line,
    record: (input: import('@usage-accounting/core').RecordInput) =>
      f.source.record(input),
    correct: async (input: import('@usage-accounting/core').CorrectInput) => {
      arrivals++;
      if (arrivals === 2) release?.();
      if (arrivals <= 2) await barrier;
      return f.source.correct(input);
    },
  };
  await Promise.all([
    readLines(rows(paths[1]?.path ?? ''), sink),
    readLines(rows(paths[2]?.path ?? ''), sink),
  ]);
  const expected = booksFixture();
  for (const path of paths) await readLines(rows(path.path), expected.source);
  expect(
    (await f.source.line(activityId('codex:session-a/turn-a')))?.facts,
  ).toEqual(
    (await expected.source.line(activityId('codex:session-a/turn-a')))?.facts,
  );
});

it('counts malformed fragment records while retaining valid fragments', async () => {
  const f = booksFixture();
  const reader = createStreamReader('stream-a', f.source);
  await reader.read(['{', ...header, event(2, 10)]);
  const summary = await reader.finish();
  expect(summary.skipped['malformed-json']).toBe(1);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
});

it('reconciles overlapping chunks in either order to the unsplit turn totals', async () => {
  const rows = [
    ...header,
    event(2, 10),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  const full = booksFixture();
  await readLines(rows, full.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  const expected = await full.books.report(await full.books.cut(), { asOf });
  expect(expected.suspense.lines).toBe(2);
  expect(
    expected.suspense.quantities
      .find((q) => q.meter === 'model-usage:input-tokens')
      ?.value.toString(),
  ).toBe('25');
  for (const chunks of [
    [rows.slice(0, 3), rows.slice(2)],
    [rows.slice(2), rows.slice(0, 3)],
  ]) {
    const fixture = booksFixture();
    const reader = createStreamReader('stream-a', fixture.source);
    for (const chunk of chunks) await reader.read(chunk);
    await reader.finish();
    expect(
      await fixture.books.report(await fixture.books.cut(), { asOf }),
    ).toEqual(expected);
    expect(
      (
        await fixture.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('10');
    expect(
      (
        await fixture.source.line(activityId('codex:session-a/turn-b'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('15');
  }
});

it('reads overlapping files for one rollout through the root API', async () => {
  const f = booksFixture();
  const rows = [
    ...header,
    event(2, 10),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  try {
    await writeFile(join(root, 'part-a.jsonl'), rows.slice(0, 3).join('\n'));
    await writeFile(join(root, 'part-b.jsonl'), rows.slice(2).join('\n'));
    await readRoot(root, f.source, { streamKey: 'stream-a' });
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('10');
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-b'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('15');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reads disjoint caller-grouped fragments in either filename order', async () => {
  const rows = [
    ...header,
    event(2, 10),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  for (const reverse of [false, true]) {
    const f = booksFixture();
    const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
    try {
      await writeFile(
        join(root, reverse ? 'z.jsonl' : 'a.jsonl'),
        rows.slice(0, 3).join('\n'),
      );
      await writeFile(
        join(root, reverse ? 'a.jsonl' : 'z.jsonl'),
        rows.slice(3).join('\n'),
      );
      await readRoot(root, f.source, { streamKey: 'stream-a' });
      expect(
        (
          await f.source.line(activityId('codex:session-a/turn-a'))
        )?.facts.measurements[0]?.value.toString(),
      ).toBe('10');
      expect(
        (
          await f.source.line(activityId('codex:session-a/turn-b'))
        )?.facts.measurements[0]?.value.toString(),
      ).toBe('15');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
});

it('keeps distinct sessions separate when discovering rollout files', async () => {
  const f = booksFixture();
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  const other = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session-b', model_provider: 'vendor-a' },
    }),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 1,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    }),
    event(2, 20),
  ];
  try {
    await writeFile(
      join(root, 'a.jsonl'),
      [...header, event(2, 10)].join('\n'),
    );
    await writeFile(join(root, 'b.jsonl'), other.join('\n'));
    await readRoot(root, f.source);
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('10');
    expect(
      (
        await f.source.line(activityId('codex:session-b/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('20');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('does not guess the session of a detached file without identity or overlap', async () => {
  const f = booksFixture();
  const root = await mkdtemp(join(tmpdir(), 'codex-source-'));
  const detached = [
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  try {
    await writeFile(
      join(root, 'anchor.jsonl'),
      [...header, event(2, 10)].join('\n'),
    );
    await writeFile(join(root, 'detached.jsonl'), detached.join('\n'));
    const result = await readRoot(root, f.source);
    expect(result.skipped['missing-session']).toBe(1);
    expect(
      await f.source.line(activityId('codex:session-a/turn-b')),
    ).toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('uses stable attribution time when a later observation is encountered first', async () => {
  const a = booksFixture();
  const b = booksFixture();
  for (const fixture of [a, b]) {
    await fixture.directory.create(costObjectId('project:one'));
    await fixture.directory.mapHint(
      'codex:session',
      'session-a',
      costObjectId('project:one'),
      instant('2024-01-01T00:00:30Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const stable = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: { id: 'session-a', model_provider: 'vendor-a' },
    }),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 1,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    }),
  ];
  const earlier = [...stable, event(2, 10)];
  const later = [...earlier, event(3, 15).replace('00:00:00Z', '00:01:00Z')];
  await readLines(earlier, a.source);
  await readLines(later, a.source);
  await readLines(later, b.source);
  await readLines(earlier, b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
  for (const fixture of [a, b]) {
    const line = await fixture.source.line(
      activityId('codex:session-a/turn-a'),
    );
    expect(line?.facts.occurredAt).toBe('2024-01-01T00:00:00.000Z');
    expect(line?.destination).toEqual({ kind: 'suspense' });
  }
});

it('handles conflicting copies of the same ranked observation independently of arrival order', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const left = [...header, event(2, 10)];
  const right = [...header, event(2, 20)];
  await readLines(left, a.source);
  await readLines(right, a.source);
  await readLines(right, b.source);
  await readLines(left, b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
});

it('converges conflicting valid copies of one ordinal across stream arrival orders', async () => {
  for (const reverse of [false, true]) {
    const f = booksFixture();
    const reader = createStreamReader('stream-a', f.source);
    const a = event(2, 10);
    const b = event(2, 20);
    await reader.read([...header, reverse ? b : a]);
    await reader.read([reverse ? a : b]);
    await reader.finish();
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('20');
  }
});

it('does not write an incomplete candidate set before canonicalization is finalized', async () => {
  const fixture = booksFixture();
  const reader = createStreamReader('stream-a', fixture.source);
  await reader.read([...header, event(2, 10)]);
  expect(
    await fixture.source.line(activityId('codex:session-a/turn-a')),
  ).toBeUndefined();
  await reader.read([event(2, 20)]);
  await reader.finish();
  expect(
    (
      await fixture.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('20');
});

it('writes only the canonical observation for a multi-snapshot turn', async () => {
  const fixture = booksFixture();
  const record = vi.fn((input: import('@usage-accounting/core').RecordInput) =>
    fixture.source.record(input),
  );
  await readLines([...header, event(2, 10), event(3, 15)], {
    ...fixture.source,
    record,
  });
  expect(record).toHaveBeenCalledTimes(1);
  expect(
    (
      await fixture.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('prefers a larger token count when same-rank observations differ', async () => {
  const fixture = booksFixture();
  await readLines([...header, event(2, 9)], fixture.source);
  await readLines([...header, event(2, 10)], fixture.source);
  const line = await fixture.source.line(activityId('codex:session-a/turn-a'));
  expect(line?.facts.measurements[0]?.value.toString()).toBe('10');
});

it('does not append another correction when a complete rollout is replayed', async () => {
  const fixture = booksFixture();
  const full = [...header, event(2, 10), event(3, 15)];
  await readLines(full, fixture.source);
  const before = await fixture.source.line(
    activityId('codex:session-a/turn-a'),
  );
  await readLines(full, fixture.source);
  const after = await fixture.source.line(activityId('codex:session-a/turn-a'));
  expect(before?.facts.measurements[0]?.value.toString()).toBe('15');
  expect(after?.revision).toBe(before?.revision);
});

it('converges on the larger observation in either arrival order', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const early = [...header, event(2, 10)];
  const complete = [...header, event(2, 20)];
  await readLines(early, a.source);
  await readLines(complete, a.source);
  await readLines(complete, b.source);
  await readLines(early, b.source);
  for (const fixture of [a, b]) {
    const line = await fixture.source.line(
      activityId('codex:session-a/turn-a'),
    );
    expect(line?.facts.measurements[0]?.value.toString()).toBe('20');
    expect(line?.destination).toEqual({ kind: 'suspense' });
  }
});

it('names conflicting metadata while preserving the first destination', async () => {
  const a = booksFixture();
  const b = booksFixture();
  for (const fixture of [a, b]) {
    await fixture.directory.create(costObjectId('project:one'));
    await fixture.directory.mapHint(
      'codex:project',
      '/work/project-a',
      costObjectId('project:one'),
      instant('2023-01-01T00:00:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const absent = [...header, event(2, 10)];
  const present = [
    JSON.stringify({
      type: 'session_meta',
      ordinal: 0,
      payload: {
        id: 'session-a',
        model_provider: 'vendor-a',
        cwd: '/work/project-a',
      },
    }),
    ...header.slice(1),
    event(2, 10),
  ];
  await readLines(absent, a.source);
  const conflictA = await readLines(present, a.source);
  await readLines(present, b.source);
  const conflictB = await readLines(absent, b.source);
  for (const conflict of [conflictA, conflictB]) {
    expect(conflict.conflictingHints).toBe(1);
    expect(conflict.conflictingActivities).toEqual(['codex:session-a/turn-a']);
  }
  const lineA = await a.source.line(activityId('codex:session-a/turn-a'));
  const lineB = await b.source.line(activityId('codex:session-a/turn-a'));
  expect(lineA?.destination).toEqual({ kind: 'suspense' });
  expect(lineB?.destination).toEqual({
    kind: 'cost-object',
    id: costObjectId('project:one'),
  });
  expect(lineA?.facts.measurements[0]?.value.toString()).toBe('10');
  expect(lineB?.facts.measurements[0]?.value.toString()).toBe('10');
});

it('converges complete effective facts despite conflicting first posting hints', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const alternate = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: {
      id: 'session-a',
      model_provider: 'vendor-a',
      cwd: '/work/project-a',
    },
  });
  const low = [...header, event(2, 10)];
  const high = [alternate, header[1] as string, event(2, 20)];
  await readLines(low, a.source);
  await readLines(high, a.source);
  await readLines(high, b.source);
  await readLines(low, b.source);
  const first = await a.source.line(activityId('codex:session-a/turn-a'));
  const second = await b.source.line(activityId('codex:session-a/turn-a'));
  expect(first?.destination).toEqual({ kind: 'suspense' });
  expect(second?.destination).toEqual({ kind: 'suspense' });
  expect(first?.facts).toEqual(second?.facts);
  expect(first?.facts.measurements[0]?.value.toString()).toBe('20');
});

it('converges evidence when equal-count copies have different posting inputs', async () => {
  const a = booksFixture();
  const b = booksFixture();
  const alternate = JSON.stringify({
    type: 'session_meta',
    ordinal: 0,
    payload: {
      id: 'session-a',
      model_provider: 'vendor-a',
      cwd: '/work/project-a',
    },
  });
  const first = [...header, event(2, 10)];
  const second = [alternate, header[1] as string, event(2, 10)];
  await readLines(first, a.source);
  await readLines(second, a.source);
  await readLines(second, b.source);
  await readLines(first, b.source);
  expect(
    (await a.source.line(activityId('codex:session-a/turn-a')))?.facts,
  ).toEqual((await b.source.line(activityId('codex:session-a/turn-a')))?.facts);
});

it('reports per-turn deltas once for distinct turns and a rollout replay', async () => {
  const fixture = booksFixture();
  const context = (ordinal: number, id: string) =>
    JSON.stringify({
      type: 'turn_context',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: id, model: 'model-a' },
    });
  const usage = (
    ordinal: number,
    input: number,
    cached: number,
    output: number,
    reasoning: number,
  ) =>
    JSON.stringify({
      type: 'event_msg',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: {
            input_tokens: 1,
            cached_input_tokens: 0,
            output_tokens: 1,
            reasoning_output_tokens: 0,
          },
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: cached,
            output_tokens: output,
            reasoning_output_tokens: reasoning,
          },
        },
      },
    });
  const rows = [
    header[0] as string,
    context(1, 'turn-a'),
    usage(2, 10, 2, 4, 1),
    context(3, 'turn-b'),
    usage(4, 25, 5, 10, 3),
  ];
  await readLines(rows, fixture.source);
  await readLines(rows, fixture.source);
  const report = await fixture.books.report(await fixture.books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(2);
  expect(
    Object.fromEntries(
      report.suspense.quantities.map((q) => [q.meter, q.value.toString()]),
    ),
  ).toEqual({
    'model-usage:input-tokens': '25',
    'model-usage:cache-read-input-tokens': '5',
    'model-usage:output-tokens': '10',
    'model-usage:reasoning-output-tokens': '3',
  });
});

it('does not price cache writes against an unobserved predecessor counter', async () => {
  const f = booksFixture();
  const context = JSON.stringify({
    type: 'turn_context',
    ordinal: 3,
    timestamp: '2024-01-01T00:00:00Z',
    payload: { turn_id: 'turn-b', model: 'model-a' },
  });
  const usage = JSON.stringify({
    type: 'event_msg',
    ordinal: 4,
    timestamp: '2024-01-01T00:00:00Z',
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: {
          input_tokens: 25,
          cached_input_tokens: 0,
          cache_write_input_tokens: 4,
          output_tokens: 0,
          reasoning_output_tokens: 0,
        },
      },
    },
  });
  const result = await readLines(
    [...header, event(2, 10), context, usage],
    f.source,
  );
  expect(result.skipped['unknown-cache-baseline']).toBe(1);
  const b = await f.source.line(activityId('codex:session-a/turn-b'));
  expect(b?.facts.measurements[0]?.value.toString()).toBe('15');
  expect(
    b?.facts.measurements.some(
      (q) => q.meter === 'model-usage:cache-creation-input-tokens',
    ),
  ).toBe(false);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-a'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('10');
});

it('retains known input totals when optional cache writes disappear or lack a baseline', async () => {
  const context = (ordinal: number, id: string) =>
    JSON.stringify({
      type: 'turn_context',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: id, model: 'model-a' },
    });
  const usage = (ordinal: number, input: number, cache?: number) =>
    JSON.stringify({
      type: 'event_msg',
      ordinal,
      timestamp: '2024-01-01T00:00:00Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: {
            input_tokens: input,
            cached_input_tokens: 0,
            output_tokens: 0,
            reasoning_output_tokens: 0,
            ...(cache === undefined ? {} : { cache_write_input_tokens: cache }),
          },
        },
      },
    });
  const a = booksFixture();
  const first = await readLines(
    [...header, usage(2, 10, 4), usage(3, 15)],
    a.source,
  );
  const aLine = await a.source.line(activityId('codex:session-a/turn-a'));
  expect(aLine?.facts.measurements[0]?.value.toString()).toBe('15');
  expect(
    aLine?.facts.measurements.some(
      (q) => q.meter === 'model-usage:cache-creation-input-tokens',
    ),
  ).toBe(false);
  expect(first.skipped['missing-cache-counter']).toBe(1);
  const b = booksFixture();
  const result = await readLines(
    [
      ...header,
      usage(2, 10),
      context(3, 'turn-b'),
      usage(4, 25, 4),
      context(5, 'turn-c'),
      usage(6, 35),
    ],
    b.source,
  );
  expect(result.skipped['unknown-cache-baseline']).toBe(1);
  for (const [id, value] of [
    ['turn-a', '10'],
    ['turn-b', '15'],
    ['turn-c', '10'],
  ] as const) {
    expect(
      (
        await b.source.line(activityId(`codex:session-a/${id}`))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe(value);
  }
  for (const id of ['turn-b', 'turn-c'])
    expect(
      (
        await b.source.line(activityId(`codex:session-a/${id}`))
      )?.facts.measurements.some(
        (q) => q.meter === 'model-usage:cache-creation-input-tokens',
      ),
    ).toBe(false);
});

it('skips unsupported stored evidence without attaching aliases and continues to later turns', async () => {
  const f = booksFixture();
  const id = activityId('codex:session-a/turn-a');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [
      { source: sourceId('codex:session-log'), ref: 'unknown-format' },
    ],
    measurements: [
      {
        meter: meterId('model-usage:input-tokens'),
        value: Decimal.parse('10'),
      },
    ],
    dimensions: { vendor: 'vendor-a', model: 'model-a' },
    cost: { kind: 'unknown' as const, reason: 'not priced by source' },
    funding: { kind: 'unknown' as const, reason: 'not observed' },
    evidenceRank: 1,
  };
  await f.source.record({ id, hints: [], facts });
  const before = await f.source.line(id);
  const rows = [
    ...header,
    event(2, 10),
    JSON.stringify({
      type: 'turn_context',
      ordinal: 3,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-b', model: 'model-a' },
    }),
    event(4, 25),
  ];
  const summary = await readLines(rows, f.source);
  expect(summary.skipped['unsupported-evidence']).toBe(1);
  expect(await f.source.line(id)).toEqual(before);
  expect(
    (
      await f.source.line(activityId('codex:session-a/turn-b'))
    )?.facts.measurements[0]?.value.toString(),
  ).toBe('15');
});

it('does not attach aliases when unsupported evidence wins a concurrent claim', async () => {
  const f = booksFixture();
  const id = activityId('codex:session-a/turn-a');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [
      { source: sourceId('codex:session-log'), ref: 'unknown-format' },
    ],
    measurements: [
      {
        meter: meterId('model-usage:input-tokens'),
        value: Decimal.parse('10'),
      },
    ],
    dimensions: { vendor: 'vendor-a', model: 'model-a' },
    cost: { kind: 'unknown' as const, reason: 'not priced by source' },
    funding: { kind: 'unknown' as const, reason: 'not observed' },
    evidenceRank: 1,
  };
  const sink = {
    line: f.source.line,
    correct: (input: import('@usage-accounting/core').CorrectInput) =>
      f.source.correct(input),
    record: async (input: import('@usage-accounting/core').RecordInput) => {
      await f.source.record({ id, hints: [], facts });
      return f.source.record(input);
    },
  };
  const summary = await readLines([...header, event(2, 10)], sink);
  const stored = await f.source.line(id);
  expect(summary.skipped['unsupported-evidence']).toBe(1);
  expect(stored?.aliases).toEqual([]);
  expect(stored?.facts.evidence[0]?.ref).toBe('unknown-format');
  expect(stored?.revision).toBe(0);
});

it('lets a composer price initial facts and replacement facts before writing', async () => {
  const fixture = booksFixture();
  const price = (
    facts: import('@usage-accounting/core').ActivityFacts,
  ): import('@usage-accounting/core').ActivityFacts => ({
    ...facts,
    cost: {
      kind: 'priced',
      amounts: [
        {
          amount: Decimal.parse(facts.measurements[0]?.value.toString() ?? '0'),
          currency: 'USD',
          basis: 'estimate',
        },
      ],
    },
  });
  const sink = {
    line: fixture.source.line,
    record: (input: import('@usage-accounting/core').RecordInput) =>
      fixture.source.record({ ...input, facts: price(input.facts) }),
    correct: (input: import('@usage-accounting/core').CorrectInput) =>
      fixture.source.correct({ ...input, facts: price(input.facts) }),
  };
  await readLines([...header, event(2, 10)], sink);
  const initial = await fixture.source.line(
    activityId('codex:session-a/turn-a'),
  );
  expect(initial?.facts.evidenceRank).toBe(2);
  expect(initial?.facts.cost.kind).toBe('priced');
  if (initial?.facts.cost.kind !== 'priced')
    throw new Error('expected initial price');
  expect(initial.facts.cost.amounts[0]?.amount.toString()).toBe('10');
  await readLines([...header, event(2, 10), event(3, 15)], sink);
  const line = await fixture.source.line(activityId('codex:session-a/turn-a'));
  expect(line?.facts.cost.kind).toBe('priced');
  if (line?.facts.cost.kind !== 'priced')
    throw new Error('expected priced facts');
  expect(line.facts.cost.amounts[0]?.amount.toString()).toBe('15');
  expect(line.facts.evidenceRank).toBe(3);
});

it.each([
  { type: 'event_msg', ordinal: 3, payload: { type: 'task_started' } },
  { type: 'event_msg', ordinal: 3, payload: { type: 'task_complete' } },
  { type: 'session_meta', ordinal: 3, payload: null },
])(
  'ignores malformed lifecycle and session rows without rebasing',
  async (bad) => {
    const f = booksFixture();
    const context = JSON.stringify({
      type: 'turn_context',
      ordinal: 4,
      timestamp: '2024-01-01T00:00:00Z',
      payload: { turn_id: 'turn-a', model: 'model-a' },
    });
    const result = await readLines(
      [...header, event(2, 10), JSON.stringify(bad), context, event(5, 15)],
      f.source,
    );
    expect(result.skipped['malformed-context']).toBe(1);
    expect(
      (
        await f.source.line(activityId('codex:session-a/turn-a'))
      )?.facts.measurements[0]?.value.toString(),
    ).toBe('15');
  },
);
