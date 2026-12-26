# usage-accounting

TypeScript libraries that observe metered usage and keep the books for it: what was consumed, against which meter, by which cost object, from which source of funding, and what it cost.

The books count any resource: tokens, time, requests. Money is an optional view on top. Without a rate card you still get every quantity per task, per meter and per dimension.

The goal of the first usable version (v0.1) is the total cost of each piece of development work: coding-agent usage and CI jobs, priced at list price, per task.

## What the libraries do, and what they do not

They only observe. They read evidence that already exists (agent transcripts, CI job records), record it as activities, price it, attribute it to cost objects, and report on it.

They expose no limits, quotas, budgets or controls. Nothing in them chooses, holds back or steers work. Decisions based on the numbers belong to the application that uses them.

Nothing is published to npm yet. v0.1 runs from a clone.

## Quickstart

You need Node 24 and Git.

```sh
git clone https://github.com/mike-north-org/usage-accounting.git
cd usage-accounting
corepack enable
pnpm install
pnpm build
cp examples/total-cost/config.json examples/total-cost/quickstart.json
node examples/total-cost/compose.ts examples/total-cost/quickstart.json
```

The copied config points to synthetic Claude Code, Codex and GitHub Actions evidence. The report is:

```text
task-a                                4 lines  0.04 USD list  2 unknown cost
  planning                             1 line  0.01 USD list
  execution                           3 lines  0.03 USD list  2 unknown cost
  by model
    (model n/a)                        1 line  no known cost  1 unknown cost
    claude-sonnet-4-5                  1 line  0.01 USD list
    gpt-6.2-sol                        1 line  0.03 USD list
    unknown-example                    1 line  no known cost  1 unknown cost
  by runner-vendor
    (runner-vendor n/a)               3 lines  0.04 USD list  1 unknown cost
    github-hosted                      1 line  no known cost  1 unknown cost
  by runner-class
    (runner-class n/a)                3 lines  0.04 USD list  1 unknown cost
    actions_linux                      1 line  no known cost  1 unknown cost

suspense (no single task)              1 line  no known cost  1 unknown cost
  age: 1 a week or more; oldest 2026-12-20T00:00:00.000Z
read claude-code                    3 recorded  0 repeated
read codex                          1 recorded  0 repeated  skipped: context-record 1
read github-actions                 1 recorded  0 repeated
```

To use your own evidence, edit the copied config: set `transcriptRoots` to your local Claude Code projects directory, `codexRoots` to your Codex sessions and archived sessions directories, and `jobs` to a recorded GitHub Actions jobs JSON file. Paths are relative to the config file. Set `repository` to the repository's owner, name and numeric ID, and define tasks with branches, pull requests and planning session IDs. Remove `asOf` to use the current time. There is no command yet to record GitHub jobs ([#65](https://github.com/mike-north-org/usage-accounting/issues/65)); the example reads recorded observations and does not fetch them. See the [example README](examples/total-cost/README.md) for the input and pricing details.

The example uses vendor list-price cards for supported measurements and effective intervals. Session rules take precedence; branch and pull request matches go to execution, while planning sessions go to planning.

### Reading the report

- **read**: counts recorded, repeated and skipped evidence, as well as conflicts and usage not priced where present. Review these counts for incomplete evidence.
- **list**: money computed from a published price list, not from an invoice. What you were actually billed can differ, for example because of a subscription or included minutes. Funding comes later (see below).
- **unknown**: lines that could not be priced, for example a model with no rate in the card. They are counted, never treated as zero, so a total with unknown lines is a lower bound.
- **suspense**: unmatched lines and lines with conflicting matches. Their ages appear alongside task totals.
- Running the same input twice gives the same numbers. A message seen twice, in one file or in several, is counted once.

## Write your own composer

A composer is the application code that wires the libraries together for your setup. [`examples/minimal-composer/compose.ts`](examples/minimal-composer/compose.ts) is a complete one, in five steps:

1. **Directory.** The directory is yours to supply: it implements `CostObjectDirectory`, holds your cost objects and their hierarchy, and resolves an activity's attribution hints to a cost object, or to none, which leaves the line in suspense. Readers attach hints such as `claude-code:session`, `claude-code:branch`, `github-actions:pull-request` and `github-actions:branch`. The example uses the in-memory directory from `@usage-accounting/core/testing`, which maps a hint kind and value to a cost object over a time interval.
2. **Books.** Call `createBooks` with a meter registry (each reader registers its meters), one or more ledgers with routes saying which ledger each line goes to, an identity index, the directory and a clock. The in-memory adapters in `@usage-accounting/core/testing` are enough for a run that rebuilds from source evidence every time.
3. **Pricing.** Readers never price. The composer calls `price` with each activity's facts and a rate card; with several cards over time, `selectCard` picks the one in effect at the event time. If a required meter is missing, or a measurement the card bills has no matching rate, the whole line is unknown rather than partly priced. Measurements of meters the card does not bill are ignored, so a card must list every meter you pay for.
4. **Source handle.** `books.source(...)` gives a handle scoped to one evidence source. Wrap its `record` and `correct` so that every fact is priced on the way in, then hand the wrapper to the reader (`readFile` for Claude Code, `readRepository` for GitHub Actions). Show the reader's skip and conflict counts: they are how you notice usage that was not read or was attributed by its first copy.
5. **Report.** `books.report(await books.cut(), { asOf })` returns direct and rolled-up totals per cost object, and suspense with ages. Pass `breakdown: ['model']` (or any dimension key) to split totals further.

## Packages

| Package                                                                       | Purpose                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`@usage-accounting/core`](packages/core)                                     | Books, ledgers, cost objects, reports, and generic pricing (`./pricing`) |
| [`@usage-accounting/source-claude-code`](packages/source-claude-code)         | Reads local Claude Code transcripts                                      |
| [`@usage-accounting/source-codex`](packages/source-codex)                     | Reads local Codex CLI rollouts                                           |
| [`@usage-accounting/source-claude-projects`](packages/source-claude-projects) | Reads usage reports copied from Claude projects, as rounded ranges       |
| [`@usage-accounting/source-github-actions`](packages/source-github-actions)   | Reads a repository's GitHub Actions jobs                                 |
| [`@usage-accounting/vocabulary-model-usage`](packages/vocabulary-model-usage) | Shared meter IDs and dimension keys for model usage                      |
| [`@usage-accounting/vocabulary-ci`](packages/vocabulary-ci)                   | Shared meter IDs and dimension keys for CI                               |

Meter and dimension names are proposed and may change before the first release.

## Still to come

Later ([v0.2 milestone](https://github.com/mike-north-org/usage-accounting/milestone/2)):

- Funding: subscription windows, included minutes and paid overflow ([#22](https://github.com/mike-north-org/usage-accounting/issues/22)).
- More CI vendors ([#23](https://github.com/mike-north-org/usage-accounting/issues/23)).
- Durable storage and incremental reads ([#24](https://github.com/mike-north-org/usage-accounting/issues/24)).

Publishing to npm ([#21](https://github.com/mike-north-org/usage-accounting/issues/21)) is not scheduled yet.

## Development

Use Node 24, then run `corepack enable`, `pnpm install`, and `pnpm check`. See [CONTRIBUTING.md](CONTRIBUTING.md).
