# GitHub Actions source

Reads a repository's GitHub Actions jobs into unpriced activities: wall-clock seconds per job, with runner vendor, runner class, repository visibility and operating system dimensions, and repository, run, workflow, commit, branch and pull request attribution hints.

## Resources measured

| Resource                                                                                           | Unit    |
| -------------------------------------------------------------------------------------------------- | ------- |
| Time each job ran, `ci:wall-seconds`; parallel jobs add up, so a total is not a run's elapsed time | seconds |

This is recorded and reported with or without prices, for hosted and self-hosted runners alike.

## Pricing

The reader prices nothing. Billable minutes are a vendor package's derived meter, and a rate card may cover only some runner classes.

## Use

Use `registerMeters`, then `readRepository({ owner, repository, from, to, token, fetch }, sink)`. You supply the token and the `fetch` implementation; rate limits and incomplete listings are returned rather than retried. See the root README for a complete composer. This package is pre-release.
