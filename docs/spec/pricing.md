# Pricing: `@usage-accounting/core/pricing`

Status: Proposed. Depends on [core.md](core.md) sections 3 and 4.

## 1. Scope

Generic mechanics for turning measurements into priced amounts: dimensional rate cards, derived-meter conversions, and presentation rounding. Vendor packages publish the actual cards and conversions; this entry point knows no vendor and no price. Everything here is pure and synchronous.

## 2. Rate cards

```ts
interface RateCard {
  id: RateCardId;
  version: string;                 // opaque; changes whenever any entry changes
  effectiveFrom: Instant;          // inclusive
  effectiveTo?: Instant;           // exclusive
  currency: string;
  basis: 'list' | 'estimate';      // what pricing with this card produces
  entries: readonly RateEntry[];
}

interface RateEntry {
  meter: MeterId;
  /** Dimension values this entry applies to. An entry matches an activity when every key here equals the activity's value. */
  match: Readonly<Record<string, string>>;
  unitPrice: Decimal;              // price per `per` units of the meter
  per: Decimal;                    // e.g. 1000000 for "per million tokens"; positive
}
```

- **Validation** (`validateRateCard`): ids and decimals valid, `per > 0`, `unitPrice ≥ 0`, `effectiveTo > effectiveFrom` when present, and no two entries for the same meter with identical `match`. Two entries for one meter where neither `match` is a subset of the other and both could match one activity (overlapping keys with compatible values) are rejected as `AmbiguousRate`, because specificity cannot order them.
- **Selection.** For a measurement of meter M with dimensions D, the applicable entries are those for M whose `match` ⊆ D. The most specific (most keys) wins. No applicable entry → the measurement is unpriced.
- **Effective dating.** A card applies to an activity when `effectiveFrom ≤ occurredAt < effectiveTo`. `selectCard(cards, occurredAt)` picks the applicable card with the latest `effectiveFrom`; two applicable cards with the same `effectiveFrom` are an `AmbiguousRate` error.

## 3. Pricing an activity

`price({ measurements, dimensions, occurredAt }, card)` returns a `Cost` (core.md 5.1):

- Every measurement priced → `{ kind: 'priced', amounts: [{ amount: Σ quantity × unitPrice / per, currency, basis: card.basis, rateCard: { id, version } }] }`. The division by `per` is exact when `per` is a power of ten; otherwise the amount is computed with `divideToScale` to scale 12 using `half-even`, and this is the only rounding pricing performs before presentation.
- Any measurement unpriced → `{ kind: 'unknown', reason }` naming the unpriced meters. A partial price is never returned as if it were the whole cost.
- A card outside its effective dates throws `RateCardNotEffective`.

*Example.* Card: `input` tokens at 3 per 1 000 000 when `model = m1`; `output` at 15 per 1 000 000 when `model = m1`. Activity: 1 200 input, 300 output, `model = m1`. Cost: 0.0036 + 0.0045 = 0.0081.

## 4. Derived meters

A vendor may bill a quantity derived from a measured one (billable minutes = wall minutes rounded up per job × runner multiplier). That is a **declared conversion**, not presentation rounding:

```ts
interface Conversion {
  from: MeterId;
  to: MeterId;
  /** Applied to the source quantity first. */
  round?: { scale: number; mode: RoundingMode };
  factor: Decimal;                 // multiply after rounding
  match?: Readonly<Record<string, string>>;   // dimensions the conversion applies to
}
```

`derive(measurements, dimensions, conversions)` returns the input measurements plus one derived quantity per applicable conversion. The result must fit the target meter's `maxScale` (else `ScaleExceeded`). Derived meters are ordinary meters registered by the vendor package. Core never infers a conversion.

*Example.* Wall minutes 3.2, conversion round `{scale: 0, mode: 'ceil'}` then factor 2 → billable minutes 8.

## 5. Presentation rounding

`formatAmount(amount, currency, { minorUnits?, mode? })` rounds **once**, for display, to the currency's minor unit (ISO 4217 table for real currencies; `minorUnits` required for pseudo-currencies) using `half-even` by default. Sums are always taken over unrounded amounts; a total is rounded after summing, never summed after rounding.

*Validation.* Property test: for random lists of amounts, `formatAmount(Σ amounts)` equals the rounded exact total (no per-line drift), and differs from Σ of per-line rounded values only within the expected bound.
