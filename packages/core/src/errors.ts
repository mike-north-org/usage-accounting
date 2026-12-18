/** Stable domain errors for invalid inputs and rejected accounting operations. */

/** An accounting failure with a stable code and structured context. */
export class AccountingError extends Error {
  constructor(
    readonly code: string,
    readonly details: Readonly<Record<string, unknown>> = {},
  ) {
    super(code);
    this.name = 'AccountingError';
  }
}
