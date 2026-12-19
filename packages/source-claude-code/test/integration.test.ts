/** End-to-end evidence accounting with the public in-memory adapters. */
import { expect, it } from 'vitest';
import fc from 'fast-check';
import {
  createBooks,
  activityId,
  costObjectId,
  instant,
  ledgerId,
  MeterRegistry,
  sourceId,
} from '@usage-accounting/core';
import {
  MemoryCostObjectDirectory,
  MemoryIdentityIndex,
  MemoryLedger,
} from '@usage-accounting/core/testing';
import { readLines, registerMeters } from '../src/index.js';

/** Synthetic evidence with deterministic identities and deliberately simple counts. */
function line(id: number): string {
  return JSON.stringify({
    type: 'assistant',
    uuid: `record-${String(id)}`,
    timestamp: '2024-01-01T00:00:00Z',
    message: {
      id: `message-${String(id)}`,
      model: 'model-a',
      usage: {
        input_tokens: 10,
        output_tokens: 3,
        cache_read_input_tokens: 2,
        cache_creation_input_tokens: 4,
      },
    },
  });
}

/** Build isolated books with only the source's meters and authority. */
function fixture() {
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
      sources: [sourceId('claude-code:session-log')],
      namespaces: ['claude-code'],
    }),
  };
}

// sources.md 1 and core.md 13: duplicate observations count once in totals.
it('reports hand-calculated totals for two distinct messages and a replay', async () => {
  const { books, source } = fixture();
  await readLines([line(1), line(2), line(1)], source);
  const report = await books.report(await books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(2);
  expect(
    Object.fromEntries(
      report.suspense.quantities.map((q) => [q.meter, q.value.toString()]),
    ),
  ).toEqual({
    'model-usage:input-tokens': '20',
    'model-usage:output-tokens': '6',
    'model-usage:cache-read-input-tokens': '4',
    'model-usage:cache-creation-input-tokens': '8',
  });
});

// sources.md 2: server-tool measurements use request meters and are replay-safe.
it('reports tool request totals alongside token totals', async () => {
  const { books, source } = fixture();
  const evidence = line(1).replace(
    '"input_tokens":10',
    '"server_tool_use":{"web_search_requests":2,"web_fetch_requests":1},"input_tokens":10',
  );
  await readLines([evidence, evidence], source);
  const report = await books.report(await books.cut(), {
    asOf: instant('2024-01-01T01:00:00Z'),
  });
  expect(report.suspense.lines).toBe(1);
  expect(
    Object.fromEntries(
      report.suspense.quantities.map((q) => [q.meter, q.value.toString()]),
    ),
  ).toMatchObject({
    'model-usage:web-search-requests': '2',
    'model-usage:web-fetch-requests': '1',
  });
});

// sources.md 2: differing first-observation hints are reported, not reassigned.
it('counts differing attribution hints without reassigning', async () => {
  const a = fixture();
  const b = fixture();
  const target = costObjectId('project:one');
  for (const fixture of [a, b]) {
    await fixture.directory.create(target);
    await fixture.directory.mapHint(
      'claude-code:session',
      'session-1',
      target,
      instant('2023-01-01T00:00:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const withoutHint = line(1);
  const withHint = withoutHint.replace(
    '"type":"assistant"',
    '"type":"assistant","sessionId":"session-1"',
  );
  const first = await readLines([withoutHint, withHint], a.source);
  const second = await readLines([withHint, withoutHint], b.source);
  expect(first).toMatchObject({ conflictingHints: 1 });
  expect(second).toMatchObject({ conflictingHints: 1 });
});

// sources.md 2: identical copies resolve the same first-observation hints.
it('keeps attribution stable when identical copies are replayed in overlapping chunks', async () => {
  const a = fixture();
  const b = fixture();
  const target = costObjectId('project:one');
  for (const setup of [a, b]) {
    await setup.directory.create(target);
    await setup.directory.mapHint(
      'claude-code:session',
      'session-1',
      target,
      instant('2023-01-01T00:00:00Z'),
      instant('2025-01-01T00:00:00Z'),
    );
  }
  const observation = line(1).replace(
    '"type":"assistant"',
    '"type":"assistant","sessionId":"session-1"',
  );
  const one = await readLines([observation], a.source);
  const replay = await readLines([observation, observation], a.source);
  await readLines([observation, observation, observation], b.source);
  expect(one.conflictingHints).toBe(0);
  expect(replay).toMatchObject({ superseded: 2, conflictingHints: 0 });
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
});

// sources.md 1: replay and reversal leave effective reports unchanged.
it('is idempotent and order independent for repeated identical observations', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.array(fc.integer({ min: 0, max: 10 }), { maxLength: 15 }),
      async (ids) => {
        const a = fixture();
        const b = fixture();
        const rows = ids.map(line);
        await readLines(rows, a.source);
        await readLines([...rows].reverse(), b.source);
        await readLines(rows, b.source);
        const asOf = instant('2024-01-01T01:00:00Z');
        expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
          await b.books.report(await b.books.cut(), { asOf }),
        );
      },
    ),
  );
});

// sources.md 1: a native message can have more than one usage observation.
it('does not change totals when observations of one message arrive in reverse order', async () => {
  const first = line(1);
  const later = first.replace('"input_tokens":10', '"input_tokens":20');
  const a = fixture();
  const b = fixture();
  await readLines([first, later], a.source);
  await readLines([later, first], b.source);
  const asOf = instant('2024-01-01T01:00:00Z');
  expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
    await b.books.report(await b.books.cut(), { asOf }),
  );
});

// sources.md 2: the most complete observation wins in any permutation.
it('converges on the complete observation in either order', async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 100 }), async (output) => {
      const base = line(1);
      const partial = base.replace('"uuid":"record-1"', '"uuid":"record-a"');
      const complete = base
        .replace('"uuid":"record-1"', '"uuid":"record-b"')
        .replace(
          '"model":"model-a"',
          '"model":"model-a","stop_reason":"end_turn"',
        )
        .replace('"output_tokens":3', `"output_tokens":${String(output)}`);
      const a = fixture();
      const b = fixture();
      await readLines([partial, complete], a.source);
      await readLines([complete, partial], b.source);
      const asOf = instant('2024-01-01T01:00:00Z');
      expect(await a.books.report(await a.books.cut(), { asOf })).toEqual(
        await b.books.report(await b.books.cut(), { asOf }),
      );
    }),
  );
});

// sources.md 2: completion, output, total and UUID form a lexicographic order.
it('selects the highest observation across permutations', async () => {
  const make = (uuid: string, stop: boolean, input: number, output: number) =>
    JSON.stringify({
      type: 'assistant',
      uuid,
      timestamp: '2024-01-01T00:00:00Z',
      message: {
        id: 'message-1',
        model: 'model-a',
        stop_reason: stop ? 'end_turn' : null,
        usage: {
          input_tokens: input,
          output_tokens: output,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 0,
        },
      },
    });
  const observations = [
    make('record-a', false, 99, 99),
    make('record-b', true, 2, 3),
    make('record-c', true, 3, 3),
    make('record-d', true, 3, 3),
  ];
  await fc.assert(
    fc.asyncProperty(
      fc.shuffledSubarray(observations, { minLength: 4, maxLength: 4 }),
      async (order) => {
        const { books, source } = fixture();
        for (const observation of order) await readLines([observation], source);
        const report = await books.report(await books.cut(), {
          asOf: instant('2024-01-01T01:00:00Z'),
        });
        expect(
          report.suspense.quantities
            .find((quantity) => quantity.meter === 'model-usage:input-tokens')
            ?.value.toString(),
        ).toBe('3');
        const winner = await source.line(activityId('claude-code:message-1'));
        expect(winner?.facts.evidence[0]?.ref).toContain('record-d');
        expect(
          report.suspense.quantities
            .find((quantity) => quantity.meter === 'model-usage:output-tokens')
            ?.value.toString(),
        ).toBe('3');
        const concurrent = fixture();
        await Promise.all(
          order.map((observation) =>
            readLines([observation], concurrent.source),
          ),
        );
        const concurrentWinner = await concurrent.source.line(
          activityId('claude-code:message-1'),
        );
        expect(concurrentWinner?.facts.evidence[0]?.ref).toContain('record-d');
      },
    ),
  );
});
