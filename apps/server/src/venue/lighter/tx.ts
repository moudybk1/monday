// Sends one API key's transactions, one at a time, in nonce order. The nonce rules are Lighter's (docs: core
// concepts, "Nonce"): each key has its own counter and every transaction must carry the previous one + 1. A nonce is
// only ever taken from Lighter's nextNonce or as one past a nonce Lighter accepted, and never signed into a second
// transaction while the first might still execute. On an invalid-nonce refusal the counter is read again from Lighter.

import { VenueError } from '../types';
import { LighterApiError, LighterTransportError, sleep, toVenueError } from './rest';
import type { SignedTx } from './signer';

const INVALID_NONCE = 21104;
// After a send whose outcome is unknown, wait this long before asking Lighter whether it landed.
const LOOKUP_DELAY_MS = 1_500;
const WINDOW_MS = 60_000;

/** Lighter gave no answer: the transaction may or may not have been queued. Its outcome shows on the account channels. */
export class UnknownOutcome extends VenueError {
  constructor(message: string) {
    super('disconnected', message);
  }
}

export interface TxApi {
  nextNonce(): Promise<number>;
  /** Resolves with Lighter's tx hash; throws LighterApiError (refused, nonce unused) or LighterTransportError (unknown). */
  sendTx(txType: number, txInfo: string): Promise<string>;
  /** Whether Lighter has the transaction at all (any status). */
  txExists(hash: string): Promise<boolean>;
}

export class TxSender {
  private next: number | null = null; // the nonce the next transaction gets; null = ask Lighter
  private lost: { hash: string; nonce: number; at: number } | null = null;
  private tail: Promise<unknown> = Promise.resolve();
  private stamps: number[] = []; // send times within the last minute
  private stopped = false;
  /** The key worked earlier in this session: an auth refusal now means it was revoked. */
  live = false;

  /** `limitPerMin`: the account tier's sendTx budget; `count` is told of every request sent. */
  constructor(private api: TxApi, private limitPerMin: () => number, private count: () => void = () => {}) {}

  /**
   * Signs with the next nonce and sends, after every transaction sent before it. Resolves with the tx hash once Lighter
   * accepted it (accepted is not executed: the account channels report the outcome). A cancel waits for room under the
   * tier's rate limit; anything else is refused at once when there is none, so the caller can back off.
   */
  /** Refuse whatever is still queued (the venue closed); `start` takes sends again. */
  stop(): void {
    this.stopped = true;
  }

  start(): void {
    this.stopped = false;
  }

  send(sign: (nonce: number) => SignedTx, cancel = false): Promise<string> {
    const run = this.tail.then(() => this.sendNow(sign, cancel));
    this.tail = run.catch(() => {});
    return run;
  }

  private async sendNow(sign: (nonce: number) => SignedTx, cancel: boolean): Promise<string> {
    await this.room(cancel);
    for (let retried = false; ; retried = true) {
      if (this.stopped) throw new VenueError('disconnected', 'Lighter venue closed');
      const nonce = await this.nonce().catch((e) => Promise.reject(toVenueError(e, this.live)));
      let tx: SignedTx;
      try {
        tx = sign(nonce);
      } catch (e) {
        // Nothing was sent, so the nonce stays the next one.
        throw new VenueError('rejected', e instanceof Error ? e.message : String(e));
      }
      this.stamps.push(Date.now());
      this.count();
      try {
        const hash = await this.api.sendTx(tx.txType, tx.txInfo);
        this.next = nonce + 1;
        this.live = true;
        return hash || tx.txHash;
      } catch (e) {
        if (e instanceof LighterApiError) {
          if (e.code === INVALID_NONCE) {
            // Another client on this key, or a transaction the sequencer dropped without using its nonce. The refused
            // transaction never entered the queue, so signing the same intent again under Lighter's nonce is safe.
            this.next = null;
            if (!retried) continue;
          }
          // Refused by the API server: the nonce was not used (docs: "Rejected by the API server ... resend with the
          // same nonce") and the next transaction takes it.
          throw toVenueError(e, this.live);
        }
        // No answer: Lighter may have queued it. Its nonce is not reused until Lighter says what became of it.
        this.next = null;
        this.lost = { hash: tx.txHash, nonce, at: Date.now() };
        throw new UnknownOutcome(`Lighter did not answer the transaction (${e instanceof LighterTransportError ? e.message : e}); it may still execute`);
      }
    }
  }

  private async nonce(): Promise<number> {
    if (this.next !== null) return this.next;
    const lost = this.lost;
    if (lost) {
      await sleep(Math.max(0, lost.at + LOOKUP_DELAY_MS - Date.now()));
      let landed = false;
      if (lost.hash) {
        this.count();
        landed = await this.api.txExists(lost.hash);
      }
      this.count();
      const fresh = await this.api.nextNonce();
      // Landed but not yet counted by nextNonce: its nonce is taken all the same.
      this.next = landed ? Math.max(fresh, lost.nonce + 1) : fresh;
      this.lost = null;
      return this.next;
    }
    this.count();
    return (this.next = await this.api.nextNonce());
  }

  /** Room under the tier's per-minute sendTx limit, counted over the last 60 s. */
  private async room(cancel: boolean): Promise<void> {
    const limit = this.limitPerMin();
    for (;;) {
      const now = Date.now();
      while (this.stamps.length && this.stamps[0] <= now - WINDOW_MS) this.stamps.shift();
      if (this.stamps.length < limit) return;
      if (!cancel) {
        throw new VenueError('rate_limited', `Lighter allows this account ${limit} transactions a minute and they are spent. Standard accounts get 40; Plus and Advanced 4,000.`);
      }
      await sleep(this.stamps[0] + WINDOW_MS - now + 10);
    }
  }
}
