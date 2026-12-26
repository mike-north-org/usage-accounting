# Total cost example

Tool breakdown buckets partition ledger lines. The separate `toolComponents` amounts partition known charges; their `componentCount` counts contributions rather than ledger lines. Unknown charges remain in the line breakdown.

From a clean clone with Node 24 and pnpm installed (`corepack enable`), run this one command from the repository root:

```sh
pnpm install --frozen-lockfile && pnpm build && node examples/total-cost/compose.ts
```

The example replays the synthetic config and fixture files into fresh in-memory books. It prints, for each task, the total, planning and execution, and breakdowns by model, tool and runner, then suspense with ages and what each reader recorded or skipped. Pass a config path to use another configuration, and `--json` for the same result as compact JSON with exact amounts. Paths in the config are relative to the config file. `transcriptRoots` lists directories of Claude Code transcripts, and the optional `codexRoots` lists directories of Codex rollouts; Codex keeps these in both `sessions` and `archived_sessions`, so list both. A root that does not exist is counted as skipped. Each is searched recursively; symbolic links are not followed, and each one found is counted as skipped. `asOf` fixes the clock used for suspense ages; omit it to use the current time, or keep it fixed so that rerunning gives identical output. In JSON, amounts include both exact values and formatted values. Empty money arrays mean there is no known amount, while `unknownCost` counts the unpriced lines. The text report prints these as `no known cost` and `unknown cost`; a total with unknown lines is a lower bound. Read summaries expose skipped or conflicting evidence.

Cards apply only to their documented effective intervals and supported measurements. CI records remain unknown when runner or repository facts do not select a rate. The reader line names any `usage not priced`: usage fields that no rate covers, such as a non-standard service tier, in lines otherwise priced at the standard rate. For models priced by prompt length, the tier is selected from the sum of uncached input, cache reads and cache writes. Codex usage is priced only when its rollout names OpenAI as the provider, and stays unknown when the card has no rate for something the rollout measured. Cache writes are priced at the 30-minute rate, because rollouts do not say which lifetime was requested. Session rules take precedence over branch and pull request rules. Branch and pull request rules post to execution; conflicting matches at the same precedence go to suspense, as do unmatched records. Configured roots with symbolic links in any path component are skipped and counted; the config directory itself is resolved first. The example uses recorded job observations and does not fetch live data.

`asOf` never filters: usage later than it still counts toward its task.

If copies of one message appear in two sessions, the line stays with the copy read first, in the configured order of roots and then by file name. `conflicting hints` counts these, and also harmless copies of one message that differ only in time, such as a partly streamed message and its final form. JSON output lists the affected activities under `conflictingActivities`.
