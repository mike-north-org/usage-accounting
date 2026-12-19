# Total cost example

From a clean clone with Node and pnpm installed, run this one command from the repository root:

```sh
pnpm install --frozen-lockfile && pnpm build && node examples/total-cost/compose.ts
```

The example replays the synthetic config and fixture files into fresh in-memory books. Pass a config path to use another configuration, and `--json` for compact JSON. Paths in the config are relative to the config file. `transcriptRoots` lists directories searched recursively for JSONL files; symbolic links are not followed. `asOf` fixes the clock used for suspense ages; change it deliberately to age the same evidence at another instant. Amounts include both exact values and formatted values. Empty money arrays mean there is no known amount, while `unknownCost` counts the unpriced lines. Read summaries expose skipped or conflicting evidence.

The supplied card applies only to its documented effective interval and supported measurements. CI records remain unknown without a card. Session rules take precedence over branch and pull request rules. Branch and pull request rules post to execution; conflicting matches at the same precedence go to suspense, as do unmatched records. The example uses recorded job observations and does not fetch live data.
