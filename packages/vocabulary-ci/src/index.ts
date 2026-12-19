/** Shared CI measurement names; no provider or source behavior. */
import { meterId } from '@usage-accounting/core';
/** Elapsed wall time, before any vendor-specific billing conversion. */
export const names = { wallSeconds: meterId('ci:wall-seconds') } as const;
/** The elapsed-time meter is integral and provider independent. */
export const meters = [{ id: names.wallSeconds, unit: 'seconds', maxScale: 0 }];
/** Keys for runner identity and the repository associated with a job. */
export const dimensions = {
  runnerVendor: 'runner-vendor',
  runnerClass: 'runner-class',
  /** Repository visibility determines whether standard runner usage is free. */
  repositoryVisibility: 'repository-visibility',
  repository: 'repository',
  /** Proposed, pending confirmation: operating system of the runner. */
  os: 'os',
} as const;
