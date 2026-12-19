/**
 * Parsed agent events: a provisional, in-repository stand-in for a separate
 * parser library that will own local agent log formats. See
 * docs/spec/agent-events.md. Accounting depends on the contract, not on any
 * native format.
 */
export {
  SCHEMA,
  asObject,
  canonicalInstant,
  checkEvent,
  isCount,
} from './contract.js';
export type {
  AgentEvent,
  EventBase,
  EventCheck,
  JsonObject,
  JsonValue,
  ModelResponseEvent,
  SessionRef,
  TokenUsage,
  TurnDurationEvent,
} from './contract.js';
export type { LineOutcome, LineParser } from './parse.js';
export { contentFreeRaw, MAX_RAW_STRING } from './raw.js';
export { parseClaudeCodeLine } from './claude-code.js';
export { emptyCounts, eventsFromLines, readJsonlFile } from './disk.js';
export type { LineCounts } from './disk.js';
