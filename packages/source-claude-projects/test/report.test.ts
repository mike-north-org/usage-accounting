/** Synthetic reports exercise what is observed, what is skipped, and what stays unknown. */
import { meterId } from '@usage-accounting/core';
import { expect, it } from 'vitest';
import { readReport } from '../src/index.js';
import type { UsageReport } from '../src/index.js';

const usage = '100 in / 5K out / 180K cache read / 14.9K cache write';
const row = `- Coordinator [ModelA]: 200K tokens (17%) · cache hit 95% · ${usage}`;
const note =
  'Note: Totals don’t include auto mode permission checks or turns still in progress.';
const complete = `Project usage report (2030-01-01T00:00:00.000Z)
Project: example-project

Threads: 1
Tokens: 1.2M (1.0K in / 20.0K out / 1.1M cache read / 79.0K cache write)
Cache hit: 93%
Code changes: +12 −3 across 1 thread with a PR

By model:
- ModelA (2): 1.0K in / 20.0K out / 1.1M cache read / 79.0K cache write

Threads:
${row}
- Build the thing [ModelA]: 1.0M tokens (83%) · cache hit 92% · 900 in / 15.0K out / 920.0K cache read / 64.1K cache write

${note}
`;

const read = (text: string): UsageReport => {
  const result = readReport(text);
  if (result.kind !== 'report') throw new Error(result.reason);
  return result.report;
};

/** A report whose body is the given lines, with a recognized note. */
const report = (...body: string[]): UsageReport =>
  read(
    [
      'Project usage report (2030-01-01T00:00:00.000Z)',
      'Project: example-project',
      ...body,
      note,
    ].join('\n'),
  );

const subjects = ({ observations }: UsageReport) =>
  observations.map(({ subject }) => subject);

it('reads every line of a complete report', () => {
  const result = read(complete);
  expect(result.skipped).toEqual({});
  expect(result.project).toBe('example-project');
  expect(result.asOf).toBe('2030-01-01T00:00:00.000Z');
  expect(result.gaps).toEqual([
    'auto-mode-permission-checks',
    'turns-in-progress',
  ]);
  expect(subjects(result)).toEqual([
    { kind: 'thread', name: 'Coordinator', ambiguous: false },
    { kind: 'thread', name: 'Build the thing', ambiguous: false },
  ]);
  expect(result.totals?.total.stated).toBe('1.2M');
  expect(result.byModel.map(({ model }) => model)).toEqual(['ModelA']);
});

it('gives each meter the range its displayed precision allows', () => {
  const [observation] = read(complete).observations;
  expect(observation).toMatchObject({
    source: 'claude-projects:usage-report',
    project: 'example-project',
    asOf: '2030-01-01T00:00:00.000Z',
    models: ['ModelA'],
    total: { stated: '200K' },
  });
  expect(
    observation?.meters.map(({ meter, count }) => [
      meter,
      count.stated,
      count.min.toString(),
      count.max.toString(),
    ]),
  ).toEqual([
    [meterId('model-usage:input-tokens'), '100', '100', '100'],
    [meterId('model-usage:output-tokens'), '5K', '4001', '5999'],
    [
      meterId('model-usage:cache-read-input-tokens'),
      '180K',
      '179001',
      '180999',
    ],
    [
      meterId('model-usage:cache-creation-input-tokens'),
      '14.9K',
      '14801',
      '14999',
    ],
  ]);
});

it('reads the same report with Windows line endings, a byte order mark and a plain apostrophe', () => {
  const variant = `\uFEFF${complete.replaceAll('\n', '\r\n').replace('’', "'")}`;
  expect(read(variant)).toEqual(read(complete));
});

it('attributes recurring usage to the recurring task, not a thread', () => {
  const result = report(
    'Threads:',
    row,
    'Recurring:',
    `- Coordinator [ModelA]: 200K tokens (17%) · Every weekday · cache hit 95% · ${usage}`,
    `- Nightly check [ModelA]: 200K tokens (17%) · ${usage}`,
  );
  expect(result.skipped).toEqual({});
  expect(subjects(result)).toEqual([
    { kind: 'thread', name: 'Coordinator', ambiguous: false },
    {
      kind: 'recurring-task',
      name: 'Coordinator',
      ambiguous: false,
      cadence: 'Every weekday',
    },
    { kind: 'recurring-task', name: 'Nightly check', ambiguous: false },
  ]);
});

it.each(['Daily at 9am', 'Every 2 hours', 'Mon/Wed', '0 9 * * *'])(
  'returns the cadence %j as displayed',
  (cadence) => {
    const [subject] = subjects(report('Recurring:', `${row} · ${cadence}`));
    expect(subject?.cadence).toBe(cadence);
  },
);

it.each(['cache hit none', '1 in / 2 out'])(
  'does not read the unfamiliar figure %j as a cadence',
  (detail) => {
    const result = report('Recurring:', `${row} · ${detail}`);
    expect(result.observations).toEqual([]);
    expect(result.skipped).toEqual({ 'malformed-row': 1 });
  },
);

it('keeps counts when a derived figure is a dash, a fraction or singular', () => {
  const result = report(
    'Threads:',
    row.replace('95%', '—').replace('17%', '0.5%'),
    '- Tiny [ModelA]: 1 token (<1%) · 1 in / 0 out / 0 cache read / 0 cache write',
  );
  expect(result.skipped).toEqual({});
  expect(result.observations.map(({ total }) => total.stated)).toEqual([
    '200K',
    '1',
  ]);
});

it('keeps rows that share a title apart and marks each ambiguous', () => {
  const unreadable = '- Coordinator [ModelA]: lots';
  expect(subjects(report('Threads:', row, row))).toEqual([
    { kind: 'thread', name: 'Coordinator', ambiguous: true },
    { kind: 'thread', name: 'Coordinator', ambiguous: true },
  ]);
  // A skipped namesake still makes the title ambiguous.
  expect(subjects(report('Threads:', row, unreadable))).toEqual([
    { kind: 'thread', name: 'Coordinator', ambiguous: true },
  ]);
});

it('reads titles that contain the report’s own punctuation', () => {
  const name = 'Fix [parser]: 5 tokens (1%) · in / out';
  expect(
    subjects(report('Threads:', row.replace('Coordinator', name))),
  ).toEqual([{ kind: 'thread', name, ambiguous: false }]);
});

it('keeps every model of a row without dividing its counts', () => {
  const [observation] = report(
    'Threads:',
    row.replace('[ModelA]', '[ModelA, ModelB 2.0]'),
  ).observations;
  expect(observation?.models).toEqual(['ModelA', 'ModelB 2.0']);
  expect(observation?.total.stated).toBe('200K');
});

it('reads model names that contain parentheses', () => {
  const model = 'ModelA (large context)';
  const result = report(
    'By model:',
    `- ${model} (1): ${usage}`,
    'Threads:',
    row.replace('ModelA', model),
  );
  expect(result.skipped).toEqual({});
  expect(result.byModel.map((entry) => entry.model)).toEqual([model]);
  expect(result.observations[0]?.models).toEqual([model]);
});

it.each([
  ['a dash for tokens', '- Idle [ModelA]: — tokens (—)', 'no-stated-usage'],
  [
    'a dash for tokens beside stated meters',
    `- A [ModelA]: — tokens (—) · ${usage}`,
    'malformed-row',
  ],
  ['no model', `- Untitled: 200K tokens (17%) · ${usage}`, 'malformed-row'],
  ['an empty model', row.replace('ModelA', 'ModelA, '), 'malformed-row'],
  ['no breakdown', '- A [ModelA]: 200K tokens (17%)', 'malformed-row'],
  ['a missing meter', row.replace('100 in / ', ''), 'malformed-row'],
  ['a repeated meter', row.replace('5K out', '100 in'), 'malformed-row'],
  ['an unknown detail', `${row} · Hourly`, 'malformed-row'],
  ['an unreadable count', row.replace('5K', '5,000'), 'malformed-row'],
  [
    'a total far from its meters',
    row.replace('200K', '9M'),
    'inconsistent-total',
  ],
])('accounts for a row with %s', (_case, line, reason) => {
  const result = report('Threads:', line);
  expect(result.skipped).toEqual({ [reason]: 1 });
  expect(result.observations).toEqual([]);
});

it('never reads rows outside a known section as threads', () => {
  const result = report(row, 'By tool:', row, row);
  expect(result.observations).toEqual([]);
  expect(result.skipped).toEqual({
    'unrecognized-line': 1,
    'unknown-section': 3,
  });
});

it('drops report totals that their own meters rule out', () => {
  const result = report(`Tokens: 9M (${usage})`);
  expect(result.totals).toBeUndefined();
  expect(result.skipped).toEqual({ 'inconsistent-total': 1 });
});

it('counts lines it cannot interpret', () => {
  const result = report(
    'Tokens: many',
    'Cache hit: 1%',
    'Cache hit: 2%',
    'Something new',
    'By model:',
    '- ModelA: 5',
  );
  expect(result.totals).toBeUndefined();
  expect(result.byModel).toEqual([]);
  expect(result.skipped).toEqual({
    'malformed-line': 1,
    'duplicate-line': 1,
    'unrecognized-line': 1,
    'malformed-row': 1,
  });
});

it('reports a missing or unfamiliar note instead of assuming nothing is left out', () => {
  const cut = read(complete.replace(note, ''));
  expect(cut.gaps).toEqual([]);
  expect(cut.skipped).toEqual({ 'missing-note': 1 });

  const partly = read(
    complete.replace(
      note,
      'Note: Totals don’t include archived threads, or turns still in progress.',
    ),
  );
  expect(partly.gaps).toEqual(['turns-in-progress']);
  expect(partly.skipped).toEqual({ 'unrecognized-note': 1 });
});

it.each([
  ['', 'not-a-report'],
  ['Some other text', 'not-a-report'],
  [complete.replace('2030-01-01', '2030-02-30'), 'invalid-as-of'],
  [complete.replace('Project: example-project\n', ''), 'missing-project'],
  [complete + complete, 'multiple-reports'],
  [
    complete + complete.replace('Project usage', '> Project usage'),
    'multiple-reports',
  ],
  [`${complete}Project: another-project`, 'multiple-reports'],
  [`${complete}Threads:\n${row}`, 'multiple-reports'],
])('skips text that is not one dated report (%#)', (text, reason) => {
  expect(readReport(text)).toEqual({ kind: 'skip', reason });
});
