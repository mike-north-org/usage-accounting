# GitHub runner pricing

Register the shared CI meters and this package's meters. Derive each job's
billable minutes with `conversion`, then select `card` with core's `selectCard`
using the job's occurrence time. If no card is selected, record unknown cost
with the missing effective price date as the reason. Otherwise apply the card
to the resulting facts. Unrecognised or conflicting runner labels are unknown.

The card describes list prices before included usage or other funding. It does
not price self-hosted runners, storage, or usage before its
effective date. Wall seconds are the source of billable minutes rather than
an additional charge; the coverage test checks that every consumed vocabulary
meter leads to a billed meter. Each job must be converted separately.
