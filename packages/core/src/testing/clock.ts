/** A caller-controlled clock for deterministic accounting tests. */
import { instant, type Instant } from '../instant.js';

/** A clock whose current instant changes only when set by the caller. */
export class FakeClock {
  constructor(private current: Instant) {
    this.current = instant(current);
  }
  /** Return the current test instant. */
  now(): Instant {
    return this.current;
  }
  /** Set the instant returned by subsequent reads. */
  set(value: Instant): void {
    this.current = instant(value);
  }
}
