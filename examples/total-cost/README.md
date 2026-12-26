# Total cost example

Tool breakdown buckets partition ledger lines. The separate `toolComponents` amounts partition known charges; their `componentCount` counts contributions rather than ledger lines. Unknown charges remain in the line breakdown.

From a clean clone with Node and pnpm installed, run this one command from the repository root:

```sh
pnpm install --frozen-lockfile && pnpm build && node examples/total-cost/compose.ts
```

The example replays the synthetic config and fixture files into fresh in-memory books. It prints, for each task, the total, planning and execution, and breakdowns by model, tool and runner, then suspense with ages and what each reader recorded or skipped. Pass a config path to use another configuration, and `--json` for the same result as compact JSON with exact amounts. Paths in the config are relative to the config file. `transcriptRoots` lists directories searched recursively for JSONL files; symbolic links are not followed. `asOf` fixes the clock used for suspense ages; change it deliberately to age the same evidence at another instant. In JSON, amounts include both exact values and formatted values. Empty money arrays mean there is no known amount, while `unknownCost` counts the unpriced lines. The text report prints these as `no known cost` and `unknown cost`; a total with unknown lines is a lower bound. Read summaries expose skipped or conflicting evidence.

Cards apply only to their documented effective intervals and supported measurements. CI records remain unknown when runner or repository facts do not select a rate. Prompt tier is selected from disjoint prompt quantities; if they are incomplete, cost remains unknown. Session rules take precedence over branch and pull request rules. Branch and pull request rules post to execution; conflicting matches at the same precedence go to suspense, as do unmatched records. Configured roots with symbolic links in any path component are skipped and counted; the config directory itself is resolved first. The example uses recorded job observations and does not fetch live data.
