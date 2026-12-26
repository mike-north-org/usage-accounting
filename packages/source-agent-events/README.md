# Agent events source

Records parsed agent events ([`@usage-accounting/agent-events`](../agent-events)) as unpriced activities: model responses and agent turns, with session, project and branch attribution hints. It depends on the event contract only, never on a log format.

## Resources measured

| Resource                                                                                                  | Unit     |
| --------------------------------------------------------------------------------------------------------- | -------- |
| Input, output, cache-read, cache-creation and reasoning tokens                                            | tokens   |
| Web search and web fetch requests                                                                         | requests |
| Time an agent spent on each turn, `agent-time:wall-seconds`, where the event source reports a turn's time | seconds  |

The 5-minute and 1-hour cache meters split the cache-creation count, and reasoning tokens are part of the output count; do not add them to those totals. Agent time adds up across agents that work at the same moment, so a total is agent time and not how long the work took. All of these are recorded and reported with or without prices.

## Pricing

The reader prices nothing. Tokens and requests can be priced by a rate card the composer applies. Agent time has no price, so its lines count as unknown cost in a report, although no price is missing.

## Use

Use `registerMeters` on your meter registry, then `recordEvents(events, sink)` with a source handle from `books.source(...)` that owns the source `eventSourceId('claude-code')` and the namespace `claude-code` (or the name of another producing tool). See the root README for a complete composer. This package is pre-release.

## With a per-format reader

Read model responses through this package or through a per-format reader, never both:

- Claude Code responses have the same activity ID in both, so the second copy is skipped as `unsupported-evidence`.
- Codex responses have different IDs, so **both copies are counted**.

To add agent time to a setup that uses a per-format reader, pass this package only the events whose `kind` is `turn-duration`.

A Codex fork can hold a copy of its parent's turns. If the fork has its own session ID, those turns are counted again.
