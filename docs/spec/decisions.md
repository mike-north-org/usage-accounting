# Decisions

Decisions the specs rely on. Newest first. _Accepted_ decisions are confirmed by the maintainer; _Proposed_ ones are in force for implementation until confirmed or changed.

| #   | Decision                                                                                                                                                                                         | Status   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| D11 | Each evidence-source package gets its own handle, scoped by the composer to the sources and activity namespaces it speaks for. Postings come only from hints, through the composer's resolver.   | Proposed |
| D10 | Assignment is the composer's: it is on the books, not on the context evidence sources receive.                                                                                                   | Proposed |
| D9  | Reports use the cost-object tree at the cut's directory version (`as-of-cut`). An `as-incurred` mode is Draft until a consumer needs it.                                                         | Proposed |
| D8  | Exact decimals everywhere; amounts are rounded once, at presentation, `half-even` by default. A vendor's own billing rounding is a declared derived meter, not presentation rounding.            | Proposed |
| D7  | Pricing and funding mechanics are entry points of `@usage-accounting/core` (`/pricing`, `/funding`), not separate packages.                                                                      | Proposed |
| D6  | Packages split along four axes: core accounting, generic pricing and funding mechanics, one package per evidence source, one package per vendor. Sources and vendors never depend on each other. | Proposed |
| D5  | First arrival claims a canonical id; a later, richer representation corrects the line, and corrections with lower evidence rank are rejected.                                                    | Proposed |
| D4  | "Funding" names the sources consumption can draw from. The libraries have no notion of a budget, limit or pace.                                                                                  | Accepted |
| D3  | Lines are immutable; corrections, merges, assignments and resolutions are appended. Unattributable lines go to suspense; known overhead does not.                                                | Accepted |
| D2  | The composer owns ledger topology, storage, the cost-object directory and every decision; domain packages receive an accounting context and never construct ledgers.                             | Accepted |
| D1  | The libraries only observe. No API chooses, holds, limits or steers.                                                                                                                             | Accepted |
