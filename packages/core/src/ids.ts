/** Namespaced identifiers and their ownership boundary. */
import { AccountingError } from './errors.js';

/** A canonical activity or alias identifier. */
export type ActivityId = string & { readonly __activityId: unique symbol };
/** A meter identifier. */
export type MeterId = string & { readonly __meterId: unique symbol };
/** A composer-owned cost object identifier. */
export type CostObjectId = string & { readonly __costObjectId: unique symbol };
/** A funding pool identifier. */
export type PoolId = string & { readonly __poolId: unique symbol };
/** A composer's plain ledger name. */
export type LedgerId = string & { readonly __ledgerId: unique symbol };
/** A rate card identifier. */
export type RateCardId = string & { readonly __rateCardId: unique symbol };
/** An evidence source identifier. */
export type SourceId = string & { readonly __sourceId: unique symbol };

function validate(value: string): string {
  if (
    typeof value !== 'string' ||
    value.normalize('NFC') !== value ||
    !/^[a-z0-9][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)*:[^\s\p{Cc}]+$/u.test(
      value,
    ) ||
    /[\s\p{Cc}]/u.test(value)
  ) {
    throw new AccountingError('InvalidId', { value });
  }
  return value;
}

/** Validate an activity identifier. */
export const activityId = (value: string): ActivityId =>
  validate(value) as ActivityId;
/** Validate a meter identifier. */
export const meterId = (value: string): MeterId => validate(value) as MeterId;
/** Validate a cost object identifier. */
export const costObjectId = (value: string): CostObjectId =>
  validate(value) as CostObjectId;
/** Validate a pool identifier. */
export const poolId = (value: string): PoolId => validate(value) as PoolId;
/** Validate a rate card identifier. */
export const rateCardId = (value: string): RateCardId =>
  validate(value) as RateCardId;
/** Validate a source identifier. */
export const sourceId = (value: string): SourceId =>
  validate(value) as SourceId;
/** Validate a plain ledger name. */
export function ledgerId(value: string): LedgerId {
  if (
    typeof value !== 'string' ||
    !/^[a-z0-9][a-z0-9-]*$/.test(value) ||
    /\s/.test(value)
  )
    throw new AccountingError('InvalidId', { value });
  return value as LedgerId;
}
/** Extract the namespace preceding the first colon. */
export function namespaceOf(id: ActivityId): string {
  return id.slice(0, id.indexOf(':'));
}
