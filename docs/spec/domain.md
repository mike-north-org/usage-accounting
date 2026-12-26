# Domain

Status: Proposed.

## 1. Purpose

Account for **the resources a piece of software development work consumed**: the planning that defined it, the agent work that carried it out, paid tool calls the agents made, the funding pools all of that drew from, and the CI that tested it, wherever it ran.

A resource is anything a meter can count: tokens, time, requests. Money is one more view: computed from metered quantities by pricing them, or reported by the vendor. The books work the same with no rate card and no currency: a consumer who cares only about time records, attributes and reports time, and never configures a price. The most common question, and the first one the libraries answered, is the total money cost of a task.

The libraries turn **evidence that something consumed a metered resource** into **immutable, attributable ledger lines, priced and tied to their funding where that is known**, and answer read-only questions over them.

**The libraries only observe.** They record what happened, attribute it, price it when asked to, and report on it. They never choose, hold, limit, throttle, pace or direct anything. Which pool to draw from, whether to hold work until a reset, limits and pace targets are decisions; every decision belongs to the _composer_, the application that wires these libraries together. An API that would let a caller steer spend, rather than read it, is out of scope for every package in this repository.

## 2. The composer

The composer is whatever application builds the ledgers and hands them to the libraries. It owns:

- ledger topology (how many ledgers, which namespaces live where) and durable storage adapters;
- the cost-object directory: minting cost-object ids, parent links, membership over time, and the resolver that turns attribution hints into cost objects;
- which account pays for what (payer declarations) and account alias overrides;
- every decision listed in section 1, and every view or dashboard.

The libraries never construct a ledger, never mint a cost-object id, and never import the composer.

## 3. Every kind of consumption asks the same questions

| Consumption                     | Evidence (what happened)             | Vendor (who charges, how priced)                                        | Funding (what pays)                                                   | Attachment                            |
| ------------------------------- | ------------------------------------ | ----------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------- |
| Model call by a coding agent    | An agent transcript or rollout entry | The model vendor: per model, per token class, sometimes by context tier | A subscription allowance window, a model sub-allowance, or API credit | The agent session                     |
| Paid tool call made by an agent | The same transcript entry            | The tool's vendor: per call, or a reported charge                       | API credit or card                                                    | The agent session                     |
| CI job on vendor-hosted runners | A CI provider's jobs API row         | The runner vendor: per billable minute, by runner class                 | An included allowance, then paid overflow                             | Repository, pull request, head commit |

Two things vary, and they vary independently: **where the evidence comes from** and **which vendor charges for it**. A CI provider's jobs API reports a job whichever vendor supplied the runner; an agent transcript reports a tool call that a third vendor charges for.

## 4. Axes the packages are split along

Each package changes for exactly one kind of reason.

| Axis                             | Changes when                                     | Package                                                            |
| -------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------ |
| Core accounting                  | Accounting rules change                          | `@usage-accounting/core` (root entry point)                        |
| Pricing and funding mechanics    | How prices, pools or spill work in general       | `@usage-accounting/core/pricing`, `@usage-accounting/core/funding` |
| Evidence sources, one per source | A tool's log or API format changes               | `@usage-accounting/source-<name>` (later)                          |
| Vendors, one per vendor          | A vendor's prices, plans or billing rules change | `@usage-accounting/vendor-<name>` (later)                          |
| Composer                         | Policy or topology changes                       | Not in this repository                                             |

Sources and vendors never depend on each other; they meet in the ledger. A source records the activity with its measurements and attribution hints; a vendor's rate card prices it and the vendor's billing rules supply the evidence for its funding split. A thin vocabulary package per family (shared token-class names, shared runner-class names) may exist; it holds names and types only, no I/O.

_Rationale._ Splitting by product family (agents vs CI) instead would put a CI provider's job reader and a runner vendor's price list in one package, although they change for unrelated reasons.

## 5. Concepts and owners

| Concept                             | Meaning                                                                                                                         | Owner                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Meter                               | A named measured quantity with a unit and a maximum decimal scale                                                               | Core defines the form; sources and vendors declare meters       |
| Quantity                            | An exact decimal amount of one meter                                                                                            | Core                                                            |
| Derived meter                       | A meter produced from another by a declared conversion (billable minutes from wall minutes)                                     | Pricing defines the form; vendors declare them                  |
| Observation                         | Raw evidence from a source. Not a ledger line                                                                                   | Sources                                                         |
| Activity (ledger line)              | One immutable record that something consumed resources: canonical id, evidence references, measurements, cost, funding, posting | Core                                                            |
| Correction                          | A full replacement revision of a line's facts                                                                                   | Core                                                            |
| Merge                               | A record that one line is the same activity as another                                                                          | Core                                                            |
| Assignment                          | A record that moves a line to a cost object                                                                                     | Core                                                            |
| Suspense                            | Where lines go when no cost object can be found yet                                                                             | Core                                                            |
| Cost                                | Priced amounts (exact decimal, currency, basis, rate-card reference), or unknown                                                | Core                                                            |
| Rate card                           | A versioned, dated, dimensional price list for meters                                                                           | Pricing defines the form; vendors publish cards                 |
| Draw                                | The funding side of an activity: pool and amount in the pool's unit                                                             | Core                                                            |
| Pool, window, grant, reset, reading | Sources of funding and what was observed about them                                                                             | Funding defines the form; vendors supply plan rules and readers |
| Arrangement                         | Which pools pay for which lines, under which vendor rule                                                                        | Funding defines the form; the composer declares it              |
| Split inference                     | Working out, when read, which pools a line drew from, in the provider's billing order                                           | Funding                                                         |
| Cost object                         | Anything that gathers lines, whatever resource they measure; single parent; acyclic                                             | Composer, behind a core-defined port                            |
| Attribution hint                    | Scoped evidence (a session id, a pull request number) with an event time                                                        | Sources emit; the composer resolves                             |
| Coverage                            | A declaration that a detailed source fully observed a scope over an interval                                                    | Sources declare; core applies                                   |
| Ledger, identity index              | Append-only stores behind core-defined ports                                                                                    | Core defines the ports; the composer supplies storage           |
| Reporting cut                       | A consistent read position across all ledgers, the directory and the identity index                                             | Core                                                            |

## 6. System-wide invariants

Each has a property test in core (see the Validation notes in core.md). Invariants that depend on Draft parts (merges, coverage, migration) are tested when those parts are specified.

1. **One line per canonical activity** across all ledgers, whatever the topology.
2. **Append-only.** Nothing is edited or deleted. Corrections, merges, assignments and coverage are appended.
3. **Everything is booked.** Every effective line is posted to a cost object or to suspense.
4. **No mixed sums.** Quantities sum only within one meter, by addition (core.md section 4); money only within one currency and basis; draws only within one pool and unit.
5. **Unknown is not zero.** Unknown cost and unknown funding are distinct states and are counted, never summed as zero.
6. **Replays are no-ops.** Recording the same facts again changes nothing.
7. **Topology does not change totals.** A report at a cut gives the same totals whether the composer uses one ledger, two, or one per namespace.
8. **Observe only.** No API lets a caller choose, hold, limit or steer.
9. **Money is optional.** Recording and attributing a measured activity, and every quantity in a report, work without a rate card or a currency, and a line's price never changes its measured quantities.

## 7. Questions the libraries must answer

- What did this task cost in total, split into planning and execution, by model, tool and CI?
- How much of each meter (tokens, requests, CI job time, and agent time once a reader measures it) did this task use, with no prices configured?
- What did this pull request's CI cost, by runner vendor and class, and how much came from included minutes versus paid?
- How much of this allowance window has been drawn, by which cost objects, and what reading did we last see?
- What is in suspense, how much, and how old? Which costs are estimates or unknown?
- Does a replay of history give the same totals as before?

_Note._ "Planning" and "execution" are not kinds of cost. They are the same model, tool and CI costs posted to different cost objects, which the composer's directory defines; a task's two children roll up to one total.
