/** Keep a native record's fields without its content (docs/spec/agent-events.md section 4). */
import type { JsonObject, JsonValue } from './contract.js';

/** Keys whose values are treated as content and never kept in raw. */
export const contentKeys: ReadonlySet<string> = new Set([
  'content',
  'text',
  'thinking',
  'signature',
  'toolUseResult',
  'summary',
  'prompt',
  'input',
  'output',
  'arguments',
  'command',
  'stdout',
  'stderr',
  'result',
  'stop_sequence',
  'last_agent_message',
]);

/** Longest string kept verbatim. */
export const MAX_RAW_STRING = 256;

/** Deepest nesting kept; deeper values are replaced by an omission marker. */
export const MAX_RAW_DEPTH = 64;

/** Whether a key, with its value, is content that raw must not keep. */
export function isContentKey(key: string, value: unknown): boolean {
  return (
    contentKeys.has(key) ||
    key.startsWith('task_description') ||
    (key === 'message' && typeof value === 'string')
  );
}

function strip(value: unknown, depth: number): JsonValue | undefined {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') {
    if (value.length <= MAX_RAW_STRING) return value;
    // The long-string marker is an object, so at the depth limit it becomes the depth marker.
    return depth >= MAX_RAW_DEPTH
      ? { $omitted: 'too-deep' }
      : { $omitted: 'long-string', length: value.length };
  }
  if (depth >= MAX_RAW_DEPTH) return { $omitted: 'too-deep' };
  if (Array.isArray(value)) {
    return value.map((item) => strip(item, depth + 1) ?? null);
  }
  if (typeof value === 'object') {
    const out: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      if (isContentKey(key, item)) continue;
      const kept = strip(item, depth + 1);
      // defineProperty keeps a native "__proto__" key as plain data.
      if (kept !== undefined)
        Object.defineProperty(out, key, {
          value: kept,
          enumerable: true,
          writable: true,
          configurable: true,
        });
    }
    return out;
  }
  return undefined;
}

/** A copy of a parsed JSON object with content keys removed and long strings omitted. */
export function contentFreeRaw(record: Record<string, unknown>): JsonObject {
  return strip(record, 0) as JsonObject;
}
