/** Shared agent time measurement names; no source or pricing behavior. Proposed, pending confirmation. */
import { meterId } from '@usage-accounting/core';
/** Wall-clock time an agent spent working, as the agent tool reports it. */
export const names = {
  wallSeconds: meterId('agent-time:wall-seconds'),
} as const;
/** Seconds with millisecond precision, as agent tools report durations in milliseconds. */
export const meters = [{ id: names.wallSeconds, unit: 'seconds', maxScale: 3 }];
/** The agent tool whose time was measured. */
export const dimensions = { agent: 'agent' } as const;
