# Evidence source readers

Status: Proposed. Shared vocabulary names are pending confirmation.

Depends on [domain.md](domain.md) and [core.md](core.md).

## 1. Common contract

A reader observes one native source. Its pure parser maps a native record to
`{ id, aliases?, hints, facts }`, suitable for `source.record`, or to a skip
with a reason. A separate I/O layer reads files or documented API pages and
passes parsed observations to a scoped source handle. It returns counts of
records processed and skipped, broken down by reason. Malformed input and
unknown record types are skips; unknown fields must not be copied into facts.
I/O and ledger failures remain errors, rather than being reported as skips.
The Claude reader reports `recorded` for creations and corrections,
`superseded` for equal or lower-ranked observations, `conflictingHints` for
observations whose hint values differ from the first, and `skipped` by reason.
An observation may be both superseded and have conflicting hints.
Paths, tokens and fetch functions are supplied by the caller; libraries do not
read environment variables or choose default home paths.
An existing line with an unknown or malformed evidence version is skipped as
`unsupported-evidence` before submitting a write; later rows are still read.

Identity and evidence references derive from stable native identifiers, never
the file position, page number, or clock. Duplicate observations must identify
the same activity across files and replays. Readers emit only identifiers,
timestamps, measurements, model or runner dimensions and attribution hints;
conversation text, prompts, file contents and command lines never enter the
ledger. A reader records unknown cost and funding, and does not select a cost
object. The composer's resolver interprets hints.

After any set of reads, in any order or chunking, effective facts converge to
the highest-ranked observation. Attribution converges when copies agree on
every posting input: hint values and resolution instant. Conflicts retain the
first posting and are counted and named in the reader result so the composer
can reassign them. Revision history is not part of this contract; convergence
applies to effective facts and reports at a cut covering all reads. A skip is
visible to the caller and must not be mistaken for complete coverage.

### Pricing hand-off

Readers emit measurements and dimensions with cost unknown, reason
`not priced by source`, and unknown funding. They neither call a pricer nor
depend on vendor or pricing packages. The composer prices each record input
before calling `source.record`, applying the card version in effect. This keeps
pricing in one party and permits rate-card changes without changing readers.
The same hand-off applies before `source.correct`; the composer supplies a
record-and-correct sink that prices replacement facts as well. Card selection
uses the observation's `occurredAt`, not the read or correction time; pricing
the same command again must give the same facts and card version.

### Review checklist

- Facts never contain conversation text, prompts, file content or command lines.

### Shared vocabulary

The names in this section are **Proposed, pending confirmation**. The
`@usage-accounting/vocabulary-model-usage` module declares the integral token
meters `model-usage:input-tokens`, `model-usage:output-tokens`,
`model-usage:cache-read-input-tokens`,
`model-usage:cache-creation-input-tokens`,
`model-usage:cache-creation-5m-input-tokens`,
`model-usage:cache-creation-1h-input-tokens` and
`model-usage:reasoning-output-tokens`. The two lifetime meters are subsets of
the cache-creation total, not additive to it. Tool request meters
`model-usage:web-search-requests` and `model-usage:web-fetch-requests` use
unit `requests` and scale 0. Model dimensions are `vendor`, `model`, and
`pricing-tier`; `tool` identifies a tool when applicable. Sources and rate
cards import these names from the vocabulary, not from one another.

The `@usage-accounting/vocabulary-ci` module declares `ci:wall-seconds`, with
unit `seconds` and scale 0, and dimensions `runner-vendor`, `runner-class`, and
`repository`, and `os` (proposed, pending confirmation). A vocabulary defines names and types only, with no I/O or
pricing behavior.

## 2. Claude Code local sessions

The local JSONL session format is undocumented and may change. Relevant observed
fields include the record `type`, `uuid`, `timestamp`, `sessionId`, `cwd`,
`gitBranch`, and the assistant `message`'s `id`, `model`, and `usage` token
counts. Content fields are not ledger data. Unknown record types, unrecognized
fields, and malformed or insufficient usage records are counted as skips. A changed format can reduce
coverage, which callers must detect from skip counts.

The provisional source namespace is `claude-code`, with source ID
`claude-code:session-log`. Model-usage vocabulary names are **Proposed, pending
confirmation**: `model-usage:input-tokens`, `model-usage:output-tokens`,
`model-usage:cache-read-input-tokens`, and
`model-usage:cache-creation-input-tokens` are integral token meters.
The `model` dimension identifies the model. Hints use
`claude-code:session`, `claude-code:project`, and `claude-code:branch`,
with the observation time as their event time. Evidence references contain a
native identifier, never a file path, line number, or transcript content.

Observations of a message are ordered by whether a stop reason is present,
then output-token count, then total-token count, then native record UUID, each
with the larger value preferred. The first observation is recorded. A later
higher-ranked observation corrects the facts; a lower or equal observation is
counted as superseded. Corrections preserve the first posting. Session hints
are required: absent session IDs are skipped as `missing-session`. Project and branch hints are taken from
the first observation only. Disagreeing hints are counted as conflicting hints;
the reader cannot reattribute a line.
After equal completion, output and total counts, the complete validated
measurement tuple is compared in meter-ID order, then the native UUID. Total
tokens are input plus output plus aggregate cache-read and cache-write tokens;
cache-lifetime subsets are not added again. This breaks ties between differing
measurements before considering UUID. If those keys still tie but event time or
model differ, compare the canonical event-time-and-dimensions tuple last; this
ensures the effective facts also converge for conflicting copies of one UUID.
The measurement tuple is encoded as JSON pairs of meter ID and canonical decimal
string sorted by meter ID; the resulting strings compare lexically.
The evidence reference stores the winning ordering tuple. The reader compares
the first posting hints returned by core with each observation without placing
project or branch values in facts. The integer evidence rank is 0 for
partial and 1 for completed observations. Equal ranks are allowed by core;
the full tuple breaks ties before a correction is issued. On a concurrent
revision conflict the reader re-reads the line and repeats the comparison.
The canonical ID is `claude-code:<message.id>`, using the
native message ID as the local part when it satisfies core's identifier rules;
an absent or invalid ID is a skip. The evidence reference includes the native
record UUID and comparison metadata. No file name or position participates in either. An observation
without a native record UUID is skipped as `missing-native-uuid`, because its
completeness order cannot be determined.

The preliminary parser also records a consistent `cache_creation` lifetime
breakdown in `model-usage:cache-creation-5m-input-tokens` and
`model-usage:cache-creation-1h-input-tokens`. These are subsets of the aggregate
cache-write meter, not additional consumption. The [API cache documentation](https://platform.claude.com/docs/en/build-with-claude/prompt-caching)
describes these lifetime fields and their relationship to the aggregate; local
log compatibility is not documented. Other unfamiliar usage fields are skipped
as `unknown-usage-field`. The [message API reference](https://platform.claude.com/docs/en/api/messages/create)
shows server-tool request counts in API usage; the reader records the recognized
web search and fetch counts with meters `model-usage:web-search-requests` and
`model-usage:web-fetch-requests`, unit `requests`, scale 0. The local format's
relationship to those API fields is not documented. Other observed fields,
such as `output_tokens_details`, still need representation before the parser
can claim useful coverage of those records.

Unrecognized top-level assistant record fields are currently counted as
`unknown-record-field`. This conservative behavior can skip records containing
additional local metadata and must be accounted for when assessing coverage.
Unrecognized message fields are counted as `unknown-message-field`.
Emitted identifiers are bounded ASCII identifier strings; project paths and
branch names also pass restricted path and ref syntax. Unsafe metadata is
skipped as `unsafe-identifier`. Measurements require canonical nonnegative
integer JSON literals; fractional or exponent notation is skipped rather than
being rounded by the runtime. Unknown or malformed stop markers are skipped.

## 3. Codex local sessions

The Codex CLI writes one JSONL rollout per thread. The format is undocumented
and may change; this section follows the
[rollout types](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs)
in the public Codex source as read on 2026-12-26. Relevant rows are the
`session_meta` header, with the thread `id`, `session_id`, `cwd`,
`model_provider` and `git`, and `token_usage_record`, with `thread_id`,
`session_id`, `response_id`, an optional `model` and the response's `usage`.
Older rollouts may be compressed as `.jsonl.zst`. One that is not exactly one
complete Zstandard frame is an I/O error, raised before anything is recorded.

**Property.** Each response's usage is recorded once and attributed to the
model that served it. A `token_usage_record` is written when a response
completes and states that response's own usage, so nothing is inferred from
running counters. Its `turn_token_usage` and `thread_token_usage`, and the
`total_token_usage` of `token_count` events, are cumulative and never read.

The namespace is `codex`. The local part is `<thread_id>/<response_id>`, each
percent-encoded, and is also the evidence reference under source
`codex:session-log`. Both parts are needed because only the vendor's own
response identifiers are known to be globally unique.

Native `input_tokens` includes both `cached_input_tokens` and
`cache_write_input_tokens`
([prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching)).
The reader emits three disjoint classes: `model-usage:input-tokens` is input
less cached less written. Reasoning tokens are a subset of output. Counts that
contradict these relationships are skipped as `invalid-usage`. A rollout
reports zero cache writes when the provider reports none, so a zero is omitted
rather than recorded as a measurement.

The `model` dimension is the row's own. The `vendor` dimension is the provider
in effect: the header's `model_provider`, until a `thread_settings_applied`
event of this thread names another in `model_provider_id`, as resuming on
another provider does. It may name a gateway rather than the model's vendor.
In a fork, an older event without a `thread_id` may be the parent's. If it names
another provider, the vendor is omitted from there until an event of this thread
names one.
Either is omitted, never guessed, when the rollout does not supply a usable
value. Usage without them is still recorded.

A file is read whole and in order. Its first `session_meta` row is its header.
A fork can embed its parent's header and rows: later headers are ignored, and a
usage row naming another thread is skipped as `inherited-record`, since the
parent's rollout holds it with the parent's attribution. This makes the result
independent of which rollout is read first.

Hints are `codex:session`, from the row, and `codex:project`, `codex:branch`
and `codex:commit`, from the header, all at the response's time. They describe
where the thread started; later changes of directory or branch are not
followed. A project is an absolute path without control characters, a branch
satisfies `git check-ref-format`, and a commit is a full hash. A value that
does not is omitted, because losing a label is better than losing usage. Values
present but omitted, including vendor and model, are counted by name in
`omitted`.

Copies of a record normally agree. When they do not, the greater is effective,
comparing total tokens, output, reasoning, cache writes, cache reads, event
time, model and vendor in that order, quantities numerically and the rest
lexically. A line whose evidence is not this reader's for the same activity is
skipped as `unsupported-evidence`.

Two forms of usage are visible but not recorded. A `token_count` event is
counted as `cumulative-usage` when its cumulative input plus output grew since
the previous such event by more than the per-response records between them.
Older versions wrote only that counter, and current ones can add usage to it
without a record; it identifies neither response nor model. Usage of an
automatic reviewer noted in the reviewed thread is counted as `guardian-usage`.
Both may repeat usage recorded from another rollout, so they mark a possible
gap, not its size. A record whose counter was never written, because the CLI was
killed in between, can hide up to its own size of such growth in that interval.

## 4. GitHub Actions workflow jobs

The [workflow jobs REST API](https://docs.github.com/en/rest/actions/workflow-jobs)
documents listing jobs for a run and for a run attempt. A reader uses only
documented endpoints and follows pagination. The job response fields `id`,
`run_id`, `status`, `started_at`, `completed_at`, `head_sha`, `head_branch`,
`runner_id`, and `labels` supply identity, timing and attribution evidence.
The attempt number, when needed, is request context for the documented
attempt endpoint rather than an assumed job response field. Repository context
comes from the request. Incomplete jobs and malformed timestamps are counted
as skips, not interpreted as zero duration. Runner labels are evidence, not a
price or a declaration of billability.

The provisional namespace is `github-actions`, and the source ID is
`github-actions:workflow-jobs`. A completed job's local activity ID contains
the numeric repository ID, API job ID, and run attempt. The shared CI name
`ci:wall-seconds` (unit `seconds`, scale 0) is **Proposed, pending
confirmation**. It is the exact difference of the two whole-second timestamps, so
no measurement is ever rounded; minutes and billable minutes are a vendor's
derived meters (pricing.md section 4), not the source's. Hints `github-actions:repository`,
`github-actions:run`, `github-actions:commit`, and `github-actions:branch`
carry the corresponding request or response identifiers; runner labels are
dimensions only when they are suitable identifiers. Runner names and job names
are not ledger fields.

The interval selects runs by creation time, inclusive, with explicit canonical UTC
bounds. Each run's documented
attempt endpoint is read for attempts 1 through `run_attempt`; the job endpoint
supplies each native record. A filtered run search with 1,000 or more results
fails visibly because the API caps search results; the caller must narrow the
interval. Rate limiting is returned to the caller and no retries are attempted.
The caller supplies fetch and credentials. Pagination links must stay on the API
origin, and cycles are errors. A malformed continuation or a disagreement
between declared totals and received records yields an incomplete result. No
pricing or assignment is performed.

Completed jobs with valid whole-second timestamps, including cancelled jobs,
are observations; skipped and incomplete jobs are counted as skips. The
reader orders conflicting facts by event time, then numeric wall seconds, then
the canonical dimension tuple, all ascending with the highest winning. For
example, at the same event time and dimensions, 10 seconds wins over 9 seconds.
Conflicting posting hints are reported for composer reassignment. Workflow
attribution uses the numeric workflow ID, never its display name. Evidence
references retain the native job ID and attempt across corrections.

Recognised labels are exact values: `ubuntu-latest`, `ubuntu-24.04`,
`ubuntu-22.04`, `windows-latest`, `windows-2022`, `windows-2025`,
`macos-latest`, `macos-15`, `macos-14`, `xcode-27`, and the historical
`buildjet-2vcpu-ubuntu-2204`. An exact `self-hosted` label identifies
self-hosted runners unless the recognised third-party label is present.
Unidentified runners remain unknown. Labels are evidence, not proof of
billing status.
