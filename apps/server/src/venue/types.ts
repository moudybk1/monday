// The seam between Flume and the outside world. Implementations: a simulator (default), the
// live Perpl adapter, and paper trading (Perpl's real feed with simulated orders). Nothing above
// this file knows which one it is talking to.

import type { BookLevel, KeyField, MarketSpec, MarketSym, QuoteTarget, Side, VenueId } from '@monday/core';

/** Keep a request in `set` until it is answered: a kill waits for the ones that were on their way, then sweeps again. */
export function tracked<T>(set: Set<Promise<unknown>>, p: Promise<T>): Promise<T> {
  const done = () => void set.delete(p);
  set.add(p);
  p.then(done, done);
  return p;
}

/**
 * Cancel an order whose request ended without an answer and that turned out to rest after all: whoever sent it was told
 * it failed and may have sent another. Tried again for five minutes, or until the order is gone.
 */
export function pull(v: Pick<Venue, 'working' | 'cancelOrder'>, key: string, tries = 60): void {
  if (!v.working(key)) return;
  v.cancelOrder(key).catch(() => {
    if (tries > 1) setTimeout(() => pull(v, key, tries - 1), 5_000).unref();
  });
}

export interface MarketSnapshot {
  sym: MarketSym;
  mark: number;
  oracle: number;
  mid: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  bids: BookLevel[]; // best first, top ~15 levels, sizes in base units
  asks: BookLevel[];
  fundingRate: number; // per funding interval, as a fraction
  openInterest: number; // base units
  updatedAt: number; // ms epoch of the last heartbeat or message for this market
}

export interface Candle {
  t: number; // open time, ms
  o: number;
  h: number;
  l: number;
  c: number;
  v?: number; // traded notional in USD; the simulator does not report it
}

/** Public market data. One instance is shared by every runner. */
/** How long a watched market keeps its live book after the last watch() (MarketFeed.watch). */
export const WATCH_TTL_MS = 10 * 60_000;

export interface MarketFeed {
  start(): Promise<void>;
  stop(): void;
  /** Every market the venue lists (perps), keyed by Flume's name for it (its base asset): hundreds on some venues. */
  specs(): Partial<Record<MarketSym, MarketSpec>>;
  /**
   * Keep `sym`'s order book (and trades, where the feed has a tape) live until WATCH_TTL_MS after the last call. A feed
   * keeps CORE_MARKETS live always and any other market only while watched, so listing hundreds of markets never means
   * hundreds of subscriptions. Mark, oracle and funding may come for every market from one bulk stream or poll; a
   * snapshot of an unwatched market may have them without a book (bestBid/bestAsk null). Calling it again is cheap.
   */
  watch?(sym: MarketSym): void;
  /** `depth`: levels per side, 15 by default; the grouped book asks for every level the feed holds. */
  snapshot(sym: MarketSym, depth?: number): MarketSnapshot | null;
  /**
   * Candles, oldest first: 1-minute by default (volatility warm-up, the volume cap, the Smart Trader study). `resSec` asks
   * for wider ones (the chart's 5m to 1D); a feed that only has minutes may return those, and the API aggregates them.
   */
  candles(sym: MarketSym, fromMs: number, toMs: number, resSec?: number): Promise<Candle[]>;
  /**
   * The funding charged over the last 24 hours, as rates per hour (fractions, positive when longs pay). One per row of the
   * venue's history, evenly spaced, so their mean is the day's average. Empty for a market the venue does not list.
   */
  fundingDay(sym: MarketSym): Promise<number[]>;
  /** Real trades as they print, by taker side. Only Perpl's feed has a tape; paper trading fills against it. */
  onTrade?(cb: (t: TapeTrade) => void): void;
}

export interface TapeTrade {
  sym: MarketSym;
  price: number;
  size: number; // base units
  side: 'buy' | 'sell'; // the taker's side
  ts?: number; // when it printed; the receive time when the feed does not say
}

export type VenueErrorCode =
  | 'bad_signature' // token or secret wrong
  | 'read_only_key' // key lacks trade scope
  | 'no_account' // wallet has no exchange account
  | 'revoked' // key was valid, now rejected (401 / close 3401)
  | 'rate_limited' // close 1008
  | 'crosses_book'
  | 'rejected' // any other order-level rejection
  | 'disconnected'
  | 'unconfirmed' // no word yet on what became of the order: it may still fill
  | 'fatal'; // bad frame or wrong account (close 1011): stop and alert

export class VenueError extends Error {
  constructor(public code: VenueErrorCode, message: string) {
    super(message);
  }
}

/** The order was refused: nothing of it is working or will fill. Any other failure leaves that open. */
export const refused = (e: unknown) => e instanceof VenueError && e.code !== 'disconnected' && e.code !== 'unconfirmed';

export interface VenueAccount {
  accountId: number;
  balanceUsd: number; // collateral balance
  canTrade: boolean;
}

export interface VenuePosition {
  size: number; // signed base units, long positive
  entryPrice: number;
  /** Collateral the venue holds for this position, when it reports one (Perpl does); its leverage is notional over this. */
  marginUsd?: number;
}

export interface VenueFill {
  id: string;
  sym: MarketSym;
  side: Side; // bid = Flume bought, ask = Flume sold
  price: number;
  size: number;
  feeUsd: number;
  realizedUsd: number; // PnL realised by this fill, before fees
  isMaker: boolean;
  ts: number;
  /** Not one of Flume's orders (a trade placed by hand on the same account). Only the live venue can tell. */
  external?: boolean;
  /** The order that filled (`${market}:${order id}` on Perpl), so a plan can claim its own fills. */
  orderKey?: string;
}

/**
 * An order a plan places (Agentic Trade, TWAP). Never one of Flume's quotes: a Stop and a restart leave it alone,
 * only a Kill sweeps it.
 */
export interface OrderSpec {
  sym: MarketSym;
  /** bid buys, ask sells. */
  side: Side;
  /** Base units. */
  size: number;
  leverage: number;
  /** A limit price. Without one the order is a market order: IOC, filled at most `slippageBps` from the price. */
  price?: number;
  /** A limit order that only rests on the book (PostOnly). Without it a limit order takes what it can at once (IOC). */
  postOnly?: boolean;
  /**
   * 'gtc': a limit that takes what it can on arrival and rests the rest until cancelled (GTC / GTT on the venue), instead
   * of IOC. Ignored without a price, and when postOnly is set.
   */
  tif?: 'gtc';
  slippageBps?: number;
  /** A reduce-only close of this market's position: clamped to its size, and dropped by the venue once it is closed. */
  close?: boolean;
  /**
   * Not sent to the book until the mark reaches this price: gte at or above it, lte at or below. With `price` as well it
   * is a stop-limit (the triggered order is a limit at `price`); without, a stop-market.
   */
  trigger?: { price: number; when: 'gte' | 'lte' };
}

/** A maker's answer to an RFQ (Venue.requestQuotes). */
export interface RfqQuote {
  /** The venue's id for the quote (and whatever it needs to accept it, packed in). */
  id: string;
  sym: MarketSym;
  /** The side the taker (Flume's account) trades: bid buys. */
  side: Side;
  size: number;
  price: number;
  expiresAt: number;
}

/** A change to a working order (Venue.amendOrder): only the fields given change. */
export interface OrderChange {
  price?: number;
  /** The new total size, base units: not less than what has filled. */
  size?: number;
  triggerPrice?: number;
}

export interface VenueEvents {
  fill: (f: VenueFill) => void;
  /** The socket dropped or the key died. `fatal` errors mean the runner must stop. */
  error: (e: VenueError) => void;
}

/**
 * Trading for one user account. The venue owns order-level mechanics (open vs
 * change vs cancel, request ids, reconciliation after reconnect); the runner
 * owns strategy, requote thresholds and the request budget.
 */
export interface Venue {
  /** Sign in and load snapshots. Throws VenueError. */
  connect(): Promise<VenueAccount>;
  close(): void;
  connected(): boolean;
  account(): VenueAccount;
  position(sym: MarketSym): VenuePosition;
  /** The venue-confirmed resting quote for a side, or null. */
  quote(sym: MarketSym, side: Side): QuoteTarget | null;
  /**
   * Make the resting PostOnly quote on this side equal `target` (null cancels it).
   * Costs one request. Resolves when the venue accepts, rejects with VenueError.
   */
  setQuote(sym: MarketSym, side: Side, target: QuoteTarget | null, leverage: number): Promise<void>;
  /**
   * Cancel resting orders. `onlyOwn`: Flume's quotes only, so a Stop or a restart leaves the orders the user placed by
   * hand (their own stop losses and take profits) alone. A kill sweeps everything before it closes the positions.
   */
  cancelAll(onlyOwn?: boolean): Promise<void>;
  /** Close every position with reduce-only market orders. */
  flatten(): Promise<void>;
  /**
   * Place a plan's order. Resolves with its key once the venue has it (an IOC may already be done by then). A rejection
   * means nothing of it is left working: an order whose answer was lost and that rests after all is cancelled (`pull`).
   */
  placeOrder(o: OrderSpec): Promise<string>;
  cancelOrder(key: string): Promise<void>;
  /**
   * Change a working order in place where the venue can (modify / amend / replace), and answer the key it works under
   * now (some venues give the changed order a new id). Venues without it leave this out, and the Trade tab cancels and
   * places a new order instead. Throws VenueError when the venue refuses (the order filled meanwhile, a bad price).
   */
  amendOrder?(key: string, change: OrderChange): Promise<string>;
  /**
   * Dead-man switch: the venue cancels this account's orders at `atMs` unless it is called again first; null clears it.
   * The runner re-arms it every 30 s, about a minute ahead, while the market maker quotes, so a server that dies leaves
   * no quote resting for long. `syms`: the markets quoted, for venues whose switch works per market. Venues without one
   * (or whose key cannot use it) leave it out.
   */
  deadman?(atMs: number | null, syms: MarketSym[]): Promise<void>;
  /**
   * RFQ (request for quote, block trades): ask the venue's makers to price `size` at once, off the book. Answers the
   * quotes that came back within `timeoutMs` (best first); none is binding until accepted. Venues without RFQ leave it out.
   */
  requestQuotes?(r: { sym: MarketSym; side: Side; size: number; timeoutMs?: number }): Promise<RfqQuote[]>;
  /** Take one quote while it lives: answers what filled and at what price. Throws VenueError when it expired or was pulled. */
  acceptQuote?(q: RfqQuote): Promise<{ filled: number; price: number }>;
  /** The order is still working: resting, partly filled, or waiting for its trigger. */
  working(key: string): boolean;
  on<E extends keyof VenueEvents>(event: E, cb: VenueEvents[E]): void;
  /**
   * Read the account's fills since `since` (ms) back from the venue and report the ones not reported yet: a session
   * tells only of fills made while it is connected. Rejects when they cannot be read. Simulated accounts omit it.
   */
  readFills?(since: number): Promise<void>;
  /** Simulated accounts only: save balance and positions. Called inside the transaction that records a fill. */
  persist?(): void;
  /** Requests this venue has sent on its own count since connect: retries, keep-alives, sweeps. They spend the same rate limit. */
  requests?(): number;
  /**
   * A fill's position update has not arrived yet (Perpl sends them apart): until it does, the account's balance is off
   * by that position's margin and a position may exist that `flatten` cannot see. Venues that update both at once omit it.
   */
  settling?(): boolean;
}

/**
 * What opens a trading session. Perpl: the wallet, its account id, and the API key's token and secret. Another venue
 * maps its own key onto the same four fields (its adapter says how): `wallet` the address or account the key trades
 * for, `accountId` a subaccount or account index where the venue has one (else 0), `token` the key's public part
 * (agent address, key index), `secret` its private part. Only `token` and `secret` are sealed at rest. `slot`: which of the
 * user's accounts on the venue this is; only a simulated one needs it, as its wallet and account id are the same in all.
 */
export interface VenueCredentials {
  wallet: string;
  accountId: number;
  token: string;
  secret: string;
  slot?: number;
}

/** Everything the rest of the server needs from an execution venue. */
/** Flume's resting orders on an account (`${mkt}:${oid}`), kept across restarts so a crash does not orphan its quotes. */
export interface OwnOrders {
  load(): string[];
  save(keys: string[]): void;
}

export interface VenueDriver {
  /** sim and paper simulate orders; perpl and live send them to the venue (perpl is Perpl's own live driver). */
  kind: 'sim' | 'paper' | 'live';
  /** The exchange this driver trades. Perpl's drivers (sim, paper, perpl) leave it out. */
  venue?: VenueId;
  feed: MarketFeed;
  /**
   * Venues other than Perpl: the onboarding form's body as credentials, its shape checked (throws VenueError
   * 'rejected' naming what is wrong). `wallet` is the signed-in wallet, for venues whose account is that same address.
   */
  credentialsFrom?(body: unknown, wallet: string): VenueCredentials;
  /** Venues other than Perpl: the boxes of the key form, named as `credentialsFrom` reads them. */
  keyFields?: KeyField[];
  /**
   * Requests a minute one account's runner may send on this venue, its own upkeep (renewals, sweeps) included. Absent:
   * TRADING_REQ_BUDGET_PER_MIN, which is sized for Perpl.
   */
  budgetPerMin?: number;
  /**
   * Does this wallet own an exchange account? Onboarding step 2, and the balance the policy and plan checks read.
   * `accountId`: the sub-account a stored key trades for, on venues that have them (else the wallet's main account);
   * `slot`: which of the wallet's simulated accounts.
   */
  detectAccount(wallet: string, accountId?: number, slot?: number): Promise<{ accountId: number; balanceUsd: number } | null>;
  minDepositUsd(): number;
  /** `own` remembers which resting orders are Flume's. Without it (a key check) nothing on the account is Flume's. */
  open(creds: VenueCredentials, own?: OwnOrders): Venue;
}

/** Orders reach a real book: Perpl's own driver or another venue's live adapter. The book then shows Flume's own orders. */
export const isLive = (d: Pick<VenueDriver, 'kind'>) => d.kind === 'live';
