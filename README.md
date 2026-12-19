# usage-accounting

TypeScript libraries that observe metered usage and keep the books for it: what was consumed, against which meter, by which cost object, from which source of funding, and what it cost.

The goal of the first usable version (v0.1) is the total cost of each piece of development work: coding-agent usage and CI jobs, priced at list price,, per task.

## What the libraries do, and what they do not

They only observe. They read evidence that already exists (agent transcripts, CI job records), record it as activities, price it, attribute it to cost objects, and report on it.

They expose no limits, quotas, budgets or controls. Nothing in them chooses, holds back or steers work. Decisions based on the numbers belong to the application that uses them.

Nothing is published to npm yet. v0.1 runs from a clone.

## Quickstart

You need Node 24 (Node 22.18 or later also works) and Git.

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
task:login    2 lines  $0.90 list  0 unknown
suspense      1 lines  $0.01 list  0 unknown
```

To try your own usage, pass your Claude Code transcripts instead of the sample. They are the `.jsonl` files under `~/.claude/projects/`. Add one `--task <name>=<git branch>` for each piece of work you want to see:

```sh
node examples/minimal-composer/compose.ts --task my-feature=my-branch ~/.claude/projects/*/*.jsonl
```

The example reads only token counts, model names, timestamps and attribution hints such as the session ID and git branch. It does not read or keep conversation content.

The prices in this example are made up so that the arithmetic is easy to check. They are not any vendor's prices. Vendor list-price cards are coming in v0.1 (see below).

### Reading the report

- **list**: money computed from a published price list, not from an invoice. What you were actually billed can differ, for example because of a subscription or included minutes. Funding comes later (see below).
- **unknown**: lines that could not be priced, for example a model with no rate in the card. They are counted, never treated as zero, so a total with unknown lines is a lower bound.
- **suspense**: lines that no cost object claimed. Here, that is usage on a branch you did not name with `--task`. Suspense is reported next to the tasks rather than hidden, so the sum of tasks plus suspense is everything that was read.
- Running the same input twice gives the same numbers. A transcript that appears twice, or a message seen in more than one file, is counted once.

## Write your own composer

A composer is the application code that wires the libraries together for your setup. [`examples/minimal-composer/compose.ts`](examples/minimal-composer/compose.ts) is a complete one, in five steps:

1. **Directory.** Create a cost object for each task, and map attribution hints to it. Readers attach hints such as `claude-code:session`, `claude-code:branch`, `github-actions:pull-request` and `github-actions:branch`; the directory resolves the first hint that matches at the activity's event time.
2. **Books.** Call `createBooks` with a meter registry (each reader registers its meters), a ledger, an identity index, the directory and a clock. The in-memory adapters in `@usage-accounting/core/testing` are enough for a run that rebuilds from source evidence every time.
3. **Pricing.** Readers never price. The composer calls `price` with each activity's facts and a rate card; with several cards over time, `selectCard` picks the one in effect at the event time. A measurement the card cannot price makes the whole line unknown rather than partly priced.
4. **Source handle.** `books.source(...)` gives a handle scoped to one evidence source. Wrap its `record` and `correct` so that every fact is priced on the way in, then hand the wrapper to the reader (`readFile` for Claude Code, `readRepository` for GitHub Actions).
5. **Report.** `books.report(await books.cut(), { asOf })` returns direct and rolled-up totals per cost object, and suspense with ages. Pass `breakdown: ['model']` (or any dimension key) to split totals further.

## Packages

| Package                                                                       | Purpose                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| [`@usage-accounting/core`](packages/core)                                     | Books, ledgers, cost objects, reports, and generic pricing (`./pricing`) |
| [`@usage-accounting/source-claude-code`](packages/source-claude-code)         | Reads local Claude Code transcripts                                      |
| [`@usage-accounting/source-github-actions`](packages/source-github-actions)   | Reads a repository's GitHub Actions jobs                                 |
| [`@usage-accounting/vocabulary-model-usage`](packages/vocabulary-model-usage) | Shared meter IDs and dimension keys for model usage                      |
| [`@usage-accounting/vocabulary-ci`](packages/vocabulary-ci)                   | Shared meter IDs and dimension keys for CI                               |

Meter and dimension names are proposed and may change before the first release.

## Still to come

In v0.1 ([tracking issue](https://github.com/mike-north-org/usage-accounting/issues/25)):

- A reader for local Codex sessions ([#12](https://github.com/mike-north-org/usage-accounting/issues/12)).
- Vendor list-price cards for Anthropic, OpenAI and GitHub Actions ([#14](https://github.com/mike-north-org/usage-accounting/issues/14), [#15](https://github.com/mike-north-org/usage-accounting/issues/15), [#16](https://github.com/mike-north-org/usage-accounting/issues/16)). They replace the illustrative card above.
- The reference composer, `examples/total-cost` ([#17](https://github.com/mike-north-org/usage-accounting/issues/17)): one command over Claude Code, Codex and one GitHub repository, with tasks declared in a config file, each split into planning and execution, broken down by model and CI runner, as a table or JSON. When it lands, this quickstart will switch to it.

Later ([v0.2 milestone](https://github.com/mike-north-org/usage-accounting/milestone/2)):

- Funding: subscription windows, included minutes and paid overflow ([#22](https://github.com/mike-north-org/usage-accounting/issues/22)).
- More CI vendors ([#23](https://github.com/mike-north-org/usage-accounting/issues/23)).
- Durable storage and incremental reads ([#24](https://github.com/mike-north-org/usage-accounting/issues/24)).

Publishing to npm ([#21](https://github.com/mike-north-org/usage-accounting/issues/21)) is not scheduled yet.

## Development

Use Node 24, then run `corepack enable`, `pnpm install`, and `pnpm check`. See [CONTRIBUTING.md](CONTRIBUTING.md).
