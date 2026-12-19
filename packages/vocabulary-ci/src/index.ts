/** Shared CI measurement names; no provider or source behavior. */
import { meterId } from '@usage-accounting/core';
/** Elapsed wall time, before any vendor-specific billing conversion. */
export const meters = [
  { id: meterId('ci:wall-seconds'), unit: 'seconds', maxScale: 0 },
];
/** Keys for runner identity and the repository associated with a job. */
export const dimensions = {
  runnerVendor: 'runner-vendor',
  runnerClass: 'runner-class',
  repository: 'repository',
} as const;
