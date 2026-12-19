/** Coordinates source recording across identity, directory, and ledger ports. */
import { AccountingError } from './errors.js';
import { Decimal } from './decimal.js';
import { validateFacts } from './facts.js';
import {
  activityId,
  costObjectId,
  namespaceOf,
  sourceId,
  type ActivityId,
  type CostObjectId,
  type LedgerId,
  type SourceId,
} from './ids.js';
import type { IdentityIndexPort } from './identity-index.js';
import { parseIndexEntry } from './identity-index.js';
import type { LedgerPort } from './ledger.js';
import type { CostObjectDirectory } from './directory.js';
import { parseCostObjectInfo } from './directory.js';
import { instant, type Instant } from './instant.js';
import type { MeterRegistry } from './meters.js';
import { correctionRevision, encodeRecord } from './records.js';
import { parseCommand, parseLedgerRecord } from './parse-record.js';
import { aggregate } from './reporting.js';
import type {
  ActivityFacts,
  AttributionHint,
  LedgerRecord,
  Posting,
} from './records.js';

/** The observed facts and one attribution request for a canonical activity. */
export type RecordInput = {
  readonly id: ActivityId;
  readonly aliases?: readonly ActivityId[];
  readonly facts: ActivityFacts;
  readonly hints: readonly AttributionHint[];
};
/** The stored revision-zero record returned by recording. */
export type RecordResult =
  | { readonly status: 'created' | 'existing'; readonly line: LineView }
  | { readonly status: 'ambiguous'; readonly lineIds: readonly ActivityId[] };

/** A line's effective facts and destination, with its original identity. */
export interface LineView {
  readonly id: ActivityId;
  readonly aliases: readonly ActivityId[];
  /** Hints that determined the initial posting, retained for source reconciliation. */
  readonly hints: readonly AttributionHint[];
  readonly facts: ActivityFacts;
  readonly revision: number;
  readonly posting: Posting;
  readonly destination: Posting;
}

/** A position in every ledger and the directory version used to interpret it. */
export interface ReportingCut {
  readonly positions: Readonly<Record<string, number>>;
  readonly directoryVersion: number;
}

/** Composer handle for assignments, cuts, reports, and source contexts. */
export type Books = ReturnType<typeof createBooks>;
/** Restricted evidence-source handle for recording and correcting facts. */
export type SourceContext = ReturnType<Books['source']>;

/** A full replacement revision, keyed for safe command replay. */
export interface CorrectInput {
  readonly lineId: ActivityId;
  readonly revision: number;
  readonly facts: ActivityFacts;
  readonly correctionKey: string;
}
/** A composer's idempotent command to move a line to a cost object. */
export interface AssignInput {
  readonly lineId: ActivityId;
  readonly assignmentId: string;
  readonly costObject: CostObjectId;
}

function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([key, item]) => `${JSON.stringify(key)}:${stable(item)}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

// Omitted optional values have the same durable meaning as explicit undefined.
function canonicalFacts(facts: ActivityFacts): ActivityFacts {
  if (facts.cost.kind !== 'priced') return facts;
  return {
    ...facts,
    cost: {
      kind: 'priced',
      amounts: facts.cost.amounts.map((amount) => {
        if (amount.rateCard !== undefined) return amount;
        return {
          amount: amount.amount,
          currency: amount.currency,
          basis: amount.basis,
        };
      }),
    },
  };
}

// Capture a caller's command before any asynchronous port can observe later mutations.
function snapshot<T>(value: T): T {
  try {
    return snapshotValue(value, new WeakSet<object>());
  } catch (error) {
    if (error instanceof AccountingError) throw error;
    throw new AccountingError('InvalidActivity', { rule: 'command data' });
  }
}

function snapshotValue<T>(value: T, active: WeakSet<object>): T {
  if (value instanceof Decimal) return Decimal.parse(value.toString()) as T;
  if (value && typeof value === 'object') {
    if (active.has(value))
      throw new AccountingError('InvalidActivity', { rule: 'cyclic data' });
    active.add(value);
  }
  if (Array.isArray(value)) {
    const keys = Reflect.ownKeys(value);
    if (keys.length !== value.length + 1)
      throw new AccountingError('InvalidActivity', { rule: 'array shape' });
    const result: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(i));
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
        throw new AccountingError('InvalidActivity', { rule: 'array shape' });
      const item: unknown = descriptor.value;
      result.push(snapshotValue(item, active));
    }
    active.delete(value);
    return Object.freeze(result) as T;
  }
  if (value && typeof value === 'object') {
    const prototype: unknown = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null)
      throw new AccountingError('InvalidActivity', { rule: 'plain data' });
    const entries: Array<[string, unknown]> = [];
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string')
        throw new AccountingError('InvalidActivity', { rule: 'object shape' });
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !('value' in descriptor))
        throw new AccountingError('InvalidActivity', { rule: 'object shape' });
      const item: unknown = descriptor.value;
      entries.push([key, snapshotValue(item, active)]);
    }
    active.delete(value);
    return Object.freeze(Object.fromEntries(entries)) as T;
  }
  return value;
}

// Write commands accept only their declared fields, even from untyped callers.
function commandShape(value: unknown, allowed: readonly string[]): void {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.keys(value).some((key) => !allowed.includes(key))
  )
    throw new AccountingError('InvalidActivity', { rule: 'command shape' });
}

/** Construct source accounting over caller-supplied ports and routing. */
export function createBooks(options: {
  ledgers: readonly LedgerPort[];
  index: IdentityIndexPort;
  directory: CostObjectDirectory;
  routes: {
    entries: readonly (readonly [string, LedgerId])[];
    default: LedgerId;
  };
  meters: MeterRegistry;
  clock: { now(): Instant };
}) {
  // Composer ports remain references; the topology data is captured once.
  const suppliedLedgers = options.ledgers;
  const capturedLedgers: LedgerPort[] = [];
  for (let index = 0; index < suppliedLedgers.length; index++) {
    const ledger = suppliedLedgers[index];
    if (!ledger)
      throw new AccountingError('InvalidActivity', { rule: 'ledgers' });
    capturedLedgers.push(ledger);
  }
  const routes = options.routes;
  const entries = routes.entries;
  const routeEntries: Array<readonly [string, LedgerId]> = [];
  for (let index = 0; index < entries.length; index++) {
    const entry = entries[index];
    if (!entry)
      throw new AccountingError('InvalidActivity', { rule: 'routes' });
    routeEntries.push([entry[0], entry[1]]);
  }
  options = {
    index: options.index,
    directory: options.directory,
    meters: options.meters,
    clock: options.clock,
    ledgers: capturedLedgers,
    routes: {
      entries: routeEntries,
      default: routes.default,
    },
  };
  const ledgers = new Map(options.ledgers.map((ledger) => [ledger.id, ledger]));
  if (ledgers.size !== options.ledgers.length)
    throw new Error('Duplicate ledger id');
  if (
    !ledgers.has(options.routes.default) ||
    options.routes.entries.some(([, id]) => !ledgers.has(id))
  )
    throw new Error('Route names an unknown ledger');
  const meterFacade = Object.freeze({
    register: options.meters.register.bind(options.meters),
    get: options.meters.get.bind(options.meters),
    validate: options.meters.validate.bind(options.meters),
  });
  const clockFacade = Object.freeze({
    now: options.clock.now.bind(options.clock),
  });
  function home(id: LedgerId): LedgerPort {
    const ledger = ledgers.get(id);
    if (!ledger) throw new Error('Unknown ledger');
    return ledger;
  }
  function route(id: ActivityId): LedgerId {
    const namespace = namespaceOf(id);
    const candidates = options.routes.entries
      .filter(
        ([prefix]) =>
          namespace === prefix || namespace.startsWith(`${prefix}.`),
      )
      .sort((a, b) => b[0].length - a[0].length);
    return candidates[0]?.[1] ?? options.routes.default;
  }
  function view(
    records: readonly { record: LedgerRecord }[],
  ): LineView | undefined {
    const revisions = records
      .map((entry) => entry.record)
      .filter((record) => record.kind === 'revision')
      .sort((a, b) => a.revision - b.revision);
    const first = revisions.find((item) => item.revision === 0);
    const latest = revisions.at(-1);
    if (!first || !latest || !first.posting) return undefined;
    const assignment = records
      .map((entry) => entry.record)
      .findLast((item) => item.kind === 'assignment');
    return {
      id: first.lineId,
      aliases: first.aliases,
      hints: first.hints,
      facts: latest.facts,
      revision: latest.revision,
      posting: first.posting,
      destination: assignment
        ? { kind: 'cost-object', id: assignment.costObject }
        : first.posting,
    };
  }
  function requiredView(
    records: readonly { record: LedgerRecord }[],
  ): LineView {
    const result = view(records);
    if (!result) throw new Error('Ledger is missing revision zero');
    return result;
  }
  async function readLine(ledger: LedgerPort, id: ActivityId) {
    return (await ledger.readLine(id)).map((entry) => ({
      ...entry,
      record: parseLedgerRecord(entry.record),
    }));
  }
  async function lookup(id: ActivityId) {
    const entry = await options.index.lookup(id);
    return entry === undefined ? undefined : parseIndexEntry(entry);
  }
  async function complete(
    mapping: import('./identity-index.js').IndexEntry,
    acceptIntent?: (facts: ActivityFacts) => boolean,
  ) {
    const ledger = home(mapping.home);
    const entries = await readLine(ledger, mapping.lineId);
    if (
      entries.some(
        ({ record }) => record.kind === 'revision' && record.revision === 0,
      )
    )
      return { appended: false, entries };
    // Runtime callers must return the boolean true, not a truthy value.
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-boolean-literal-compare
    if (acceptIntent && acceptIntent(mapping.intent.facts) !== true) {
      // A writer may have committed while the pending intent was inspected.
      const refreshed = await readLine(ledger, mapping.lineId);
      if (
        refreshed.some(
          ({ record }) => record.kind === 'revision' && record.revision === 0,
        )
      )
        return { appended: false, entries: refreshed };
      throw new AccountingError('RejectedIntent');
    }
    const result = await ledger.appendIfAbsent(
      parseLedgerRecord(mapping.intent),
    );
    parseLedgerRecord(result.record);
    return {
      appended: result.appended,
      entries: await readLine(ledger, mapping.lineId),
    };
  }
  async function line(id: ActivityId): Promise<LineView | undefined> {
    activityId(id);
    const mapping = await lookup(id);
    return mapping
      ? view(await readLine(home(mapping.home), mapping.lineId))
      : undefined;
  }
  async function correct(
    input: CorrectInput,
    scope: readonly string[],
  ): Promise<LineView> {
    activityId(input.lineId);
    const mapping = await lookup(input.lineId);
    if (!mapping)
      throw new AccountingError('UnknownActivity', { lineId: input.lineId });
    const namespace = namespaceOf(mapping.lineId);
    if (
      !scope.some(
        (prefix) => namespace === prefix || namespace.startsWith(`${prefix}.`),
      )
    )
      throw new AccountingError('OutsideAuthority');
    const ledger = home(mapping.home);
    const { entries } = await complete(mapping);
    const current = view(entries);
    if (!current)
      throw new AccountingError('UnknownActivity', { lineId: input.lineId });
    const existing = entries
      .map((entry) => entry.record)
      .find(
        (item) =>
          item.kind === 'revision' &&
          item.correctionKey === input.correctionKey,
      );
    if (
      existing &&
      existing.kind === 'revision' &&
      existing.correctionKey !== undefined
    ) {
      const proposed = {
        ...existing,
        facts: input.facts,
      };
      if (
        existing.revision !== input.revision ||
        stable(encodeRecord(existing)) !== stable(encodeRecord(proposed))
      )
        throw new AccountingError('CorrectionKeyConflict', {
          correctionKey: input.correctionKey,
        });
      return current;
    }
    if (input.revision !== current.revision + 1)
      throw new AccountingError('RevisionConflict', {
        revision: current.revision,
      });
    validateFacts(input.facts, options.meters);
    if (!input.correctionKey)
      throw new AccountingError('InvalidActivity', { rule: 'correction key' });
    if (input.facts.evidenceRank < current.facts.evidenceRank)
      throw new AccountingError('StaleEvidence');
    const rawResult = await ledger.appendIfAbsent(
      parseLedgerRecord({
        kind: 'revision',
        lineId: mapping.lineId,
        revision: correctionRevision(input.revision),
        facts: input.facts,
        correctionKey: input.correctionKey,
      }),
    );
    const result = {
      ...rawResult,
      record: parseLedgerRecord(rawResult.record),
    };
    if (!result.appended) {
      if (
        result.record.kind === 'revision' &&
        result.record.correctionKey !== undefined &&
        result.record.correctionKey === input.correctionKey
      ) {
        const proposed = {
          ...result.record,
          facts: input.facts,
        };
        if (
          result.record.revision !== input.revision ||
          stable(encodeRecord(result.record)) !== stable(encodeRecord(proposed))
        )
          throw new AccountingError('CorrectionKeyConflict', {
            correctionKey: input.correctionKey,
          });
        return requiredView(await readLine(ledger, mapping.lineId));
      }
      throw new AccountingError('RevisionConflict', {
        revision:
          result.record.kind === 'revision'
            ? result.record.revision
            : current.revision,
      });
    }
    return requiredView(await readLine(ledger, mapping.lineId));
  }
  async function record(
    input: RecordInput,
    scope: readonly string[],
    acceptIntent?: (facts: ActivityFacts) => boolean,
  ): Promise<RecordResult> {
    activityId(input.id);
    for (const alias of input.aliases ?? []) activityId(alias);
    if (!Array.isArray(input.hints))
      throw new AccountingError('InvalidActivity', { rule: 'hints' });
    for (const hint of input.hints as readonly AttributionHint[]) {
      activityId(hint.kind);
      instant(hint.at);
      if (typeof hint.value !== 'string')
        throw new AccountingError('InvalidActivity', { rule: 'hint value' });
    }
    validateFacts(input.facts, options.meters);
    const keys = [input.id, ...(input.aliases ?? [])];
    const mappings = new Map<
      ActivityId,
      import('./identity-index.js').IndexEntry
    >();
    for (const key of keys) {
      const mapping = await lookup(key);
      if (mapping) mappings.set(mapping.lineId, mapping);
    }
    // Only the atomic claim can decide the complete set of mapped lines.
    let proposal = mappings.values().next().value;
    if (!proposal) {
      const version = await options.directory.version();
      const source = input.facts.evidence[0]?.source;
      if (!source)
        throw new AccountingError('InvalidActivity', { rule: 'evidence' });
      const id = await options.directory.resolve(
        input.hints,
        input.facts.occurredAt,
        version,
        source,
      );
      const rawInfo =
        id === undefined ? undefined : await options.directory.get(id, version);
      const info =
        rawInfo === undefined ? undefined : parseCostObjectInfo(rawInfo);
      const posting: Posting =
        info && !info.retired
          ? { kind: 'cost-object', id: info.id }
          : { kind: 'suspense' };
      const homeId = route(input.id);
      proposal = {
        lineId: input.id,
        home: homeId,
        intent: {
          kind: 'revision',
          lineId: input.id,
          revision: 0,
          facts: input.facts,
          aliases: input.aliases ?? [],
          posting,
          hints: input.hints,
          homeLedger: homeId,
          recordedAt: instant(options.clock.now()),
          directoryVersion: version,
          source,
        },
      };
    }
    const claim = await options.index.claim(
      keys,
      parseIndexEntry(proposal),
      scope,
    );
    if (claim.kind === 'ambiguous')
      return { status: 'ambiguous', lineIds: claim.lineIds };
    if (claim.kind === 'outside')
      throw new AccountingError('OutsideAuthority', { lineId: claim.lineId });
    const claimed = parseIndexEntry(claim.line);
    const result = await complete(
      claimed,
      claim.kind === 'existing' ? acceptIntent : undefined,
    );
    return {
      status: result.appended ? 'created' : 'existing',
      line: requiredView(result.entries),
    };
  }
  async function assign(input: AssignInput): Promise<LineView> {
    input = parseCommand(input, 'assign');
    commandShape(input, ['lineId', 'assignmentId', 'costObject']);
    activityId(input.lineId);
    costObjectId(input.costObject);
    if (typeof input.assignmentId !== 'string' || !input.assignmentId)
      throw new AccountingError('InvalidActivity', { rule: 'assignment id' });
    const mapping = await lookup(input.lineId);
    if (!mapping)
      throw new AccountingError('UnknownActivity', { lineId: input.lineId });
    const ledger = home(mapping.home);
    const { entries: records } = await complete(mapping);
    const current = view(records);
    if (!current)
      throw new AccountingError('UnknownActivity', { lineId: input.lineId });
    const existing = records
      .map((entry) => entry.record)
      .find(
        (record) =>
          record.kind === 'assignment' &&
          record.assignmentId === input.assignmentId,
      );
    if (existing && existing.kind === 'assignment') {
      if (existing.costObject !== input.costObject)
        throw new AccountingError('AssignmentConflict', {
          assignmentId: input.assignmentId,
        });
      return current;
    }
    const version = await options.directory.version();
    const rawObject = await options.directory.get(input.costObject, version);
    const object =
      rawObject === undefined ? undefined : parseCostObjectInfo(rawObject);
    if (!object || object.retired) {
      const refreshed = await readLine(ledger, mapping.lineId);
      const winner = refreshed
        .map((entry) => entry.record)
        .find(
          (record) =>
            record.kind === 'assignment' &&
            record.assignmentId === input.assignmentId,
        );
      if (winner?.kind === 'assignment') {
        if (winner.costObject !== input.costObject)
          throw new AccountingError('AssignmentConflict', {
            assignmentId: input.assignmentId,
          });
        return requiredView(refreshed);
      }
      throw new AccountingError('UnknownCostObject', { id: input.costObject });
    }
    const rawResult = await ledger.appendIfAbsent(
      parseLedgerRecord({
        kind: 'assignment',
        lineId: mapping.lineId,
        assignmentId: input.assignmentId,
        costObject: input.costObject,
        directoryVersion: version,
      }),
    );
    const result = {
      ...rawResult,
      record: parseLedgerRecord(rawResult.record),
    };
    if (
      result.record.kind !== 'assignment' ||
      result.record.costObject !== input.costObject
    )
      throw new AccountingError('AssignmentConflict', {
        assignmentId: input.assignmentId,
      });
    return requiredView(await readLine(ledger, mapping.lineId));
  }
  async function cut(): Promise<ReportingCut> {
    const heads = await Promise.all(
      [...ledgers].map(
        async ([id, ledger]) => [id, await ledger.head()] as const,
      ),
    );
    return {
      positions: Object.fromEntries(heads),
      directoryVersion: await options.directory.version(),
    };
  }
  function captureCut(value: ReportingCut): ReportingCut {
    try {
      return captureCutValue(value);
    } catch {
      throw new AccountingError('InvalidCut');
    }
  }
  function captureCutValue(value: ReportingCut): ReportingCut {
    const input: unknown = value;
    if (
      !input ||
      typeof input !== 'object' ||
      !('positions' in input) ||
      !('directoryVersion' in input)
    )
      throw new AccountingError('InvalidCut');
    const positions = input.positions;
    if (
      !positions ||
      typeof positions !== 'object' ||
      Array.isArray(positions) ||
      Reflect.ownKeys(positions).some((key) => typeof key !== 'string')
    )
      throw new AccountingError('InvalidCut');
    const names = Object.getOwnPropertyNames(positions);
    const copy: Record<string, number> = Object.create(null) as Record<
      string,
      number
    >;
    for (const name of names)
      copy[name] = (positions as Record<string, number>)[name] as number;
    return {
      positions: copy,
      directoryVersion: input.directoryVersion as number,
    };
  }
  async function lines(at: ReportingCut): Promise<readonly LineView[]> {
    at = captureCut(at);
    const positions: unknown = at.positions;
    if (
      !positions ||
      typeof positions !== 'object' ||
      Array.isArray(positions) ||
      !Number.isSafeInteger(at.directoryVersion) ||
      at.directoryVersion < 0
    )
      throw new AccountingError('InvalidCut');
    const keys = Object.keys(at.positions);
    if (
      keys.length !== ledgers.size ||
      keys.some((key) => !ledgers.has(key as LedgerId)) ||
      keys.some(
        (key) =>
          !Number.isSafeInteger(at.positions[key]) ||
          (at.positions[key] ?? -2) < -1,
      )
    )
      throw new AccountingError('InvalidCut');
    if (at.directoryVersion > (await options.directory.version()))
      throw new AccountingError('InvalidCut');
    for (const [id, ledger] of ledgers) {
      const position = at.positions[id];
      if (position === undefined || position > (await ledger.head()))
        throw new AccountingError('InvalidCut');
    }
    const byLine = new Map<ActivityId, Array<{ record: LedgerRecord }>>();
    for (const [id, ledger] of ledgers) {
      for await (const rawEntry of ledger.read(0, at.positions[id] ?? -1)) {
        const entry = {
          ...rawEntry,
          record: parseLedgerRecord(rawEntry.record),
        };
        if ((entry.record.directoryVersion ?? 0) > at.directoryVersion)
          throw new AccountingError('IncoherentCut');
        const entries = byLine.get(entry.record.lineId) ?? [];
        entries.push(entry);
        byLine.set(entry.record.lineId, entries);
      }
    }
    const result: LineView[] = [];
    for (const entries of byLine.values()) {
      const item = view(entries);
      if (item) result.push(item);
    }
    return result;
  }
  async function lineAt(
    id: ActivityId,
    at: ReportingCut,
  ): Promise<LineView | undefined> {
    return (await lines(at)).find((item) => item.id === id);
  }
  async function report(
    at: ReportingCut,
    reportOptions: { asOf: Instant; breakdown?: readonly string[] },
  ) {
    let asOf: Instant;
    try {
      // Runtime callers may omit the argument even though the public type requires it.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      asOf = instant(reportOptions?.asOf);
    } catch {
      throw new AccountingError('InvalidInstant');
    }
    const keys: string[] = [];
    try {
      const raw: unknown = Object.hasOwn(reportOptions, 'breakdown')
        ? reportOptions.breakdown
        : [];
      if (!Array.isArray(raw)) throw new Error();
      const length = raw.length;
      const seen = new Set<string>();
      for (let i = 0; i < length; i++) {
        if (!Object.hasOwn(raw, i)) throw new Error();
        const key: unknown = raw[i];
        if (
          typeof key !== 'string' ||
          key.normalize('NFC') !== key ||
          seen.has(key)
        )
          throw new Error();
        seen.add(key);
        keys.push(key);
      }
    } catch {
      throw new AccountingError('InvalidReportOptions');
    }
    keys.sort();
    at = captureCut(at);
    return aggregate(
      await lines(at),
      options.directory,
      at.directoryVersion,
      asOf,
      keys,
    );
  }
  async function pendingLines(): Promise<
    import('./identity-index.js').IndexEntry[]
  > {
    const pending = new Map<
      ActivityId,
      import('./identity-index.js').IndexEntry
    >();
    for await (const claim of options.index.claims()) {
      const records = await readLine(home(claim.home), claim.lineId);
      if (
        !records.some(
          ({ record }) => record.kind === 'revision' && record.revision === 0,
        )
      ) {
        const entry = await lookup(claim.key);
        if (entry) pending.set(entry.lineId, entry);
      }
    }
    return [...pending.values()];
  }
  function source(authority: {
    sources: readonly SourceId[];
    namespaces: readonly string[];
  }) {
    authority = {
      sources: Object.freeze([...authority.sources]),
      namespaces: Object.freeze([...authority.namespaces]),
    };
    const allowed = (id: ActivityId): boolean => {
      const namespace = namespaceOf(id);
      return authority.namespaces.some(
        (prefix) => namespace === prefix || namespace.startsWith(`${prefix}.`),
      );
    };
    const check = (id: ActivityId, facts: ActivityFacts): void => {
      activityId(id);
      if (!allowed(id)) throw new AccountingError('OutsideAuthority');
      // Untyped callers can supply missing or malformed evidence.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (!facts || !Array.isArray(facts.evidence))
        throw new AccountingError('InvalidActivity', { rule: 'evidence' });
      for (const evidence of facts.evidence as readonly import('./records.js').EvidenceRef[]) {
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
        if (!evidence || typeof evidence !== 'object')
          throw new AccountingError('InvalidActivity', { rule: 'evidence' });
        if (!authority.sources.includes(sourceId(evidence.source)))
          throw new AccountingError('OutsideAuthority');
      }
    };
    return {
      meters: meterFacade,
      costObjects: {
        // Sources receive detached data, never the composer's shared snapshot.
        async get(id: import('./ids.js').CostObjectId, version: number) {
          const info = await options.directory.get(id, version);
          return info === undefined ? undefined : parseCostObjectInfo(info);
        },
        version: options.directory.version.bind(options.directory),
      },
      clock: clockFacade,
      async record(
        input: RecordInput,
        recordOptions?: { acceptIntent: (facts: ActivityFacts) => boolean },
      ): Promise<RecordResult> {
        input = parseCommand(input, 'record');
        commandShape(input, ['id', 'aliases', 'hints', 'facts']);
        check(input.id, input.facts);
        if (input.aliases !== undefined && !Array.isArray(input.aliases))
          throw new AccountingError('InvalidActivity', { rule: 'aliases' });
        if (
          recordOptions &&
          (typeof recordOptions.acceptIntent !== 'function' ||
            (input.aliases?.length ?? 0) !== 0)
        )
          throw new AccountingError('InvalidActivity', {
            rule: 'guarded record requires no aliases',
          });
        for (const alias of (input.aliases ?? []) as readonly ActivityId[])
          if (!allowed(activityId(alias)))
            throw new AccountingError('OutsideAuthority');
        if (!Array.isArray(input.hints))
          throw new AccountingError('InvalidActivity', { rule: 'hints' });
        for (const hint of input.hints as readonly AttributionHint[]) {
          // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
          if (!hint || typeof hint !== 'object')
            throw new AccountingError('InvalidActivity', { rule: 'hint' });
          commandShape(hint, ['kind', 'value', 'at']);
          if (typeof hint.value !== 'string')
            throw new AccountingError('InvalidActivity', {
              rule: 'hint value',
            });
          if (!allowed(activityId(hint.kind)))
            throw new AccountingError('OutsideAuthority');
        }
        validateFacts(input.facts, options.meters);
        input = snapshot({
          ...input,
          facts: {
            ...canonicalFacts(input.facts),
            occurredAt: instant(input.facts.occurredAt),
          },
          hints: (input.hints as readonly AttributionHint[]).map((hint) => ({
            ...hint,
            at: instant(hint.at),
          })),
        });
        return record(input, authority.namespaces, recordOptions?.acceptIntent);
      },
      async correct(input: CorrectInput): Promise<LineView> {
        input = parseCommand(input, 'correct');
        commandShape(input, ['lineId', 'revision', 'correctionKey', 'facts']);
        if (typeof input.correctionKey !== 'string' || !input.correctionKey)
          throw new AccountingError('InvalidActivity', {
            rule: 'correction key',
          });
        check(input.lineId, input.facts);
        validateFacts(input.facts, options.meters);
        input = snapshot({
          ...input,
          facts: {
            ...canonicalFacts(input.facts),
            occurredAt: instant(input.facts.occurredAt),
          },
        });
        return correct(input, authority.namespaces);
      },
      line,
    };
  }
  return {
    source,
    assign,
    cut,
    lines,
    line: lineAt,
    report,
    pendingLines,
  };
}
