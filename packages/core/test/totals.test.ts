/** Distinct accounting totals. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import fc from 'fast-check';
import { createBooks } from '../src/books.js';
import { Decimal } from '../src/decimal.js';
import {
  activityId,
  costObjectId,
  ledgerId,
  meterId,
  poolId,
  sourceId,
} from '../src/ids.js';
import { instant } from '../src/instant.js';
import { MeterRegistry } from '../src/meters.js';
import { FixtureDirectory } from './fixture-directory.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import { MemoryLedger } from '../src/testing/ledger.js';
import { aggregate } from '../src/reporting.js';

// core.md 13.3: meter, currency, basis, and pool-unit dimensions remain distinct; unknown is counted.
it('keeps all dimensions separate and counts unknowns', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
  const target = costObjectId('project:one');
  await directory.create(target);
  const meters = new MeterRegistry();
  const first = meterId('source-a:first');
  const second = meterId('source-a:second');
  meters.register({ id: first, unit: 'units', maxScale: 0 });
  meters.register({ id: second, unit: 'units', maxScale: 0 });
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters,
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [
      { meter: first, value: Decimal.parse('2') },
      { meter: second, value: Decimal.parse('3') },
    ],
    dimensions: {},
    evidenceRank: 0,
  };
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id: activityId('source-a:one'),
      hints: [
        {
          kind: 'source-a:cost-object',
          value: target,
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
      facts: {
        ...facts,
        cost: {
          kind: 'priced',
          amounts: [
            { amount: Decimal.parse('4'), currency: 'ABC', basis: 'reported' },
            { amount: Decimal.parse('5'), currency: 'ABC', basis: 'estimate' },
            { amount: Decimal.parse('6'), currency: 'DEF', basis: 'reported' },
          ],
        },
        funding: {
          kind: 'drawn',
          draws: [
            {
              pool: poolId('project:pool'),
              unit: 'a',
              amount: Decimal.parse('7'),
            },
            {
              pool: poolId('project:pool'),
              unit: 'b',
              amount: Decimal.parse('8'),
            },
          ],
        },
      },
    });
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id: activityId('source-a:two'),
      hints: [
        {
          kind: 'source-a:cost-object',
          value: target,
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
      facts: {
        ...facts,
        cost: { kind: 'unknown', reason: 'unknown' },
        funding: { kind: 'unknown', reason: 'unknown' },
      },
    });
  const report = await books.report(await books.cut(), {
    asOf: instant('2024-01-01T00:00:00Z'),
  });
  const totals = report.objects[0]?.direct;
  expect(totals?.quantities.map((q) => [q.meter, q.value.toString()])).toEqual([
    [first, '4'],
    [second, '6'],
  ]);
  expect(
    totals?.money.map((m) => [m.currency, m.basis, m.amount.toString()]),
  ).toEqual([
    ['ABC', 'estimate', '5'],
    ['ABC', 'reported', '4'],
    ['DEF', 'reported', '6'],
  ]);
  expect(
    totals?.draws.map((d) => [d.pool, d.unit, d.amount.toString()]),
  ).toEqual(
    expect.arrayContaining([
      [poolId('project:pool'), 'a', '7'],
      [poolId('project:pool'), 'b', '8'],
    ]),
  );
  expect(totals?.draws).toHaveLength(2);
  expect(totals?.unknownCost).toBe(1);
  expect(totals?.unknownFunding).toBe(1);
});

// core.md 13.3: totals contain only the defined meter and draw fields.
it('does not propagate extra measurement or draw fields into reports', async () => {
  const directory = new FixtureDirectory();
  const target = costObjectId('project:one');
  await directory.create(target);
  const meter = meterId('source-a:units');
  const pool = poolId('project:pool');
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [{ meter, value: Decimal.parse('1'), label: 'extra' }],
    dimensions: {},
    cost: { kind: 'unknown' as const, reason: 'unknown' },
    funding: {
      kind: 'drawn' as const,
      draws: [
        { pool, unit: 'unit', amount: Decimal.parse('2'), label: 'extra' },
      ],
    },
    evidenceRank: 0,
  };
  const report = await aggregate(
    [
      {
        id: activityId('source-a:one'),
        aliases: [],
        hints: [],
        facts,
        revision: 0,
        posting: { kind: 'cost-object', id: target },
        destination: { kind: 'cost-object', id: target },
      },
    ],
    directory,
    await directory.version(),
    instant('2024-01-01T00:00:00Z'),
  );
  expect(report.objects[0]?.direct.quantities).toEqual([
    { meter, value: Decimal.parse('1') },
  ]);
  expect(report.objects[0]?.direct.draws).toEqual([
    { pool, unit: 'unit', amount: Decimal.parse('2') },
  ]);
});

// core.md 5.1 and 13.3: an empty draw list is known zero funding, not unknown funding.
it('distinguishes no draws from unknown funding', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
  const target = costObjectId('project:one');
  await directory.create(target);
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  const facts = {
    occurredAt: instant('2024-01-01T00:00:00Z'),
    evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
    measurements: [],
    dimensions: {},
    cost: {
      kind: 'priced' as const,
      amounts: [
        {
          amount: Decimal.parse('0'),
          currency: 'ABC',
          basis: 'included' as const,
        },
      ],
    },
    funding: { kind: 'drawn' as const, draws: [] },
    evidenceRank: 0,
  };
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id: activityId('source-a:one'),
      hints: [
        {
          kind: 'source-a:cost-object',
          value: target,
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
      facts,
    });
  const report = await books.report(await books.cut(), {
    asOf: instant('2024-01-01T00:00:00Z'),
  });
  expect(report.objects[0]?.direct.unknownFunding).toBe(0);
  expect(report.objects[0]?.direct.draws).toEqual([]);
});

// core.md 13.3: suspense age buckets use occurredAt and have exclusive upper bounds.
it('places suspense at age boundaries and reports the oldest occurrence', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory: new FixtureDirectory(),
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-08T00:00:00Z') },
  });
  const dates = [
    '2024-01-07T23:00:01Z',
    '2024-01-07T23:00:00Z',
    '2024-01-07T00:00:00Z',
    '2024-01-01T00:00:00Z',
  ];
  for (const [i, occurredAt] of dates.entries()) {
    await books
      .source({
        sources: [
          sourceId('source-a:log'),
          sourceId('source-b:log'),
          sourceId('source-c:log'),
        ],
        namespaces: ['source-a', 'source-b', 'source-c'],
      })
      .record({
        id: activityId(`source-a:item-${String(i)}`),
        hints: [],
        facts: {
          occurredAt: instant(occurredAt),
          evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
          measurements: [],
          dimensions: {},
          cost: {
            kind: 'priced',
            amounts: [
              {
                amount: Decimal.parse('1'),
                currency: 'ABC',
                basis: 'reported',
              },
            ],
          },
          funding: { kind: 'unknown', reason: 'unknown' },
          evidenceRank: 0,
        },
      });
  }
  const report = await books.report(await books.cut(), {
    asOf: instant('2024-01-08T00:00:00Z'),
  });
  expect(report.suspense.ages).toEqual({
    underHour: 1,
    underDay: 1,
    underWeek: 1,
    older: 1,
  });
  expect(report.suspense.oldestOccurredAt).toBe(
    instant('2024-01-01T00:00:00Z'),
  );
});

// core.md 13.3: meter identities and pool units are independent keys for arbitrary quantities.
it('keeps meter and pool-unit amounts separate', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 1, max: 10000 }),
      fc.integer({ min: 1, max: 10000 }),
      async (a, b) => {
        const ledger = new MemoryLedger(ledgerId('ledger-a'));
        const directory = new FixtureDirectory();
        const target = costObjectId('project:one');
        await directory.create(target);
        const meters = new MeterRegistry();
        const first = meterId('source-a:first');
        const second = meterId('source-a:second');
        meters.register({ id: first, unit: 'units', maxScale: 0 });
        meters.register({ id: second, unit: 'units', maxScale: 0 });
        const books = createBooks({
          ledgers: [ledger],
          index: new MemoryIdentityIndex(),
          directory,
          routes: { entries: [], default: ledger.id },
          meters,
          clock: { now: () => instant('2024-01-01T00:00:00Z') },
        });
        await books
          .source({
            sources: [
              sourceId('source-a:log'),
              sourceId('source-b:log'),
              sourceId('source-c:log'),
            ],
            namespaces: ['source-a', 'source-b', 'source-c'],
          })
          .record({
            id: activityId('source-a:one'),
            hints: [
              {
                kind: 'source-a:cost-object',
                value: target,
                at: instant('2024-01-01T00:00:00Z'),
              },
            ],
            facts: {
              occurredAt: instant('2024-01-01T00:00:00Z'),
              evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
              measurements: [
                { meter: first, value: Decimal.parse(String(a)) },
                { meter: second, value: Decimal.parse(String(b)) },
              ],
              dimensions: {},
              cost: { kind: 'unknown', reason: 'unknown' },
              funding: {
                kind: 'drawn',
                draws: [
                  {
                    pool: poolId('project:pool'),
                    unit: 'a',
                    amount: Decimal.parse(String(a)),
                  },
                  {
                    pool: poolId('project:pool'),
                    unit: 'b',
                    amount: Decimal.parse(String(b)),
                  },
                  {
                    pool: poolId('project:other'),
                    unit: 'a',
                    amount: Decimal.parse(String(b)),
                  },
                ],
              },
              evidenceRank: 0,
            },
          });
        await books
          .source({
            sources: [sourceId('source-a:log')],
            namespaces: ['source-a'],
          })
          .record({
            id: activityId('source-a:two'),
            hints: [
              {
                kind: 'source-a:cost-object',
                value: target,
                at: instant('2024-01-01T00:00:00Z'),
              },
            ],
            facts: {
              occurredAt: instant('2024-01-01T00:00:00Z'),
              evidence: [{ source: sourceId('source-a:log'), ref: 'two' }],
              measurements: [],
              dimensions: {},
              cost: {
                kind: 'priced',
                amounts: [
                  {
                    amount: Decimal.parse('0'),
                    currency: 'ABC',
                    basis: 'reported',
                  },
                ],
              },
              funding: {
                kind: 'drawn',
                draws: [
                  {
                    pool: poolId('project:pool'),
                    unit: 'a',
                    amount: Decimal.parse(String(a)),
                  },
                  {
                    pool: poolId('project:other'),
                    unit: 'a',
                    amount: Decimal.parse(String(b)),
                  },
                ],
              },
              evidenceRank: 0,
            },
          });
        const totals = (
          await books.report(await books.cut(), {
            asOf: instant('2024-01-01T00:00:00Z'),
          })
        ).objects[0]?.direct;
        expect(
          totals?.quantities.map((q) => [q.meter, q.value.toString()]),
        ).toEqual([
          [first, String(a)],
          [second, String(b)],
        ]);
        expect(
          totals?.draws.map((d) => [d.pool, d.unit, d.amount.toString()]),
        ).toEqual(
          expect.arrayContaining([
            [poolId('project:pool'), 'a', String(a * 2)],
            [poolId('project:pool'), 'b', String(b)],
            [poolId('project:other'), 'a', String(b * 2)],
          ]),
        );
        expect(totals?.draws).toHaveLength(3);
      },
    ),
    { seed: 98, numRuns: 30 },
  );
});

// core.md 13.3: currency and basis are independent summation keys for any exact amounts.
it('never mixes money across currency and basis', async () => {
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 0, max: 10000 }),
      fc.integer({ min: 0, max: 10000 }),
      async (a, b) => {
        const ledger = new MemoryLedger(ledgerId('ledger-a'));
        const directory = new FixtureDirectory();
        const target = costObjectId('project:one');
        await directory.create(target);
        const books = createBooks({
          ledgers: [ledger],
          index: new MemoryIdentityIndex(),
          directory,
          routes: { entries: [], default: ledger.id },
          meters: new MeterRegistry(),
          clock: { now: () => instant('2024-01-01T00:00:00Z') },
        });
        await books
          .source({
            sources: [
              sourceId('source-a:log'),
              sourceId('source-b:log'),
              sourceId('source-c:log'),
            ],
            namespaces: ['source-a', 'source-b', 'source-c'],
          })
          .record({
            id: activityId('source-a:one'),
            hints: [
              {
                kind: 'source-a:cost-object',
                value: target,
                at: instant('2024-01-01T00:00:00Z'),
              },
            ],
            facts: {
              occurredAt: instant('2024-01-01T00:00:00Z'),
              evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
              measurements: [],
              dimensions: {},
              cost: {
                kind: 'priced',
                amounts: [
                  {
                    amount: Decimal.parse(String(a)),
                    currency: 'ABC',
                    basis: 'reported',
                  },
                  {
                    amount: Decimal.parse(String(b)),
                    currency: 'ABC',
                    basis: 'estimate',
                  },
                  {
                    amount: Decimal.parse(String(b)),
                    currency: 'DEF',
                    basis: 'reported',
                  },
                ],
              },
              funding: { kind: 'drawn', draws: [] },
              evidenceRank: 0,
            },
          });
        const totals = (
          await books.report(await books.cut(), {
            asOf: instant('2024-01-01T00:00:00Z'),
          })
        ).objects[0]?.direct.money;
        expect(
          totals?.map((item) => [
            item.currency,
            item.basis,
            item.amount.toString(),
          ]),
        ).toEqual([
          ['ABC', 'estimate', String(b)],
          ['ABC', 'reported', String(a)],
          ['DEF', 'reported', String(b)],
        ]);
      },
    ),
    { seed: 96, numRuns: 30 },
  );
});

// core.md 13.2 and 13.3: directory-only cut changes restate the ancestor tree.
it('restates historical lines when a directory parent changes', async () => {
  const ledger = new MemoryLedger(ledgerId('ledger-a'));
  const directory = new FixtureDirectory();
  const a = costObjectId('project:a');
  const b = costObjectId('project:b');
  const child = costObjectId('project:child');
  await directory.create(a);
  await directory.create(b);
  await directory.create(child);
  await directory.setParent(child, a);
  const books = createBooks({
    ledgers: [ledger],
    index: new MemoryIdentityIndex(),
    directory,
    routes: { entries: [], default: ledger.id },
    meters: new MeterRegistry(),
    clock: { now: () => instant('2024-01-01T00:00:00Z') },
  });
  await books
    .source({
      sources: [
        sourceId('source-a:log'),
        sourceId('source-b:log'),
        sourceId('source-c:log'),
      ],
      namespaces: ['source-a', 'source-b', 'source-c'],
    })
    .record({
      id: activityId('source-a:one'),
      hints: [
        {
          kind: 'source-a:cost-object',
          value: child,
          at: instant('2024-01-01T00:00:00Z'),
        },
      ],
      facts: {
        occurredAt: instant('2024-01-01T00:00:00Z'),
        evidence: [{ source: sourceId('source-a:log'), ref: 'one' }],
        measurements: [],
        dimensions: {},
        cost: {
          kind: 'priced',
          amounts: [
            { amount: Decimal.parse('1'), currency: 'ABC', basis: 'reported' },
          ],
        },
        funding: { kind: 'unknown', reason: 'unknown' },
        evidenceRank: 0,
      },
    });
  const before = await books.cut();
  await directory.setParent(child, b);
  const after = await books.cut();
  const options = { asOf: instant('2024-01-01T00:00:00Z') };
  expect(after.positions).toEqual(before.positions);
  expect(
    (await books.report(before, options)).objects.map((object) => object.id),
  ).toEqual([a, child]);
  expect(
    (await books.report(after, options)).objects.map((object) => object.id),
  ).toEqual([b, child]);
  expect(await books.report(before, options)).toEqual(
    await books.report(before, options),
  );
});
