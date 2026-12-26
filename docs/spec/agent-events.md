# Parsed agent events

Status: Proposed, **provisional**. The package `@usage-accounting/agent-events` is a stand-in. It is expected to move out of this repository into a separate parser library that owns local agent log formats. Its names are proposed, pending confirmation.

Depends on [domain.md](domain.md), [core.md](core.md) and [sources.md](sources.md).

## 1. Purpose

Reading a local agent log is a different job from accounting for it. A log format changes when the agent tool ships a release; accounting rules change for other reasons (domain.md section 4). This document splits the two:

- an **event parser** turns native log records into _parsed agent events_: typed, append-only facts with stable ids and timestamps that keep the native record's non-content fields;
- an **accounting consumer** (section 5) turns parsed events into ledger records.

Accounting depends only on the event contract, never on a native format. Any producer that emits valid events, including a future parser library or a stored event table, can feed it.

## 2. The event contract

Every event is a JSON-serializable object with these fields.

| Field        | Meaning                                                                                                                                                                                                                                         |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`     | The contract version, `agent-events/0`. A consumer must skip an event with another version and say so.                                                                                                                                          |
| `id`         | Stable event id, `<source>:<local>`. It derives from native identifiers only, never from a file name, line position, read time or clock. Reading the same native record again, from any copy of the file, gives the same id and the same event. |
| `source`     | The producing tool, a lowercase name such as `claude-code` or `codex`.                                                                                                                                                                          |
| `kind`       | What the event says (section 3).                                                                                                                                                                                                                |
| `occurredAt` | When it happened, as a canonical core `Instant`.                                                                                                                                                                                                |
| `session`    | `{ id, parentId?, cwd?, branch? }`: the native session, the parent session for a subagent when known, the working directory and git branch.                                                                                                     |
| `raw`        | The native record's fields, minus content (section 4). Kept so later consumers can use fields this contract does not type yet.                                                                                                                  |

Events are facts. They are never edited; a producer that learns more emits a new event with its own id. The id must cover everything the event says: two native records that differ, even with the same native id, give events with different ids, so a store that keeps the first event per id never drops the better observation. Two events can describe the same native activity (a streamed message written once partially and once complete). The `kind`-specific key (for example `response.id`) groups them; consumers decide which observation wins.

Consumers order events by `occurredAt`, then `id`, never by arrival. There is no event bus: a consumer takes an iterable of events, in any order and chunking, and must give the same result.

## 3. Kinds

### 3.1 `model-response`

One observation of one model response.

- `response`: `{ id, requestId?, vendor, model, stopReason, complete, sidechain? }`. `id` is the vendor's response id and is the grouping key. `complete` is true when the producer knows the observation is final; for Claude Code, when the record carries a stop reason. `stopReason` is `null` when the format has none. `sidechain` is true for subagent traffic when the format says so.
- `usage`: non-negative safe integers. `input`, `output`, `cacheRead` and `cacheWrite` are required. `cacheWrite5m`, `cacheWrite1h`, `reasoningOutput`, `webSearchRequests` and `webFetchRequests` are optional. The two cache-lifetime values are subsets of `cacheWrite`, not additions to it.

### 3.2 `turn-duration`

Wall-clock time an agent spent on one turn, as reported by the tool.

- `turn`: `{ id, durationMs }`. `durationMs` is a non-negative safe integer. `occurredAt` is when the turn ended.

Turns of a subagent run inside the parent's turn. Durations therefore overlap, and summing them across sessions measures agent time, not elapsed time.

## 4. Content stays out

Events must never carry conversation text, prompts, tool inputs or outputs, file contents or command lines in typed fields. Typed text is restricted so free text cannot pass: ids (event-local parts aside) are ASCII tokens of at most 128 characters, model names may add `/`, `<`, `>`, `[` and `]`, stop reasons are lowercase markers of at most 32 characters (each parser further accepts only its tool's documented markers), session `cwd` is an absolute path of plain segments (no spaces or quotes), and `branch` is a ref-like name. A parser drops a `cwd` or branch that breaks these rules rather than typing it. `checkEvent` first copies the value to plain JSON data (rejecting non-finite numbers and bigints), then enforces all of this, and returns that copy holding only contract fields.

A producer builds `raw` from the native record with content removed:

- these keys are dropped at any depth: `content`, `text`, `thinking`, `signature`, `toolUseResult`, `summary`, `prompt`, `input`, `output`, `arguments`, `command`, `stdout`, `stderr`, `result`, `stop_sequence`, `last_agent_message`, `message` when its value is a string, and any key starting with `task_description`;
- any remaining string longer than 256 characters is replaced by `{ "$omitted": "long-string", "length": n }`;
- `raw`'s own fields are at depth 1; an object or array at depth 64 is replaced by `{ "$omitted": "too-deep" }`, so nothing is nested deeper.

`checkEvent` rejects an event whose `raw` breaks these rules.

_Note._ This is best effort. Accounting never reads `raw`, so nothing in it reaches the ledger. A durable event store must still treat `raw` as private data.

## 5. Accounting consumer

The consumer `@usage-accounting/source-agent-events` (proposed name) records events through a scoped source handle and follows the reader contract in sources.md section 1: facts converge to the highest-ranked observation, attribution converges when copies agree, and disagreements are counted and named.

- **Model responses.** The activity id is `<source>:<response.id>`, the same id the per-format Claude Code reader uses, so a mixed setup is detected as `unsupported-evidence` skips rather than counted twice. The Codex reader scopes its ids by thread, so a mixed Codex setup is counted twice (issue 61); a composer must record Codex responses through one path only. The source id is `agent-events:<source>`. Measurements use the model-usage vocabulary, leaving out a zero cache-write count (it carries no consumption, and some rate cards leave that meter unpriced); dimensions are `vendor` and `model`. Hints are `<source>:session`, `<source>:project` (from `cwd`) and `<source>:branch`, at the event time. Observations rank by completeness, then output tokens, then total tokens, then the canonical measurement tuple, then event id, then the event-time-and-dimensions tuple.
- **Turn durations.** The activity id is `<source>:turn/<session.id>/<turn.id>`, since a tool's turn ids need not be unique across sessions, measured in `agent-time:wall-seconds` (unit `seconds`, scale up to 3), with dimension `agent` set to the source. Hints are the same as for model responses.
- Cost is unknown with reason `not priced by source`; funding is unknown. A duration has no rate card, so its cost stays unknown and each turn adds to a report's `unknownCost` count, although no price is missing (issue 51).
- Events are checked with `checkEvent`, which applies the identifier, path and branch rules the Claude Code reader uses; an id core still refuses is skipped as `unsafe-identifier`. Invalid events are skipped as `invalid-event`, other schema versions as `unsupported-schema` and unknown kinds as `unsupported-kind`.

## 6. Entry points and disk helper

The package root holds the contract only and loads no Node module. Parsers are separate entry points (`./claude-code`), as is the file helper (`./disk`).

`readJsonlFile(path, parser)` streams a JSONL file through a format parser and yields events plus counts of lines ignored or skipped by reason. The caller supplies paths; the helper never reads the environment or chooses a home directory.

## 7. Claude Code parser

`parseClaudeCodeLine(line)` reads one Claude Code (or Cowork) transcript line.

- The event id is `claude-code:<uuid>/<digest>`, where the digest is the first 16 hex digits of the SHA-256 of the rest of the event in canonical JSON (object keys sorted by UTF-16 code unit at every level). Member order in the native line therefore never changes the id.
- Assistant records with `message.usage` give a `model-response` event. Required: `uuid`, `timestamp`, session id (`sessionId`, or `session_id`), `message.id`, `message.model` and the four base token counts. A `null` `cache_creation`, `server_tool_use` or `output_tokens_details` means the breakdown is absent.
- System records with subtype `turn_duration` and an integer `durationMs` give a `turn-duration` event whose turn id is the record's `uuid`.
- A count must be written as a plain integer literal. `1.0`, `1e0` or a literal that rounds to an integer are not counts. Other numbers stay in `raw` as parsed. A line too deeply nested for per-member checks is read whole; its counts are then accepted only if the line has no fractional or exponent number anywhere.
- Stop reasons are limited to those the Messages API documents: `end_turn`, `max_tokens`, `stop_sequence`, `tool_use`, `pause_turn`, `refusal` and `model_context_window_exceeded`.
- Claude Code subagent records share their parent's session id and set `isSidechain`, so the parser reports `response.sidechain` and never sets `session.parentId`.
- Unknown fields do not make a record unreadable. Known fields are typed; everything else stays in `raw`.
- Other record types are `ignored` by type. Records that are not JSON objects, or lack a required field, are `skipped` by reason.

## 8. Codex parser

`createCodexLineParser()` returns a parser for one rollout file, read whole and in order, since rows after the first `session_meta` header take their session, working directory and branch from it. The vendor is the header's `model_provider`, replaced by a `thread_settings_applied` row's `model_provider_id` for the file's own thread (or an unnamed thread when the file is not a fork); unnamed settings in a fork that disagree make it unknown. There is no default vendor: usage rows with an unknown provider are skipped as `unknown-provider`.

- `token_usage_record` rows give a `model-response` event per `response_id`, with the model selected by [sources section 3](sources.md#3-codex-local-sessions). These records are final, so `complete` is true and `stopReason` is `null`. Native `input_tokens` is taken to include cached reads and cache writes (provisional: `total_tokens` equals `input_tokens` plus `output_tokens`), so `input` is `input_tokens` minus `cached_input_tokens` minus `cache_write_input_tokens`, and a row where those exceed `input_tokens` is skipped; `cacheRead` is `cached_input_tokens`, `cacheWrite` is `cache_write_input_tokens` (0 when absent), and `reasoningOutput` is `reasoning_output_tokens`, a subset of `output`.
- `event_msg` rows whose payload type is `task_complete` give a `turn-duration` event from `turn_id` and `duration_ms`. `last_agent_message` is content and never kept.
- Event ids are `codex:<response_id>/<digest>` and `codex:turn/<turn_id>/<digest>`, with the digest as in section 7.
- Timestamps with more than millisecond precision are truncated to milliseconds.
- Before a header, usage and turn-completion rows that pass payload and timestamp validation and reach the session check are skipped as `missing-session`. A `turn_context` row is not reported as an event but still counts for model lookup. The first header is the file's own even when malformed (then usage and turn-completion rows that reach the session check are skipped as `missing-session`). A fork's file repeats its parent's header and rows: later headers are ignored, usage rows whose `thread_id` is not the first header's `id` are skipped as `inherited-record`, and usage rows without `thread_id` as `missing-thread`. A usage row without a selected model is skipped as `missing-model`. A settings row that names no provider keeps the known one.
- `task_complete` rows name no thread, so in a fork they are skipped as `unattributable-turn` (a known limit: a fork's own turn time is not reported).
- Known limits: response ids longer than 128 characters are skipped; usage that appears only in `token_count` growth is not reported; compressed rollouts are not read. The per-format Codex reader handles these.
- The older cumulative `token_count` rows are ignored. Known limit: rollouts that have only those rows give no usage events.
