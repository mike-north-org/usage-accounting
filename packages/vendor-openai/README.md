# List pricing

The pricing boundary assumes input excludes cached input and that output includes
reasoning. Use the package's `price` function to obtain an unknown result for
measurements without a rate; the generic pricing function ignores unbilled
meters.

Standard prices are used when evidence does not identify fast mode, batch, or
data residency. When the context tier is absent, the short rate is used. An
explicit `long` tier selects the long rate; an unrecognized tier is unknown.
These assumptions can differ from a provider invoice.

The vocabulary's five-minute and one-hour cache-creation breakdowns do not
identify the thirty-minute and twelve-hour retention periods on the published
pricing page. Those measurements remain unknown. Web fetch is also unknown.
The default cache-creation rate applies only when no lifetime breakdown is
reported. Web-search pricing requires the `tool` dimension to be `web-search`.
