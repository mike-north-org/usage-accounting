# Pricing: `@usage-accounting/core/pricing`

Status: Proposed (implemented in the run slice). Depends on [core.md](core.md) sections 3 and 4.

## 1. Scope

Generic mechanics for turning measurements into priced amounts: dimensional rate cards, derived-meter conversions, and presentation rounding. Vendor packages publish the actual cards and conversions; this entry point knows no vendor and no price. Everything here is pure and synchronous.

## 2. Rate cards

```ts
interface RateCard {
  id: RateCardId;
  version: string; // opaque; (id, version) names one immutable card
  effectiveFrom: Instant; // inclusive
  effectiveTo?: Instant; // exclusive
  currency: string;
  basis: 'list' | 'estimate'; // what pricing with this card produces
  entries: readonly RateEntry[];
  required: readonly MeterId[]; // billed meters that must be measured; see section 3
  unpricedMeters?: readonly MeterId[]; // observed meters without a known price
  dimensionValues?: Readonly<Record<string, readonly string[]>>; // allowed values when present
  excludedMatches?: readonly Readonly<Record<string, string>>[]; // combinations without a known rate
  subsets?: readonly {
    child: MeterId;
    parent: MeterId;
    disjointGroup?: string;
    requires?: MeterId;
  }[]; // child quantity cannot exceed parent
  unpriced?: readonly {
    meter: MeterId;
    reason: string;
    match?: Readonly<Record<string, string>>;
  }[]; // known unsupported measurements
}

interface RateEntry {
  meter: MeterId;
  /** Dimension values this entry applies to. An entry matches an activity when every key here equals the activity's value. */
  match: Readonly<Record<string, string>>;
  unitPrice: Decimal; // price per `per` units of the meter
  per: Decimal; // a power of ten: 1, 1000, 1000000 ("per million tokens")
}
```

- **Identity.** A card's `(id, version)` names immutable pricing rules: any change to any field (entries, `required`, dates, currency, basis) needs a new version. `validateRateCards(cards)` rejects two cards with the same id and version that differ in any field with `RateCardConflict`. A priced amount's `rateCard` reference therefore always identifies the rules that produced it.
- **Validation** (`validateRateCard`): ids and decimals valid, `per` a positive power of ten (so every price is an exact decimal), `unitPrice ≥ 0`, `effectiveTo > effectiveFrom` when present, no two entries for the same meter with identical `match`, and every `required` meter billed by some entry. Two entries for one meter where neither `match` is a subset of the other and both could match one activity (overlapping keys with compatible values) are rejected as `AmbiguousRate`, because specificity cannot order them.
- **Selection.** For a measurement of meter M with dimensions D, the applicable entries are those for M whose `match` ⊆ D. The most specific (most keys) wins. No applicable entry → the measurement is unpriced.
- **Constraints.** An observed unpriced meter, a present constrained dimension outside its declared values, a matching excluded combination, or a present subset whose parent is missing or smaller, makes cost unknown and identifies the offending dimension or meters. A present subset with `requires` also requires that meter, unless the child equals its parent and the required meter is declared as a sibling in the same disjoint group. For subsets sharing a parent and a disjoint group, their sum must not exceed the parent; when all group members are present, their sum must equal the parent. An absent constrained dimension is allowed. These constraints are part of card identity.
- **Effective dating.** A card applies to an activity when `effectiveFrom ≤ occurredAt < effectiveTo`. `selectCard(cards, occurredAt)` picks the applicable card with the latest `effectiveFrom`; two applicable cards with the same `effectiveFrom` are an `AmbiguousRate` error.

## 3. Pricing an activity

`price({ measurements, unknownMeasurements?, dimensions, occurredAt }, card)` returns a `Cost` (core.md 5.1):

- The card **bills** the meters that appear in at least one of its entries. Measurements of other meters are ignored (a card that bills billable minutes ignores wall minutes).
- If a meter in `unknownMeasurements` is billed by the card, listed in `unpricedMeters`, or matched by an `unpriced` rule, the result is unknown and names the meter and its reason, whether or not the meter is required. The result is also unknown when an unknown meter is the child of a declared subset and either its parent or its `requires` meter is not measured: an unseen part shows that the whole was used, and that whole may itself be priced, unpriced or part of a larger one. Otherwise an unknown quantity does not affect the price (reasoning tokens inside a measured output total).
- If a measurement appears in `unpriced` and its optional dimensional match applies, the result is unknown and names that meter and its reason. An unconditional unpriced meter cannot also have a rate entry; a conditional unpriced rule takes precedence over rates.
- If a dimension listed in `dimensionValues` is present with a value outside its permitted list, the result is unknown and names the dimension. Absence does not impose a value.
- `required` lists the billed meters every priced activity must measure (input and output tokens for a model card). A billed meter that is not required and is absent counts as zero (cached input on a request that had none). A required meter that is absent makes the cost unknown: the source did not see it, which is not the same as zero.
- At least one billed measurement present, every required meter present, and every present billed measurement has an applicable entry → `{ kind: 'priced', amounts: [{ amount: Σ quantity × unitPrice / per, currency, basis: card.basis, rateCard: { id, version } }] }`. Because `per` is a power of ten the amount is exact; pricing never rounds.
- Otherwise (no billed measurement present, a required meter absent, or a present billed measurement with no applicable entry) → `{ kind: 'unknown', reason }` naming the meters. A partial price is never returned as if it were the whole cost.
- A card outside its effective dates throws `RateCardNotEffective`.

_Example._ Card: `input` tokens at 3 per 1 000 000 when `model = m1`; `output` at 15 per 1 000 000 when `model = m1`; both required. Activity: 1 200 input, 300 output, `model = m1`. Cost: 0.0036 + 0.0045 = 0.0081. The same activity with no `output` measurement: unknown, naming `output`. A card whose only meter is optional, on an activity that measures nothing it bills: unknown (nothing to price is not a price of zero).

## 4. Derived meters

A vendor may bill a quantity derived from a measured one (billable minutes = wall minutes rounded up per job × runner multiplier). That is a **declared conversion**, not presentation rounding:

```ts
interface Conversion {
  from: MeterId;
  to: MeterId;
  /** Applied to the source quantity first. */
  round?: { scale: number; mode: RoundingMode };
  factor: Decimal; // multiply after rounding
  divisor?: Decimal; // positive denominator; requires roundResult
  roundResult?: { scale: number; mode: RoundingMode }; // round after multiplying
  match?: Readonly<Record<string, string>>; // dimensions the conversion applies to
}
```

`derive(measurements, dimensions, conversions, meters)` returns the input measurements plus one derived quantity per applicable conversion. `meters` is a read-only `MeterRegistry` (core.md section 4): a target it does not hold throws `UnknownMeter`, and a result that does not fit the target's `maxScale` throws `ScaleExceeded`. Two applicable conversions with the same target, or a target already present in the measurements, throw `ConversionConflict`; derivation never sums or overwrites a quantity. Derived meters are ordinary meters registered by the vendor package. Core never infers a conversion. `derive` reads known quantities only: an unknown source quantity gives no derived quantity. A card that requires the derived meter then prices the line as unknown. If the card bills the derived meter without requiring it, the composer must list that meter in `unknownMeasurements`, or it counts as zero.

Exact terminating quotients are returned without allocating the requested rounding precision. Inexact division is limited to 10,000 fractional digits and rejects greater precision before scaling.

_Example._ Wall minutes 3.2, conversion round `{scale: 0, mode: 'ceil'}` then factor 2 → billable minutes 8.

## 5. Presentation rounding

`formatAmount(amount, currency, { minorUnits?, mode? })` rounds **once**, for display, to the currency's minor unit using `half-even` by default. Its built-in table is a pinned current ISO 4217 list with numeric minor units. Any code outside that table, including withdrawn and pseudo-currencies, requires an explicit `minorUnits`; otherwise it throws `UnknownCurrencyMinorUnits` without rounding. Sums are always taken over unrounded amounts; a total is rounded after summing, never summed after rounding.

_Validation._ Property test: for random lists of amounts, `formatAmount(Σ amounts)` equals the rounded exact total (no per-line drift), and differs from Σ of per-line rounded values only within the expected bound.
