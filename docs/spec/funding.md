# Funding: `@usage-accounting/core/funding`

Status: **Proposed**, with names and the defaults in section 11 awaiting the maintainer. No code is written against this document until they are confirmed.

Depends on [core.md](core.md).

## 1. Scope

**Funding is the sources that consumption can draw from**; accounting is what was consumed and by which cost object. This entry point:

- records what is known about pools: their windows, grants, resets and readings;
- works out, when read, which pools each ledger line drew from and how much;
- reports draws per pool, window and cost object, and says plainly what it could not work out.

It never writes the ledger. It exposes no limit, hold, pace, forecast or choice of pool.

A pool can hold any resource. Its unit may be a currency, minutes, requests, percent of an allowance, or hours of a person's time. Nothing here requires money or a rate card.

It is a separate entry point with its own store, so an accounting consumer that imports only the root never sees balances or windows.

**Out of scope.** What a subscription costs to buy (that is an activity with a cost, recorded in the books), fitting an unpublished rate from readings, and predicting future use.

## 2. Two ideas the rest follows from

**Inferred funding is computed when read, never stored.** The ledger holds evidence: what was measured, and any draw the provider itself reported. Everything inferred is a pure function of the lines at a cut, the funding facts at a cut, and versioned rules. A late job therefore changes the next report without correcting any line, and no cut can show half of a revised split. Settling one line by hand, for example from an invoice, is a correction of the line with a reported draw, through a source handle. `books.report` knows only what is on the lines, so it still counts inferred lines under `unknownFunding`.

**A draw we cannot size or place is reported as unresolved, not guessed.** Vendors often publish a percentage but not how much of it one request used, and some usage of an account is never visible to us. Both leave a known part and an unknown part; the known part is kept.

## 3. Concepts

### 3.1 Pools

```ts
interface Pool {
  id: PoolId;
  kind: 'allowance' | 'balance' | 'open';
  unit: string;
  maxScale: number;
  overshoots?: true; // allowance pools only: the provider accepts a request whenever anything is left, even if it uses more
}
```

- **allowance**: capacity that belongs to a window and does not carry over (a weekly subscription allowance, a month's included CI usage).
- **balance**: capacity added by grants, which carries over until used or expired (prepaid or promotional credit).
- **open**: no capacity; usage is billed afterwards (paid overflow on an invoice).

**One pool per drawing rule.** Usage that may draw from different capacity has different pools. An allowance that only one model uses is its own pool beside the general one. Credit that applies only to some usage is its own pool.

A pool's definition never changes. An identical repeat is a no-op; a different definition under the same id throws `PoolConflict`.

### 3.2 Facts about a pool

```ts
interface Window {
  // allowance pools only
  start: Instant; // inclusive
  end: Instant; // exclusive, after start
  capacity?: Decimal; // absent when the provider does not publish it
}

interface Grant {
  // allowance and balance pools
  origin: 'purchase' | 'promotion' | 'refund' | 'other';
  amount?: Decimal; // positive; absent when unknown
  effectiveFrom: Instant;
  expiresAt?: Instant; // exclusive; balance pools only
}

interface Reset {
  // allowance pools only
  at: Instant;
  schedule: 'kept' | 'moved';
  capacity?: Decimal; // only when it differs from the window it interrupts
}

interface Exhausted {
  // allowance and balance pools; the provider said nothing was left, not merely that one request was refused
  at: Instant;
}

interface Reading {
  // allowance and balance pools
  observedAt: Instant;
  coversThrough?: Instant; // usage billed up to and including this instant is reflected; absent when unknown
  measure: 'used' | 'remaining' | 'used-fraction'; // a fraction is 0 to 1
  value: Decimal;
}

interface FullyObserved {
  // the composer's statement that every draw on the pool in this period is on a ledger line whose arrangement binds the pool
  from: Instant; // inclusive
  to?: Instant; // exclusive
}
```

None of these is a draw. A reading is what a provider showed; it is never changed to match the ledger, nor the ledger to match it.

### 3.3 Recording facts

```ts
interface FundingFact {
  pool: PoolId;
  kind:
    'window' | 'grant' | 'reset' | 'exhausted' | 'reading' | 'fully-observed';
  factId: string; // unique for (pool, kind, provenance.source)
  revision: number; // from 0, contiguous
  body:
    | Window
    | Grant
    | Reset
    | Exhausted
    | Reading
    | FullyObserved
    | { withdrawn: true };
  provenance: {
    source: SourceId;
    method: 'provider-api' | 'provider-log' | 'provider-document' | 'manual';
    enteredBy?: string; // required when manual; an opaque label chosen by the composer
    evidence?: string; // opaque reference, such as a path to a screenshot
  };
}
```

- Facts are append-only. A mistake is fixed by the next revision, or withdrawn by a revision whose body is `{ withdrawn: true }`. The effective fact at a cut is its highest included revision.
- A fact's key is (pool, kind, source, factId), so two sources never revise each other's facts by accident. Fact keys order by those fields in turn, by UTF-16 code unit. Two sources that record the same grant record two grants; the composer decides which source to use.
- An identical repeat of a revision, body and provenance alike, is a no-op; different content for the same revision throws `FactConflict`. A revision other than the next one throws `RevisionConflict`.
- Each record is stamped `recordedAt` from the injected clock. The stamp is not part of the comparison.
- Validation happens before any write: `UnknownPool`; `ScaleExceeded` for an amount finer than the pool's `maxScale` (fractions are exempt); `InvalidFundingFact` for a fact its pool kind does not take, an empty interval, a non-positive grant, a negative capacity or reading, a body that does not match its kind, or a manual fact without `enteredBy`.

**Facts seen only in a vendor's UI** use the same call with method `manual`. They are not evidence of an activity and not an adjustment to the books, so they need no third mechanism:

| What a person saw                               | Recorded as                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------- |
| A usage limit was reset                         | `Reset` on every pool it restored                                         |
| Promotional or goodwill credit                  | `Grant`, origin `promotion`, with its expiry, on the pool it applies to   |
| Extra allowance added to the current window     | `Grant` on the allowance pool                                             |
| A plan change that starts a fresh allowance     | `Reset` with the new capacity                                             |
| A plan change that takes effect at the next one | the next `Window`, with the new capacity                                  |
| A partial restoration of unknown size           | `Grant` without an amount; capacity is unknown for the rest of the window |
| A cut to the current capacity that keeps usage  | the `Window` revised to have no capacity, since one window has one size   |

## 4. Windows in effect

Recorded windows say what was scheduled. The **effective windows** of an allowance pool at a cut are computed from them:

1. Order the pool's windows by start. Windows with the same start and the same body count once. If they differ, there is one window with that start, the earliest end and an unknown capacity, and a problem is reported (section 8). A window that ends after the next one starts is cut short there; both then have unknown capacity, and a problem is reported. For this step, a window with a `moved` reset strictly inside it ends at the first such reset, so the new schedule's window does not overlap it.
2. Apply resets in time order. A reset strictly inside a window ends that window at `reset.at`.
   - `kept`: a new window begins at `reset.at` and runs to the original end, with the reset's capacity if given, otherwise the capacity of the window it interrupted.
   - `moved`: nothing follows until the next recorded window starts. The caller records that window when it is known, and withdraws recorded windows of the old schedule that will not happen.
   - Resets at the same instant count once. If they differ, the window still ends there, any `moved` wins, a following window has unknown capacity, and a problem is reported.
3. A reset at the exact start of a window, or outside every window, changes nothing.

Gaps are allowed: a window that opens with the first request leaves idle time between windows.

An effective window is named by its pool and start. Everything is placed by one rule: **an instant belongs to the window whose `[start, end)` contains it.** For a line, the instant is its billing time (5.2); for a grant, `effectiveFrom`; for an exhaustion, `at`; for a reading, `coversThrough`, or `observedAt` when that is absent. A reading without `coversThrough` is shown but proves nothing. A reader that records a window's closing figure uses the window's last millisecond.

A grant to an allowance pool lapses with its window, including when a reset ends that window.

_Rationale._ Vendors differ on whether a reset moves the schedule. As of December 2026 [one](https://support.claude.com/en/articles/17007452) keeps the usual weekly reset time, and [another](https://help.openai.com/en/articles/20001507-paid-weekly-work-and-codex-rate-limit-resets) starts a new week with the first request after the reset.

_Example._ A weekly window runs Monday to Monday with capacity 100. A reset is recorded for Thursday 12:00, `kept`. There are now two windows: Monday to Thursday 12:00, and Thursday 12:00 to Monday, each with capacity 100. A line billed at exactly Thursday 12:00 belongs to the second.

## 5. Arrangements and rules

### 5.1 Arrangement: the composer's declaration of what pays

```ts
interface Arrangement {
  id: string;
  applies: readonly {
    namespaces: readonly string[]; // of the line's canonical id; each covers its sub-namespaces (core.md 10.3)
    dimensions?: Readonly<Record<string, string>>; // all must equal the line's
    hints?: readonly { kind: string; value: string }[]; // all must be on the line
  }[]; // the line must match at least one
  effectiveFrom: Instant; // inclusive, compared with the line's occurredAt
  effectiveTo?: Instant; // exclusive
  rule: { id: string; version: string };
  pools: Readonly<Record<string, PoolId>>; // role in the rule -> pool
  provenance: FundingFact['provenance'];
}
```

An arrangement says who pays for a set of lines. Only the composer declares one. It is stored, stamped, revised and withdrawn like a fact, keyed by its id, so who declared a change of plan or payer, and when, can be read back. Declaring one that names an unknown pool, an unknown rule or an unknown role, binds a role to a pool with another unit, or binds two roles to one pool throws `InvalidArrangement`.

A role left unbound means the account has no such pool, for example no prepaid credit. Its parts are dropped from every demand, and so is a tier left with none.

A line that matches no arrangement is unresolved with no pools, reason `no-arrangement`. A line that matches two is unresolved across every pool either binds, reason `ambiguous-arrangement`; core does not pick one.

### 5.2 Rule: the vendor's billing order

```ts
interface FundingRule {
  id: string;
  version: string; // (id, version) names one immutable behaviour
  roles: readonly { name: string; unit: string }[]; // such as 'included' in 'USD'
  demand(line: LineView): Demand | undefined;
}

interface Demand {
  billedAt: Instant; // when the provider counts this usage
  sequence?: number; // the provider's own order among lines billed at the same instant; a non-negative safe integer
  tiers: readonly (readonly DemandPart[])[]; // in the order billing consumes them
}

interface DemandPart {
  role: string;
  amount?: Decimal; // positive, in the role's unit; absent when the provider does not publish it
}
```

- **Pools in one tier are drawn together.** A request may count against a five-hour allowance, a weekly one and a model's own weekly one at the same time. When a tier cannot take the usage, the next tier does.
- An empty `tiers` means the usage draws nothing (a CI job the vendor does not charge for). `undefined`, or a demand whose every tier was dropped, means the rule does not cover this line: unresolved across every pool the arrangement binds, reason `not-covered-by-rule`.
- The billing time of a line is its demand's `billedAt`. Where there is no demand, it is the line's `occurredAt`.
- `demand` is pure and synchronous: it sees one line and returns data. It must not read a clock or any state.

### 5.3 Authority

- A vendor package names only **roles**. Which pool a role means is in the composer's arrangement, so a package cannot attribute usage to a pool it was not given.
- `funding.recorder({ sources, pools })` is the handle a reader gets. It can record facts only for those pools and cite only those sources; anything else throws `OutsideAuthority`. It cannot define pools, declare arrangements or state that a pool is fully observed. It can revise only facts whose source is its own. The composer's own `record` has no such restriction, and is where manual entries go.
- A draw reported on a line counts only if the line's arrangement binds that pool.

## 6. Working out draws

### 6.1 Result

```ts
interface LineFunding {
  activity: ActivityId;
  arrangement?: string;
  rule?: { id: string; version: string };
  billedAt: Instant;
  draws: readonly {
    pool: PoolId;
    amount: Decimal;
    unit: string;
    basis: 'reported' | 'inferred';
  }[];
  unresolved: readonly {
    pools: readonly PoolId[]; // may have been drawn on; none when nothing is known. Only the reason 'amount-not-published' means the pool certainly was
    amount?: Decimal; // when known
    unit?: string; // present with amount
    reason: string;
  }[];
}
```

`unresolved` empty means funding is fully known. Amounts in different pools are never added: usage that counts against a five-hour and a weekly allowance is one draw on each.

### 6.2 Order

There is one demand per ledger line, keyed by its canonical id; aliases never add a second. The order in which lines arrived never matters.

A line is **earlier** than another if its `billedAt` is earlier, or if both have the same `billedAt` and a `sequence`, and its sequence is lower. Otherwise two lines billed at the same instant are **tied**: the provider's order is unknown, and no order is assumed. Where output needs a listing order, ties go by canonical id, by UTF-16 code unit.

### 6.3 Bounds on what each pool could take

For a line billed at `t`, each pool in a tier has a **low** and a **high** bound on what it could still take. High counts only draws that are certain; low also counts every draw that is merely possible.

An amount is **available** at `t` if that much is left then, and drawing it would leave every reported draw in that pool that is later or tied as fully covered as it was without it. Three amounts follow, none below zero:

- **high**: the largest available amount after the certain draws of earlier lines;
- **tied high**: the same, after also taking every tied inferred line's amount for this pool;
- **low**: the same as tied high, after also taking earlier lines' possible draws.

A tied line counts by its demand alone, never by its result: the amount of its part for this pool. An earlier line that was placed whole and left unresolved counts the same way, as a possible draw on each pool it names. A part without an amount is an unknown amount (rule 2 below). Draws at one instant are applied with reported ones first. An inferred draw beyond what is left is dropped, unless the pool overshoots.

For a pool that overshoots, reported draws of later lines are ignored, those of tied lines count against low only, and any draw beyond what is left is taken from the next grant in the window.

Capacity is:

- **open**: unlimited, so low and high are both unlimited;
- **allowance**: the window's capacity, plus each grant from its `effectiveFrom` to the window's end;
- **balance**: each grant from its `effectiveFrom` until it expires. A draw uses the grant that expires soonest first (one with no expiry last), then the earliest `effectiveFrom`, then the lowest fact key (3.3). A reported draw beyond what is left is taken from the next grant to take effect.

Then, in this order:

1. **Unknown.** If there is no window at `t`, high and tied high are unlimited and low is 0. The same holds if the capacity, or a grant in effect, is unknown. Any other grant of unknown amount, such as one that has expired or has yet to take effect, counts as unlimited when computing high and tied high, and as zero when computing low.
2. **Unsized earlier draws.** If an earlier line in the same window (or balance pool) drew or may have drawn an unknown amount, or a tied line's demand has a part for the pool without an amount, low is 0. A line unresolved as `ambiguous-arrangement`, `not-covered-by-rule`, `invalid-draw` or `invalid-demand` may have drawn an unknown amount on every pool it names. One with `no-arrangement` drew on no fully observed pool, by the meaning of that fact.
3. **Usage we cannot see.** Another repository, a web session or a teammate may have drawn on the pool. Low is 0 unless the pool's `FullyObserved` facts, taken together, cover it from the start of the window (for a balance pool, from its first grant) through `t`.
4. **Exhaustion.** An `Exhausted` fact in the same window (or balance pool) **before** `t`, with no grant effective from that instant through `t`, makes all three 0.
5. **Headroom.** A reading in the same window whose `coversThrough` is at or after `t`, with no grant effective after `t` and up to `coversThrough`, proves the pool did not run out at `t` if it shows something left: `remaining` above 0, `used-fraction` below 1, or `used` below the known total of the window's capacity and the grants in effect at `coversThrough`. For a sized demand (6.4), low becomes equal to tied high. For a demand placed whole it proves the usage fitted only if the pool overshoots; otherwise too little may have been left for it. For a balance pool the same applies without a window. A displayed fraction of 1 proves nothing, because displays round.

A pool with both headroom and exhaustion for `t` is a **conflict**. For a sized demand, so is a pool with headroom whose high is less than both the least amount reaching the tier and the low of every other pool in the tier that has no headroom. A conflict counts only in a tier that some of the amount may reach. The line is then unresolved for its whole amount, across that tier and later ones, plus any earlier tier it may have drawn on; reason `conflicting-evidence`.

### 6.4 Placement

Take the first that applies: the line has no single arrangement (5.1); it reports its own draws; its rule gives no demand (5.2); its demand is placed as below.

**Reported.** If the line's own funding is `drawn`, those are its draws, basis `reported`, and nothing is inferred. An empty list means nothing was drawn. A source reports `drawn` only when it has the provider's complete list (core.md 5.1); otherwise it reports `unknown`. If any draw names a pool its arrangement does not bind, has the wrong unit, or exceeds the pool's scale, none of the line's draws reach a balance: the line is unresolved across every pool its arrangement binds, reason `invalid-draw`.

**Inferred, sized.** A demand is sized when every part of every tier has the same amount `x` and unit and none of its pools overshoots. It can be divided between tiers. Two bounds are carried from tier to tier: the least and the most that reaches it, both `x` at the first.

For each tier, let `low`, `tied high` and `high` be the smallest of each among its pools. The tier takes

- at least `min(least, low)`, or `min(least, tied high)` in the last tier when all its allowance pools have a window, since nothing else could have taken it;
- at most `min(most, high)`.

It passes on at least `least − min(least, high)` and at most `most − min(most, low)`.

What a tier takes at least is **certain**: an inferred draw on each of its pools. The difference up to the most is **possible**, and counts only against low for later lines. Whatever of `x` is not certain in some tier is one unresolved entry with that amount, naming every pool with a possible draw. Its reason is `capacity-exceeded` if some amount certainly passes the last tier, otherwise `not-evidenced`.

**Inferred, not sized.** Any other demand is placed whole or not at all. Take the first tier that has a conflict, or in which no pool has a high of 0. If it has a conflict, the line is unresolved, without an amount, across this tier and later ones, reason `conflicting-evidence`. Otherwise the line drew on that tier if every allowance pool in it has a window, no part's amount is above its pool's tied high (a pool that overshoots is exempt), and one of these holds:

- it is the last tier;
- every pool is open, or has a low of at least the part's amount, or overshoots and has headroom or a low above 0.

Each pool then gets an inferred draw where its part has an amount, or an unresolved entry naming only that pool, reason `amount-not-published`. Otherwise the line is unresolved, without an amount, across this tier and later ones, reason `not-evidenced`. If there is no such tier, it is unresolved with no pools, reason `capacity-exceeded`.

### 6.5 Examples

All names and numbers are invented.

**Included usage, then paid.** Pool `ci:included` is an allowance with capacity 10 USD for the month, declared fully observed; `ci:paid` is open, in USD. Job A (billed 10:00, 6 USD) and job B (10:05, 6 USD) arrive B first.

| Lines at the cut                     | A          | B                  | C          |
| ------------------------------------ | ---------- | ------------------ | ---------- |
| A and B                              | included 6 | included 4, paid 2 |            |
| then C arrives (billed 09:55, 3 USD) | included 6 | included 1, paid 5 | included 3 |

No line was corrected. A report at the earlier cut still gives the first row.

**The same pool, not fully observed.** Only A is recorded. Other usage may have emptied the pool first, so A is 6 USD unresolved between included and paid. A closing reading then shows 8 of 10 used. The pool never ran out, so A is included 6, and the report shows 2 USD of usage it never saw. Had A and B both been recorded, their 12 USD could not fit under that reading, so B would be `conflicting-evidence`.

**A subscription.** Tier one is a five-hour and a weekly allowance, both in percent with unpublished rates, and both overshoot; tier two is a prepaid balance. A reading covering usage through 14:00 shows both below 100%. A request billed at 13:00 drew on both allowances, amounts unknown. A request at 15:00, with no later reading, is unresolved across all three pools. If the account has no second tier, both requests drew on the allowances.

_Rationale._ The bounds hold only if the recorded facts are right. An unrecorded reset or credit makes high too low, and usage may then be inferred as paid that was not; `unaccounted` and `conflicting-evidence` are how that shows.

_Rationale._ Included CI usage is not always minutes: as of December 2026 GitHub [states it as a money amount](https://docs.github.com/en/billing/concepts/product-billing/github-actions) shared by several products, with no product taking priority. That is why the unit is free-form and why unseen usage matters.

## 7. Reading

```ts
interface FundingCut {
  books: ReportingCut;
  funding: number; // position in the funding store; -1 when empty
}

interface FundingContext {
  // the composer's handle
  definePool(pool: Pool): Promise<void>;
  declareArrangement(a: Arrangement, revision: number): Promise<void>;
  withdrawArrangement(
    id: string,
    revision: number,
    provenance: FundingFact['provenance'],
  ): Promise<void>;
  record(fact: FundingFact): Promise<void>; // any pool and source, including manual entries
  recorder(authority: {
    sources: readonly SourceId[];
    pools: readonly PoolId[];
  }): FundingRecorder; // { record(fact: FundingFact): Promise<void> }

  cut(): Promise<FundingCut>;
  line(id: ActivityId, cut: FundingCut): Promise<LineFunding | undefined>;
  /** Every revision of every fact about a pool, with provenance and recordedAt. */
  facts(id: PoolId, cut: FundingCut): Promise<readonly RecordedFact[]>;
  /** Every revision of every arrangement, with recordedAt. */
  arrangements(cut: FundingCut): Promise<readonly RecordedArrangement[]>;
  /** The effective windows of an allowance pool, by start. */
  windows(id: PoolId, cut: FundingCut): Promise<readonly EffectiveWindow[]>;
  pool(id: PoolId, at: Instant, cut: FundingCut): Promise<PoolState>;
  report(id: PoolId, at: Instant, cut: FundingCut): Promise<PoolReport>;
  problems(cut: FundingCut): Promise<readonly Problem[]>;
}
```

`createFunding({ store, books, directory, rules, clock })` returns it. `books` needs only `cut` and `lines` (core.md 12.1), and `directory` only `get` and `parentAt` (core.md section 11), for the tree. `RecordedFact` is a `FundingFact` with its `recordedAt`, and `RecordedArrangement` the same for an arrangement revision or withdrawal; `EffectiveWindow` is `{ start, end, capacity? }`. `rules` are the vendor rules the composer supplies.

**Cuts and instants are different questions.** The cut fixes what was _known_; `at` picks the moment _asked about_. "What was left on Tuesday noon, as we knew it then" and "as we know it now" are the same `at` with two cuts. A grant recorded later with an earlier effective date changes only cuts that include it. A cut outside the store's range throws `InvalidCut`; the books part is checked as in core.md 13.1. A cut needs no rule for the order of its two reads, because nothing in one store refers to a position in the other.

The same cut, arguments and rule versions always give the same answer. A cut that refers to a rule version the caller did not supply throws `UnknownRule`.

### 7.1 Pool state at an instant

```ts
interface PoolState {
  window?: { start: Instant; end: Instant };
  capacity?: Decimal; // with every grant effective at or before `at`; absent when unknown, and for open pools
  drawn: Decimal; // reported and inferred draws billed at or before `at`
  expired?: Decimal; // balance pools: the unused part of grants that had expired; absent when one of them has an unknown amount, or either count below is not zero
  unresolvedLines: number; // lines up to `at` with an unresolved entry naming this pool, of known amount or not
  unplacedLines: number; // lines up to `at` unresolved with no pools; they may belong to any pool
  reading?: Reading;
  unaccounted?: Decimal;
}
```

- All amounts cover the window up to `at`; for balance and open pools, everything up to `at`. When `at` is in no window of an allowance pool, `window` and `capacity` are absent and the counts and `drawn` are zero.
- **Overdraft.** Reported draws are never clamped. When they exceed capacity, `drawn` is larger than `capacity` and the problem `overdrawn` is reported. In an allowance the excess ends with the window.
- `reading` is the one for this window with the latest `coversThrough` (or `observedAt` when absent) at or before `at`; ties go to the later `observedAt`, then the higher fact key.
- `unaccounted` is what that reading says was used, less what the ledger drew, both as at `coversThrough`. A `remaining` reading is turned into usage with the capacity, less expired credit, at that instant; a `used-fraction` is multiplied by the capacity. It is present only when `coversThrough` is given, both sides are known in the pool's unit, and both counts of unresolved lines are zero up to then. Positive means usage we never saw; negative means the ledger or a fact is wrong. It is shown and never booked.

There is no `remaining` field: capacity less recorded draws would look like a balance while ignoring usage we cannot see. The provider's own figure is `reading`.

### 7.2 Pool report

`report` answers "how much of this window has been drawn, by which cost objects". It covers the whole effective window containing `at`, or for balance and open pools all lines billed at or before `at`:

```ts
interface PoolReport {
  state: PoolState; // at the last instant covered
  costObjects: readonly {
    id: CostObjectId;
    direct: PoolTotals;
    rolledUp: PoolTotals; // as in core.md 13.2
  }[];
  suspense: PoolTotals;
  rules: readonly { id: string; version: string }[]; // that were used
  problems: readonly Problem[]; // section 8
}

interface PoolTotals {
  drawn: { reported: Decimal; inferred: Decimal };
  lines: number; // with a draw on the pool, or an 'amount-not-published' entry for it
  quantities: readonly Quantity[]; // of those lines, one per meter
  possible: { lines: number; quantities: readonly Quantity[] }; // lines with any other unresolved entry naming it, and not in `lines`
}
```

When `at` is in no window of an allowance pool, the report has the state at `at` and is otherwise empty.

When a provider publishes only a percentage, `drawn` is zero and `quantities` still shows each task's tokens in the window, beside the provider's reading. Splitting the percentage by those tokens would be an estimate, and is left to the reader of the report.

## 8. Problems

A bad fact or line must not stop a report or vanish from it. `report` returns the problems in its period, and `problems(cut)` all of them, as `Problem`: `{ reason, pool?, activity?, factId? }`. Reasons are `invalid-draw`, `ambiguous-arrangement`, `overlapping-windows`, `conflicting-resets`, `conflicting-evidence`, `no-window` (a line whose arrangement names an allowance pool with no window at its billing time), `overdrawn`, and `invalid-demand` (a rule that threw, named an unknown role or one role twice, or gave a non-positive or over-scale amount, or an invalid `billedAt` or `sequence`; the line is unresolved, with that reason, across every pool its arrangement binds). Errors are thrown only for the caller's own mistakes: an invalid argument, cut, or write.

Error codes this entry point adds to `AccountingError`: `PoolConflict`, `FactConflict`, `UnknownPool`, `InvalidFundingFact`, `InvalidArrangement`, `UnknownRule`. It reuses `RevisionConflict`, `ScaleExceeded`, `OutsideAuthority` and `InvalidCut`.

## 9. Store port

One append-only sequence with the same shape and trust as the ledger port (core.md 10.1): `appendIfAbsent`, `head`, `read(from, to)`. Records are pools, keyed by id; facts, keyed by fact key and revision; and arrangements, keyed by id and revision. Records are plain data that round-trip through JSON. `/testing` ships an in-memory adapter.

An implementation may cache computed splits. A cached answer must equal a computed one.

## 10. Validation

Property tests:

1. Results do not depend on the order in which lines and facts arrived.
2. For a sized demand, inferred draws across tiers plus the unresolved amount equal the demand.
3. In every window, inferred plus reported draws never exceed capacity plus grants, unless reported draws alone do or the pool overshoots. This holds even when the recorded facts contradict each other.
4. A read at a cut gives the same answer after any later write.
5. **Soundness.** Generate a full history and bill it exactly. Then hide some lines, sizes, capacities and readings, and declare pools fully observed only where that is true. All grants, resets and window times that happened are recorded; a capacity or grant amount may be missing. Include tied lines billed in random order, and pools that overshoot. Every inferred draw is at most what the full history billed to that pool for that line. Unresolved entries name every pool that took the rest, except for lines with no arrangement.
6. A line counts once per pool and once per ancestor.
7. Recording a reset late gives the same result as recording it on time.
8. A package handle can never change a pool, or a fact from a source, outside its authority.

Acceptance test: two tasks share an allowance window; the pool report gives each task's draws, the reading last seen, and the lines it could not place.

## 11. Waiting for the maintainer

| Item                                                                          | Used meanwhile                    |
| ----------------------------------------------------------------------------- | --------------------------------- |
| New names: `arrangement`, `role`, `unresolved`, `unaccounted`, fully observed | as written                        |
| Pool kinds: `allowance`, `balance`, `open`; the flag `overshoots`             | as written                        |
| Refills and refunds recorded as grants, not as separate pool events           | one `Grant` with an `origin`      |
| Assume unseen usage exists unless told otherwise                              | yes; `FullyObserved` turns it off |
| Credit that expires soonest is used first                                     | yes, when the vendor is silent    |
