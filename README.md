# usage-accounting

TypeScript libraries that observe metered usage and keep the books for it: what was consumed, against which meter, by which cost object, from which source of funding, and what it cost.

The libraries only observe. They record activities, price them, and report on them. They expose no limits and no controls.

Work in progress: nothing is published yet.

## Packages

| Package                  | Purpose                     |
| ------------------------ | --------------------------- |
| `@usage-accounting/core` | Usage accounting primitives |

## Development

Use Node 24, then run `corepack enable`, `pnpm install`, and `pnpm check`.

# The core package is private until the release that first ships it makes it publishable.
