# GitHub runner pricing

Register the shared CI meters and this package's meters. Derive each job's
billable minutes with `conversion`, then apply `card` to the resulting facts.
The runner class must identify a published billing SKU. Workflow labels alone
may not establish the SKU; leave it unknown when the evidence is ambiguous.

The card describes list prices before included usage or other funding. It does
not price self-hosted runners, larger runners, storage, or usage before its
effective date. Wall seconds are the source of billable minutes rather than
an additional charge; the coverage test checks that every consumed vocabulary
meter leads to a billed meter. Each job must be converted separately.
