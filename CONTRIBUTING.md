# Contributing

Use Node 24, enable Corepack, install with `pnpm install`, and run `pnpm check` before proposing changes. Fixtures must use synthetic data only. The leak check runs on every pull request.

Private patterns may be supplied as newline-separated regular expressions in `LEAK_DENYLIST` or in the file named by `LEAK_DENYLIST_FILE`. The default file is under the user's configuration directory at `usage-accounting/leak-denylist`. CI requires at least one pattern; `LEAK_DENYLIST_OPTIONAL=1` permits fork pull requests to run without secrets. Findings never disclose private patterns or matches.

## Releasing

To make a package publishable, remove its `private` flag and add a changeset for the intended release. Review the package and version before starting the release from main.

For a new package name, bootstrap its first release on npm once before configuring trusted publishing. Configure its trusted publisher for this repository, `release.yml`, and the `npm` environment. The `npm` environment must require maintainer reviewers and restrict deployment branches to main.
