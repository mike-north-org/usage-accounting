/** Deterministic port gates for interleaving tests. @see ../../../docs/spec/core.md */
import type { ActivityId, LedgerId } from '../src/ids.js';
import type {
  ClaimResult,
  IdentityIndexPort,
  IndexEntry,
} from '../src/identity-index.js';
import type { LedgerPort } from '../src/ledger.js';
import type { LedgerRecord } from '../src/records.js';

/** A one-shot barrier that reports arrival and waits for explicit release. */
export class Gate {
  private releaseWaiter: () => void = () => {};
  private signalArrival: () => void = () => {};
  private readonly released = new Promise<void>((resolve) => {
    this.releaseWaiter = resolve;
  });
  readonly reached = new Promise<void>((resolve) => {
    this.signalArrival = resolve;
  });
  async wait(): Promise<void> {
    this.signalArrival();
    await this.released;
  }
  release(): void {
    this.releaseWaiter();
  }
}

/** An index wrapper that can pause one lookup or claim before delegation. */
export class PausableIndex implements IdentityIndexPort {
  lookupGate?: Gate;
  claimGate?: Gate;
  constructor(readonly inner: IdentityIndexPort) {}
  async lookup(key: ActivityId): Promise<IndexEntry | undefined> {
    const gate = this.lookupGate;
    delete this.lookupGate;
    if (gate) await gate.wait();
    return this.inner.lookup(key);
  }
  async claim(
    keys: readonly ActivityId[],
    proposal: IndexEntry,
    scope: readonly string[],
  ): Promise<ClaimResult> {
    const gate = this.claimGate;
    delete this.claimGate;
    if (gate) await gate.wait();
    return this.inner.claim(keys, proposal, scope);
  }
  claims(): AsyncIterable<{
    key: ActivityId;
    lineId: ActivityId;
    home: LedgerId;
  }> {
    return this.inner.claims();
  }
}

/** A ledger wrapper that can pause one append, line read, or range read. */
export class PausableLedger implements LedgerPort {
  appendGate?: Gate;
  lineGate?: Gate;
  readGate?: Gate;
  constructor(readonly inner: LedgerPort) {}
  get id(): LedgerId {
    return this.inner.id;
  }
  async appendIfAbsent(
    record: LedgerRecord,
  ): Promise<{ appended: boolean; position: number; record: LedgerRecord }> {
    const gate = this.appendGate;
    delete this.appendGate;
    if (gate) await gate.wait();
    return this.inner.appendIfAbsent(record);
  }
  head(): Promise<number> {
    return this.inner.head();
  }
  async readLine(
    id: ActivityId,
  ): Promise<readonly { position: number; record: LedgerRecord }[]> {
    const gate = this.lineGate;
    delete this.lineGate;
    if (gate) await gate.wait();
    return this.inner.readLine(id);
  }
  async *read(
    from: number,
    to: number,
  ): AsyncIterable<{ position: number; record: LedgerRecord }> {
    const gate = this.readGate;
    delete this.readGate;
    if (gate) await gate.wait();
    yield* this.inner.read(from, to);
  }
}
