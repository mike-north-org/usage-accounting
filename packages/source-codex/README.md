# Codex source

Reads local Codex CLI rollouts (`.jsonl` and compressed `.jsonl.zst`) into unpriced activities, one per model response: token counts by class, vendor, model and event time, with session, project, branch and commit attribution hints. It never copies conversation content. A truncated or undecodable compressed file is an error, not a shorter rollout. The working directory, branch and commit are those the session started with, and are kept only as attribution hints.

## Resources measured

| Resource                                                       | Unit   |
| -------------------------------------------------------------- | ------ |
| Input, cache-read, cache-creation, output and reasoning tokens | tokens |

The first three are disjoint parts of the input. Reasoning tokens are part of the output count; do not add them to it. These are recorded and reported with or without prices. The reader does not measure time yet.

## Pricing

The reader prices nothing. Which of these meters have a price depends on the rate card the composer applies.

## Use

Use `registerMeters` on your meter registry, then `readRoot(directory, sink)`, `readFile(path, sink)` or `readLines(lines, sink)` with a source handle from `books.source(...)`, where the handle owns source `codex:session-log` and namespace `codex`. Each file is one rollout and is read from its start. See the root README for a complete composer.

## Coverage

Rows that yield no usage are counted in `skipped` by reason. These reasons mean usage may be missing from the totals:

- `cumulative-usage`: the running token counter grew by more than the per-response records before it explain. Older Codex versions wrote only this counter, which does not say which response or model used the tokens. A fork that holds its parent's counters is also counted, once for each, although nothing is missing.
- `inherited-record`: a fork's copy of its parent's usage. It is counted from the parent's own rollout, so read that one too.
- `guardian-usage`: usage by an automatic reviewer, noted in the rollout it reviewed.
- `invalid-usage`, `malformed-json`, `malformed-record`, `malformed-context`, `missing-session`, `missing-native-id`, `unsafe-identifier` and `unsupported-evidence`: rows the reader could not interpret or lines it did not write.

`unsupported-type` and `context-record` are normal. `omitted` counts usage recorded without a project, branch, commit, vendor or model because its value was not a usable one. `conflictingHints` counts copies of a response that disagree about when or where it happened; it would also reveal a provider that reuses response IDs within a thread, in which case only the larger usage is kept.

Codex keeps active threads in `sessions` and archived ones in `archived_sessions`, side by side in its home directory. Read both for full coverage. Codex can also drop rows of rolled-back turns when it rewrites an old rollout, and usage it dropped before a read cannot be recovered.

This package is pre-release.
