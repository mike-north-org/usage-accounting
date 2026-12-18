# Core accounting: `@usage-accounting/core`

Status: Proposed. Depends on [domain.md](domain.md). Pricing and funding are in [pricing.md](pricing.md) and [funding.md](funding.md).

## 1. Scope

The root entry point of `@usage-accounting/core` defines:

- identifiers, exact decimals, instants and meters (sections 2 to 4);
- activities and every record that changes their effective view: corrections, merges, assignments, funding resolutions, coverage (sections 5 to 10);
- the storage ports (ledger, identity index), routing and migration (section 11), and the cost-object directory port (section 12);
- the accounting context, the one write path that domain packages receive, and the books, the composer's handle for topology and reporting (section 13);
- reporting cuts and reports (section 14).

`@usage-accounting/core/testing` ships in-memory implementations of every port, a fake clock and a fake directory, so that consumers can test without durable storage. The in-memory adapters are full implementations of the port contracts, not stubs; core's own tests run against them.

**Out of scope.** Durable storage, the directory's contents, hint resolution policy, any decision (section 1 of domain.md), and anything specific to one evidence source or vendor. Core does not read files, the network, the environment or the system clock; every input arrives as an argument or through a port.

All operations that touch a port are asynchronous (`Promise`-returning). Pure helpers (decimal arithmetic, id parsing, report aggregation over already-read records) are synchronous.

## 2. Identifiers

Every identifier in the system is **namespaced**: `<namespace>:<local>`.

- `namespace`: one or more dot-separated segments, each matching `[a-z0-9][a-z0-9-]*`. Example: `agents.example-tool`.
- `local`: one or more characters, none of them whitespace or control characters. It may contain `:` and `/`.
- The namespace is everything before the **first** `:`.
- One owner per namespace. A source package owns the namespaces of the activities it records; a vendor package owns its rate-card and pool namespaces; the composer owns cost-object namespaces.

Typed ids are branded strings: `ActivityId`, `MeterId`, `CostObjectId`, `PoolId`, `LedgerId`, `RateCardId`, `SourceId`. Constructors validate and throw `InvalidId` with the offending value. Ledger ids are plain names chosen by the composer (`[a-z0-9][a-z0-9-]*`) and are not namespaced.

Ids that the caller supplies for idempotent records (correction keys, assignment ids, merge ids, resolution ids, coverage ids) are non-empty strings unique within their kind for a line; core does not interpret them.

*Validation.* Unit tests for valid and invalid ids of each kind; property test that `parse(format(ns, local))` round-trips.

## 3. Numbers and time

### 3.1 Exact decimals

`Decimal` is an immutable exact decimal: a `bigint` coefficient and a non-negative integer scale. There is no floating point anywhere in core's arithmetic.

- Parsing accepts the canonical string form `-?(0|[1-9][0-9]*)(\.[0-9]+)?` only. No exponent, no leading `+`, no surrounding whitespace. Anything else throws `InvalidDecimal`.
- `toString()` gives the canonical form with trailing fractional zeros removed (`"1.50"` → `"1.5"`, `"2.0"` → `"2"`, `"-0"` → `"0"`).
- Equality and comparison are by value (`1.5` equals `1.50`).
- Addition, subtraction and multiplication are exact. There is no general division. `divideToScale(a, b, scale, mode)` exists for presentation and conversions that declare a scale and a rounding mode.
- Rounding modes: `half-even`, `half-up`, `ceil`, `floor`, `down` (toward zero).

### 3.2 Instants

`Instant` is a UTC timestamp string `YYYY-MM-DDTHH:MM:SS(.fff)?Z` with millisecond precision at most. Constructors validate it is a real calendar time. Instants compare by time, not by string (`...:00Z` equals `...:00.000Z`); canonical form always has three fractional digits.

*Validation.* Property tests: decimal addition is associative and commutative; `a + b - b = a`; parse/format round-trips; sum of many values equals the sum computed in any order (no drift).

## 4. Meters

A `Meter` is `{ id: MeterId, unit: string, maxScale: number }`.

- `unit` is a free-form unit name (`tokens`, `minutes`, `requests`, `bytes`). It is descriptive; two meters with the same unit are still different meters.
- `maxScale` is the largest number of fractional digits a quantity of this meter may have (tokens: 0; minutes: 3).
- A `Quantity` is `{ meter: MeterId, value: Decimal }`. A value whose scale exceeds the meter's `maxScale` is rejected with `ScaleExceeded`; core never rounds a measurement. Negative quantities are rejected with `NegativeQuantity`; a measurement is an amount consumed.

The `MeterRegistry` holds the meters a context knows. Registering a meter identical to one already registered is a no-op; registering a different definition under the same id throws `MeterConflict`. Recording a measurement of an unregistered meter throws `UnknownMeter`.

## 5. Activities

An activity (ledger line) is one immutable record that something consumed metered resources.

### 5.1 Facts

The **facts** of a line are the part a correction replaces as a whole:

```ts
interface ActivityFacts {
  /** Provider evidence time: when the provider says the consumption happened. Orders split inference and ages suspense. */
  occurredAt: Instant;
  /** Where this activity was observed. At least one. */
  evidence: readonly EvidenceRef[];        // { source: SourceId; ref: string }
  /** At most one quantity per meter. May be empty only for an activity that is all cost (a reported charge with no metered quantity). */
  measurements: readonly Quantity[];
  /** Dimensions used for pricing and grouping: model, runner class, context tier. Keys and values are plain strings. */
  dimensions: Readonly<Record<string, string>>;
  cost: Cost;
  funding: Funding;
  /** How authoritative this evidence is; see 6.3. Non-negative integer. */
  evidenceRank: number;
}

type Cost =
  | { kind: 'priced'; amounts: readonly PricedAmount[] }   // one or more
  | { kind: 'unknown'; reason: string };

interface PricedAmount {
  amount: Decimal;            // exact, never rounded at storage
  currency: string;           // ISO 4217 code, or a namespaced pseudo-currency such as `vendor-x:credits`
  basis: 'reported' | 'estimate' | 'list' | 'included';
  rateCard?: { id: RateCardId; version: string };
}

type Funding =
  | { kind: 'drawn'; draws: readonly Draw[] }              // may be empty: nothing was drawn
  | { kind: 'unknown'; reason: string };

interface Draw {
  pool: PoolId;
  amount: Decimal;            // in the pool's unit; never converted by core
  unit: string;
  basis: 'reported' | 'inferred';
}
```

Rules:

- `basis` of a priced amount: `reported` is what the vendor charged; `estimate` is computed by us from a rate card; `list` is a list-price value of something paid another way; `included` means covered by an allowance at zero marginal cost. Several amounts may coexist (a list value and a reported charge) but at most one per (currency, basis).
- An empty `draws` array means nothing was drawn (a free activity). Unknown funding is `{ kind: 'unknown' }`, never an empty array.
- `amount` of a draw must be positive. At most one draw per (pool, unit).
- Facts never contain conversation text, prompts, file contents or credentials. Core cannot check this; it is a rule for every source package and is checked in their reviews.

### 5.2 Identity and posting

A line also has fields that facts do not replace:

- `id: ActivityId`: the canonical id. The line id **is** the canonical id.
- `aliases`: further `ActivityId`s that name the same activity (a fallback id and a later provider id). Aliases are claimed in the identity index with the canonical id (section 11).
- `posting`: where revision 0 was posted, fixed at record time: `{ kind: 'cost-object'; id }` or `{ kind: 'suspense'; hints }`. Later destinations come only from assignments (section 8).
- `hints: AttributionHint[]`: the attribution evidence the source supplied, kept on the line so a later assignment can be explained. `AttributionHint` is `{ kind: string; value: string; at: Instant }` with `kind` namespaced by its source (`source-x:session`).
- `homeLedger: LedgerId`, `directoryVersion: number`, `recordedAt: Instant` (from the context's clock): stamped by the context, never supplied by the caller.

### 5.3 Recording

`context.record(input)` where `input` is the facts plus `id`, optional `aliases`, and a posting request that is **either** an explicit `costObject: CostObjectId` **or** `hints: AttributionHint[]` (possibly empty).

1. Validate the input (ids, meters and scales, cost and funding shapes). Invalid input throws and claims nothing.
2. Resolve the posting:
   - explicit cost object: it must exist and not be retired in the directory's current version, else `UnknownCostObject`;
   - hints: `directory.resolve(hints, occurredAt)`. A cost object → posted there. `undefined` → posted to suspense with the hints.
3. Claim `{id} ∪ aliases` atomically in the identity index, proposing home ledger `route(namespace(id))` (section 11).
4. On `claimed` or `existing` with a mapping whose line has no revision 0 yet: `appendIfAbsent` revision 0 to the home ledger, keyed `(lineId, 0)`.
5. Return:
   - `{ status: 'created', line }` when this call appended revision 0;
   - `{ status: 'existing', line }` when revision 0 already existed (this is the replay case; the stored line is returned and nothing about it changes, even if the input facts differ). If the input brought new aliases, they were added to the line's mapping in step 3;
   - `{ status: 'ambiguous', lineIds }` when the key set maps to two or more different lines. Nothing is appended. The caller resolves it with a merge (section 7).

The existing line is returned in its **effective** form (section 9).

*Rationale.* "First arrival claims the id" keeps record idempotent and crash-safe. A richer representation that arrives second corrects the line (6.3); a thinner one arriving second is a no-op. Richer facts therefore always survive.

*Example — crash between claim and append.* A follower calls `record(a)`; the index claims `a` and the process dies before the append. On restart the follower replays from its cursor and calls `record(a)` again; the claim returns the existing mapping, step 4 appends revision 0, the result is `created`. A claim never retried leaves an orphan with no line; it is invisible to reports (which read ledgers) and is listed by `books.orphanClaims()`.

*Example — racing writers.* Two followers call `record(a)` concurrently. Both get the same mapping; `appendIfAbsent` lets exactly one append; the other gets `existing`.

## 6. Corrections

### 6.1 Contract

`context.correct({ lineId, revision, facts, correctionKey })` appends a full replacement of the line's facts as revision `revision`.

- `lineId` may be the canonical id or any alias; it is resolved through the identity index. Unknown → `UnknownActivity`.
- `revision` must equal the current highest revision + 1, else `RevisionConflict` with the current highest revision. Writers that race re-read and retry.
- Idempotent on `(lineId, revision)` with the same `correctionKey`: a replay returns the stored revision. The same `(lineId, revision)` with a different `correctionKey` is a `RevisionConflict`.
- A correction to an absorbed line (section 7) throws `LineAbsorbed` naming the survivor.
- Corrections are appended to the line's home ledger.
- A correction cannot change the id, aliases, posting or home ledger.

### 6.2 Effective facts

The effective facts of a line are those of its highest revision present at the cut.

### 6.3 Evidence rank

A correction whose `evidenceRank` is lower than the current effective revision's rank throws `StaleEvidence`. Equal rank is allowed (a price fix from the same source). Sources declare their ranks; a typical order is report snapshot < preview stream < transcript < provider-reported charge.

*Validation.* Property test: for any interleaving of corrections from several writers that each retry on `RevisionConflict`, the final effective facts equal those of the last successful append, and revision numbers are contiguous from 0.

## 7. Merges

When a source learns, after both were recorded, that two lines are the same activity, it appends `context.merge({ absorbed, survivor, mergeId })`.

- Both ids are resolved through the identity index to canonical line ids. If they resolve to the same line, the call is a no-op returning the line.
- The merge record is appended to the **absorbed** line's home ledger, idempotent on the absorbed line id: a second merge of the same absorbed line with the same survivor returns the existing record; with a different survivor it throws `MergeConflict`.
- A merge that would form a cycle (the survivor is already, directly or through a chain, absorbed into the absorbed line) throws `MergeCycle`.
- The identity index adds the absorbed line's keys to the survivor's key set, so later `record` calls with any of them return `existing` with the survivor.
- In every effective view and report, an absorbed line is excluded; a chain of merges resolves to its root survivor. Assignments and funding resolutions on the absorbed line no longer count.
- Core does not combine facts. After a merge, the source corrects the survivor with the combined authoritative facts.

**Survivor choice must be deterministic** so that every replay agrees. Each source documents a key precedence (for example, a provider's response id beats a locally derived fallback id); ties go to the lexicographically lower canonical id. Core provides `chooseSurvivor(a, b, precedence)` as a helper and does not enforce the choice.

*Validation.* Property test: for the arrival orders {fallback id first, provider id first, both concurrently, alias learned only after both were recorded}, the books end with exactly one effective line and identical report totals.

## 8. Assignments and suspense

`context.assign({ lineId, assignmentId, costObject })` moves a line to a cost object.

- Appended to the line's home ledger; idempotent on `(lineId, assignmentId)`; the same pair with a different cost object throws `AssignmentConflict`.
- The cost object must exist and not be retired at the directory's current version.
- The **effective destination** is the cost object of the last assignment in home-ledger order present at the cut; if there is none, the original posting (a cost object or suspense).
- There is no "assign to suspense". A line leaves suspense only by assignment and never returns to it.

**Suspense** is the set of effective lines whose effective destination is suspense. It is reported beside the cost-object tree, never inside a subtotal. Known overhead (work that belongs to a project but to no narrower object) is not suspense: the composer's resolver maps it to the project.

## 9. Funding resolutions and the effective view

`context.resolveFunding({ lineId, revision, resolutionId, draws })` settles a line whose funding is unknown.

- `revision` names the revision being resolved; that revision's funding must be `unknown`, else `NothingToResolve`.
- Appended to the home ledger; idempotent on `(lineId, resolutionId)`.
- It applies to the named revision and to every later revision whose `funding` is still deep-equal to the named revision's funding. A later revision that changes funding supersedes the resolution.
- If several resolutions apply, the last in ledger order wins.

The **effective view** of a line at a cut is: its effective facts (6.2), with funding replaced by the applicable resolution if any, its effective destination (8), and its absorbed status (7). Reports are computed from effective views only.

## 10. Coverage

Some activities are coarse (a usage report saying "scope S used N units between t1 and t2") and some are detailed (one line per call). When detailed sources fully observe a scope over an interval, the coarse lines for that scope and interval must leave the totals, or the same consumption is counted twice.

- A source declares coverage with `context.declareCoverage({ coverageId, source, scope, from, to })`: `source` fully observed `scope` (a namespaced string such as `source-x:thread/session-1`) over `[from, to)`. Coverage records are appended, idempotent on `coverageId`, to the ledger that is home for the source's namespace.
- Core provides the pure function `coverageResidual({ report, detailed, coverage })`:
  - `report`: a coarse line's quantity for one meter, its scope and its interval;
  - `detailed`: the total of that meter recorded by detailed lines for the same scope whose `occurredAt` falls inside the covered part of the interval;
  - `coverage`: the coverage records for that scope.
  It returns the residual quantity `max(0, report − detailed)` for the covered part plus the full report quantity attributed to any uncovered part (pro rata by duration, rounded **down** to the meter's scale, with the remainder kept in the uncovered part so the parts sum to the report), and a `conflict` flag when `detailed > report` for the covered part.
- The source then corrects the coarse line to the residual measurements, with cost re-priced and basis `estimate`. Late coverage simply produces another correction. Totals leave the books through corrections, never deletions.
- Core reports the count of lines whose latest residual computation flagged a conflict only if the source records it in the line's dimensions as `coverage-conflict: "true"`; core does not track it separately.

*Example.* A report says scope `s` used 100 tokens over [10:00, 12:00). Detailed lines for `s` recorded 70 tokens in [10:00, 11:00), and coverage exists for [10:00, 11:00) only. Covered part: report share = 50 (pro rata), detailed 70 → residual 0, conflict = true. Uncovered part: 50. The coarse line is corrected to 50.

*Validation.* Property test: for random overlap patterns, report totals equal detailed totals plus residuals, and never go negative.

## 11. Storage ports and topology

### 11.1 Ledger port

A ledger is an append-only sequence of records. The port:

```ts
interface LedgerPort {
  readonly id: LedgerId;
  /** Append unless a record with this key exists. Returns the stored record and its position, and whether this call appended it. Fails with LedgerSealed if the record's namespace is sealed. */
  appendIfAbsent(record: LedgerRecord): Promise<{ appended: boolean; position: number; record: LedgerRecord }>;
  /** Highest position, or -1 when empty. */
  head(): Promise<number>;
  /** Records with position in [from, to], in position order. */
  read(from: number, to: number): AsyncIterable<{ position: number; record: LedgerRecord }>;
  seal(namespace: string): Promise<void>;
  sealed(): Promise<ReadonlySet<string>>;
}
```

- Positions start at 0 and increase by 1 per appended record. A record, once appended, never changes.
- `LedgerRecord` is a discriminated union: `revision` (revision 0 is the line itself), `merge`, `assignment`, `funding-resolution`, `coverage`. Each has a **key** that `appendIfAbsent` deduplicates on: `revision` → `(lineId, revision)`; `merge` → absorbed line id; `assignment` → `(lineId, assignmentId)`; `funding-resolution` → `(lineId, resolutionId)`; `coverage` → `coverageId`.
- An adapter must make `appendIfAbsent` atomic with respect to concurrent callers.
- Records are plain data that round-trip through JSON (decimals and instants as canonical strings), so that durable adapters can store them without core-specific encoders. Core exports `encodeRecord` and `decodeRecord`.

### 11.2 Identity index port

The identity index maps every activity key (canonical id or alias) to its line, and every namespace to its home ledger.

```ts
interface IdentityIndexPort {
  /** Atomically claim a key set. */
  claim(keys: readonly ActivityId[], proposal: { lineId: ActivityId; home: LedgerId }): Promise<
    | { kind: 'claimed' | 'existing'; lineId: ActivityId; home: LedgerId }
    | { kind: 'ambiguous'; lineIds: readonly ActivityId[] }>;
  lookup(key: ActivityId): Promise<{ lineId: ActivityId; home: LedgerId } | undefined>;
  /** Add keys of an absorbed line to a survivor (used by merge). */
  join(absorbed: ActivityId, survivor: ActivityId): Promise<void>;
  /** Current version; increases on every home change. */
  version(): Promise<number>;
  /** Home ledger of a namespace at a version. */
  homeOf(namespace: string, atVersion: number): Promise<LedgerId>;
  /** Move a namespace's home; returns the new version. Used only by migration. */
  setHome(namespace: string, ledger: LedgerId): Promise<number>;
  claims(): AsyncIterable<{ key: ActivityId; lineId: ActivityId }>;
}
```

`claim` semantics: all keys unmapped → all map to `proposal.lineId` → `claimed`. All mapped keys map to one line L → unmapped keys are added to L → `existing` with L. Mapped keys map to two or more lines → `ambiguous`, nothing changes. The adapter must make `claim` atomic over the whole key set.

### 11.3 Routing and home ledgers

The composer supplies a **route table** when it builds the books: an ordered list of `(namespace prefix, LedgerId)` plus a default ledger. A namespace routes to the entry with the longest matching prefix (segment-wise: `a.b` matches `a.b` and `a.b.c`, not `a.bc`). The home of a line is the route of its canonical id's namespace, recorded in the index at first claim. It is never derived from the cost object, which assignments can change.

### 11.4 Migration

`books.migrateNamespace(namespace, target)` moves one namespace to another ledger:

1. Seal the namespace in the source ledger. Appends for that namespace then fail with retryable `LedgerSealed`; writers retry, which crash safety already covers.
2. Copy every record of that namespace from source to target with `appendIfAbsent`, in source order.
3. `setHome(namespace, target)`: one write, a new index version.
4. The source copy remains, sealed, and is no longer home.

A reporting cut carries an index version (section 13). A record counts only in the ledger that is home for its namespace at that version, so neither the copy made in step 2 before step 3, nor the source copy after it, is counted twice. Migration is idempotent and may be resumed after a crash at any step.

*Validation.* Property test: interleave random writes with a migration at random points; every cut taken at any moment shows each line exactly once, and the totals at the final cut equal those of the same history with no migration.

## 12. Cost-object directory port

The composer implements the directory. Core reads it and never writes it.

```ts
interface CostObjectDirectory {
  version(): Promise<number>;                         // increases whenever anything changes
  get(id: CostObjectId, atVersion: number): Promise<CostObjectInfo | undefined>;
  /** Parent at a directory version (as-of-cut trees). */
  parentAt(id: CostObjectId, atVersion: number): Promise<CostObjectId | undefined>;
  /** Parent effective at an event time, as known at a directory version (as-incurred trees). */
  parentAtTime(id: CostObjectId, at: Instant, atVersion: number): Promise<CostObjectId | undefined>;
  /** Map hints to a cost object by event-time membership; undefined when nothing fits. */
  resolve(hints: readonly AttributionHint[], occurredAt: Instant): Promise<CostObjectId | undefined>;
}

interface CostObjectInfo { id: CostObjectId; createdAtVersion: number; retired: boolean; label?: string }
```

Directory rules core relies on (the in-memory directory in `/testing` enforces them; a composer's directory must too):

- Single parent, acyclic at every version and every event time.
- Cost objects are never deleted; retirement is a flag. A retired object still appears in reports for lines already posted to it.
- `resolve` uses event time, so a session reused across tasks is attributed to the task it belonged to when the usage happened, including on replay.

## 13. Contexts

### 13.1 The books (composer's handle)

`createBooks({ ledgers, index, directory, routes, meters, clock })` returns `Books`:

- `context(): AccountingContext` — the object handed to domain packages;
- `cut(): Promise<ReportingCut>` — a current coherent cut;
- `report(cut, options?)`, `line(id, cut)`, `lines(cut)` — read views (section 14);
- `migrateNamespace(namespace, target)`;
- `orphanClaims()` — keys claimed with no revision 0 in their home ledger (an observability metric, not a repair).

### 13.2 The accounting context (domain packages' handle)

```ts
interface AccountingContext {
  readonly meters: MeterRegistry;
  readonly costObjects: Pick<CostObjectDirectory, 'get' | 'version'>;   // read-only
  readonly clock: { now(): Instant };
  record(input: RecordInput): Promise<RecordResult>;
  correct(input: CorrectInput): Promise<LineView>;
  merge(input: MergeInput): Promise<LineView>;
  assign(input: AssignInput): Promise<LineView>;
  resolveFunding(input: ResolveFundingInput): Promise<LineView>;
  declareCoverage(input: CoverageInput): Promise<void>;
  /** The effective view of one line now, by canonical id or alias. */
  line(id: ActivityId): Promise<LineView | undefined>;
}
```

A domain package cannot name, construct, enumerate or route ledgers, cannot mint cost objects, and sees no funding state (balances, windows). There is no method that holds, limits, chooses or steers.

*Crash safety for followers.* A follower records an activity first and advances its source cursor second. A crash between the two replays the same canonical id; `record` returns `existing`.

## 14. Reporting

### 14.1 Cuts

A `ReportingCut` is `{ positions: Record<LedgerId, number>, directoryVersion, indexVersion }`.

- Every record stores the directory version it was validated against (`directoryVersion` on the record).
- A cut is **coherent** if its `directoryVersion` is at least the largest `directoryVersion` among the records it includes. `report` on an incoherent cut throws `IncoherentCut`. `books.cut()` reads ledger heads first and the directory version after, so it is always coherent.
- A cost object exists in a cut if `createdAtVersion ≤ cut.directoryVersion`.

### 14.2 What is included

A record is included in a cut when its position in its ledger is at most the cut's position for that ledger **and** that ledger is home for the record's namespace at `cut.indexVersion`. Effective views (section 9) are built from included records only.

### 14.3 Trees

Two tree modes, chosen per report:

- `as-of-cut` (**default**): one tree, the parent links at `cut.directoryVersion`. History is restated when objects are reparented.
- `as-incurred`: each line walks the parent chain effective at its `occurredAt`, as known at `cut.directoryVersion`.

In both modes each effective line counts **once** at its effective destination and once in **every ancestor** of it, including lines posted directly to interior objects.

*Example.* Project P has $3 of direct overhead; workload W under P has $7. The report shows W = $7 and P = $10.

### 14.4 Totals

For each cost object, a report gives **direct** totals (lines whose destination is the object) and **rolled-up** totals (direct plus all descendants):

- `lines`: count;
- `quantities`: per meter;
- `money`: per (currency, basis);
- `unknownCost`: count of lines with unknown cost;
- `draws`: per (pool, unit), each split by basis (`reported`, `inferred`);
- `unknownFunding`: count of lines with unknown funding.

Suspense is reported separately with the same totals plus `oldestOccurredAt` and a histogram of ages relative to a caller-supplied `asOf` instant (buckets: < 1 h, < 1 day, < 7 days, older).

Totals are exact decimals. There is no rounding in reports; rounding happens only at presentation (pricing.md, section 4).

*Validation.* Property tests: (1) report totals are identical under the three topologies {one ledger; two ledgers split by namespace prefix; one ledger per namespace} for the same history; (2) each line counts once per ancestor; (3) suspense never appears in a subtotal; (4) no total ever mixes meters, currencies, bases or pool units; (5) replaying the full history into fresh books gives identical reports; (6) incoherent cuts are rejected and coherent cuts at the same positions give identical reports.

## 15. Errors

Errors are instances of `AccountingError` with a stable string `code` and structured `details`. Codes: `InvalidId`, `InvalidDecimal`, `InvalidInstant`, `ScaleExceeded`, `NegativeQuantity`, `UnknownMeter`, `MeterConflict`, `InvalidActivity`, `UnknownCostObject`, `UnknownActivity`, `RevisionConflict`, `StaleEvidence`, `LineAbsorbed`, `MergeConflict`, `MergeCycle`, `AssignmentConflict`, `NothingToResolve`, `LedgerSealed` (retryable), `IncoherentCut`. `ambiguous` from `record` is a result, not an error.

## 16. Delivery order

1. Ids, decimals, instants, meters; ledger and identity ports with in-memory adapters; record, correct, assign, merge, resolveFunding; cuts and reports in both tree modes; the property tests of sections 5 to 9 and 14.
2. Pricing entry point (pricing.md).
3. Funding entry point (funding.md).
4. Coverage (section 10) and migration (section 11.4) with their property tests.

Each step is one pull request, reviewed against this spec.
