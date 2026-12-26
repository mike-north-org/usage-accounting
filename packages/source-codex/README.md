# Codex source

Reads local Codex CLI rollouts (`.jsonl` and compressed `.jsonl.zst`) into unpriced activities, one per model response: token counts by class, vendor, model and event time, with session, project, branch and commit attribution hints. It never copies conversation content. The working directory, branch and commit are those the session started with, and are kept only as attribution hints.

Use `registerMeters` on your meter registry, then `readRoot(directory, sink)`, `readFile(path, sink)` or `readLines(lines, sink)` with a source handle from `books.source(...)`, where the handle owns source `codex:session-log` and namespace `codex`. Each file is one rollout and is read from its start. Pricing is the composer's job; see the root README.

Rows that yield no usage are counted in `skipped` by reason. These reasons mean usage may be missing from the totals:

- `cumulative-usage`: a running counter with no per-response record before it. Older Codex versions wrote only this counter, which does not say which response or model used the tokens. A fork can also begin with such rows.
- `inherited-record`: a fork's copy of its parent's usage. It is counted from the parent's own rollout, so read that one too.
- `guardian-usage`: usage by an automatic reviewer, noted in the rollout it reviewed.
- `invalid-usage`, `malformed-json`, `malformed-record`, `malformed-context`, `missing-session`, `missing-native-id`, `unsafe-identifier` and `unsupported-evidence`: rows the reader could not interpret or lines it did not write.

`unsupported-type` and `context-record` are normal. `omittedHints` counts usage recorded without a project, branch or commit because the value was not a usable one.

This package is pre-release.
