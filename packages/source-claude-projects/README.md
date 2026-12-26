# Claude projects source

Reads the usage report that a Claude project copies as text. It covers cloud threads, which leave no local transcript. Each thread and recurring task becomes an observation with its models, the report's as-of time, and four token counts: input, output, cache read and cache write.

```ts
import { readReport } from '@usage-accounting/source-claude-projects';

const result = readReport(text);
if (result.kind === 'report') {
  for (const { subject, total } of result.report.observations)
    console.log(subject.name, total.stated, total.min, total.max);
  console.log(result.report.gaps, result.report.skipped);
}
```

The report rounds its numbers, so `1.2M` is returned as a range (`min` to `max`), never as an exact count. Observations are not ledger lines: nothing is recorded in the books, and a later report replaces an earlier one rather than adding to it. `gaps` lists usage the report says it leaves out. Lines that could not be interpreted are counted by reason in `skipped`.

See [section 5 of the reader spec](../../docs/spec/sources.md#5-claude-project-usage-reports) for the rounding rules. This package is pre-release.
