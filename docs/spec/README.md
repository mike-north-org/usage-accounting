# Specifications

This folder is the source of truth for what the usage-accounting libraries promise. Code, tests and reviews are judged against it. When code and a spec disagree, either the code has a bug or the spec needs a reviewed change; neither is changed silently to match the other.

| Document | Covers | Status |
| --- | --- | --- |
| [domain.md](domain.md) | Purpose, the axes the packages are split along, concepts and who owns them, system-wide invariants | Proposed |
| [core.md](core.md) | `@usage-accounting/core`: accounting contracts (ids, numbers, meters, activities, corrections, merges, assignments, suspense, ledgers, identity, cost objects, reporting cuts) | Proposed |
| [pricing.md](pricing.md) | `@usage-accounting/core/pricing`: rate cards, derived meters, presentation rounding | Proposed |
| [funding.md](funding.md) | `@usage-accounting/core/funding`: pools, windows, readings, grants, pool events, split inference | Proposed |
| [decisions.md](decisions.md) | Decisions these specs rely on, with status | Living |

**Status words.** *Proposed*: written down and reviewed, not yet confirmed by the maintainer. *Accepted*: confirmed. Implementation may proceed against *Proposed* text; a change to it after code exists is an ordinary reviewed change to both.

**Normative language.** "Must", "must not" and "never" state requirements that tests check. "Should" states a default that a caller may override with a stated reason. Text marked *Note*, *Rationale* or *Example* explains and does not add requirements.
