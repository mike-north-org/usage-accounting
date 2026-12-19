/** What a format parser says about one native line. */
import type { AgentEvent } from './contract.js';

/** One native line gives events, is ignored as not relevant, or is skipped as unreadable. */
export type LineOutcome =
  | { readonly kind: 'events'; readonly events: readonly AgentEvent[] }
  | { readonly kind: 'ignored'; readonly reason: string }
  | { readonly kind: 'skipped'; readonly reason: string };

/** A format parser maps one line of text to an outcome, without I/O. */
export type LineParser = (line: string) => LineOutcome;
