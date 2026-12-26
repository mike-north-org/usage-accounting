# List pricing

The pricing boundary assumes input excludes cached and cache-written input, and
that output includes reasoning. Use the package's `price` function to obtain an unknown result for
measurements without a rate; the generic pricing function ignores unbilled
meters.

Standard prices are used when evidence does not identify fast mode, batch, or
data residency. When the context tier is absent, the short rate is used. An
explicit `long` tier selects the long rate; an unrecognized tier is unknown.
These assumptions can differ from a provider invoice.

Cache writes on GPT-5.6 and later use the 30-minute rate, 1.25 times ordinary
input. A caller can ask for a 12-hour lifetime at 2.5 times ordinary input; the
usage evidence does not say which applied, so such writes are understated.
Earlier models have no cache-write charge, and written tokens are priced as the
ordinary input they are. The 5-minute and 1-hour meters have no rate here, so a
line that carries them is unknown. So is one with web fetches, for which no
separate charge is published. Web-search pricing requires the `tool` dimension to
be `web-search`.
