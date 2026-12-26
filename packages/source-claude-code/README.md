# Claude Code source

Reads local Claude Code transcripts (`.jsonl` files) into unpriced activities: token counts by class, paid tool requests, model and event time, with session, project and branch attribution hints. It never copies conversation content. The working directory and git branch are kept only as attribution hints, never in evidence. Records it cannot interpret are skipped and counted by reason, so callers can see what was not read.

Two more counts qualify recorded usage. `unreadUsage` names usage fields the reader does not measure, such as a non-standard service tier, which can mean the usage cost something other than the standard price. `omitted` names project and branch labels it could not use.

## Resources measured

| Resource                                            | Unit     |
| --------------------------------------------------- | -------- |
| Input, output, cache-read and cache-creation tokens | tokens   |
| Web search and web fetch requests                   | requests |

The 5-minute and 1-hour cache meters split the cache-creation count; do not add them to it. These are recorded and reported with or without prices. The reader does not measure time: turn-duration records in a transcript are skipped as `unsupported-type`. [`@usage-accounting/source-agent-events`](../source-agent-events) records them.

## Pricing

The reader prices nothing. Which of these meters have a price depends on the rate card the composer applies.

## Use

Use `registerMeters` on your meter registry, then `readFile(path, sink)` or `readLines(lines, sink)` with a source handle from `books.source(...)`. See the root README for a complete composer. This package is pre-release.
