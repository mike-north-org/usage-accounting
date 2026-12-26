/**
 * Parsed agent events: a provisional, in-repository stand-in for a separate
 * parser library that will own local agent log formats. See
 * docs/spec/agent-events.md. This entry point is the contract only and loads
 * no Node modules; parsers live at `./claude-code` and the file helper at
 * `./disk`.
 */
export {
  SCHEMA,
  asObject,
  canonicalInstant,
  canonicalJson,
  checkEvent,
  isBranchName,
  isCount,
  isModelName,
  isNativeId,
  isProjectPath,
  isStopReason,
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
  UnidentifiedEvent,
} from './contract.js';
export type { LineOutcome, LineParser } from './parse.js';
export {
  MAX_RAW_DEPTH,
  MAX_RAW_STRING,
  contentFreeRaw,
  contentKeys,
  isContentKey,
} from './raw.js';
