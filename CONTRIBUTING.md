# Contributing

Use Node 24, enable Corepack, install with `pnpm install`, and run `pnpm check` before proposing changes. Fixtures must use synthetic data only. The leak check runs on every pull request.

Private patterns may be supplied as newline-separated regular expressions in `LEAK_DENYLIST` or in the file named by `LEAK_DENYLIST_FILE`. The default file is under the user's configuration directory at `usage-accounting/leak-denylist`. CI requires at least one pattern. Findings never disclose private patterns or matches.

## Releasing

To make a package publishable, remove its `private` flag and add a changeset. Run `pnpm changeset version` and merge the resulting version changes to main before dispatching the release. Review the package and version first.

The first release uses the same workflow. If npm cannot configure trusted publishing for a name that does not yet exist, reserve the name first, then configure trust before the first workflow release. Configure the trusted publisher for this repository, `release.yml`, and the `npm` environment.

## Repository settings

Create the `leak-check` environment with a deployment branch rule allowing only main. Store `LEAK_DENYLIST` only in that environment and remove repository and organization copies. Configure the `npm` environment for required maintainer reviewers, main-only deployments, and no administrator bypass. Protect main by requiring the `Leak check`, `ci`, `check`, `runtime (22.14.0)`, `runtime (22)` and `runtime (24)` checks, so every job must report success itself.
