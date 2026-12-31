// Trading for one Aster account: REST orders signed by an approved agent (API wallet), the user-data stream (a
// listenKey) for order, fill, balance and position events, and a REST snapshot on every (re)connect that the stream's
// events are then replayed onto, newest description of each order winning.

import { randomBytes } from 'node:crypto';
import type { MarketSym, QuoteTarget, Side } from '@monday/core';
import { z } from 'zod';
import { pull, VenueError, type MarketFeed, type OrderChange, type OrderSpec, type OwnOrders, type Venue, type VenueAccount, type VenueCredentials, type VenueErrorCode, type VenueEvents, type VenuePosition } from '../types';
import { AsterClient, AsterError, AsterSigner, UNKNOWN_ORDER, normalizeKey, priceStr, qtyStr, syncClock, type AsterConfig, type AsterContext, type AsterMarket, type Params } from './rest';
import { openLink, type Link } from './socket';

// newClientOrderId prefixes: Flume's quotes, and Flume's other orders (plans, the Trade tab, a kill's closes). What
// Flume sent is what makes an order Flume's, so a restart can tell its quotes from the user's own orders.
const QUOTE_TAG = 'flmq';
const ORDER_TAG = 'flmp';

const CONNECT_TIMEOUT_MS = 20_000;
const KEEPALIVE_MS = 30 * 60_000; // a listenKey lives 60 minutes past its last keep-alive
const REFRESH_MS = 60_000; // REST balances and positions (weight 5), in case a stream event went missing
const SILENCE_MS = 60_000; // the user stream is quiet when nothing trades; our pings keep proving it alive
// Fills are read back from this long before the stream last showed life: one may have been on its way, and Aster's clock
// is not ours. One read twice is reported once.
const MISSED_MARGIN_MS = 30_000;
// Between two markets of readFills' background round: a quarter of the 2,400 weight a minute that Aster allows this
// server's address (userTrades weighs 5), whatever number of accounts read at once; the books need up to 1,420 of it.
const READ_EVERY_MS = 500;
const READ_RETRY_MS = 60_000; // after a read that failed: a rate limit counts by the minute
// A fill and its ACCOUNT_UPDATE arrive apart, normally milliseconds apart. Until the position catches up (or this long
// has passed) the position is the last one plus the fills since, and the venue says it is settling.
const SETTLE_MS = 5_000;
const LEVERAGE_RETRY_MS = 60_000;
const RATES_EVERY_MS = 3_600_000;
// The dead-man switch is not sent again for a market whose countdown would end within this long of the one set.
const DEADMAN_SLACK_MS = 5_000;
const DEADMAN_MIN_MS = 1_000; // Aster advises against a countdown that is too small
const OPEN = new Set(['NEW', 'PARTIALLY_FILLED']);
// After a good session these mean the key or the account is gone for good: stop rather than retry.
const FINAL: VenueErrorCode[] = ['revoked', 'no_account', 'bad_signature', 'read_only_key', 'fatal'];
const HEDGE = 'The Aster account is in Hedge Mode. Flume trades One-way Mode: switch Position Mode to One-way in Aster\'s preferences (it needs no open positions or orders), then connect again.';

/** An order as REST and the stream describe it, in human units. */
interface AsterOrder {
  symbol: string;
  id: number;
  cid: string;
  side: Side;
  type: string; // the original type: LIMIT, MARKET, STOP, STOP_MARKET, ...
  tif: string; // GTC, IOC, GTX (post-only), ...
  status: string;
  price: number;
  qty: number;
  filled: number;
  reduceOnly: boolean;
  t: number; // update time on Aster's clock: the newest description of an order wins
}

const keyOf = (symbol: string, id: number) => `${symbol}:${id}`;

function fromRest(r: any): AsterOrder {
  return {
    symbol: String(r.symbol), id: Number(r.orderId), cid: String(r.clientOrderId ?? ''), side: r.side === 'BUY' ? 'bid' : 'ask',
    type: String(r.origType ?? r.type ?? ''), status: String(r.status ?? ''), price: Number(r.price ?? 0), qty: Number(r.origQty ?? 0),
    filled: Number(r.executedQty ?? 0), reduceOnly: r.reduceOnly === true || r.reduceOnly === 'true', t: Number(r.updateTime ?? r.time ?? 0),
    tif: String(r.timeInForce ?? ''),
  };
}

/** ORDER_TRADE_UPDATE's `o`. */
function fromStream(o: any): AsterOrder {
  return {
    symbol: String(o.s), id: Number(o.i), cid: String(o.c ?? ''), side: o.S === 'BUY' ? 'bid' : 'ask', type: String(o.ot ?? o.o ?? ''),
    status: String(o.X ?? ''), price: Number(o.p ?? 0), qty: Number(o.q ?? 0), filled: Number(o.z ?? 0), reduceOnly: o.R === true, t: Number(o.T ?? 0),
    tif: String(o.f ?? ''),
  };
}

const cidOf = (tag: string) => `${tag}${Date.now().toString(36)}${randomBytes(6).toString('hex')}`; // 25 of the 36 chars allowed

/** One trade of the account, from the stream (`o` of a TRADE) or from /fapi/v3/userTrades. */
interface Trade { symbol: string; tradeId: number; orderId: number; side: Side; price: number; size: number; fee: number; feeAsset: string; realized: number; maker: boolean; t: number; cid?: string }

interface Pos { size: number; entryPrice: number; marginUsd?: number; t: number }
interface Unsettled { t: number; q: number; price: number; at: number }

const Agent = z.object({
  agentAddress: z.string(),
  canPerpTrade: z.boolean().optional(),
  canWithdraw: z.boolean().optional(),
  expired: z.coerce.number().optional(),
});

const Account = z.object({
  canTrade: z.boolean().optional(),
  assets: z.array(z.object({ asset: z.string(), walletBalance: z.coerce.number(), updateTime: z.coerce.number().optional() })).default([]),
  positions: z.array(z.object({
    symbol: z.string(),
    positionAmt: z.coerce.number(),
    entryPrice: z.coerce.number(),
    leverage: z.coerce.number().optional(),
    isolated: z.boolean().optional(),
    isolatedWallet: z.coerce.number().optional(),
    positionSide: z.string().optional(),
    updateTime: z.coerce.number().optional(),
  })).default([]),
});

const Brackets = z.array(z.object({
  symbol: z.string(),
  brackets: z.array(z.object({ initialLeverage: z.coerce.number().positive(), maintMarginRatio: z.coerce.number().positive() })).min(1),
}));

// The account's own fees and the bracket table are per account but land in the shared market specs: read at most
// once an hour per server, by whichever account connects first. commissionRate weighs 20 per market.
const ratesAt = new WeakMap<AsterContext, number>();

let nextRead = 0; // when the next background read of any account may go
const readSlot = () => {
  const at = (nextRead = Math.max(Date.now(), nextRead + READ_EVERY_MS));
  return pause(at - Date.now());
};
const pause = (ms: number) => new Promise<void>((r) => void setTimeout(r, ms).unref?.());

export class AsterVenue implements Venue {
  private ctx: AsterContext | null = null;
  private client: AsterClient | null = null;
  private link: Link | null = null;
  private boot: { resolve: () => void; reject: (e: VenueError) => void } | null = null;
  private gen = 0; // bumped per stream socket: a snapshot taken for an older socket is dropped
  private ready = false; // stream open and the snapshot applied
  private wasReady = false; // this key has had a good session before
  private queued: any[] | null = null; // stream events held while a snapshot loads
  private downAt = 0; // when the last good stream was last heard: the fills since are fetched on reconnect
  private missed = new Set<string>(); // the markets whose fills since `downAt` are not read back yet
  private sentTo = new Map<string, number>(); // Aster symbol -> when an order last went there
  private unread: { since: number; symbols: Set<string>; busy: boolean } | null = null; // what readFills has still to read
  private timers: ReturnType<typeof setInterval>[] = [];

  private agentCanTrade = false;
  private accountCanTrade = true;
  private hedge = false;
  private balances = new Map<string, { wb: number; t: number }>();
  private positions = new Map<MarketSym, Pos>();
  private unsettled = new Map<MarketSym, Unsettled[]>();
  private leverage = new Map<MarketSym, number>();
  private leverageFailedAt = new Map<MarketSym, number>();

  private orders = new Map<string, AsterOrder>(); // `${symbol}:${orderId}` -> every open order in Flume's markets
  private gone = new Set<string>(); // finished orders: nothing reopens one, so a late event cannot revive it
  private slots = new Map<string, string>(); // `${sym}:${side}` -> key of Flume's quote
  private inflight = new Map<string, string>(); // slot -> client id of the quote being placed
  private strays: string[] = [];
  private quotes = new Set<string>(); // every quote Flume placed or adopted (bounded); fills of these are Flume's
  private placed = new Set<string>(); // Flume's other orders (bounded): never quotes, but their fills are Flume's too
  // Flume's resting quotes as of the last look, kept through a reconnect and (through `store`) a restart.
  private own = new Set<string>();
  private savedOwn = '';
  private gaveUp = new Set<string>(); // client ids of plan orders whose answer was lost: theirs may still land
  private queue = new Map<string, Promise<void>>(); // one quote request in flight per slot
  private seenFills = new Set<string>();
  private armed = new Map<string, number>(); // Aster symbol -> when its dead-man countdown ends, on our clock
  private deadmanRun: Promise<void> = Promise.resolve(); // one dead-man update at a time
  private handlers: { [E in keyof VenueEvents]: VenueEvents[E][] } = { fill: [], error: [] };

  constructor(
    private cfg: AsterConfig,
    private loadCtx: () => Promise<AsterContext>,
    private feed: MarketFeed,
    private creds: VenueCredentials,
    private store?: OwnOrders,
    private onClose?: () => void,
  ) {
    for (const key of store?.load() ?? []) {
      this.own.add(key);
      this.quotes.add(key); // one that filled while Flume was away is still Flume's
    }
    this.savedOwn = [...this.own].sort().join(',');
  }

  get wallet(): string {
    return this.creds.wallet;
  }

  // ---- Venue ----

  async connect(): Promise<VenueAccount> {
    if (this.link) return this.account();
    const key = normalizeKey(this.creds.secret);
    if (!key) throw new VenueError('bad_signature', 'The API wallet key is not a private key (expected 32 bytes in hex).');
    const signer = new AsterSigner(this.cfg, this.creds.wallet, key);
    if (this.creds.token && this.creds.token.toLowerCase() !== signer.address.toLowerCase()) {
      throw new VenueError('bad_signature', `The private key is not API wallet ${this.creds.token}'s.`);
    }
    this.client = new AsterClient(this.cfg, signer);
    try {
      this.ctx = await this.loadCtx();
    } catch (e) {
      throw new VenueError('disconnected', `Aster market list unavailable: ${e instanceof Error ? e.message : e}`);
    }
    await syncClock(this.cfg);
    await this.checkAgent();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.failBoot(new VenueError('disconnected', 'Aster\'s account stream did not start in time.')), CONNECT_TIMEOUT_MS);
      this.boot = { resolve: () => (clearTimeout(timer), resolve()), reject: (e) => (clearTimeout(timer), reject(e)) };
      this.link = openLink(() => this.streamUrl(), {
        open: () => void this.resync(),
        frame: (m) => this.onFrame(m),
        closed: (code, reason, err, seenAt) => this.onClosed(code, reason, err, seenAt),
      }, { name: 'user stream', silenceMs: SILENCE_MS });
    });
    this.timers.push(setInterval(() => void this.keepAlive(), KEEPALIVE_MS), setInterval(() => void this.refresh(), REFRESH_MS));
    for (const t of this.timers) t.unref?.();
    void this.loadRates();
    return this.account();
  }

  close(): void {
    this.ready = false;
    this.gen++;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    // The listenKey is not deleted: Aster hands every session of an account the same one, so deleting it would cut
    // the stream of another session of this account (a key check while the runner trades). It lapses in 60 minutes.
    this.link?.stop();
    this.link = null;
    this.onClose?.();
  }

  connected(): boolean {
    return this.ready;
  }

  account(): VenueAccount {
    // Wallet balance (realised PnL, fees and funding in, unrealised PnL out) of the dollar assets. Other collateral in
    // Multi-Assets Mode (BTC, ASTER, ...) is not counted, which only makes Flume more careful.
    let usd = 0;
    for (const [asset, b] of this.balances) if (this.ctx?.stable.has(asset)) usd += b.wb;
    return { accountId: this.creds.accountId, balanceUsd: usd, canTrade: this.agentCanTrade && this.accountCanTrade && !this.hedge };
  }

  position(sym: MarketSym): VenuePosition {
    const p = this.positions.get(sym);
    let size = p?.size ?? 0;
    let entry = p?.entryPrice ?? 0;
    for (const f of this.pending(sym)) {
      const next = size + f.q;
      if (size === 0 || Math.sign(next) !== Math.sign(size)) entry = next ? f.price : 0; // opened, or flipped through flat
      else if (Math.abs(next) > Math.abs(size)) entry = (entry * Math.abs(size) + f.price * Math.abs(f.q)) / Math.abs(next); // added
      size = next;
    }
    const m = this.ctx?.markets[sym];
    if (m) size = Number(qtyStr(m, size));
    return { size, entryPrice: size ? entry : 0, ...(p?.marginUsd ? { marginUsd: p.marginUsd } : {}) };
  }

  quote(sym: MarketSym, side: Side): QuoteTarget | null {
    const o = this.resting(`${sym}:${side}`);
    const m = this.ctx?.markets[sym];
    return o && m ? { price: o.price, size: Number(qtyStr(m, o.qty - o.filled)) } : null;
  }

  setQuote(sym: MarketSym, side: Side, target: QuoteTarget | null, leverage: number): Promise<void> {
    const m = this.ctx?.markets[sym];
    if (!m) return Promise.reject(new VenueError(this.ctx ? 'rejected' : 'disconnected', `${sym} is not tradable on this venue`));
    this.feed.watch?.(sym); // its book tells an amend from a crossing price
    const slot = `${sym}:${side}`;
    // Serialise per slot: a second order sent before the first one's id is known would leave two quotes resting.
    const run = (this.queue.get(slot) ?? Promise.resolve()).catch(() => {}).then(() => this.applyQuote(m, side, slot, target, leverage));
    this.queue.set(slot, run);
    return run;
  }

  async cancelAll(onlyOwn = false): Promise<void> {
    this.requireReady();
    await Promise.allSettled(this.queue.values()); // let in-flight quotes land first so nothing posts behind the sweep
    if (onlyOwn) {
      const own = new Set([...this.quotes, ...this.slots.values()]);
      return allOrThrow([...this.orders.keys()].filter((k) => own.has(k)).map((k) => this.cancelKey(k)));
    }
    // A kill sweeps every order in Flume's markets, the user's own stops included: one request per market that has
    // any, as Aster lists them now (which also catches an order the stream never told us about) or as Flume knows them.
    let listed: unknown[] = [];
    let unlisted: unknown = null;
    try {
      const r = await this.api('GET', '/fapi/v3/openOrders');
      if (Array.isArray(r)) listed = r;
    } catch (e) {
      unlisted = e; // sweep the markets Flume knows of, then say the sweep may have missed some
    }
    const symbols = new Set([...listed.map((r) => fromRest(r).symbol), ...[...this.orders.values()].map((o) => o.symbol)]);
    await allOrThrow([...symbols].filter((s) => this.ctx!.bySymbol.has(s)).map(async (symbol) => {
      await this.api('DELETE', '/fapi/v3/allOpenOrders', { symbol });
      for (const [k, o] of this.orders) if (o.symbol === symbol) this.drop(k);
    }));
    if (unlisted) throw unlisted;
  }

  /** Reduce-only market orders for every position in Flume's markets, in pieces no larger than Aster takes. */
  async flatten(): Promise<void> {
    this.requireReady();
    await allOrThrow(this.openMarkets().map(async (m) => {
      const pos = this.position(m.spec.sym).size;
      for (let left = Math.abs(pos); left > m.step / 2; left -= m.marketMaxQty) {
        await this.place({ symbol: m.symbol, side: pos > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: qtyStr(m, Math.min(left, m.marketMaxQty)), reduceOnly: 'true', newClientOrderId: cidOf(ORDER_TAG), newOrderRespType: 'RESULT' });
      }
    }));
    // The position update can trail the order response. Give it a moment, then ask REST before saying it is not flat.
    for (let i = 0; i < 20 && this.openMarkets().length; i++) await new Promise((r) => setTimeout(r, 100));
    if (this.openMarkets().length) await this.refresh();
    const left = this.openMarkets().length;
    if (left) throw new VenueError('rejected', `${left} position(s) still open on Aster after the market close`);
    if (this.settling()) throw new VenueError('rejected', 'a fill is still settling on Aster; closing again in a moment');
  }

  settling(): boolean {
    return [...this.unsettled.keys()].some((sym) => this.pending(sym).length > 0);
  }

  on<E extends keyof VenueEvents>(event: E, cb: VenueEvents[E]): void {
    this.handlers[event].push(cb);
  }

  /**
   * A plan's order. Market: an IOC limit at most `slippageBps` past the touch (Aster's MARKET has no bound but the
   * symbol's own), or a plain MARKET without one. Limit: post-only (GTX), GTC with `tif`, else IOC. Close: reduce-only,
   * clamped to the position. Trigger: a STOP_MARKET / TAKE_PROFIT_MARKET on the mark; a closing one for the whole position
   * is close-all, so it covers whatever size that has grown to when it fires, and one for part of it is reduce-only with
   * its own size (Aster takes neither a quantity nor reduceOnly with closePosition). Trigger with a price: a stop-limit
   * (STOP / TAKE_PROFIT), which rests at its price once triggered (GTC, or GTX when post-only); Aster has no close-all for
   * those, so a closing one is reduce-only and clamped like any close. Resolves with the order key once Aster has the order.
   */
  async placeOrder(o: OrderSpec): Promise<string> {
    this.requireReady();
    const m = this.ctx?.markets[o.sym];
    if (!m) throw new VenueError('rejected', `${o.sym} is not tradable on this venue`);
    this.feed.watch?.(o.sym); // a market order is priced off its book
    let size = o.size;
    const stopLimit = o.trigger !== undefined && o.price != null;
    let whole = false;
    if (o.close) {
      const pos = this.position(o.sym).size;
      if (!pos || (o.side === 'ask') !== (pos > 0)) throw new VenueError('rejected', `No ${o.sym} position for this order to close.`);
      whole = size > Math.abs(pos) - m.step / 2; // a step's rounding short of it still means all of it
      if (!o.trigger || stopLimit) size = Math.min(size, Math.abs(pos));
    }
    const quantity = qtyStr(m, size, o.close ? 'down' : 'near');
    if (!(Number(quantity) > 0)) throw new VenueError('rejected', `invalid size ${o.size} ${o.sym}`);
    const p: Params = { symbol: m.symbol, side: o.side === 'bid' ? 'BUY' : 'SELL' };
    if (o.trigger) {
      // A sell stop fires at or below its price and a buy stop at or above; take-profits the other way round.
      const stop = (o.side === 'ask') === (o.trigger.when === 'lte');
      if (stopLimit) {
        Object.assign(p, { type: stop ? 'STOP' : 'TAKE_PROFIT', quantity, price: priceStr(m, o.price!), timeInForce: o.postOnly ? 'GTX' : 'GTC' });
        if (o.close) p.reduceOnly = 'true';
      } else {
        p.type = stop ? 'STOP_MARKET' : 'TAKE_PROFIT_MARKET';
        if (whole) p.closePosition = 'true';
        else Object.assign(p, { quantity }, o.close && { reduceOnly: 'true' });
      }
      p.stopPrice = priceStr(m, o.trigger.price);
      p.workingType = 'MARK_PRICE'; // one thin-book print cannot spike the mark the way it can the last price
    } else {
      p.quantity = quantity;
      if (o.price != null) Object.assign(p, { type: 'LIMIT', timeInForce: o.postOnly ? 'GTX' : o.tif === 'gtc' ? 'GTC' : 'IOC', price: priceStr(m, o.price) });
      else if (o.slippageBps != null) Object.assign(p, { type: 'LIMIT', timeInForce: 'IOC', price: this.capPrice(m, o.side, o.slippageBps) });
      else p.type = 'MARKET';
      if (o.close) p.reduceOnly = 'true';
    }
    p.newClientOrderId = cidOf(ORDER_TAG);
    p.newOrderRespType = 'RESULT'; // IOC, GTX and MARKET orders come back with their final status
    if (!o.close) await this.ensureLeverage(m, o.leverage);
    const r = await this.place(p);
    if (o.postOnly && !o.trigger && o.price != null && r.status === 'EXPIRED') throw new VenueError('crosses_book', 'Aster expired the post-only order: it would have crossed the book.');
    return r.id ? keyOf(r.symbol, r.id) : '';
  }

  async cancelOrder(key: string): Promise<void> {
    this.requireReady();
    return this.cancelKey(key);
  }

  /**
   * Change a working LIMIT order in place: one PUT /fapi/v3/order with its price and its new total quantity. The order
   * keeps its id, so its key does not change; since 2026-10-21 Aster also resets its time priority, so it goes to the back
   * of the queue at its price as a new order would. Aster cannot amend a trigger order (STOP, TAKE_PROFIT and their
   * market forms) nor a trigger price: those are refused, and the caller cancels and places a new order. A post-only
   * order is never moved across the book (Aster does not say an amend keeps it from taking).
   */
  async amendOrder(key: string, change: OrderChange): Promise<string> {
    this.requireReady();
    const o = this.orders.get(key);
    const m = o && this.ctx?.bySymbol.get(o.symbol);
    if (!o || !m) throw new VenueError('rejected', `Order ${key} is not working on Aster: it filled, was cancelled, or is unknown.`);
    if (change.triggerPrice != null || o.type !== 'LIMIT') {
      throw new VenueError('rejected', `Aster cannot change ${o.type === 'LIMIT' ? 'a trigger price' : `a ${o.type} order`} in place: cancel the order and place a new one.`);
    }
    if (change.price != null && !(change.price > 0)) throw new VenueError('rejected', `invalid price ${change.price}`);
    const price = priceStr(m, change.price ?? o.price);
    const quantity = qtyStr(m, change.size ?? o.qty);
    if (!(Number(quantity) > o.filled)) {
      throw new VenueError('rejected', `The new size ${quantity} ${m.spec.sym} is not above the ${o.filled} already filled: cancel the order instead.`);
    }
    if (Number(price) === o.price && Number(quantity) === o.qty) return key;
    this.feed.watch?.(m.spec.sym);
    if (o.tif === 'GTX' && this.crosses(m, o.side, Number(price))) {
      throw new VenueError('crosses_book', `A post-only ${o.side === 'bid' ? 'buy' : 'sell'} at ${price} would take liquidity: it must stay ${o.side === 'bid' ? 'under the best ask' : 'above the best bid'}.`);
    }
    try {
      const r = await this.api('PUT', '/fapi/v3/order', { symbol: o.symbol, orderId: o.id, side: o.side === 'bid' ? 'BUY' : 'SELL', quantity, price });
      if (r?.orderId) this.applyOrder(fromRest(r));
    } catch (e) {
      if (!isUnknownOrder(e)) throw e;
      this.drop(key);
      throw new VenueError('rejected', `Order ${key} is not working on Aster any more: it filled or was cancelled.`);
    }
    return key;
  }

  /**
   * Dead-man switch, per market: POST /fapi/v3/countdownCancelAll (weight 10) for each quoted market, with the time
   * left until `atMs`; each call replaces that market's countdown, and when one runs out Aster cancels every order in
   * the market, the user's own included. Markets armed before and no longer in `syms` (all of them, on null) are
   * disarmed with 0. A market whose countdown would end within DEADMAN_SLACK_MS of the one already set is skipped, so a
   * call soon after another sends nothing. Requests go one at a time, arming first; a refusal does not stop the rest,
   * and the first is thrown as 'rejected' once they are done (that market is tried again on the next call). An arm that
   * got no answer may stand at Aster all the same: it is sent again by the next arm, and a clear covers it.
   */
  deadman(atMs: number | null, syms: MarketSym[]): Promise<void> {
    const run = this.deadmanRun.catch(() => {}).then(() => this.applyDeadman(atMs, syms));
    this.deadmanRun = run;
    return run;
  }

  working(key: string): boolean {
    return this.orders.has(key);
  }

  requests(): number {
    return this.client?.sent ?? 0;
  }

  private async applyDeadman(atMs: number | null, syms: MarketSym[]): Promise<void> {
    const want = new Set(atMs === null ? [] : syms.flatMap((sym) => this.ctx?.markets[sym]?.symbol ?? []));
    const calls: [string, number | null][] = [];
    for (const symbol of want) {
      const cur = this.armed.get(symbol);
      if (cur === undefined || Math.abs(cur - atMs!) >= DEADMAN_SLACK_MS) calls.push([symbol, atMs]);
    }
    for (const symbol of this.armed.keys()) if (!want.has(symbol)) calls.push([symbol, null]);
    let failed: VenueError | null = null;
    for (const [symbol, at] of calls) {
      try {
        // A relative countdown, so the two clocks need not agree.
        await this.api('POST', '/fapi/v3/countdownCancelAll', { symbol, countdownTime: at === null ? 0 : Math.max(DEADMAN_MIN_MS, Math.round(at - Date.now())) });
        if (at === null) this.armed.delete(symbol);
        else this.armed.set(symbol, at);
      } catch (e) {
        if (at !== null && !(e instanceof VenueError && e.code === 'rejected')) this.armed.set(symbol, 0); // when it ends is not known
        failed ??= new VenueError('rejected', `Aster dead-man switch on ${symbol}: ${e instanceof Error ? e.message : e}`);
      }
    }
    if (failed) throw failed;
  }

  // ---- quotes and orders ----

  private async applyQuote(m: AsterMarket, side: Side, slot: string, target: QuoteTarget | null, leverage: number): Promise<void> {
    this.requireReady();
    const cur = this.resting(slot);
    if (!target) return cur ? this.cancelKey(keyOf(cur.symbol, cur.id)) : undefined;
    const price = priceStr(m, target.price);
    const qty = qtyStr(m, target.size);
    if (!(Number(price) > 0 && Number(qty) > 0)) throw new VenueError('rejected', `invalid quote ${target.size} @ ${target.price}`);
    if (cur) {
      if (Number(price) === cur.price && Number(qty) === Number(qtyStr(m, cur.qty - cur.filled))) return;
      // An amend is one request and keeps the order id. Since 2026-10-21 it also sends the order to the back of the
      // queue, so it buys nothing over a new order but atomicity. Aster does not say whether an amended GTX order still
      // refuses to take, so a price that would cross the book is a cancel and a fresh post-only order instead.
      if (!this.crosses(m, side, Number(price))) return this.amend(cur, price, qtyStr(m, cur.filled + Number(qty)));
      await this.cancelKey(keyOf(cur.symbol, cur.id));
    }
    await this.ensureLeverage(m, leverage);
    const cid = cidOf(QUOTE_TAG);
    this.inflight.set(slot, cid);
    try {
      const r = await this.place({ symbol: m.symbol, side: side === 'bid' ? 'BUY' : 'SELL', type: 'LIMIT', timeInForce: 'GTX', quantity: qty, price, newClientOrderId: cid, newOrderRespType: 'RESULT' });
      if (r.status === 'EXPIRED') throw new VenueError('crosses_book', 'Aster expired the post-only quote: it would have crossed the book.');
    } finally {
      this.inflight.delete(slot);
    }
  }

  private async amend(cur: AsterOrder, price: string, quantity: string): Promise<void> {
    const key = keyOf(cur.symbol, cur.id);
    try {
      // `quantity` is the order's new total: what has filled plus the size wanted on the book.
      const r = await this.api('PUT', '/fapi/v3/order', { symbol: cur.symbol, orderId: cur.id, side: cur.side === 'bid' ? 'BUY' : 'SELL', quantity, price });
      if (r?.orderId) this.applyOrder(fromRest(r));
    } catch (e) {
      // Filled or cancelled under us: the slot is empty, which the caller's next setQuote repairs with a new order.
      if (isUnknownOrder(e)) return this.drop(key);
      throw e;
    }
  }

  /** Sends a new order; its key is Flume's before the stream can report it, so its fills are never taken for the user's. */
  private async place(p: Params): Promise<AsterOrder> {
    const cid = String(p.newClientOrderId);
    this.sentTo.set(String(p.symbol), Date.now());
    const r = fromRest(await this.api('POST', '/fapi/v3/order', p).catch((e) => {
      // The answer is lost, not the order: one that rests, now or once it shows up, is cancelled. (A quote that turns up
      // is taken back into its slot instead.)
      if (e instanceof VenueError && e.code === 'disconnected' && cid.startsWith(ORDER_TAG)) {
        const o = [...this.orders.values()].find((x) => x.cid === cid);
        if (o) pull(this, keyOf(o.symbol, o.id));
        else this.gaveUp.add(cid);
      }
      throw e;
    }));
    if (r.id) {
      const key = keyOf(r.symbol, r.id);
      if (cid.startsWith(QUOTE_TAG)) this.remember(this.quotes, key);
      else this.remember(this.placed, key);
      this.applyOrder(r);
    }
    return r;
  }

  private async cancelKey(key: string): Promise<void> {
    const o = this.orders.get(key);
    if (!o) return;
    try {
      await this.api('DELETE', '/fapi/v3/order', { symbol: o.symbol, orderId: o.id });
    } catch (e) {
      if (!isUnknownOrder(e)) throw e; // unknown: already filled or cancelled, which is what a cancel wants
    }
    this.drop(key);
  }

  /** Would a resting order at this price take liquidity? With no book to look at (a market not watched), assume it would. */
  private crosses(m: AsterMarket, side: Side, price: number): boolean {
    const s = this.feed.snapshot(m.spec.sym, 1);
    const touch = side === 'bid' ? s?.bestAsk : s?.bestBid;
    if (touch == null) return true;
    return side === 'bid' ? price >= touch : price <= touch;
  }

  /** The IOC limit for a market order: `bps` past the touch, inside PERCENT_PRICE (beyond it Aster refuses the order). */
  private capPrice(m: AsterMarket, side: Side, bps: number): string {
    const s = this.feed.snapshot(m.spec.sym, 1);
    if (!s) throw new VenueError('disconnected', `No ${m.spec.sym} market data to price the order.`);
    const ref = (side === 'bid' ? s.bestAsk : s.bestBid) ?? s.mark;
    let px = side === 'bid' ? ref * (1 + bps / 1e4) : ref * (1 - bps / 1e4);
    if (s.mark > 0) px = side === 'bid' ? Math.min(px, s.mark * m.pctUp) : Math.max(px, s.mark * m.pctDown);
    return priceStr(m, px, side === 'bid' ? 'down' : 'up');
  }

  /**
   * Leverage on Aster is an account setting per market, not part of an order. It is set when it differs from what an
   * order asks; if Aster refuses (lowering it under an isolated position, say) the order goes out at the account's
   * current leverage, which moves only the margin held, never the size, and the change is tried again a minute later.
   */
  private async ensureLeverage(m: AsterMarket, leverage: number): Promise<void> {
    const want = Math.max(1, Math.min(Math.round(leverage), Math.floor(m.spec.maxLeverage)));
    const sym = m.spec.sym;
    if (!Number.isFinite(want) || this.leverage.get(sym) === want) return;
    if (Date.now() - (this.leverageFailedAt.get(sym) ?? 0) < LEVERAGE_RETRY_MS) return;
    try {
      const r = await this.api('POST', '/fapi/v3/leverage', { symbol: m.symbol, leverage: want });
      this.leverage.set(sym, Number(r?.leverage ?? want));
    } catch (e) {
      this.leverageFailedAt.set(sym, Date.now());
      console.warn(`[aster] ${sym} leverage ${want}x not set: ${e instanceof Error ? e.message : e}`);
    }
  }

  private resting(slot: string): AsterOrder | undefined {
    const key = this.slots.get(slot);
    return key ? this.orders.get(key) : undefined;
  }

  /** The markets with a position, the account's own (a fill's position update may still be due). */
  private openMarkets(): AsterMarket[] {
    const syms = new Set([...this.positions.keys(), ...this.unsettled.keys()]);
    return [...syms].flatMap((s) => this.ctx?.markets[s] ?? []).filter((m) => this.position(m.spec.sym).size !== 0);
  }

  private requireReady(): void {
    if (!this.ready) throw new VenueError('disconnected', 'Aster account stream is down');
  }

  private api(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, params?: Params): Promise<any> {
    if (!this.client) return Promise.reject(new VenueError('disconnected', 'not connected to Aster'));
    return this.client.call(method, path, params);
  }

  // ---- order book of the account ----

  /** The newest description of an order wins; a finished order stays finished. */
  private applyOrder(o: AsterOrder): void {
    if (!this.ctx?.bySymbol.has(o.symbol)) return; // other markets are not Flume's to touch
    const key = keyOf(o.symbol, o.id);
    if (this.gone.has(key)) return;
    const cur = this.orders.get(key);
    if (cur && cur.t > o.t) return;
    if (OPEN.has(o.status)) this.track(key, o);
    else this.drop(key);
  }

  private track(key: string, o: AsterOrder): void {
    const known = this.orders.has(key);
    this.orders.set(key, o);
    if (known) return;
    if (this.gaveUp.delete(o.cid)) {
      this.remember(this.placed, key);
      return pull(this, key);
    }
    // Someone else's order on this account (by hand, or another app), or one of Flume's plans: tracked so a Kill
    // sweeps it, never adopted as a quote.
    const quote = o.type === 'LIMIT' && !o.reduceOnly && (o.cid.startsWith(QUOTE_TAG) || this.own.has(key) || this.quotes.has(key));
    if (!quote) return;
    this.remember(this.quotes, key);
    this.own.add(key);
    this.saveOwn();
    const slot = `${this.ctx!.bySymbol.get(o.symbol)!.spec.sym}:${o.side}`;
    const held = this.slots.get(slot);
    if (!held || held === key || !this.orders.has(held)) return void this.slots.set(slot, key);
    // Two of Flume's quotes on one side: the one the current request placed wins, and the other one goes.
    const loser = this.inflight.get(slot) === o.cid ? held : key;
    if (loser === held) this.slots.set(slot, key);
    if (this.ready) void this.cancelKey(loser).catch(() => {});
    else this.strays.push(loser);
  }

  private drop(key: string): void {
    this.orders.delete(key);
    this.remember(this.gone, key);
    for (const [slot, k] of this.slots) if (k === key) this.slots.delete(slot);
    if (this.own.delete(key)) this.saveOwn();
  }

  private remember(set: Set<string>, key: string): void {
    set.add(key);
    if (set.size > 5_000) for (const k of [...set].slice(0, 1_000)) set.delete(k); // oldest first
  }

  private saveOwn(): void {
    const s = [...this.own].sort().join(',');
    if (s === this.savedOwn) return;
    this.savedOwn = s;
    try {
      this.store?.save([...this.own]);
    } catch (e) {
      console.error('[aster] could not save Flume\'s orders:', e instanceof Error ? e.message : e);
    }
  }

  // ---- balances, positions, fills ----

  /** /fapi/v3/account (or accountWithJoinMargin): balances, positions, leverage. `full` replaces what is known. */
  private applyAccount(raw: unknown, full: boolean): void {
    const a = Account.parse(raw);
    this.accountCanTrade = a.canTrade !== false;
    if (full) {
      // The whole truth as of now: fills seen so far are in it, and the account's position mode is read afresh.
      this.balances.clear();
      this.positions.clear();
      this.unsettled.clear();
      this.hedge = false;
    }
    for (const b of a.assets) this.setBalance(b.asset, b.walletBalance, b.updateTime ?? 0);
    for (const p of a.positions) {
      // One-way Mode lists one BOTH position per market; Hedge Mode lists LONG and SHORT ones instead.
      if (p.positionSide && p.positionSide !== 'BOTH') this.hedge = true;
      const m = this.ctx?.bySymbol.get(p.symbol);
      if (!m) continue;
      if (p.leverage) this.leverage.set(m.spec.sym, p.leverage);
      this.setPosition(m.spec.sym, { size: p.positionAmt, entryPrice: p.entryPrice, marginUsd: p.isolated ? p.isolatedWallet : undefined, t: p.updateTime ?? 0 });
    }
  }

  private setBalance(asset: string, wb: number, t: number): void {
    const cur = this.balances.get(asset);
    if (cur && cur.t > t) return;
    this.balances.set(asset, { wb, t });
  }

  private setPosition(sym: MarketSym, p: Pos): void {
    const cur = this.positions.get(sym);
    if (cur && cur.t > p.t) return;
    this.positions.set(sym, p);
    // Fills up to this update are in it now.
    const left = (this.unsettled.get(sym) ?? []).filter((f) => f.t > p.t);
    if (left.length) this.unsettled.set(sym, left);
    else this.unsettled.delete(sym);
  }

  /** Fills newer than the market's last position update, and young enough that the update is still due. */
  private pending(sym: MarketSym): Unsettled[] {
    const now = Date.now();
    const list = (this.unsettled.get(sym) ?? []).filter((f) => now - f.at < SETTLE_MS);
    if (!list.length) this.unsettled.delete(sym);
    return list;
  }

  /** `history`: read back after the account's snapshot, whose position counts it already. */
  private onAccountTrade(t: Trade, history = false): void {
    const m = this.ctx?.bySymbol.get(t.symbol);
    if (!m || !(t.size > 0)) return;
    // The user's address is in the id: fill ids are global, and two of Flume's users can be the two sides of a trade.
    const id = `aster:${this.creds.wallet.toLowerCase()}:${t.symbol}:${t.tradeId}:${t.orderId}`;
    if (this.seenFills.has(id)) return;
    if (this.seenFills.size > 10_000) this.seenFills.clear(); // coarse bound; a replay would have to span 10k fills
    this.seenFills.add(id);
    const sym = m.spec.sym;
    const q = t.side === 'bid' ? t.size : -t.size;
    if (!history && t.t > (this.positions.get(sym)?.t ?? 0)) this.unsettled.set(sym, [...(this.unsettled.get(sym) ?? []), { t: t.t, q, price: t.price, at: Date.now() }]);
    const key = keyOf(t.symbol, t.orderId);
    const cid = t.cid ?? this.orders.get(key)?.cid ?? '';
    const flume = this.quotes.has(key) || this.placed.has(key) || cid.startsWith(QUOTE_TAG) || cid.startsWith(ORDER_TAG);
    // A fee paid in a dollar asset is its own amount; one paid in another (ASTER at a discount) is valued at the
    // account's rate on the notional.
    const fee = !t.feeAsset || this.ctx!.stable.has(t.feeAsset) ? t.fee : (t.price * t.size * (t.maker ? m.spec.makerFeeBps : m.spec.takerFeeBps)) / 1e4;
    this.emit('fill', {
      id, sym, side: t.side, price: t.price, size: t.size, feeUsd: fee, realizedUsd: t.realized, isMaker: t.maker, ts: t.t,
      external: !flume, orderKey: key,
    });
  }

  // ---- the stream ----

  private async streamUrl(): Promise<string> {
    const r = await this.api('POST', '/fapi/v3/listenKey');
    if (!r?.listenKey) throw new VenueError('disconnected', 'Aster returned no listenKey');
    return `${this.cfg.wsUrl}/ws/${r.listenKey}`;
  }

  private onFrame(m: any): void {
    if (this.queued) this.queued.push(m);
    else this.handle(m);
  }

  private handle(m: any): void {
    switch (m?.e) {
      case 'ORDER_TRADE_UPDATE': {
        const o = m.o ?? {};
        // TRADE is a fill; CALCULATED is a liquidation's.
        if ((o.x === 'TRADE' || o.x === 'CALCULATED') && Number(o.l) > 0) {
          this.onAccountTrade({
            symbol: String(o.s), tradeId: Number(o.t), orderId: Number(o.i), side: o.S === 'BUY' ? 'bid' : 'ask', price: Number(o.L), size: Number(o.l),
            fee: Number(o.n ?? 0), feeAsset: String(o.N ?? ''), realized: Number(o.rp ?? 0), maker: o.m === true, t: Number(o.T ?? m.T ?? m.E), cid: String(o.c ?? ''),
          });
        }
        this.applyOrder(fromStream(o));
        break;
      }
      case 'ACCOUNT_UPDATE': {
        const t = Number(m.T ?? m.E);
        for (const b of m.a?.B ?? []) this.setBalance(String(b.a), Number(b.wb), t);
        for (const p of m.a?.P ?? []) {
          if (p.ps && p.ps !== 'BOTH') continue; // Hedge Mode sides: the config update below stops the session
          const mk = this.ctx?.bySymbol.get(p.s);
          if (mk) this.setPosition(mk.spec.sym, { size: Number(p.pa), entryPrice: Number(p.ep), marginUsd: p.mt === 'isolated' ? Number(p.iw) : undefined, t });
        }
        break;
      }
      case 'ACCOUNT_CONFIG_UPDATE': {
        const mk = m.ac?.s ? this.ctx?.bySymbol.get(m.ac.s) : undefined;
        if (mk && Number(m.ac.l) > 0) this.leverage.set(mk.spec.sym, Number(m.ac.l));
        if (m.ai?.d === true) {
          // Switched to Hedge Mode under a running session: every order would now be refused.
          this.hedge = true;
          if (this.ready) this.fail(new VenueError('fatal', HEDGE));
        }
        break;
      }
      case 'listenKeyExpired':
        this.link?.bounce(); // a new socket asks for a new key
        break;
    }
  }

  /** On every stream socket: snapshot over REST, fetch the fills missed while down, replay what the stream sent meanwhile. */
  private async resync(): Promise<void> {
    const gen = this.gen;
    this.queued = [];
    try {
      const [acct, open] = await Promise.all([
        this.api('GET', '/fapi/v3/account'),
        this.api('GET', '/fapi/v3/openOrders'),
        // The main wallet can widen an agent's rights at any time: every new session checks them again. connect()
        // has just checked them for the first one. Too powerful now means the key Flume was given is gone.
        this.wasReady && this.checkAgent().catch((e) => {
          throw e instanceof VenueError && (e.code === 'rejected' || e.code === 'read_only_key') ? new VenueError('revoked', e.message) : e;
        }),
      ]);
      if (gen !== this.gen) return;
      const from = this.downAt - MISSED_MARGIN_MS;
      // Kept until read: the snapshot below forgets which markets these were. An order sent while the stream was already
      // dead is in neither the orders nor the positions.
      if (this.downAt) for (const symbol of [...this.active(), ...[...this.sentTo].filter(([, at]) => at >= from).map(([s]) => s)]) this.missed.add(symbol);
      this.applyAccount(acct, true);
      if (this.hedge) throw new VenueError(this.wasReady ? 'fatal' : 'rejected', HEDGE);
      this.orders.clear();
      this.slots.clear();
      this.strays = [];
      for (const r of open as unknown[]) this.applyOrder(fromRest(r));
      if (this.downAt) await this.backfill(this.missed, from);
      if (gen !== this.gen) return;
      // Aster does not promise order under load: replay by event time.
      const queued = (this.queued ?? []).sort((a, b) => Number(a?.E ?? 0) - Number(b?.E ?? 0));
      this.queued = null;
      for (const m of queued) this.handle(m);
      this.onReady();
    } catch (e) {
      if (gen !== this.gen) return;
      const err = this.final(e);
      if (this.boot) return this.failBoot(err);
      if (FINAL.includes(err.code)) return this.fail(err);
      if (err.code !== 'disconnected') this.emit('error', err); // the bounce reports the disconnect itself
      this.link?.bounce(); // try again on a fresh socket
    }
  }

  /** The markets with one of the account's open orders or positions. */
  private active(): Set<string> {
    return new Set([...[...this.orders.values()].map((o) => o.symbol), ...[...this.positions].filter(([, p]) => p.size).flatMap(([s]) => this.ctx!.markets[s]?.symbol ?? [])]);
  }

  /**
   * Aster tells fills one market at a time, and reading every listed one (some 550, weight 5) takes more than the weight
   * of a minute. So this resolves once the markets that matter are read: those with an open order, a position, one of
   * Flume's quotes (also from before a restart), or an order that filled since (a plan's stop, say, in a market now flat).
   * The others follow in the background, slowly, until all are read. Called again after a failure, it goes on where it
   * stopped.
   */
  async readFills(since: number): Promise<void> {
    if (this.unread?.since !== since) this.unread = { since, symbols: new Set(this.ctx?.bySymbol.keys()), busy: false };
    const u = this.unread;
    const first = new Set([...this.active(), ...[...this.quotes].map((k) => k.slice(0, k.lastIndexOf(':'))), ...(await this.filledSince(since))]);
    for (const symbol of first) {
      if (!u.symbols.has(symbol)) continue;
      await this.backfill(new Set([symbol]), since);
      u.symbols.delete(symbol);
    }
    void this.readRest(u);
  }

  private async readRest(u: NonNullable<typeof this.unread>): Promise<void> {
    if (u.busy) return;
    u.busy = true;
    for (const symbol of u.symbols) {
      for (let read = false; !read; ) {
        await readSlot();
        if (!this.link || this.unread !== u) return; // closed, or asked anew
        read = await this.backfill(new Set([symbol]), u.since).then(() => true, () => pause(READ_RETRY_MS).then(() => false));
      }
      u.symbols.delete(symbol);
    }
    if (this.unread === u) this.unread = null;
  }

  /** The markets of the orders that filled since: one request for the latest 1,000 orders of the week, in every market. */
  private async filledSince(since: number): Promise<string[]> {
    try {
      const rows = await this.api('GET', '/fapi/v3/allOrders', { limit: 1000 });
      return (Array.isArray(rows) ? rows : []).filter((r) => Number(r.executedQty) > 0 && Number(r.updateTime) >= since).map((r) => String(r.symbol));
    } catch (e) {
      if (!(e instanceof VenueError && e.code === 'rejected')) throw e;
      return []; // refused, and it would be again: the background round finds them
    }
  }

  /**
   * Fills made while Flume could not hear of them. A market leaves `symbols` once it is read. A read that fails throws,
   * to be tried again; one Aster refuses would be refused again.
   * ponytail: the first 1,000 fills per market (Aster's page); page on by time if an account ever makes more in one gap.
   */
  private async backfill(symbols: Set<string>, since: number): Promise<void> {
    for (const symbol of [...symbols]) {
      let rows: any[] = [];
      try {
        rows = (await this.api('GET', '/fapi/v3/userTrades', { symbol, startTime: since, limit: 1000 })) as any[];
      } catch (e) {
        if (!(e instanceof VenueError && e.code === 'rejected')) throw e;
        console.warn(`[aster] fills missed on ${symbol} were refused: ${e.message}`);
      }
      for (const r of rows) {
        this.onAccountTrade({
          symbol: String(r.symbol), tradeId: Number(r.id), orderId: Number(r.orderId), side: r.side === 'BUY' ? 'bid' : 'ask', price: Number(r.price), size: Number(r.qty),
          fee: Number(r.commission ?? 0), feeAsset: String(r.commissionAsset ?? ''), realized: Number(r.realizedPnl ?? 0), maker: r.maker === true, t: Number(r.time),
        }, true);
      }
      symbols.delete(symbol);
    }
  }

  private onReady(): void {
    this.ready = true;
    this.wasReady = true;
    this.downAt = 0;
    // Flume's quotes that were not in the snapshot were filled or cancelled while it was away.
    for (const key of this.own) if (!this.orders.has(key)) this.own.delete(key);
    this.saveOwn();
    // More than one of Flume's quotes on a side cannot all be "the" quote: the first stays, the rest are cancelled.
    for (const key of this.strays.splice(0)) void this.cancelKey(key).catch(() => {});
    this.boot?.resolve();
    this.boot = null;
  }

  private onClosed(code: number, reason: string, err?: unknown, seenAt = Date.now()): boolean {
    if (this.ready) this.downAt = seenAt;
    this.ready = false;
    this.gen++; // a snapshot in flight for this socket is void
    this.queued = null;
    const e = err !== undefined ? this.final(err) : new VenueError('disconnected', `Aster account stream closed (${code}${reason ? ` ${reason}` : ''})`);
    if (this.boot) {
      this.failBoot(e); // connect() failed: stay down, the caller decides
      return false;
    }
    this.emit('error', e);
    if (FINAL.includes(e.code)) {
      this.close();
      return false;
    }
    return true; // back off, take a new listenKey, reconcile from a snapshot
  }

  /** A failure as Flume reports it: an auth refusal after a good session means the key was revoked or expired. */
  private final(e: unknown): VenueError {
    const v = e instanceof VenueError ? e : new VenueError('disconnected', e instanceof Error ? e.message : String(e));
    return v.code === 'bad_signature' && this.wasReady ? new VenueError('revoked', v.message) : v;
  }

  private fail(err: VenueError): void {
    this.close();
    this.emit('error', err);
  }

  private failBoot(err: VenueError): void {
    const boot = this.boot;
    this.boot = null;
    this.close();
    boot?.reject(err);
  }

  // ---- REST upkeep ----

  /**
   * The no-withdraw promise, checked against Aster itself: the agent must be approved for this account, allowed to
   * trade perps, and not allowed to withdraw. A permission Aster does not report counts as not proven, so it is refused.
   */
  private async checkAgent(): Promise<void> {
    const list = z.array(Agent).safeParse(await this.api('GET', '/fapi/v3/agent'));
    if (!list.success) throw new VenueError('rejected', 'Aster did not report this API wallet\'s permissions, so Flume cannot confirm it is unable to withdraw.');
    const me = list.data.find((a) => a.agentAddress.toLowerCase() === this.client!.signer.address.toLowerCase());
    if (!me) throw new VenueError('bad_signature', `API wallet ${this.client!.signer.address} is not approved for ${this.creds.wallet} on Aster.`);
    if (me.canWithdraw !== false) {
      throw new VenueError('rejected', me.canWithdraw
        ? 'This Aster API wallet is allowed to withdraw. Flume only takes keys that cannot: turn Withdraw off for it (or create a new one without it), then add it again.'
        : 'Aster did not say whether this API wallet can withdraw, so Flume will not use it.');
    }
    if (me.expired && me.expired <= Date.now()) throw new VenueError('revoked', `This Aster API wallet expired on ${new Date(me.expired).toISOString().slice(0, 10)}. Approve a new one.`);
    this.agentCanTrade = me.canPerpTrade === true;
    if (!this.agentCanTrade) throw new VenueError('read_only_key', 'This Aster API wallet may not trade perpetuals. Turn on Perps trading for it, then add it again.');
  }

  private async keepAlive(): Promise<void> {
    try {
      await this.api('PUT', '/fapi/v3/listenKey');
    } catch (e) {
      // -1125: the key is gone already; a new socket takes a new one. Anything else: the next keep-alive is in time.
      if (e instanceof AsterError && e.apiCode === -1125) this.link?.bounce();
    }
  }

  /** The account over REST: corrects balances and positions if the stream missed an update. */
  private async refresh(): Promise<void> {
    if (!this.ready) return;
    try {
      this.applyAccount(await this.api('GET', '/fapi/v3/account'), false);
    } catch (e) {
      const err = this.final(e);
      if (FINAL.includes(err.code)) this.fail(err);
    }
  }

  /**
   * The leverage brackets, into the shared specs (see `ratesAt`): Aster's schedule is the same for every account, it is
   * only behind a key. The account's own commission rate is not written there: specs are shared by every user of the
   * server, and one account's fee tier must not become another's. Each fill carries the fee the account really paid.
   */
  private async loadRates(): Promise<void> {
    const ctx = this.ctx!;
    if (Date.now() - (ratesAt.get(ctx) ?? 0) < RATES_EVERY_MS) return;
    ratesAt.set(ctx, Date.now());
    try {
      for (const b of Brackets.parse(await this.api('GET', '/fapi/v3/leverageBrackets'))) {
        const m = ctx.bySymbol.get(b.symbol);
        if (!m) continue;
        // Bracket 1 is the smallest notional, with the highest leverage and the lowest maintenance margin.
        m.spec.maxLeverage = b.brackets[0].initialLeverage;
        m.spec.maintLeverage = 1 / b.brackets[0].maintMarginRatio;
      }
    } catch (e) {
      ratesAt.delete(ctx); // try again with the next session
      console.warn(`[aster] account fees and brackets not loaded: ${e instanceof Error ? e.message : e}`);
    }
  }

  private emit<E extends keyof VenueEvents>(event: E, arg: Parameters<VenueEvents[E]>[0]): void {
    for (const cb of this.handlers[event]) {
      try {
        (cb as (a: typeof arg) => void)(arg);
      } catch (e) {
        console.error(`[aster] ${event} listener failed:`, e instanceof Error ? e.message : e);
      }
    }
  }
}

const isUnknownOrder = (e: unknown) => e instanceof AsterError && e.apiCode !== null && UNKNOWN_ORDER.includes(e.apiCode);

async function allOrThrow(requests: Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(requests)).find((r) => r.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}
