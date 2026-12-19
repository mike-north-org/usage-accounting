# Claude Code source

Reads local Claude Code transcripts (`.jsonl` files) into unpriced activities: token counts by class, paid tool requests, model and event time, with session, project and branch attribution hints. It never reads or keeps conversation content or file paths.

Use `registerMeters` on your meter registry, then `readFile(path, sink)` or `readLines(lines, sink)` with a source handle from `books.source(...)`. Pricing is the composer's job; see the root README. This package is pre-release.
