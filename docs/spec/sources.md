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

- The package README lists the resources the reader measures, separately from
  what can be priced.
- A duration meter says whose time it counts.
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

The `@usage-accounting/vocabulary-ci` module declares `ci:wall-seconds`, the
time one job ran, with unit `seconds` and scale 0. Its total over several jobs
is job time: parallel jobs add up, so it is not how long a pipeline took
(core.md section 4). The module also declares dimensions `runner-vendor`,
`runner-class`, `repository`, `repository-visibility`, and `os` (proposed, pending confirmation). A
vocabulary defines names and types only, with no I/O or pricing behavior.

## 2. Claude Code local sessions

The local JSONL session format is undocumented and may change. Relevant observed
fields include the record `type`, `uuid`, `timestamp`, `sessionId`, `cwd`,
`gitBranch`, and the assistant `message`'s `id`, `model`, and `usage` token
counts. Content fields are not ledger data. Unknown record types and malformed
or insufficient usage records are counted as skips. A changed format can reduce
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
log compatibility is not documented. An unfamiliar lifetime
or server tool is skipped as `unknown-usage-field`, since the aggregate cannot then be priced. The [message API reference](https://platform.claude.com/docs/en/api/messages/create)
shows server-tool request counts in API usage; the reader records the recognized
web search and fetch counts with meters `model-usage:web-search-requests` and
`model-usage:web-fetch-requests`, unit `requests`, scale 0. The local format's
relationship to those API fields is not documented. Other observed fields,
such as `output_tokens_details`, still need representation before the parser
can claim useful coverage of those records.

Unrecognized record and message fields are ignored, because real transcripts
carry local metadata and skipping their records would lose usage. Usage fields
that no meter covers are different, since they can change a charge: the record is
kept and the field is counted by name in `unreadUsage`, unless its value is null,
zero or the standard one (`service_tier`, `speed`, `inference_geo`) or it only restates
measured counts (`output_tokens_details`, and `iterations` whose steps are all messages, add up to
the totals and say nothing else that differs from them or, across several steps,
could add to them). A field name that is not
a plain token is reported as `other`. Both tallies count every copy read.
Emitted identifiers are bounded ASCII identifier strings; project paths and
branch names also pass restricted path and ref syntax. A project or
branch that does not is omitted and counted by name in `omitted`; a blank one is
simply absent. Other unsafe metadata is skipped as `unsafe-identifier`. Measurements require canonical nonnegative
integer JSON literals; fractional or exponent notation is skipped rather than
being rounded by the runtime. Unknown or malformed stop markers are skipped.

## 3. Codex local sessions

The Codex CLI writes one JSONL rollout per thread. The format is undocumented
and may change; this section follows the
[rollout types](https://github.com/openai/codex/blob/main/codex-rs/protocol/src/protocol.rs)
in the public Codex source as read on 2026-12-26. Relevant rows are the
`session_meta` header, with the thread `id`, `session_id`, `cwd`,
`model_provider` and `git`, and `token_usage_record`, with `thread_id`,
`session_id`, `turn_id`, `response_id`, an optional `model` and the response's
`usage`; `turn_context` rows carry a `turn_id` and model.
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

The `model` dimension is the row's own when present, even if unusable. When it
is absent or null, the latest preceding `turn_context` with the same `turn_id`
supplies it. Without a matching context it is unknown; another turn's model is
never used. Context rows do not themselves report usage. The `vendor` dimension is the provider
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

## 5. Claude project usage reports

A Claude project can copy its usage as text. The report has one row per thread,
including cloud threads that leave no local transcript. The format is
undocumented and may change; this section describes observed reports.

### Observations, not ledger lines

This reader departs from the common contract in section 1: it returns
observations and writes nothing to the books. There are three reasons.

- Its figures are rounded for display. A core `Quantity` is an exact value, so
  recording `1.2M` as 1,200,000 would state a precision nobody observed.
- A report is a running total up to its as-of instant. Two reports of one
  project overlap, and both overlap any detailed evidence for the same threads.
  Counting each once needs the coverage contract, which is Draft
  ([core.md](core.md) section 9).
- Rows carry a display title and no native identifier, so a canonical activity
  ID cannot be derived from them.

How bounded figures enter the books belongs to that later work.

The caller supplies the report text; the reader performs no I/O. The source ID
is `claude-projects:usage-report`. This name, the package name
`@usage-accounting/source-claude-projects` and the gap names below are
**Proposed, pending confirmation**.

### What a report yields

- The project name and the **as-of instant** from the title line. Text without a
  valid title line and project name yields no observations, with a reason. So
  does text that repeats a title line, project line or known section heading
  (`multiple-reports`): it is probably several reports joined together, whose
  rows could be dated by the wrong report or counted twice.
- One observation per row: its subject, models, total, and the four token meters
  `model-usage:input-tokens`, `model-usage:output-tokens`,
  `model-usage:cache-read-input-tokens` and
  `model-usage:cache-creation-input-tokens`.
- The report's own totals, and its figures per model, when present. These cover
  the same usage as the rows and must not be added to them. The reader does not
  compare them with the rows; a caller can, to notice missing rows.
- Known gaps, and counts of skipped lines by reason.

A subject is either a **thread** or a **recurring task**. Usage in a recurring
row belongs to the recurring task and is never attributed to a thread. The
reader does not claim that recurring rows and thread rows are disjoint. The
project's coordinating session appears as a thread named `Coordinator`, which
the report's own thread count may leave out; the count is therefore not used as
a check.

Titles are not unique. When rows of one kind share a title, each is returned and
marked ambiguous; they are never combined. Titles are user-written text: they
identify a row to the caller and must not be copied into facts.

The model is the display name in the report, such as a model family, not a
provider model ID. The reader does not translate it. A row naming several
models, separated by commas, keeps the whole list, since the report does not
split the row between them. Every observed row names its model. In a row that
did not, a bracketed word at the end of the title would be read as the model.

Percentages (share and cache hit) are derived from the counts, and code-change
counts are not metered consumption; they are not returned. The lines `Threads:`,
`Cache hit:` and `Code changes:` are recognized by label and their values
ignored.

### Rounding

Every figure is returned as its stated text and an inclusive range of whole
tokens, never as one exact number.

- The **step** is one unit of the last digit shown: 100,000 for `1.2M`, 1,000
  for `353K`, 1 for `115`. Suffixes are `K`, `M`, `B` and `T`, for powers of
  1,000.
- The true count is **less than one step** from the stated value, on either
  side: `stated - step < count < stated + step`. As whole tokens the range is
  `stated - step + 1` to `stated + step - 1`, with a lower limit of 0.

| Stated | Step    | Least     | Greatest  |
| ------ | ------- | --------- | --------- |
| `1.2M` | 100,000 | 1,100,001 | 1,299,999 |
| `353K` | 1,000   | 352,001   | 353,999   |
| `115`  | 1       | 115       | 115       |
| `0`    | 1       | 0         | 0         |

_Rationale._ The report does not say whether it rounds to nearest or truncates.
One step on each side holds for either, at the cost of a range up to twice as
wide. Observed reports drop a trailing `.0`, so `353K` probably means `353.0K`;
the wider range is kept because the text does not state that digit.

Ranges add by adding their ends. A row, or the report's `Tokens:` line, is
skipped as `inconsistent-total` when its total's range does not meet the sum of
its four meters' ranges: at least one figure was misread.

### Known gaps

The report's closing note says what its totals leave out. Each stated exclusion
is returned as a gap: `auto-mode-permission-checks` and `turns-in-progress`.
Their size is unknown, never zero, so a range bounds what the report counted,
not what the thread consumed. A report without the note is counted as
`missing-note`, which can also mean the text was cut short; an exclusion that is
not recognized is counted as `unrecognized-note`.

### Skips

Apart from the ignored values above, every nonblank line is either interpreted
or counted by reason: `malformed-row`, `malformed-line`, `duplicate-line`,
`inconsistent-total`, `no-stated-usage` (a row showing a dash in place of its
tokens), `unknown-section` (the heading and each row under it), and
`unrecognized-line`. Reasons never quote the text.

An unrecognized line ends its section, so rows after it are counted as
`unrecognized-line` rather than guessed at. A title containing a line break has
this effect, and one that imitates a section heading can change how later rows
are read.

### Recurring rows

The app's usage panel lists recurring tasks with a cadence, tokens and share.
The observed text report had no such section. The reader accepts a `Recurring:`
section whose rows have the thread row's shape, with an optional cadence as one
more `·` part. The cadence is any one part that is neither a meter list nor a
cache-hit figure, and is returned as displayed. This is an assumption until a
report containing one is observed; a different shape is counted as skipped, not
misread as threads.

### Relating rows to transcript sessions

A report and a transcript share no identifier. A transcript record names a
session ([section 2](#2-claude-code-local-sessions)); a row has only a title,
which can change. The caller must therefore supply the relation, under these
rules:

- One thread row can cover several sessions. Whether it includes subagent usage
  is not stated by the report and must be confirmed.
- Only transcript activity at or before the as-of instant can be in the row.
- A cloud thread usually has no local transcript. Its absence is not zero usage.
- The four meters are assumed to mean the same in both sources, from their
  labels; this too must be confirmed. Model names do not match directly: the
  report shows a display name, the transcript a provider model ID.
- The known gaps may appear in a transcript and not in the row.

Comparing the two, choosing which source wins and reporting disagreements are
cross-source reconciliation, which is specified separately.
