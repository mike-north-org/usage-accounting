/** Identity claim behavior. @see ../../../docs/spec/core.md */
import { expect, it } from 'vitest';
import { activityId, ledgerId } from '../src/ids.js';
import { MemoryIdentityIndex } from '../src/testing/identity-index.js';
import type { InitialRevision } from '../src/identity-index.js';
import { instant } from '../src/instant.js';
import { sourceId } from '../src/ids.js';
import { Decimal } from '../src/decimal.js';

function intentFor(lineId: ReturnType<typeof activityId>): InitialRevision {
  return {
    kind: 'revision',
    lineId,
    revision: 0,
    directoryVersion: 0,
    aliases: [],
    posting: { kind: 'suspense' },
    hints: [],
    homeLedger: ledgerId('ledger-a'),
    recordedAt: instant('2024-01-01T00:00:00Z'),
    source: sourceId('source-a:log'),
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
  };
}

// core.md 10.2: scope check and alias attachment are atomic for a stored intent.
it('captures claim keys once before checking and publishing mappings', async () => {
  const index = new MemoryIdentityIndex();
  const own = activityId('source-a:one');
  const foreign = activityId('source-b:one');
  const home = ledgerId('ledger-a');
  await index.claim(
    [foreign],
    {
      lineId: foreign,
      home,
      intent: { ...intentFor(foreign), source: sourceId('source-a:log') },
    },
    ['source-b'],
  );
  let reads = 0;
  const keys = [own];
  Object.defineProperty(keys, '0', {
    enumerable: true,
    get: () => (++reads <= 2 ? own : foreign),
  });
  const result = await index.claim(
    keys,
    { lineId: own, home, intent: intentFor(own) },
    ['source-a'],
  );
  expect(result.kind).toBe('claimed');
  expect(reads).toBe(1);
  expect((await index.lookup(foreign))?.lineId).toBe(foreign);
  expect((await index.lookup(own))?.lineId).toBe(own);
});

// core.md 10.2: a getter-backed initial intent has the same stored meaning as plain data.
it('rejects a malformed proposal before attaching an alias to an existing line', async () => {
  const index = new MemoryIdentityIndex();
  const id = activityId('source-a:one');
  const alias = activityId('source-a:alias');
  const home = ledgerId('ledger-a');
  const intent = intentFor(id);
  await index.claim([id], { lineId: id, home, intent }, ['source-a']);
  const malformed = {
    ...intent,
    facts: {
      ...intent.facts,
      cost: {
        kind: 'priced',
        amounts: [{ amount: 42, currency: 'ABC', basis: 'reported' }],
      },
    },
  } as unknown as InitialRevision;
  await expect(
    index.claim([id, alias], { lineId: id, home, intent: malformed }, [
      'source-a',
    ]),
  ).rejects.toMatchObject({ code: 'InvalidRecord' });
  expect(await index.lookup(alias)).toBeUndefined();
});

it('captures a getter-backed initial claim intent', async () => {
  const index = new MemoryIdentityIndex();
  const id = activityId('source-a:one');
  const home = ledgerId('ledger-a');
  const original = intentFor(id);
  const intent = Object.create(original) as InitialRevision;
  const result = await index.claim([id], { lineId: id, home, intent }, [
    'source-a',
  ]);
  expect(result).toMatchObject({ kind: 'claimed', line: { intent: original } });
  expect((await index.lookup(id))?.intent).toEqual(original);
});

it('does not attach aliases to a line outside the claim scope', async () => {
  const index = new MemoryIdentityIndex();
  const id = activityId('source-a:one');
  const alias = activityId('source-b:alias');
  const home = ledgerId('ledger-a');
  const intent: InitialRevision = {
    kind: 'revision',
    lineId: id,
    revision: 0,
    directoryVersion: 0,
    aliases: [],
    posting: { kind: 'suspense' },
    hints: [],
    homeLedger: ledgerId('ledger-a'),
    recordedAt: instant('2024-01-01T00:00:00Z'),
    source: sourceId('source-a:log'),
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
  };
  await index.claim([id], { lineId: id, home, intent }, ['source-a']);
  expect(
    await index.claim([id, alias], { lineId: id, home, intent }, ['source-b']),
  ).toEqual({ kind: 'outside', lineId: id });
  expect(await index.lookup(alias)).toBeUndefined();
});

// core.md 10.2: a new claim must carry its own revision-zero intent and canonical key.
it('rejects inconsistent initial intents without publishing keys', async () => {
  const index = new MemoryIdentityIndex();
  const id = activityId('source-a:one');
  const other = activityId('source-a:other');
  const home = ledgerId('ledger-a');
  const intent = intentFor(id);
  await expect(
    index.claim([other], { lineId: id, home, intent }, ['source-a']),
  ).rejects.toMatchObject({ code: 'InvalidRecord' });
  await expect(
    index.claim([id], { lineId: id, home: ledgerId('ledger-b'), intent }, [
      'source-a',
    ]),
  ).rejects.toMatchObject({ code: 'InvalidRecord' });
  await expect(
    index.claim([id], { lineId: other, home, intent }, ['source-a']),
  ).rejects.toMatchObject({ code: 'InvalidRecord' });
  await expect(
    index.claim(
      [id],
      {
        lineId: id,
        home,
        intent: { ...intent, facts: undefined } as unknown as InitialRevision,
      },
      ['source-a'],
    ),
  ).rejects.toMatchObject({ code: 'InvalidRecord' });
  const malformed = {
    ...intent,
    facts: { ...intent.facts, cost: { ...intent.facts.cost, extra: true } },
  };
  await expect(
    index.claim([id], { lineId: id, home, intent: malformed }, ['source-a']),
  ).rejects.toMatchObject({ code: 'InvalidRecord' });
  expect(await index.lookup(id)).toBeUndefined();
  expect(await index.lookup(other)).toBeUndefined();
});

// core.md 10.2: concurrent claims over the same key set select one mapping atomically.
// core.md 5.3 and 10.2: initial aliases and claimed keys describe the same set.
it('rejects initial alias and key set mismatches without publishing', async () => {
  const a = activityId('source-a:one');
  const b = activityId('source-a:alias');
  const home = ledgerId('ledger-a');
  for (const [keys, aliases] of [
    [[a], [b]],
    [[a, b], []],
  ] as const) {
    const index = new MemoryIdentityIndex();
    const intent = { ...intentFor(a), aliases };
    await expect(
      index.claim(keys, { lineId: a, home, intent }, ['source-a']),
    ).rejects.toMatchObject({ code: 'InvalidRecord' });
    expect(await index.lookup(a)).toBeUndefined();
    expect(await index.lookup(b)).toBeUndefined();
  }
});

it('serializes concurrent claims and adds aliases to the winning line', async () => {
  const index = new MemoryIdentityIndex();
  const a = activityId('source-a:one');
  const b = activityId('source-a:alias');
  const home = ledgerId('ledger-a');
  const intent = { ...intentFor(a), aliases: [b] };
  const results = await Promise.all(
    Array.from({ length: 20 }, () =>
      index.claim([a, b], { lineId: a, home, intent }, ['source-a']),
    ),
  );
  expect(results.filter((result) => result.kind === 'claimed')).toHaveLength(1);
  expect(await index.lookup(b)).toEqual({
    lineId: a,
    home,
    intent,
  });
});

// core.md 10.2: a key set referring to two lines is ambiguous and adds no keys.
it('does not mutate an ambiguous claim', async () => {
  const index = new MemoryIdentityIndex();
  const a = activityId('source-a:one');
  const b = activityId('source-a:two');
  const c = activityId('source-a:three');
  const home = ledgerId('ledger-a');
  await index.claim([a], { lineId: a, home, intent: intentFor(a) }, [
    'source-a',
  ]);
  await index.claim([b], { lineId: b, home, intent: intentFor(b) }, [
    'source-a',
  ]);
  expect(
    await index.claim([a, b, c], { lineId: a, home, intent: intentFor(a) }, [
      'source-a',
    ]),
  ).toEqual({
    kind: 'ambiguous',
    lineIds: [a, b],
  });
  expect(await index.lookup(c)).toBeUndefined();
});

// core.md 10.2: existing claims retain their original home.
it('retains the stored home', async () => {
  const index = new MemoryIdentityIndex();
  const a = ledgerId('ledger-a');
  const b = ledgerId('ledger-b');
  const id = activityId('source-a:one');
  await index.claim([id], { lineId: id, home: a, intent: intentFor(id) }, [
    'source-a',
  ]);
  expect(
    await index.claim(
      [id],
      { lineId: id, home: b, intent: { ...intentFor(id), homeLedger: b } },
      ['source-a'],
    ),
  ).toEqual({
    kind: 'existing',
    line: { lineId: id, home: a, intent: intentFor(id) },
  });
});
