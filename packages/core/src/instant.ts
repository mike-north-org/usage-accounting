/** Canonical UTC instants with millisecond precision. */
import { AccountingError } from './errors.js';

/** A validated UTC instant in canonical millisecond form. */
export type Instant = string & { readonly __instant: unique symbol };

/** Validate a real calendar time and normalize its fractional seconds. */
export function instant(value: string): Instant {
  if (typeof value !== 'string')
    throw new AccountingError('InvalidInstant', { value });
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(
      value,
    );
  if (!match) throw new AccountingError('InvalidInstant', { value });
  const canonical = `${value.slice(0, 19)}.${(match[7] ?? '').padEnd(3, '0')}Z`;
  const time = new Date(canonical);
  if (!Number.isFinite(time.valueOf()) || time.toISOString() !== canonical) {
    throw new AccountingError('InvalidInstant', { value });
  }
  return canonical as Instant;
}
