/** Row interpretation against docs/spec/sources.md section 3. */
import { expect, it } from 'vitest';
import { createRolloutParser } from '../src/index.js';
import { commit, counter, header, usage } from './rollout.js';

/** Parse a rollout and return the result for its last row. */
function last(...lines: string[]) {
  const results = lines.map(createRolloutParser());
  const result = results.at(-1);
  if (!result) throw new Error('expected a row');
  return result;
}

function recorded(...lines: string[]) {
  const result = last(...lines);
  if (result.kind !== 'record') throw new Error(result.reason);
  return result;
}

const quantities = (result: ReturnType<typeof recorded>) =>
  Object.fromEntries(
    result.input.facts.measurements.map((m) => [m.meter, m.value.toString()]),
  );

it('maps one response to one activity with disjoint input classes', () => {
  const result = recorded(header(), usage('resp_1'));
  expect(result.input.id).toBe('codex:thread-a/resp_1');
  expect(quantities(result)).toEqual({
    'model-usage:input-tokens': '40',
    'model-usage:cache-read-input-tokens': '50',
    'model-usage:cache-creation-input-tokens': '10',
    'model-usage:output-tokens': '30',
    'model-usage:reasoning-output-tokens': '5',
  });
  expect(result.input.facts).toMatchObject({
    occurredAt: '2024-01-01T00:00:05.000Z',
    dimensions: { vendor: 'vendor-a', model: 'model-a' },
    cost: { kind: 'unknown', reason: 'not priced by source' },
    funding: { kind: 'unknown' },
    evidence: [{ source: 'codex:session-log', ref: 'thread-a/resp_1' }],
  });
  const at = '2024-01-01T00:00:05.000Z';
  expect(result.input.hints).toEqual([
    { kind: 'codex:session', value: 'session-a', at },
    { kind: 'codex:project', value: '/work/example', at },
    { kind: 'codex:branch', value: 'feature/a', at },
    { kind: 'codex:commit', value: commit, at },
  ]);
});

it.each([0, undefined])(
  'omits cache writes when the rollout reports %s',
  (written) => {
    const result = recorded(
      header(),
      usage('resp_1', {}, { cache_write_input_tokens: written }),
    );
    expect(quantities(result)).toEqual({
      'model-usage:input-tokens': '50',
      'model-usage:cache-read-input-tokens': '50',
      'model-usage:output-tokens': '30',
      'model-usage:reasoning-output-tokens': '5',
    });
  },
);

it('encodes identifiers so that colons and separators cannot collide', () => {
  const result = recorded(
    header({ id: 'thread:a' }),
    usage('resp:1', { thread_id: 'thread:a' }),
  );
  expect(result.input.id).toBe('codex:thread%3Aa/resp%3A1');
});

it('keeps usage whose model or vendor is not recorded, without guessing', () => {
  const result = recorded(
    header({ model_provider: null }),
    usage('resp_1', { model: undefined }),
  );
  expect(result.input.facts.dimensions).toEqual({});
});

it('keeps usage and names the attribution fields it cannot represent', () => {
  const result = recorded(
    header({
      cwd: 'relative/path',
      git: { branch: 'two words', commit_hash: 'not-a-hash' },
    }),
    usage('resp_1'),
  );
  expect(result.omittedHints).toEqual(['project', 'branch', 'commit']);
  expect(result.input.hints.map((hint) => hint.kind)).toEqual([
    'codex:session',
  ]);
});

it.each(['/work/My Project (2)', 'C:\\work\\example', '/work/é+@'])(
  'accepts the ordinary path %s',
  (cwd) => {
    expect(
      recorded(header({ cwd }), usage('resp_1')).input.hints[1],
    ).toMatchObject({ kind: 'codex:project', value: cwd });
  },
);

it('takes attribution from the first header only', () => {
  const result = recorded(
    header(),
    header({ id: 'thread-parent', cwd: '/work/parent' }),
    usage('resp_1'),
  );
  expect(result.input.hints[1]?.value).toBe('/work/example');
});

it.each([
  ['malformed-json', [header(), '{']],
  ['malformed-record', [header(), '[]']],
  ['malformed-record', [header(), '{"payload":{}}']],
  ['malformed-context', [header({ id: 'two words' })]],
  ['missing-session', [usage('resp_1')]],
  // A later header must not lend its session to rows of an unreadable one.
  [
    'missing-session',
    [header({ id: undefined }), header({ id: 'thread-a' }), usage('resp_1')],
  ],
  [
    'inherited-record',
    [header(), usage('resp_1', { thread_id: 'thread-parent' })],
  ],
  [
    'missing-native-id',
    [header(), usage('resp_1', { response_id: undefined })],
  ],
  ['unsafe-identifier', [header(), usage('two words')]],
  ['unsafe-identifier', [header(), usage('resp_1', { model: 'two words' })]],
  ['malformed-record', [header(), usage('resp_1', {}, {}, 'yesterday')]],
  ['cumulative-usage', [header(), counter(100)]],
  ['unsupported-type', [header(), usage('resp_1'), counter(100)]],
  [
    'guardian-usage',
    [
      header(),
      '{"type":"event_msg","payload":{"type":"raw_response_completed","guardian":{}}}',
    ],
  ],
  ['unsupported-type', [header(), '{"type":"future_row","payload":{}}']],
])('skips as %s', (reason, lines) => {
  expect(last(...lines)).toEqual({ kind: 'skip', reason });
});

it.each([
  { input_tokens: -1 },
  { input_tokens: 0.5 },
  { input_tokens: '100' },
  { input_tokens: undefined },
  { output_tokens: null },
  // Cached and written input together exceed the input they are part of.
  { cached_input_tokens: 95 },
  { reasoning_output_tokens: 31 },
])('skips the inconsistent counts %o', (counts) => {
  expect(last(header(), usage('resp_1', {}, counts))).toEqual({
    kind: 'skip',
    reason: 'invalid-usage',
  });
});

it.each(['1e2', '100.0', '100.00000000000000000001', '9007199254740993'])(
  'does not round the literal %s',
  (literal) => {
    const line = usage('resp_1').replace(
      '"input_tokens":100',
      `"input_tokens":${literal}`,
    );
    expect(last(header(), line)).toEqual({
      kind: 'skip',
      reason: 'invalid-usage',
    });
  },
);

it('never copies message text into facts or hints', () => {
  const result = recorded(
    header({ base_instructions: { text: 'private words' } }),
    usage('resp_1', { note: 'private words' }),
  );
  // Decimals hold bigints, which JSON cannot represent.
  const text = JSON.stringify(result, (_key, value: unknown) =>
    typeof value === 'bigint' ? value.toString() : value,
  );
  expect(text).toContain('resp_1');
  expect(text).not.toContain('private words');
});
