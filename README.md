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
node examples/minimal-composer/compose.ts --task login=feature/login examples/minimal-composer/sample/transcript.jsonl
```

The last command reads a small synthetic Claude Code transcript, prices it with an illustrative rate card, posts every line on the `feature/login` branch to a task called `login`, and prints:

```text
read  3 recorded  1 repeated  skipped: unsupported-type 1
task:login    2 lines  $0.90 list  0 unknown
suspense      1 line  $0.01 list  0 unknown
```

To try your own usage, run the same command with your own Claude Code transcripts in place of the sample. They are the `.jsonl` files under `~/.claude/projects/`, including its subdirectories. Pass one `--task <name>=<git branch>` for each piece of work you want to see. A task with no matching usage is left out of the report.

The example copies token and request counts, model names, timestamps, and the native message and record identifiers into its records, plus the session ID, working directory and git branch as attribution hints. It never copies conversation content.

The prices in this example are made up so that the arithmetic is easy to check. They are not any vendor's prices. Vendor list-price cards are coming in v0.1 (see below).

### Reading the report

- **read**: what the reader did with each record. `recorded` counts new lines, and also corrections when a more complete copy of a message arrives, so it can be larger than the number of lines. `repeated` counts copies that added nothing. `skipped` gives reasons: transcripts contain many records without usage, such as your own messages, so `unsupported-type` is normal. Any other skip reason means usage the reader could not interpret, and every total is a lower bound; please [open an issue](https://github.com/mike-north-org/usage-accounting/issues) with the reason and the Claude Code version. If copies of one message disagree about session or branch, the line stays where it was first posted and a `conflicting hints` count is added.
- **list**: money computed from a published price list, not from an invoice. What you were actually billed can differ, for example because of a subscription or included minutes. Funding comes later (see below).
- **unknown**: lines that could not be priced, for example a model with no rate in the card. They are counted, never treated as zero, so a total with unknown lines is a lower bound.
- **suspense**: lines that no cost object claimed. Here, that is usage on a branch you did not name with `--task`, or with no branch at all. Suspense is reported next to the tasks rather than hidden, so the sum of tasks plus suspense is everything that was read.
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

In v0.1 ([tracking issue](https://github.com/mike-north-org/usage-accounting/issues/25)):

- Vendor list-price cards for Anthropic, OpenAI and GitHub Actions ([#14](https://github.com/mike-north-org/usage-accounting/issues/14), [#15](https://github.com/mike-north-org/usage-accounting/issues/15), [#16](https://github.com/mike-north-org/usage-accounting/issues/16)). They replace the illustrative card above.
- The reference composer, `examples/total-cost` ([#17](https://github.com/mike-north-org/usage-accounting/issues/17)): one command over Claude Code, Codex and one GitHub repository, with tasks declared in a config file, each split into planning and execution, broken down by model and CI runner, as a table or JSON. When it lands, this quickstart will switch to it.

Later ([v0.2 milestone](https://github.com/mike-north-org/usage-accounting/milestone/2)):

- Funding: subscription windows, included minutes and paid overflow ([#22](https://github.com/mike-north-org/usage-accounting/issues/22)).
- More CI vendors ([#23](https://github.com/mike-north-org/usage-accounting/issues/23)).
- Durable storage and incremental reads ([#24](https://github.com/mike-north-org/usage-accounting/issues/24)).

Publishing to npm ([#21](https://github.com/mike-north-org/usage-accounting/issues/21)) is not scheduled yet.

## Development

Use Node 24, then run `corepack enable`, `pnpm install`, and `pnpm check`. See [CONTRIBUTING.md](CONTRIBUTING.md).
