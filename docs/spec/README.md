# Specifications

This folder is the source of truth for what the usage-accounting libraries promise. Code, tests and reviews are judged against it. When code and a spec disagree, either the code has a bug or the spec needs a reviewed change; neither is changed silently to match the other.

| Document                           | Covers                                                                                                                                          | Status                     |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| [domain.md](domain.md)             | Purpose, the axes the packages are split along, concepts and who owns them, system-wide invariants                                              | Proposed                   |
| [core.md](core.md)                 | `@usage-accounting/core`: ids, numbers, meters, activities, corrections, assignments, suspense, ledgers, identity, cost objects, reporting cuts | Proposed (section 9 Draft) |
| [pricing.md](pricing.md)           | `@usage-accounting/core/pricing`: rate cards, derived meters, presentation rounding                                                             | Proposed                   |
| [funding.md](funding.md)           | `@usage-accounting/core/funding`: pools, windows, readings, grants, pool events, split inference                                                | Draft                      |
| [agent-events.md](agent-events.md) | Parsed agent events: a provisional event contract between agent log parsers and accounting, the Claude Code parser and the accounting consumer  | Proposed (provisional)     |
| [decisions.md](decisions.md)       | Decisions these specs rely on, with status                                                                                                      | Living                     |

**Status words.** _Draft_: intent recorded, contract not settled; not implementable. _Proposed_: written down and reviewed, not yet confirmed by the maintainer. _Accepted_: confirmed. Implementation may proceed against _Proposed_ text; a change to it after code exists is an ordinary reviewed change to both.

**Normative language.** "Must", "must not" and "never" state requirements that tests check. "Should" states a default that a caller may override with a stated reason. Text marked _Note_, _Rationale_ or _Example_ explains and does not add requirements.
