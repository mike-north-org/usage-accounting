# GitHub Actions source

Reads a repository's GitHub Actions jobs into unpriced activities: wall-clock seconds per job, with runner vendor, runner class and operating system dimensions, and repository, run, workflow, commit, branch and pull request attribution hints.

Use `registerMeters`, then `readRepository({ owner, repository, from, to, token, fetch }, sink)`. You supply the token and the `fetch` implementation; rate limits and incomplete listings are returned rather than retried. Pricing is the composer's job; see the root README. This package is pre-release.
