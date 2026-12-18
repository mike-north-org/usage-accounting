# Funding: `@usage-accounting/core/funding`

Status: **Draft.** Intent is recorded here; the contract is not settled and must not be implemented until this document is Proposed. Review found these open questions, which the next revision must answer:

- Reads at a cut: a funding-store position in the read contract, so `remaining` at a cut cannot change when a backdated grant arrives later.
- Which window a posted draw belongs to (billing time vs `occurredAt`), and how grants, expirations and events at window boundaries count.
- Partial capacity: represent a known partial draw plus an unknown remainder instead of hiding the known part; a discrepancy rule for provider-reported overdrafts.
- A total order for demands (one canonical demand per activity; a provider sequence when available).
- Publishing a recomputed split atomically against one demand snapshot, so no cut shows half of a reallocation.
- Validating pool references, units and scale before draws reach balances.
- Authority: which payer and vendor rules the composer grants a source or vendor package, and how inference receives them, so a package cannot attribute draws beyond what the composer delegated.

Depends on [core.md](core.md).

## 1. Scope

**Funding is the sources that consumption can draw from**; accounting is what was drawn. This entry point records what is known about pools (their windows, grants, readings and events) and supplies **split evidence**: how an activity's demand divides across pools. It never writes the ledger; activities and their draws are recorded only through the accounting context. It exposes no limit, hold, pace or choice of pool.

It is a separate entry point with its own store so that an accounting consumer that imports only the root never sees balances or windows.

## 2. Concepts

```ts
interface Pool {
  id: PoolId;
  unit: string; // what draws are counted in: a currency, "minutes", "percent"
  maxScale: number;
}

interface Window {
  // capacity that resets on a schedule
  pool: PoolId;
  id: string; // unique within the pool, e.g. the start instant
  start: Instant; // inclusive
  end: Instant; // exclusive
  capacity?: Decimal; // in the pool's unit, when known
}

interface Grant {
  // capacity added outside a window: credits, tranches
  pool: PoolId;
  grantId: string;
  amount: Decimal;
  effectiveFrom: Instant;
  expiresAt?: Instant;
}

interface Reading {
  // an observed balance
  pool: PoolId;
  readingId: string;
  observedAt: Instant;
  window?: string;
  measure: 'used' | 'remaining' | 'used-fraction';
  value: Decimal;
  source: SourceId;
}

type PoolEvent =
  // refill, refund, reset: never draws
  | {
      kind: 'refill' | 'refund';
      pool: PoolId;
      eventId: string;
      at: Instant;
      amount: Decimal;
    }
  | {
      kind: 'reset';
      pool: PoolId;
      eventId: string;
      at: Instant;
      window: string;
    };
```

## 3. Funding store port

An append-only store with `appendIfAbsent` keyed on (kind, pool, id) and range reads by pool and time. Records are plain JSON-round-trippable data. `/testing` ships an in-memory adapter.

`createFunding({ store, draws })` returns a `FundingContext`. `draws` is a read-only port onto posted draws (`drawsFor(pool, from, to, cut)`), which the composer wires to the books; funding reads draws and never writes them.

```ts
interface FundingContext {
  definePool(pool: Pool): Promise<void>; // identical repeat is a no-op; conflicting is PoolConflict
  recordWindow(w: Window): Promise<void>;
  recordGrant(g: Grant): Promise<void>;
  recordReading(r: Reading): Promise<void>;
  recordEvent(e: PoolEvent): Promise<void>;
  /** Observation arithmetic only: capacity + grants + refills + refunds − posted draws over the window, at a cut. */
  remaining(
    pool: PoolId,
    window: string,
    cut: ReportingCut,
  ): Promise<Decimal | undefined>;
  latestReading(pool: PoolId, asOf: Instant): Promise<Reading | undefined>;
}
```

`remaining` returns `undefined` when capacity is unknown. It is a fact about the past, not advice.

## 4. Split inference

When the provider does not say which pool an activity drew from, the vendor's billing rules infer it. Core supplies the generic mechanism; vendors supply the rule (the pool order and how demand is expressed in each pool's unit).

```ts
interface SpillRule {
  /** Pools in the order the vendor's billing consumes them. Each has a capacity for the window, or none for unbounded (paid overflow). */
  tiers: readonly { pool: PoolId; unit: string; capacity?: Decimal }[];
}

interface Demand {
  activity: ActivityId;
  evidenceTime: Instant; // the provider's billing or completion time
  amount: Decimal; // in the tiers' unit
  reported?: readonly Draw[]; // a provider-reported debit, if any
}

function inferSplits(
  rule: SpillRule,
  demands: readonly Demand[],
): ReadonlyMap<ActivityId, Funding>;
```

- Demands are processed in order of `(evidenceTime, activity id)`, **never** in input order. The result is the same for any permutation of the input.
- A demand with `reported` draws keeps them (basis `reported`) and consumes that much of the named tiers' capacity.
- Otherwise the demand fills the first tier with remaining capacity, spilling into the next; each tier used yields one draw with basis `inferred`. A demand spanning two tiers yields two draws.
- If capacity runs out and no unbounded tier exists, the uncovered remainder makes the activity's funding `{ kind: 'unknown', reason: 'capacity-exhausted' }`.
- All tiers must share one unit; otherwise `MixedUnits`. Core never converts between a meter and a pool unit.

`planSplitCorrections(previous, next)` compares two results and lists the activities whose funding changed, so the caller can issue corrections. When a late demand arrives with an evidence time earlier than demands already split in the same window, the caller re-runs `inferSplits` for the window and corrects every changed activity. Late evidence therefore revises the split; it never lets two activities both claim the last unit of a tier.

_Example._ Included-minutes tier with capacity 10, then paid unbounded. Jobs A (evidence 10:00, 6 minutes) and B (10:05, 6 minutes) arrive B first. Result: A → included 6; B → included 4 + paid 2. If C (09:55, 3 minutes) arrives later: C → included 3; A → included 6; B → included 1 + paid 5; A is unchanged, B gets a correction.

_Validation._ Property tests: split results are independent of input order; the sum of draws per tier never exceeds its capacity; the sum of each activity's draws equals its demand unless funding is unknown.
