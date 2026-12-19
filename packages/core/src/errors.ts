/** Stable domain errors for invalid inputs and rejected accounting operations. */

/** Stable codes for failures in core accounting and pricing. */
export type AccountingErrorCode =
  | 'InvalidId'
  | 'InvalidDecimal'
  | 'DivisionByZero'
  | 'InvalidInstant'
  | 'ScaleExceeded'
  | 'NegativeQuantity'
  | 'UnknownMeter'
  | 'MeterConflict'
  | 'InvalidActivity'
  | 'InvalidRecord'
  | 'UnknownCostObject'
  | 'UnknownActivity'
  | 'RevisionConflict'
  | 'CorrectionKeyConflict'
  | 'StaleEvidence'
  | 'AssignmentConflict'
  | 'OutsideAuthority'
  | 'IncoherentCut'
  | 'InvalidCut'
  | 'InvalidReportOptions'
  | 'InvalidRateCard'
  | 'RateCardConflict'
  | 'AmbiguousRate'
  | 'RateCardNotEffective'
  | 'ConversionConflict'
  | 'UnknownCurrencyMinorUnits';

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
