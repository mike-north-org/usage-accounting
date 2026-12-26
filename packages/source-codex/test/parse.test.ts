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

/** A turn's declared model, independent of any usage row. */
const context = (turn: unknown, model: unknown) =>
  JSON.stringify({ type: 'turn_context', payload: { turn_id: turn, model } });

it.each([
  ['fallback', [context('turn-a', 'model-b')], {}, 'model-b', []],
  [
    'null fallback',
    [context('turn-a', 'model-b')],
    { model: null },
    'model-b',
    [],
  ],
  [
    'own model',
    [context('turn-a', 'model-b')],
    { model: 'model-c' },
    'model-c',
    [],
  ],
  [
    'unusable own model',
    [context('turn-a', 'model-b')],
    { model: 'bad model' },
    undefined,
    ['model'],
  ],
  ['different turn', [context('turn-b', 'model-b')], {}, undefined, []],
  [
    'missing turn',
    [context('turn-a', 'model-b')],
    { turn_id: undefined },
    undefined,
    [],
  ],
  [
    'model change',
    [context('turn-a', 'model-b'), context('turn-b', 'model-c')],
    {},
    'model-b',
    [],
  ],
  [
    'later context',
    [context('turn-a', 'model-b'), context('turn-a', 'model-c')],
    {},
    'model-c',
    [],
  ],
  [
    'unusable context',
    [context('turn-a', 'bad model')],
    {},
    undefined,
    ['model'],
  ],
  [
    'cleared context',
    [context('turn-a', 'model-b'), context('turn-a', null)],
    {},
    undefined,
    [],
  ],
])('selects the model for %s', (_name, contexts, extra, model, omitted) => {
  const result = recorded(
    header(),
    ...contexts,
    usage('resp_1', { model: undefined, ...extra }),
  );
  expect(result.input.facts.dimensions.model).toBe(model);
  expect(result.omitted).toEqual(omitted);
  expect(last(header(), ...contexts)).toEqual({
    kind: 'skip',
    reason: 'context-record',
  });
});

it('uses matching turn context in a fork holding parent rows', () => {
  const result = recorded(
    header({ forked_from_id: 'thread-parent' }),
    header({ id: 'thread-parent' }),
    context('parent-turn', 'model-parent'),
    usage('resp_parent', {
      thread_id: 'thread-parent',
      turn_id: 'parent-turn',
      model: undefined,
    }),
    context('turn-a', 'model-child'),
    usage('resp_1', { model: undefined }),
  );
  expect(result.input.facts.dimensions.model).toBe('model-child');
});

it('uses the new turn model after earlier usage', () => {
  const result = recorded(
    header(),
    context('turn-a', 'model-a'),
    usage('resp_1', { model: undefined }),
    context('turn-b', 'model-b'),
    usage('resp_2', { turn_id: 'turn-b', model: undefined }),
  );
  expect(result.input.facts.dimensions.model).toBe('model-b');
});

it.each([false, true])(
  'does not borrow a different turn model in a fork (extra context: %s)',
  (extra) => {
    const rows = [
      header({ forked_from_id: 'thread-parent' }),
      header({ id: 'thread-parent' }),
      context('parent-turn', 'model-parent'),
      ...(extra ? [context('other-turn', 'model-other')] : []),
      usage('resp_1', { turn_id: 'child-turn', model: undefined }),
    ];
    expect(recorded(...rows).input.facts.dimensions.model).toBeUndefined();
  },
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

it('keeps usage and names the labels it cannot represent', () => {
  const result = recorded(
    header({
      cwd: 'relative/path',
      git: { branch: 'two words', commit_hash: 'not-a-hash' },
      model_provider: 'my gateway',
    }),
    usage('resp_1', { model: 'two words' }),
  );
  expect(result.omitted).toEqual([
    'project',
    'branch',
    'commit',
    'vendor',
    'model',
  ]);
  expect(result.input.facts.dimensions).toEqual({});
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

/** The event Codex writes when a thread's effective settings change. */
const settings = (provider: string, thread?: string) =>
  JSON.stringify({
    type: 'event_msg',
    payload: {
      type: 'thread_settings_applied',
      thread_id: thread,
      thread_settings: { model_provider_id: provider },
    },
  });

it.each([
  ['its own settings', header(), settings('vendor-b', 'thread-a'), 'vendor-b'],
  ['unowned settings', header(), settings('vendor-b'), 'vendor-b'],
  [
    'a parent’s settings',
    header({ forked_from_id: 'thread-parent' }),
    settings('vendor-b', 'thread-parent'),
    'vendor-a',
  ],
  [
    'unowned settings in a fork',
    header({ forked_from_id: 'thread-parent' }),
    settings('vendor-b'),
    undefined,
  ],
])('takes the vendor in effect after %s', (_name, first, event, vendor) => {
  expect(
    recorded(first, event, usage('resp_1')).input.facts.dimensions.vendor,
  ).toBe(vendor);
});

it('counts a vendor left out because a fork’s settings are unowned', () => {
  const fork = header({ forked_from_id: 'thread-parent' });
  expect(recorded(fork, settings('vendor-b'), usage('resp_1')).omitted).toEqual(
    ['vendor'],
  );
  // Settings that name the provider already in effect leave no doubt.
  const same = recorded(fork, settings('vendor-a'), usage('resp_1'));
  expect(same.omitted).toEqual([]);
  expect(same.input.facts.dimensions.vendor).toBe('vendor-a');
});

it.each(['resp_abc+/=', `resp_${'a'.repeat(600)}`])(
  'accepts an opaque gateway response ID',
  (id) => {
    expect(recorded(header(), usage(id)).input.id).toBe(
      `codex:thread-a/${encodeURIComponent(id)}`,
    );
  },
);

it('takes the session from the row, or from an older header', () => {
  const session = (...lines: string[]) =>
    recorded(...lines).input.hints[0]?.value;
  expect(session(header(), usage('resp_1', { session_id: 'root' }))).toBe(
    'root',
  );
  expect(
    session(
      header({ session_id: undefined }),
      usage('resp_1', { session_id: undefined }),
    ),
  ).toBe('thread-a');
});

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
  ['malformed-record', [header(), usage('resp_1', {}, {}, 'yesterday')]],
  ['cumulative-usage', [header(), counter(100)]],
  ['unsupported-type', [header(), usage('resp_1'), counter(130)]],
  // The counter grew by more than the record before it: 131 against 130.
  ['cumulative-usage', [header(), usage('resp_1'), counter(131)]],
  // A record explains only the growth that follows it, not later growth.
  ['cumulative-usage', [header(), usage('resp_1'), counter(130), counter(260)]],
  ['unsupported-type', [header(), counter(100), counter(100)]],
  [
    'unsupported-type',
    [header(), '{"type":"event_msg","payload":{"type":"token_count"}}'],
  ],
  // An ordinary completed response is not a reviewer's.
  [
    'unsupported-type',
    [
      header(),
      '{"type":"event_msg","payload":{"type":"raw_response_completed","guardian":null}}',
    ],
  ],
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
