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

The local session log format is undocumented and may change. Observed JSONL
records include `timestamp`, `type`, `ordinal` and `payload`; a token-count
payload has `type`, `info` and `rate_limits`. The observed `info` contains
`last_token_usage`, `total_token_usage`, `last_usage_includes_reasoning` and
`model_context_window`. Usage objects contain `input_tokens`,
`cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`,
`reasoning_output_tokens` and `total_tokens`. The reader must establish native
event identity, model and session context before recording. A position or
ordinal alone is not a globally scoped native identity. Cumulative totals are
not independent per-event measurements and must not simply be summed. Unsupported
or insufficient records are counted as skips. No endpoint is inferred from the
local format.

An inspection of a local log produced by Codex CLI `0.158.0-alpha.2.1`
found `turn_id` in `turn_context`, `task_started`, and `task_complete`, but
not in the `token_count` payload. That observation alone does not establish
how token-count events relate to turns, especially across incomplete or
overlapping logs, nor whether `last_token_usage` is a complete turn total.
No transcript content from that log is included here.
In that log, turns had multiple token-count observations (13 to 63 in the
inspected sample). Therefore the most recent `last_token_usage` cannot be
assumed to represent an entire turn, and recording every observation as a
separate turn would overcount. A reader needs an explicit baseline and a
reconciliation rule for cumulative observations.

The provisional implementation associates observations with the latest turn
context and subtracts the last cumulative snapshot from before that turn.
It uses the session and turn IDs for identity, and the observation ordinal as
the rank for corrections. For equal ordinals with conflicting facts, the reader
compares the four token counts numerically in input, cached input, output,
reasoning order, then compares model and time metadata to select a deterministic
effective fact set. This is a tie-break for conflicting evidence, not a guarantee
that the chosen copy is more accurate.
The reader requires a session header and an intact baseline; an invalid usage
snapshot makes a later turn's baseline unknown unless another
valid snapshot of the same turn restores it. Conflicting posting inputs are
counted and named for the composer, as specified in section 1; effective facts
converge by the ordering above.
The turn-context timestamp is used for the activity and hints, so later usage
observations do not change the time used for attribution.
The vendor dimension is the session's `model_provider` string; a missing or
blank provider is skipped. This is the configured provider identifier and may
identify a gateway rather than the underlying model vendor.
`task_complete` and `turn_aborted` end the current context; a token count
without a subsequent turn context is skipped.
`task_started` for a different turn also clears any previous turn context.
If the model changes within one turn, subsequent usage observations for that
turn are skipped as `model-changed`; its cumulative counts cannot be assigned
to one model without an additional breakdown.
In the inspected file, ordinals began at zero and increased by one for every
record. The reader requires a header ordinal of zero and treats a gap as an
unknown baseline, counting subsequent usage records as skips.
For overlapping fragments, a caller can retain a stream reader identified by a
caller-supplied key. It buffers gaps, rejects conflicting contents for one
ordinal, and processes the contiguous prefix as it becomes available.
Call `finish` when no more fragments will arrive; unresolved records and
deferred baseline skips are then counted. Whole-file readers finalize automatically.
By default `readRoot` treats each file as a separate rollout. When the caller
knows that all files under a root are fragments of one rollout, it can supply
`streamKey` to group them through one stream reader without inferring identity
from file contents or names.
The pure `parseLines` API accepts ordered lines and explicit parser state,
returning a new state with sanitized observations or skip reasons. Ledger
reconciliation is performed separately by the reader.
An observation whose per-turn delta is zero across all supported token
meters is counted as `no-usage`, rather than creating a zero-usage activity.
When present, cumulative `cache_write_input_tokens` is differenced by turn
and emitted as the **Proposed, pending confirmation** shared meter
`model-usage:cache-creation-input-tokens`; cache-write-only usage is not zero.
When the cache-write baseline or latest cache snapshot is unavailable, that
quantity is omitted and the coverage warning is counted while independently
observed token quantities remain recordable. A valid later snapshot of the
same turn may supersede the incomplete observation.

The provisional canonical namespace is `codex`; the local part is
`<session-id>/<turn-id>`, with each component a bounded ASCII identifier of at
most 128 characters matching `[A-Za-z0-9][A-Za-z0-9._:-]*`. Literal slashes and
percent signs are not permitted in either component; colons are percent-encoded
as `%3A` before concatenation. The evidence source is `codex:session-log`.
Its versioned JSON reference records the activity ID, observation ordinal, and
a fingerprint of the winning observation's posting inputs; unsupported references
are skipped before a write. The immutable original hints remain on the line and
are used to detect conflicts. An observation without both native
identifiers is skipped; the ordinal is used as a completeness rank and never as
the activity identity. The association between token counts and the latest turn
context is an interpretation of the observed format, not a documented guarantee.
Version 2 evidence also records the preceding trusted snapshot's ordinal. For
the same native observation, a later trusted baseline outranks an earlier one,
so completing missing predecessor evidence can correct a previously derived turn
without preferring an inflated quantity.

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
