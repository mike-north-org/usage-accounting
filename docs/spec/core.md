# Core accounting: `@usage-accounting/core`

Depends on [domain.md](domain.md). Pricing and funding are in [pricing.md](pricing.md) and [funding.md](funding.md).

**Status by section.** Sections 1 to 8 and 10 to 14 are _Proposed_ and implementable now (the "crawl" slice). Section 9 lists the parts that are _Draft_: their intent is recorded, but their contracts have open questions and must not be implemented until a later revision of this document makes them Proposed.

## 1. Scope

The root entry point of `@usage-accounting/core` defines:

- identifiers, exact decimals, instants and meters (sections 2 to 4);
- activities, corrections, assignments and suspense (sections 5 to 7);
- the effective view of a line (section 8);
- the storage ports (ledger, identity index) and routing (section 10), and the cost-object directory port (section 11);
- the books, the composer's handle, and the source context, the handle that evidence sources receive (section 12);
- reporting cuts and reports (section 13), and errors (section 14).

`@usage-accounting/core/testing` ships in-memory implementations of every port, a fake clock and a fake directory, so that consumers can test without durable storage. The in-memory adapters are full implementations of the port contracts, not stubs; core's own tests run against them.

**Out of scope.** Durable storage, the directory's contents, hint resolution policy, any decision (domain.md section 1), and anything specific to one evidence source or vendor. Core does not read files, the network, the environment or the system clock; every input arrives as an argument or through a port.

All operations that touch a port are asynchronous (`Promise`-returning). Pure helpers (decimal arithmetic, id parsing, report aggregation over already-read records) are synchronous.

## 2. Identifiers

Every identifier in the system is **namespaced**: `<namespace>:<local>`.

- `namespace`: one or more dot-separated segments, each matching `[a-z0-9][a-z0-9-]*`. Example: `agents.example-tool`.
- `local`: one or more characters, none of them whitespace or control characters. It may contain `:` and `/`.
- The namespace is everything before the **first** `:`.
- One owner per namespace. A source package owns the namespaces of the activities it records; a vendor package owns its rate-card and pool namespaces; the composer owns cost-object namespaces.

Typed ids are branded strings: `ActivityId`, `MeterId`, `CostObjectId`, `PoolId`, `RateCardId`, `SourceId`. Constructors validate and throw `InvalidId` with the offending value. Ids, like dimension keys and values, must be strings in Unicode NFC, so that equal text always has one encoding. `LedgerId`s are plain names chosen by the composer (`[a-z0-9][a-z0-9-]*`) and are not namespaced.

Command keys that callers supply for idempotent records (`correctionKey`, `assignmentId`) are non-empty strings. Their scope is one line: the same key on two different lines names two different commands.

_Validation._ Unit tests for valid and invalid ids of each kind; property test that `parse(format(ns, local))` round-trips.

## 3. Numbers and time

### 3.1 Exact decimals

`Decimal` is an immutable exact decimal: a `bigint` coefficient and a non-negative integer scale. There is no floating point anywhere in core's arithmetic.

- Parsing accepts the canonical string form `-?(0|[1-9][0-9]*)(\.[0-9]+)?` only. No exponent, no leading `+`, no surrounding whitespace. Anything else throws `InvalidDecimal`.
- A `Decimal` is **normalized** on construction: trailing fractional zeros are removed (`"1.50"` → `1.5`, `"2.0"` → `2`, `"-0"` → `0`). Its `scale` is the scale after normalization. `toString()` gives that canonical form.
- Equality and comparison are by value.
- Addition, subtraction and multiplication are exact. There is no general division. `divideToScale(a, b, scale, mode)` exists for presentation and conversions that declare a scale and a rounding mode; it throws `DivisionByZero` when `b` is zero.
- Rounding modes: `half-even`, `half-up`, `ceil`, `floor`, `down` (toward zero).

### 3.2 Instants

`Instant` is a UTC timestamp string `YYYY-MM-DDTHH:MM:SS(.fff)?Z` with millisecond precision at most. Constructors validate it is a real calendar time and normalize to three fractional digits (`...:00Z` → `...:00.000Z`), so canonical instants compare correctly as strings.

_Validation._ Property tests: decimal addition is associative and commutative; `a + b - b = a`; parse/format round-trips; summing values in any order gives the same total.

## 4. Meters

A `Meter` is `{ id: MeterId, unit: string, maxScale: number }`.

- `unit` is a free-form unit name (`tokens`, `minutes`, `requests`, `bytes`). Two meters with the same unit are still different meters.
- Every meter is **additive**. Two quantities of one meter combine by exact addition and in no other way, in every total and breakdown. A measure that does not add up (a peak, a percentage, the elapsed time of a group of overlapping activities) is not a meter. Additivity holds within one meter only: different meters may measure overlapping things (a subset, or a derived meter), so quantities are never added across meters, even when the unit is the same.
- `maxScale` is the largest number of fractional digits a quantity of this meter may have (tokens: 0; minutes: 3).
- A `Quantity` is `{ meter: MeterId, value: Decimal }`. A value whose **normalized** scale exceeds the meter's `maxScale` is rejected with `ScaleExceeded`; core never rounds a measurement. `1.20` is therefore valid for a meter of scale 1, before and after a JSON round trip. Negative quantities are rejected with `NegativeQuantity`.

**Durations.** A duration meter counts time consumed by one activity, in a stated unit, and follows the same rule: durations add even when the activities ran at the same moment. Three CI jobs that run side by side for 60 seconds each total 180 seconds of job time, and a subagent's time adds to that of the agent waiting for it. A total of a duration meter is therefore **consumed time**, never elapsed time, and a presentation must not label it as elapsed. The definition of a duration meter must say whose time it counts. A derived billing meter, such as billable minutes, is not a duration meter: it counts what a vendor bills, and must not be added to or presented as consumed time. Elapsed time for a group of activities needs the union of their intervals. Facts do not define an interval (`occurredAt` is not specified as a start or an end), so this document defines no such figure.

The `MeterRegistry` holds the meters the books know. Registering a meter identical to one already registered is a no-op; registering a different definition under the same id throws `MeterConflict`. Recording a measurement of an unregistered meter throws `UnknownMeter`.

## 5. Activities

An activity (ledger line) is one immutable record that something consumed metered resources.

### 5.1 Facts

The **facts** of a line are the part a correction replaces as a whole:

```ts
interface ActivityFacts {
  /** Provider evidence time: when the provider says the consumption happened. Ages suspense. */
  occurredAt: Instant;
  /** Where this activity was observed. At least one. */
  evidence: readonly EvidenceRef[]; // { source: SourceId; ref: string }
  /** At most one quantity per meter. May be empty only when cost is priced (a reported charge with no metered quantity) or some measurement is unknown. */
  measurements: readonly Quantity[];
  /** Meters that apply to this activity but whose quantity could not be observed. Omitted when there are none; an empty list is rejected. Proposed name, pending confirmation. */
  unknownMeasurements?: readonly { meter: MeterId; reason: string }[];
  /** Dimensions used for pricing and grouping: model, runner class, context tier. Keys and values are plain strings in Unicode NFC. */
  dimensions: Readonly<Record<string, string>>;
  cost: Cost;
  funding: Funding;
  /** How authoritative this evidence is; see 6.3. Non-negative integer. */
  evidenceRank: number;
}

type Cost =
  | { kind: 'priced'; amounts: readonly PricedAmount[] } // one or more
  | { kind: 'unknown'; reason: string };

interface PricedAmount {
  amount: Decimal; // exact, never rounded at storage; may be zero, never negative
  currency: string; // three uppercase letters (ISO 4217 form; membership in the ISO list is not checked), or a namespaced pseudo-currency such as `vendor-x:credits`
  basis: 'reported' | 'estimate' | 'list' | 'included';
  rateCard?: { id: RateCardId; version: string };
}

type Funding =
  | { kind: 'drawn'; draws: readonly Draw[] } // may be empty: nothing was drawn
  | { kind: 'unknown'; reason: string };

interface Draw {
  pool: PoolId;
  amount: Decimal; // positive, in the pool's unit; never converted by core
  unit: string;
}
```

Rules (violations throw `InvalidActivity` naming the rule):

- `basis` of a priced amount: `reported` is what the vendor charged; `estimate` is computed from a rate card; `list` is a list-price value of something paid another way; `included` means covered by an allowance at zero marginal cost. Several amounts may coexist, at most one per (currency, basis). An `included` amount must be zero.
- A quantity the source knows applies but could not observe goes in `unknownMeasurements`, with a non-empty reason, never in `measurements` as zero. The meter must be registered, and a meter appears at most once across the two lists. A meter in neither list says nothing: the activity may not use that resource, or the source may not measure it. A source records an unknown only from evidence that the resource was used.
- An empty `draws` array means nothing was drawn. Unknown funding is `{ kind: 'unknown' }`, never an empty array. At most one draw per (pool, unit).
- In this slice a draw is an observation the source or vendor evidence supplied. Core checks its shape only; it does not check the pool exists or that the unit matches a pool definition (funding.md, which is Draft, will).
- Facts never contain conversation text, prompts, file contents or credentials. Core cannot check this; it is a rule for every source package and is checked in their reviews.

### 5.2 Identity and posting

A line also has fields that facts do not replace:

- `id: ActivityId`: the canonical id. The line id **is** the canonical id.
- `aliases`: further `ActivityId`s that name the same activity. Aliases are claimed in the identity index with the canonical id (section 10.2). A later `record` may add aliases to a line; the line's key set is whatever the index maps to it.
- `posting`: where revision 0 was posted, fixed at record time: `{ kind: 'cost-object'; id }` or `{ kind: 'suspense' }`. Later destinations come only from assignments (section 7).
- `hints: AttributionHint[]`: the attribution evidence the source supplied, kept on the line so a later assignment can be explained. `AttributionHint` is `{ kind: string; value: string; at: Instant }` with `kind` namespaced by its source (`source-x:session`). A source that knows its cost object outright says so with a hint too (`source-x:cost-object`); only the composer's resolver turns hints into a posting.
- `source: SourceId`, `homeLedger: LedgerId`, `directoryVersion: number`, `recordedAt: Instant` (from the books' clock): stamped by the books, never supplied by the caller.

A line is **committed** once its revision 0 is in its home ledger. A line that is claimed in the index but not committed is **pending** (section 5.3, step 5).

### 5.3 Recording

`source.record({ id, aliases?, hints, facts })`: `facts` is an `ActivityFacts` value, the same shape `correct` replaces; `hints` may be empty. The handle's authority (12.2) applies first: `id`, every alias and every hint's `kind` must be in the handle's namespaces, and every evidence ref's `source` must be one of the handle's sources, else `OutsideAuthority`. A handle therefore cannot present another package's hints.

For reconciliation, a source may pass a second argument `{ acceptIntent }`, a
synchronous predicate on the initial intent's facts. Guarded records must have
no aliases. The predicate applies only when an existing claim is pending and
its initial revision would be appended. If it does not return true, core
re-reads the line to account for a concurrent commit: a committed line returns
its effective view, while a still-pending line throws `RejectedIntent` without
appending. The guarded claim contains only its already-mapped ID and adds no
alias. The predicate does not inspect the current effective revision; a reader
must validate the returned line before using it. Wrappers around a source handle
must forward this argument.

1. **Validate** the facts (sections 4 and 5.1). Invalid input throws and touches no port.
2. **Look up** every key in the identity index. Keys mapped to two or more lines → `{ status: 'ambiguous', lineIds }`, nothing changes. (Combining such lines is the Draft merge contract, section 9.) Keys mapped to one line L → L's canonical id must be in the handle's namespaces (else `OutsideAuthority`, nothing changes), then step 5 with L. No key mapped → step 3.
3. **Resolve the posting against one directory version.** Read `v = directory.version()` once; call `directory.resolve(hints, occurredAt, v, source)`, where `source` is the first evidence ref's source, so the composer can apply its own trust in each source's hints. A cost object that exists and is not retired at `v` → posted there. `undefined`, or an object missing or retired at `v`, → suspense. Build the complete revision-0 record (facts, posting, hints, stamps, `directoryVersion = v`) as the **intent**.
4. **Claim** the key set with the proposal `{ lineId: id, home: route(namespace(id)), intent }` (section 10.2), with the handle's namespaces as `scope`. `claimed` → step 5 with this line. `outside` → `OutsideAuthority`, nothing changed. `existing` (another caller claimed first) → step 5 with that line; this call's intent is discarded. `ambiguous` → as in step 2.
5. **Attach and complete.** With line L: claim the full key set for L with the handle's namespaces as `scope` (`outside` → `OutsideAuthority`), which adds any new aliases atomically and re-checks ambiguity. If L is pending, `appendIfAbsent` the intent stored in the index for L to L's home ledger. The directory is not consulted again: completing a pending line always succeeds, whatever has happened to the directory since its intent was built.
6. Return `{ status: 'created', line }` when this call's append stored revision 0, else `{ status: 'existing', line }`. The returned line is the stored line's effective view (section 8). An `existing` result never changes facts or posting, even if the input's differ; new aliases were attached in step 5.

_Rationale._ "First arrival claims the id" keeps record idempotent and crash-safe. Storing the intent with the claim means a crash between claim and append can be completed by any later caller, with exactly the record the first caller validated. A richer representation that arrives second corrects the line's facts (6.3). Its posting is not changed by a correction: if two representations of one activity disagree on where it belongs, the composer settles it with an assignment (section 7). Per-object totals can therefore depend on arrival order until the composer assigns; that is a stated limit of this slice.

_Example — crash between claim and append._ A follower calls `record(a)` with hints that resolve to P; the index stores the claim and its intent, and the process dies. P is then retired. On restart the follower calls `record(a)` again: step 2 finds `a` pending, step 5 appends the stored intent (posted to P), the result is `created`. A pending line that is never retried is listed by `books.pendingLines()`; reports never see it.

_Example — new alias on a committed line._ `record(a)` commits A. Later `record(a, aliases: [b])` returns `existing` and maps `b` to A, so a later `record(b)` also returns `existing` with A.

_Example — racing writers._ Two followers call `record(a)` concurrently with different facts. One claim wins; both calls append the winner's intent through `appendIfAbsent`; exactly one gets `created`, the other `existing`, and both return the winner's facts.

## 6. Corrections

### 6.1 Contract

`source.correct({ lineId, revision, facts, correctionKey })` appends a full replacement of the line's facts as revision `revision`. The **command content** is `(revision, facts)`, compared by canonical encoding (10.1).

In this order:

1. **Check without touching a port.** Validate the facts exactly as `record` does (sections 4 and 5.1). `lineId` must be in the handle's namespaces (every key of a line is, 5.3) and the facts' evidence refs must name the handle's sources, else `OutsideAuthority`. A failure here changes nothing, not even a pending line.
2. Resolve `lineId` (canonical id or alias) through the identity index; unknown → `UnknownActivity`. The resolved canonical id must be in the handle's namespaces, else `OutsideAuthority` and nothing changes. Then complete a pending line (5.3, step 5).
3. Read the line once (`readLine`) and use that one snapshot for steps 4 to 6.
4. **Replay check.** If a revision with this `correctionKey` exists: same command content → return the line; different content (including a different revision number) → `CorrectionKeyConflict`. This check comes before revision and rank, so a lost response can always be retried with the same command.
5. `revision` must equal the snapshot's highest revision + 1, else `RevisionConflict` naming that revision. A writer that gets `RevisionConflict` re-reads the line and decides afresh; its next attempt is a **new command** with a new `correctionKey`.
6. Evidence rank (6.3) against the snapshot's highest revision.
7. `appendIfAbsent` keyed `(lineId, revision)`. If the stored record is not this call's: same `correctionKey` and content → return the line (a concurrent copy of the same command won); same key, different content → `CorrectionKeyConflict`; another key → `RevisionConflict`.

A correction cannot change the id, aliases, posting, source or home ledger. A correction record carries no directory version: it names no cost object.

### 6.2 Effective facts

The effective facts of a line are those of its highest revision included at the cut.

### 6.3 Evidence rank

A correction whose `evidenceRank` is lower than the current highest revision's rank throws `StaleEvidence`. Equal rank is allowed (a price fix from the same source); among equal ranks the higher revision wins. Sources declare their ranks; a typical order is report snapshot < preview stream < transcript < provider-reported charge.

_Validation._ Property test: for any interleaving of corrections from several writers, including concurrent copies of one command, that retry on `RevisionConflict` with fresh keys, revisions are contiguous from 0, no `correctionKey` appears twice on a line, and the effective facts equal those of the highest revision. Unit tests: a lost-response replay of an older revision's key returns the line unchanged after newer revisions exist; a correction with an unknown meter or an over-scale quantity is rejected before any port is touched, and leaves a pending line pending.

## 7. Assignments and suspense

`books.assign({ lineId, assignmentId, costObject })` moves a line to a cost object. Assignment is the composer's: it sits on the books, not on the source context, because choosing where a line belongs after the fact is attribution policy.

- `lineId` may be the canonical id or any alias. Unknown → `UnknownActivity`; a pending line is completed first (5.3, step 5).
- Replay check first: an existing `(lineId, assignmentId)` returns the line; the same pair with a different cost object throws `AssignmentConflict`.
- Read `v = directory.version()` once; the cost object must exist and not be retired at `v`, else `UnknownCostObject`. The record is stamped `directoryVersion = v`.
- Appended to the line's home ledger.
- The **effective destination** is the cost object of the last assignment in home-ledger order included at the cut; if there is none, the original posting (a cost object or suspense).
- There is no "assign to suspense". A line leaves suspense only by assignment and never returns to it.

**Suspense** is the set of lines whose effective destination is suspense. It is reported beside the cost-object tree, never inside a subtotal. Known overhead (work that belongs to a project but to no narrower object) is not suspense: the composer's resolver maps it to the project.

## 8. The effective view

The **effective view** of a line at a cut is its id and aliases (as recorded in its revision-0 record), its effective facts (6.2) and its effective destination (7). Reports are computed from effective views only.

## 9. Draft: not yet implementable

These parts of the design are intended but have open contract questions, found in review. Each will be specified in a later revision of this document, with its own property tests, before code for it is written. Until then nothing in the public API refers to them.

| Draft part              | Intent                                                                                                                                                                                                                                                                   | Questions the revision must answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Merges**              | When a source learns after both were recorded that two lines are one activity, it appends a merge; the absorbed line leaves every report and the survivor is corrected with the combined facts. Survivor choice is deterministic (source key precedence, then lower id). | One durable commit point for absorption that write routing follows through chains; a shared serialization point so concurrent A→B and B→A cannot both commit and a correction cannot land on an absorbed line; cuts that never include a merge without its survivor when the two lines live in different ledgers; a survivor that is only pending at a cut; how commands retried after a merge keep their original target; conflicting merges of one former canonical id (A→B, then A→C); historical alias lookup at a cut.                                                                                                                            |
| **Funding resolutions** | An append-only record that settles a line whose funding was unknown.                                                                                                                                                                                                     | Whether a resolution's applicability ends at the first intervening funding change (an unknown → known → unknown sequence must not resurrect it); conflict behaviour for a reused resolution id.                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| **Coverage**            | When a detailed source fully observes a scope over an interval, coarse report lines for it leave the totals.                                                                                                                                                             | Whether coverage replaces an interval or reconciles two measurements; an immutable baseline for residuals so reprocessing cannot subtract twice; overlapping coarse snapshots; a topology-independent key `(source, coverageId)`; atomic publication so no cut counts both coarse and detail, or neither; how disjoint and overlapping covered intervals combine and round, with full and fractional examples; which detailed lines are eligible at the publication cut, and the exact input snapshot a residual is computed from; what happens to reported charges and draws on a residual; conflict on reuse of a coverage key with changed content. |
| **Migration**           | Moving a namespace's home to another ledger without double counting.                                                                                                                                                                                                     | A cut protocol bound to a routing epoch so a cut taken during a migration cannot lose the namespace; an authoritative active home for every write, with a seal/append fence; migration identity so retries and competing moves cannot republish a stale copy; a later migration back to a previously sealed ledger.                                                                                                                                                                                                                                                                                                                                    |
| **As-incurred trees**   | Reports where each line walks the parent chain in effect when it occurred.                                                                                                                                                                                               | Temporal existence of objects created after the activity; how late assignments interact with event-time parents; the output shape when ancestry differs across events.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## 10. Storage ports and routing

### Trust boundaries

Data inputs are untrusted in shape. At public entry points, books captures each argument as detached plain data, reading each property once and discarding prototypes, accessors and array subclasses, then parses that snapshot before any side effect. Command arguments, source record inputs, decoded JSON and directory information returned to sources are data inputs. Books does not reread the caller's object after capture.

The composer-supplied ledger, identity index and directory ports are trusted to meet their documented contracts. Books need not defend against a port that violates those contracts. The in-memory adapters in `/testing` must implement the same contracts exactly.

### 10.1 Ledger port

A ledger is an append-only sequence of records. The port:

```ts
interface LedgerPort {
  readonly id: LedgerId;
  /** Append unless a record with the same key exists. Returns the stored record and its position, and whether this call appended it. */
  appendIfAbsent(
    record: LedgerRecord,
  ): Promise<{ appended: boolean; position: number; record: LedgerRecord }>;
  /** Highest position, or -1 when empty. */
  head(): Promise<number>;
  /** Records with position in [from, to], in position order. */
  read(
    from: number,
    to: number,
  ): AsyncIterable<{ position: number; record: LedgerRecord }>;
  /** All records with the given line id, in position order. */
  readLine(
    lineId: ActivityId,
  ): Promise<readonly { position: number; record: LedgerRecord }[]>;
}
```

- Positions start at 0 and increase by 1 per appended record. A record, once appended, never changes.
- `LedgerRecord` is a discriminated union, open to later kinds. In this slice: `revision` (revision 0 is the line itself) keyed `(lineId, revision)`, and `assignment` keyed `(lineId, assignmentId)`. Every record carries `lineId`. Revision 0 and assignments carry `directoryVersion`, the directory version their cost-object reference was resolved or validated at; later revisions carry `correctionKey`. The **canonical encoding** of a record is `encodeRecord` with object keys sorted; command content is compared by it.
- An adapter must make `appendIfAbsent` atomic with respect to concurrent callers.
- Records are plain data that round-trip through JSON (decimals and instants as canonical strings). Core exports `encodeRecord` and `decodeRecord`; `decodeRecord(encodeRecord(r))` equals `r`, and `decodeRecord` rejects malformed input with `InvalidRecord`.

### 10.2 Identity index port

The identity index maps every activity key (canonical id or alias) to its line and the line's home ledger.

```ts
interface IdentityIndexPort {
  /** Atomically claim a key set. */
  claim(
    keys: readonly ActivityId[],
    proposal: { lineId: ActivityId; home: LedgerId; intent: LedgerRecord },
    /** Namespaces the caller may write; an existing line outside them is never changed. */
    scope: readonly string[],
  ): Promise<
    | { kind: 'claimed' | 'existing'; line: IndexEntry }
    | { kind: 'ambiguous'; lineIds: readonly ActivityId[] }
    | { kind: 'outside'; lineId: ActivityId }
  >;
  lookup(key: ActivityId): Promise<IndexEntry | undefined>;
  claims(): AsyncIterable<{
    key: ActivityId;
    lineId: ActivityId;
    home: LedgerId;
  }>;
}

/** The stored mapping of one line: its home and the revision-0 record its first claim proposed. */
interface IndexEntry {
  lineId: ActivityId;
  home: LedgerId;
  intent: LedgerRecord;
}
```

`claim` semantics: all keys unmapped → all map to `proposal`, stored with its intent → `claimed`. All mapped keys map to one line L whose canonical id is outside `scope` → `outside`, nothing changes. All mapped keys map to one line L inside `scope` → unmapped keys are added to L → `existing` with L's stored entry (not the proposal's). The scope check and the alias write are one atomic step, so a racing claim cannot make a handle attach keys to a line it may not write. Mapped keys map to two or more lines → `ambiguous`, nothing changes. The adapter must make `claim` atomic over the whole key set.

Alias lookup is a **live** operation (`source.line`, `correct`, `assign`). Reads at a cut address lines by canonical id only.

### 10.3 Routing and home ledgers

The composer supplies a **route table** when it builds the books: an ordered list of `(namespace prefix, LedgerId)` plus a default ledger. A namespace routes to the entry with the longest matching prefix, segment-wise: `a.b` matches `a.b` and `a.b.c`, not `a.bc`. The home of a line is the route of its canonical id's namespace, fixed in the index at first claim. It is never derived from the cost object. In this slice a namespace's home never changes (moving it is the Draft migration).

## 11. Cost-object directory port

The composer implements the directory. Core reads it and never writes it.

```ts
interface CostObjectDirectory {
  version(): Promise<number>; // increases whenever anything changes
  get(id: CostObjectId, atVersion: number): Promise<CostObjectInfo | undefined>;
  /** Parent at a directory version. */
  parentAt(
    id: CostObjectId,
    atVersion: number,
  ): Promise<CostObjectId | undefined>;
  /** Map hints to a cost object by event-time membership, as known at a directory version; undefined when nothing fits. */
  resolve(
    hints: readonly AttributionHint[],
    occurredAt: Instant,
    atVersion: number,
    source: SourceId,
  ): Promise<CostObjectId | undefined>;
}

interface CostObjectInfo {
  id: CostObjectId;
  createdAtVersion: number;
  retired: boolean;
  label?: string;
}
```

Directory rules core relies on (the in-memory directory in `/testing` enforces them; a composer's directory must too):

- Single parent, acyclic at every version.
- Cost objects are never deleted; retirement is a flag. A retired object still appears in reports for lines already posted to it.
- Versions are consecutive integers starting at 0; every change increments the version by exactly 1. Every version from 0 to the current one stays readable forever, and every query is answered for the version it names, so two calls with the same version agree.
- `resolve` uses event time, so a session reused across tasks is attributed to the task it belonged to when the usage happened, including on replay.

## 12. Handles

### 12.1 The books (composer's handle)

`createBooks({ ledgers, index, directory, routes, meters, clock })` returns `Books`:

- `source(authority): SourceContext` — the handle given to one evidence-source package (12.2);
- `assign(input)` — section 7;
- `cut(): Promise<ReportingCut>` — a current coherent cut (13.1);
- `report(cut, { asOf })` — section 13; `asOf` is required, so the same cut and options always give the same report;
- `line(id: ActivityId, cut)` and `lines(cut)` — effective views at a cut, by canonical id, with the same cut checks as `report`;
- `pendingLines()` — lines claimed but not committed (an observability metric; an unguarded `record`, `correct` or `assign` that reaches one completes it; a rejected guarded record does not).

### 12.2 The source context (evidence sources' handle)

```ts
interface SourceContext {
  readonly meters: MeterRegistry;
  readonly costObjects: Pick<CostObjectDirectory, 'get' | 'version'>; // read-only
  readonly clock: { now(): Instant };
  record(
    input: RecordInput,
    options?: { acceptIntent: (facts: ActivityFacts) => boolean },
  ): Promise<RecordResult>;
  correct(input: CorrectInput): Promise<LineView>;
  /** The effective view of one line now, by canonical id or alias. */
  line(id: ActivityId): Promise<LineView | undefined>; // undefined for unknown and pending lines
}
```

`authority` is `{ sources: SourceId[]; namespaces: string[] }`, chosen by the composer: the evidence sources this package speaks for and the activity namespaces it owns (a namespace covers its sub-namespaces). A handle can record and correct only activities in its namespaces, citing only its sources (`OutsideAuthority` otherwise), so one package cannot replace another's facts. The composer gives each package its own handle.

Line views include the original hints, allowing a source to detect conflicting
posting inputs without storing first-arrival state in effective facts.

An evidence source can record and correct what it observed. It cannot post to a cost object except through hints, assign, name, construct, enumerate or route ledgers, mint cost objects, or see funding state. No method holds, limits, chooses or steers.

_Crash safety for followers._ A follower records an activity first and advances its source cursor second. A crash between the two replays the same canonical id; `record` returns `existing`, or `created` if it completed the pending line.

## 13. Reporting

### 13.1 Cuts

A `ReportingCut` is `{ positions: Readonly<Record<LedgerId, number>>, directoryVersion: number }`, with one position for every ledger the books know.

- A cut is **valid** if it names exactly the books' ledgers, every position is an integer between -1 (the empty prefix) and that ledger's current head, and `directoryVersion` is an integer between 0 and the directory's current version. Anything else throws `InvalidCut`. Ledgers are append-only, so the records a valid cut includes never change afterwards.
- A valid cut is **coherent** if its `directoryVersion` is at least the largest `directoryVersion` among the records it includes; otherwise `IncoherentCut`. `report`, `line` and `lines` check both, in that order.
- `books.cut()` reads every ledger's head, then the directory version, so the cut it returns is valid and coherent.
- Because every version up to the current one is readable (section 11), a valid cut's directory version always names a snapshot.
- A cost object exists in a cut if `createdAtVersion ≤ cut.directoryVersion`.

_Note — causality across ledgers._ Heads are read one ledger at a time, so a cut may include a record appended to ledger Y after a record to ledger X that it does not include. Each line's records live in one ledger, so each line's view in a cut is a prefix of that line's history; across lines a cut is not causally ordered. A composer that needs a causally consistent report across ledgers uses one ledger or quiesces writers before `cut()`. The topology property (13.3) compares reports over cuts that include the same records.

_Note._ In this slice homes never change, so a cut needs no index version. The Draft migration will add one.

### 13.2 Trees

Reports use the tree at the cut's directory version (`as-of-cut`): one tree, parent links from `parentAt(id, cut.directoryVersion)`. History is restated when objects are reparented. Each effective line counts **once** at its effective destination and once in **every ancestor** of it, including lines posted directly to interior objects.

_Example._ Project P has $3 of direct overhead; workload W under P has $7. The report shows W = $7 and P = $10.

### 13.3 Totals

Malformed breakdown options, including null, sparse arrays, duplicate keys and non-string or non-NFC keys, throw `InvalidReportOptions`. Omission is allowed.

**Breakdown option: Proposed, pending confirmation.** `report(cut, { asOf, breakdown })` may request independent partitions by dimension key. `breakdown` is an array of unique NFC strings; omission or an empty array leaves the existing report shape unchanged. Each requested key yields buckets for direct and rolled-up totals of every listed object and for suspense. A bucket identifies either a present string value or an absent key with a distinct tag, so no value collides with absence. Buckets contain the same totals as above; suspense age statistics remain on suspense as a whole. Each line contributes to exactly one bucket per key, including when the key is absent. Buckets and keys are sorted deterministically. Adding all buckets for a key reproduces every corresponding total exactly, including unknown counts and all meter, currency, basis, pool and unit partitions. Effective facts and destinations at the cut determine membership.

For each cost object, a report gives **direct** totals (lines whose effective destination is the object) and **rolled-up** totals (direct plus all descendants):

- `lines`: count;
- `quantities`: per meter;
- `unknownQuantities`: per meter, the count of lines that list it in `unknownMeasurements`. When it is not zero, that meter's total in `quantities` is a lower bound; a meter that is only ever unknown has a count here and no entry in `quantities`;
- `money`: per (currency, basis);
- `unknownCost`: count of lines with unknown cost;
- `draws`: per (pool, unit);
- `unknownFunding`: count of lines with unknown funding.

A report lists every cost object that exists in the cut and has at least one line in its rolled-up totals.

Suspense is reported separately with the same totals plus `oldestOccurredAt` and a histogram of ages relative to a caller-supplied `asOf` instant (buckets: under 1 hour, under 1 day, under 7 days, older). Ages are measured from `occurredAt`.

**Without prices.** Nothing in a report requires a rate card or a currency. When no line is priced, `money` is empty, and `lines`, `quantities`, `unknownQuantities`, breakdowns and suspense, including its ages, are what they would be if the same lines, with the same measurements, were priced. (Pricing may need a derived meter, pricing.md section 4; its quantities appear only when the composer derives them.) `unknownCost` then counts every line, because core cannot tell a price nobody asked for from one that could not be found.

Totals are exact decimals. There is no rounding in reports; rounding happens only at presentation (pricing.md, section 5).

_Validation._ Property tests: (1) for the same history, reports over cuts that include every record are identical under the three topologies {one ledger; two ledgers split by namespace prefix; one ledger per namespace}; (2) each line counts once per ancestor; (3) suspense never appears in a subtotal; (4) no total ever mixes meters, currencies, bases or pool units; (5) replaying the full history into fresh books gives identical reports; (6) the same cut and options always give the same report, and two cuts that differ only in directory version give the restated tree that version prescribes; (7) invalid and incoherent cuts are rejected, including a position beyond a ledger's head; (8) replacing the cost of every measured line with unknown leaves everything in a report except `money` and `unknownCost` unchanged; (9) an unknown quantity is counted once per line at every level and never changes a sum.

## 14. Errors

Errors are instances of `AccountingError` with a stable string `code` and structured `details`. Codes in this slice: `InvalidId`, `InvalidDecimal`, `DivisionByZero`, `InvalidInstant`, `ScaleExceeded`, `NegativeQuantity`, `UnknownMeter`, `MeterConflict`, `InvalidActivity`, `InvalidRecord`, `UnknownCostObject`, `UnknownActivity`, `RevisionConflict`, `CorrectionKeyConflict`, `StaleEvidence`, `AssignmentConflict`, `OutsideAuthority`, `IncoherentCut`, `InvalidCut`, `InvalidRateCard`, `RateCardConflict`, `AmbiguousRate`, `RateCardNotEffective`, `ConversionConflict`, `UnknownCurrencyMinorUnits`. `ambiguous` from `record` is a result, not an error.

A guarded record whose still-pending initial intent fails its predicate throws
`RejectedIntent` before completing that intent.

## 15. Delivery order

1. **Crawl.** Sections 2 to 8 and 10 to 14, with `/testing` adapters and the property tests named in their Validation notes.
2. **Walk.** Merges and funding resolutions, after section 9's questions are answered here.
3. **Run.** Pricing (pricing.md), funding (funding.md), coverage, migration and as-incurred trees, one pull request each, each after its contract is Proposed.
