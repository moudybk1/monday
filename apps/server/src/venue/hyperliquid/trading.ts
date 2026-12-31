// Trading for one Hyperliquid account through an API wallet ("agent") the account approved. Writes are signed L1
// actions over HTTP, the ones made in the same tick sent as one batch (rest.ts). The account's state streams over the
// shared user socket (user.ts), or is polled over REST while the socket has no room for this account or is down.
//
// An API wallet can place and cancel orders and change leverage; withdrawals and transfers to anyone else are signed by
// the account's own key, which Flume never holds (agentSendAsset only moves funds between the account's own balances).
// connect() refuses any key that Hyperliquid does not list as an agent of the account.

import type { MarketSym, QuoteTarget, Side } from '@monday/core';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { floatToWire, hlSize } from '../../hedge/hl-sign';
import { pull, VenueError, type OrderChange, type OrderSpec, type OwnOrders, type Venue, type VenueAccount, type VenueCredentials, type VenueEvents, type VenuePosition } from '../types';
import type { HlMarket, HyperliquidFeed } from './feed';
import {
  aggressivePx, cloidKind, errorCode, exchange, info, ipWeight, newCloid, orderGone, orderWire, passivePx,
  type Action, type HlNet, type HlStatus, type OrderType, type Signer,
} from './rest';
import type { UserHandlers, UserHub } from './user';

/** A market order with no cap of its own takes up to 5% from the mid: the Python SDK's DEFAULT_SLIPPAGE. */
const MARKET_SLIPPAGE_BPS = 500;
/** A stop's room once it fires, as the hedge's bands use: a stop that cannot fill is worse than a poor price. */
const TRIGGER_SLIPPAGE_BPS = 1_000;
/** An action's answer and the account streams race each other: the answer is trusted over a snapshot this long. */
const GRACE_MS = 5_000;
// Polling, for an account the socket does not carry: the state (weight 2) every 2 s; open orders and fills (weight 20
// each) every 15 s, or at once when a position moved. About 220 weight a minute per account.
const POLL_MS = 2_000;
const POLL_SLOW_MS = 15_000;
/** IP weight a minute above which a poll round is skipped, leaving the rest of the 1,200 to orders and the feed. */
const POLL_CEILING = 900;
/** Fills are asked for again from this far back: the ones already seen are dropped by id. */
const FILL_OVERLAP_MS = 5_000;
/** A fill's account state that never arrives stops standing in for it after this long. */
const POSITION_LAG_MS = 20_000;
/** Polled account data older than this does not count as connected. */
const STALE_MS = 10_000;
const MODE_EVERY_MS = 10 * 60_000;
/** Hyperliquid wants a scheduled cancel at least 5 s ahead; one more second for the request's way there. */
const DEADMAN_LEAD_MS = 6_000;
/** A dead-man time that would move by less than this is not sent again. */
const DEADMAN_SLACK_MS = 5_000;

export type AccountMode = 'standard' | 'unified';

interface Resting {
  key: string; // `${coin}:${oid}`
  sym: MarketSym;
  coin: string;
  asset: number;
  oid: number;
  cloid: string | null;
  side: Side;
  px: number;
  left: number;
  /** The whole order, what has filled included: an amend's new size is a total, and `size - left` stays filled. */
  size: number;
  reduceOnly: boolean;
  trigger: boolean;
  /** Its type as the order wire carries it: a modify sends the whole order again. */
  t: OrderType;
}

interface Held {
  size: number;
  entry: number;
  margin: number;
  upnl: number;
  lev?: { type: string; value: number };
}

export interface WireState {
  assetPositions?: { position: { coin: string; szi: string; entryPx: string | null; unrealizedPnl?: string; marginUsed?: string; leverage?: { type: string; value: number } } }[];
  marginSummary?: { accountValue: string };
  time?: number;
}
export interface WireSpot {
  balances?: { coin: string; total: string }[];
}
interface WireOrder {
  coin: string;
  side: string;
  limitPx: string;
  sz: string;
  oid: number;
  cloid?: string | null;
  reduceOnly?: boolean;
  isTrigger?: boolean;
  origSz?: string;
  orderType?: string; // Limit, Stop Market, Stop Limit, Take Profit Market, Take Profit Limit
  tif?: string | null; // Alo, Ioc or Gtc; none on a trigger order
  triggerPx?: string;
}
interface WireFill {
  coin: string;
  px: string;
  sz: string;
  side: string;
  time: number;
  startPosition: string;
  closedPnl: string;
  oid: number;
  crossed: boolean;
  fee: string;
  tid: number;
  cloid?: string | null;
}

type Op =
  | { kind: 'order'; alo: boolean; wire: Action }
  | { kind: 'modify'; oid: number; wire: Action }
  | { kind: 'cancel'; asset: number; oid: number };
interface Queued {
  op: Op;
  resolve: (s: HlStatus) => void;
  reject: (e: VenueError) => void;
}

const FLAT: VenuePosition = { size: 0, entryPrice: 0 };

/** Unified and portfolio-margin accounts keep their balance in the spot clearinghouse; the perp state's is not theirs. */
export async function accountMode(net: HlNet, user: string): Promise<AccountMode> {
  const m = await info<string>(net, { type: 'userAbstraction', user });
  return m === 'unifiedAccount' || m === 'portfolioMargin' ? 'unified' : 'standard';
}

/**
 * The account's cash: what equity is without unrealised PnL, so it only moves with fills, fees and funding (the runner
 * adds unrealised PnL from the positions itself). A unified account's USDC total carries the perps' unrealised PnL
 * (checked on mainnet 2026-12-17: total minus it held constant as the mark moved), as the perp account value does.
 * Portfolio margin counts only USDC here: HYPE, BTC or USDT held as collateral are left out, so equity reads low.
 */
export function cashOf(mode: AccountMode, st: WireState, spot: WireSpot | null): number {
  const upnl = (st.assetPositions ?? []).reduce((a, p) => a + (Number(p.position.unrealizedPnl) || 0), 0);
  const equity = mode === 'unified' ? usdcOf(spot) : Number(st.marginSummary?.accountValue) || 0;
  return equity - upnl;
}

const usdcOf = (spot: WireSpot | null) => Number(spot?.balances?.find((b) => b.coin === 'USDC')?.total) || 0;

export class HyperliquidVenue implements Venue {
  private signer: Signer;
  private addr: string; // the address traded: the approving account or one of its sub-accounts
  private mode: AccountMode = 'standard';
  private modeAt = 0;
  private ready = false;
  private closed = false;
  private connecting: Promise<VenueAccount> | null = null;

  // Account state, from the socket or a poll
  private positions = new Map<string, Held>(); // coin -> position, every market of the main dex (they all carry PnL)
  private perpValue = 0;
  private spotUsdc = 0;
  private stateTime = 0; // server time of the last account state
  /** Positions as fills reported them, until an account state that includes the fill arrives. */
  private pending = new Map<MarketSym, { size: number; entry: number; fillTime: number; at: number }>();

  // Orders
  private orders = new Map<string, Resting>(); // every open order of the account on the main dex
  private slots = new Map<string, string>(); // `${sym}:${side}` -> key of the order that is Flume's quote
  private own = new Set<string>(); // Flume's resting quotes, kept through a restart by `store`
  private savedOwn = '';
  private mine = new Set<string>(); // keys of orders Flume placed this session
  private strays: string[] = [];
  private gaveUp = new Set<string>(); // cloids of plan orders reported failed without an answer: theirs may still land
  private inflight = new Set<string>(); // cloids sent and not answered yet: their order is not someone else's
  private fresh = new Map<string, number>(); // key -> until: placed moments ago, a snapshot may predate it
  private gone = new Map<string, number>(); // key -> until: done moments ago, a snapshot may still list it
  private queue = new Map<string, Promise<void>>(); // one quote request in flight per slot
  private batch: Queued[] = [];
  private levSet = new Map<string, number>(); // coin -> leverage set this session
  /** The dead-man time Hyperliquid holds: a time, none (null), or not known yet (undefined, before the first call). */
  private deadmanAt: number | null | undefined = undefined;
  /** Hyperliquid refused the switch this session: it is not asked again. */
  private deadmanOff = false;

  // Fills and polling
  private seenFills = new Set<string>();
  private fillsFrom = 0; // server time at connect: fills before it are history
  private lastFillAt = 0;
  private wsLive = false;
  private poller?: ReturnType<typeof setInterval>;
  private polling = false;
  private polledAt = 0;
  private ordersDue = 0;
  private fillsDue = 0;
  private downNoted = false;
  private extra = 0; // actions sent on this venue's own count: leverage changes, stray cancels
  private handlers: { [E in keyof VenueEvents]: VenueEvents[E][] } = { fill: [], error: [] };

  private streams: UserHandlers = {
    state: (st) => this.onState(st),
    spot: (sp) => this.onSpot(sp),
    orders: (list) => this.onOrders(list),
    fills: (fills) => this.onFills(fills),
    live: (on) => {
      this.wsLive = on;
      // Back to polling: catch up on orders and fills at the next round.
      if (!on) this.ordersDue = this.fillsDue = 0;
    },
  };

  constructor(private net: HlNet, private feed: HyperliquidFeed, private hub: UserHub, creds: VenueCredentials, private store?: OwnOrders) {
    const key = (creds.secret.startsWith('0x') ? creds.secret : `0x${creds.secret}`) as Hex;
    let address: string;
    try {
      address = privateKeyToAccount(key).address.toLowerCase();
    } catch {
      throw new VenueError('bad_signature', 'The API wallet key is not a valid private key.');
    }
    this.signer = { key, address, vault: null };
    this.addr = creds.wallet.toLowerCase();
    for (const k of store?.load() ?? []) {
      this.own.add(k);
      this.mine.add(k); // one that filled while Flume was away is still Flume's
    }
    this.savedOwn = [...this.own].sort().join(',');
  }

  // ---- Venue ----

  connect(): Promise<VenueAccount> {
    if (this.closed) return Promise.reject(new VenueError('disconnected', 'venue closed'));
    if (this.ready) return Promise.resolve(this.account());
    return (this.connecting ??= this.boot().finally(() => (this.connecting = null)));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    clearInterval(this.poller);
    this.hub.unwatch(this.addr, this.streams);
    for (const q of this.batch.splice(0)) q.reject(new VenueError('disconnected', 'venue closed'));
  }

  connected(): boolean {
    return this.ready && !this.closed && (this.wsLive || Date.now() - this.polledAt < STALE_MS);
  }

  account(): VenueAccount {
    return { accountId: 0, balanceUsd: this.cash(), canTrade: this.ready && !this.closed };
  }

  position(sym: MarketSym): VenuePosition {
    const m = this.feed.market(sym);
    if (!m) return { ...FLAT };
    const p = this.pending.get(sym);
    if (p && Date.now() - p.at < POSITION_LAG_MS) return { size: p.size, entryPrice: p.entry };
    const h = this.positions.get(m.coin);
    return h ? { size: h.size, entryPrice: h.entry, marginUsd: h.margin } : { ...FLAT };
  }

  quote(sym: MarketSym, side: Side): QuoteTarget | null {
    const o = this.resting(`${sym}:${side}`);
    return o ? { price: o.px, size: o.left } : null;
  }

  setQuote(sym: MarketSym, side: Side, target: QuoteTarget | null, leverage: number): Promise<void> {
    const m = this.feed.market(sym);
    if (!m) return Promise.reject(new VenueError('rejected', `${sym} is not tradable on Hyperliquid`));
    const slot = `${sym}:${side}`;
    // Serialised per slot: a second order sent before the first one's id is known would leave two quotes resting.
    const run = (this.queue.get(slot) ?? Promise.resolve()).catch(() => {}).then(() => this.applyQuote(m, side, slot, target, leverage));
    this.queue.set(slot, run);
    return run;
  }

  async cancelAll(onlyOwn = false): Promise<void> {
    this.requireReady();
    await Promise.allSettled(this.queue.values()); // let in-flight quotes land first so nothing rests behind the sweep
    const own = new Set([...this.own, ...this.slots.values()]);
    const keys = [...this.orders.values()].filter((o) => !onlyOwn || own.has(o.key) || cloidKind(o.cloid) === 'quote').map((o) => o.key);
    await allOrThrow(keys.map((k) => this.cancelKey(k))); // one batched cancel action
  }

  /** Reduce-only IOC orders for every position on the main dex, then a fresh read of the account to confirm. */
  async flatten(): Promise<void> {
    this.requireReady();
    const open = this.openPositions();
    const sent = await Promise.allSettled(open.map(({ m, size }) => this.sendOrder(m, size < 0, Math.abs(size), true, { limit: { tif: 'Ioc' } }, this.marketPx(m, size < 0, MARKET_SLIPPAGE_BPS))));
    await this.reload(false).catch(() => {});
    const left = this.openPositions().length;
    if (left) {
      const why = sent.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason;
      throw new VenueError('rejected', `${left} position(s) still open after the IOC close${why instanceof Error ? ` (${why.message})` : ''}`);
    }
    if (this.settling()) throw new VenueError('rejected', 'a fill is still settling on Hyperliquid; closing again in a moment');
  }

  /**
   * A plan's order (Agentic Trade, TWAP, the Trade tab). A close is reduce-only, so Hyperliquid never lets it open the
   * other way and cancels it once the position is gone; a trigger rests with Hyperliquid and fires on the mark whether
   * or not Flume is running. Resolves with the order key, which fills name; '' never happens here.
   */
  async placeOrder(o: OrderSpec): Promise<string> {
    this.requireReady();
    const m = this.feed.market(o.sym);
    if (!m) throw new VenueError('rejected', `${o.sym} is not tradable on Hyperliquid`);
    const buy = o.side === 'bid';
    let size = hlSize(o.size, m.szDecimals);
    if (o.close) {
      const held = this.position(o.sym).size;
      if (!held || buy !== held < 0) throw new VenueError('rejected', `No ${o.sym} position for this order to close.`);
      // A stop keeps the size it was given, so later entry fills stay covered: Hyperliquid clamps a reduce-only order
      // to the position when it executes. Anything else is clamped now.
      if (!o.trigger) size = Math.min(size, hlSize(Math.abs(held), m.szDecimals));
    }
    if (!(size > 0)) throw new VenueError('rejected', `invalid size ${o.size} ${o.sym}`);

    let t: OrderType;
    let px: number;
    if (o.trigger) {
      const triggerPx = aggressivePx(o.trigger.price, m.szDecimals, buy);
      const slip = (o.slippageBps ?? TRIGGER_SLIPPAGE_BPS) / 1e4;
      // A stop-limit becomes the user's own limit once it fires (never rounded worse); a stop-market an order capped by
      // its slippage room.
      px = o.price != null ? passivePx(o.price, m.szDecimals, buy) : aggressivePx(triggerPx * (buy ? 1 + slip : 1 - slip), m.szDecimals, buy);
      // Hyperliquid names a trigger by what it does to the order's side: a buy that fires on the way up is a stop ("sl"),
      // on the way down a take ("tp"); a sell the other way round (trading/order-types).
      const tpsl = (o.trigger.when === 'gte') === buy ? 'sl' : 'tp';
      t = { trigger: { isMarket: o.price == null, triggerPx: floatToWire(triggerPx), tpsl } };
    } else if (o.price != null) {
      // The user's own limit: rounding must never make it worse than what they asked for. GTC takes what it can and
      // rests the rest; without it the order is IOC.
      px = passivePx(o.price, m.szDecimals, buy);
      t = { limit: { tif: o.postOnly ? 'Alo' : o.tif === 'gtc' ? 'Gtc' : 'Ioc' } };
    } else {
      px = this.marketPx(m, buy, o.slippageBps ?? MARKET_SLIPPAGE_BPS);
      t = { limit: { tif: 'Ioc' } };
    }
    if (!(px > 0)) throw new VenueError('rejected', `invalid price for ${o.sym}`);
    if (!o.close) await this.ensureLeverage(m, o.leverage);
    return this.sendOrder(m, buy, size, Boolean(o.close), t, px);
  }

  cancelOrder(key: string): Promise<void> {
    if (!this.ready || this.closed) return Promise.reject(new VenueError('disconnected', 'Hyperliquid session is closed'));
    return this.cancelKey(key);
  }

  /**
   * Change a working order with one modify, which sends the whole order again. Hyperliquid usually answers with a new
   * oid: the key it works under now is returned, and fills, working() and cancelOrder() follow it. `size` is the new
   * total, so what has filled stays filled; a stop-market keeps the slippage room it was given past its trigger.
   */
  async amendOrder(key: string, change: OrderChange): Promise<string> {
    this.requireReady();
    const o = this.orders.get(key);
    const m = o && this.feed.market(o.sym);
    if (!o || !m) throw new VenueError('rejected', `Order ${key} is not working on Hyperliquid: it filled, was cancelled, or is not on this account.`);
    const buy = o.side === 'bid';
    const trig = 'trigger' in o.t ? o.t.trigger : null;
    if (change.triggerPrice != null && !trig) throw new VenueError('rejected', `Order ${key} has no trigger price to change.`);
    if (change.price != null && trig?.isMarket) throw new VenueError('rejected', `Order ${key} is a stop-market: it has a trigger price, no limit price.`);

    let size = o.size;
    let left = o.left;
    if (change.size != null) {
      const filled = Number((o.size - o.left).toFixed(m.szDecimals));
      size = hlSize(change.size, m.szDecimals);
      left = hlSize(size - filled, m.szDecimals);
      if (!(left > 0)) throw new VenueError('rejected', `${filled} ${o.sym} of order ${key} has filled already: a new size must be more than that.`);
    }
    let px = change.price != null ? passivePx(change.price, m.szDecimals, buy) : o.px;
    let t = o.t;
    if (trig && change.triggerPrice != null) {
      const triggerPx = aggressivePx(change.triggerPrice, m.szDecimals, buy);
      if (trig.isMarket) px = aggressivePx(triggerPx * (o.px / Number(trig.triggerPx)), m.szDecimals, buy);
      t = { trigger: { ...trig, triggerPx: floatToWire(triggerPx) } };
    }
    if (!(px > 0 && Number.isFinite(px))) throw new VenueError('rejected', `invalid price for ${o.sym}`);
    if (px === o.px && Math.abs(left - o.left) < 1e-12 && JSON.stringify(t) === JSON.stringify(o.t)) return key;

    // Flume's own orders keep their kind of cloid, so their fills stay Flume's; an order placed by hand goes without.
    const kind = cloidKind(o.cloid);
    const cloid = kind ? newCloid(kind) : null;
    const st = await this.send({ kind: 'modify', oid: o.oid, wire: orderWire(o.asset, buy, px, left, o.reduceOnly, t, cloid) }, cloid).catch(async (e) => {
      // No answer: the change may hold all the same, under a key nobody watches. Asked for half a minute what became of it.
      for (let i = 0; cloid && e instanceof VenueError && e.code === 'disconnected' && i < 10; i++) {
        await new Promise((r) => setTimeout(r, 3_000).unref());
        const found = await this.lookup(cloid).catch(() => undefined);
        if (found) return found.open ? { resting: { oid: found.oid } } : { filled: { oid: found.oid, totalSz: '0', avgPx: '0' } };
        if (found === null) break;
      }
      throw e;
    });
    let landed: { oid: number; open: boolean } | null =
      typeof st === 'object' && st.resting ? { oid: st.resting.oid, open: true }
        : typeof st === 'object' && st.filled ? { oid: st.filled.oid, open: false } : null;
    if (!landed && typeof st === 'string') {
      // A status in words (a trigger "waiting"): the order was changed. Its cloid names it; without one the next look
      // at the account does, and until then it stands under its old key.
      landed = cloid ? await this.lookup(cloid).catch(() => null) : null;
      if (!landed) {
        this.ordersDue = 0;
        this.orders.set(key, { ...o, px, left, size, t });
        return key;
      }
    }
    if (!landed) {
      const why = statusText(st);
      // A refused modify may or may not have taken the old order with it: the next look at the account settles it.
      this.ordersDue = 0;
      if (orderGone(why)) {
        this.drop(key);
        throw new VenueError('rejected', `Order ${key} is no longer working on Hyperliquid (${why}).`);
      }
      throw new VenueError(errorCode(why), `Hyperliquid: ${why}`);
    }
    const next = `${o.coin}:${landed.oid}`;
    const slot = [...this.slots].find(([, k]) => k === key)?.[0];
    const ours = this.mine.has(key);
    this.drop(key);
    if (ours) this.remember(next);
    if (landed.open) this.track({ ...o, key: next, oid: landed.oid, cloid, px, left, size, t }, slot);
    else this.ordersDue = this.fillsDue = 0; // it crossed and filled at once: a poll fetches the fill sooner
    return next;
  }

  working(key: string): boolean {
    return this.orders.has(key);
  }

  on<E extends keyof VenueEvents>(event: E, cb: VenueEvents[E]): void {
    this.handlers[event].push(cb);
  }

  /**
   * Hyperliquid's dead-man switch (scheduleCancel): at `atMs` it cancels every open order of the account unless moved
   * first. Every order: the user's own stop losses and take profits too, which must outlive Flume, so while anything
   * but Flume's quotes rests here the switch is cleared instead of armed. Setting it is free; each fire counts against
   * 10 a day. A refusal (too little volume traded for the feature, the daily cap) turns it off for the session: thrown
   * once, then every call is a no-op. `syms` is not used: the switch is account-wide.
   */
  async deadman(atMs: number | null, _syms: MarketSym[]): Promise<void> {
    this.requireReady();
    const others = [...this.orders.values()].some((o) => !(this.own.has(o.key) || cloidKind(o.cloid) === 'quote'));
    const at = atMs === null || others ? null : Math.round(Math.max(atMs, Date.now() + DEADMAN_LEAD_MS));
    // Off, only a time it may still hold is worth a request: that one would take the user's own orders with it.
    if (this.deadmanOff && (at !== null || this.deadmanAt === null)) return;
    // The runner re-arms every 30 s, a minute ahead: a move of a few seconds is not worth a request.
    if (at === null ? this.deadmanAt === null : this.deadmanAt != null && Math.abs(at - this.deadmanAt) < DEADMAN_SLACK_MS) return;
    this.extra++;
    const before = this.deadmanAt;
    this.deadmanAt = undefined; // until it is answered: a request without an answer may have landed
    try {
      // No time clears it. A switch a crashed run left behind is unknown here, so the first clear is always sent.
      await exchange(this.net, this.signer, at === null ? { type: 'scheduleCancel' } : { type: 'scheduleCancel', time: at });
      this.deadmanAt = at;
    } catch (e) {
      const err = this.fault(e);
      // No answer, or the request budget (HTTP 429, the address's cumulative limit): asked again at the next call.
      if (err.code === 'revoked' || err.code === 'disconnected' || /HTTP 429|cumulative requests/i.test(err.message)) throw err;
      // Refused: what it held before still stands. An account without the volume for a switch holds none.
      this.deadmanAt = /enough volume/i.test(err.message) ? null : before;
      if (at === null && this.deadmanAt !== null) throw new VenueError('rejected', `Hyperliquid did not clear its dead-man switch: ${err.message}`);
      this.deadmanOff = true;
      console.warn(`[hyperliquid] dead-man switch off for this session: ${err.message}`);
      throw new VenueError('rejected', `Hyperliquid refused its dead-man switch, off for this session: ${err.message}`);
    }
  }

  requests(): number {
    return this.extra;
  }

  settling(): boolean {
    const now = Date.now();
    return [...this.pending.values()].some((p) => now - p.at < POSITION_LAG_MS);
  }

  // ---- connect ----

  private async boot(): Promise<VenueAccount> {
    try {
      await this.feed.start();
    } catch (e) {
      throw new VenueError('disconnected', `Hyperliquid market data unavailable: ${e instanceof Error ? e.message : e}`);
    }
    await this.checkKey();
    this.mode = await this.read(() => accountMode(this.net, this.addr));
    this.modeAt = Date.now();
    await this.read(() => this.reload(true));
    this.alive();
    this.fillsFrom = this.lastFillAt = this.stateTime || Date.now();
    // Flume's quotes that were not in the snapshot were filled or cancelled while it was away.
    for (const k of this.own) if (!this.orders.has(k)) this.own.delete(k);
    this.saveOwn();
    this.ready = true;
    // More than one of Flume's quotes on a side cannot all be "the" quote: the first was kept, the rest go.
    for (const k of this.strays.splice(0)) void this.cancelKey(k, true).catch(() => {});
    this.wsLive = false;
    this.hub.watch(this.addr, this.streams);
    this.ordersDue = this.fillsDue = Date.now() + POLL_SLOW_MS;
    this.poller = setInterval(() => void this.poll(), POLL_MS);
    this.poller.unref();
    return this.account();
  }

  /**
   * The key must be an API wallet ("agent") of this account, or of the account a sub-account belongs to: Hyperliquid's
   * own answer, before anything is stored. Any other key is an account's own and could withdraw.
   */
  private async checkKey(): Promise<void> {
    type Role = { role: string; data?: { user?: string; master?: string } };
    const role = await this.read(() => info<Role>(this.net, { type: 'userRole', user: this.signer.address }));
    if (role.role === 'missing') {
      throw new VenueError('bad_signature', `Hyperliquid${this.net.mainnet ? '' : ' testnet'} does not know this API wallet: it was never authorized, has expired (approvals last at most 180 days), or was replaced by a newer one. Authorize a new API wallet and paste its key.`);
    }
    if (role.role !== 'agent') {
      throw new VenueError('rejected', 'This is an account\'s own private key, and an account key can withdraw. Flume only takes an API wallet\'s key, which can trade but never withdraw: create one on Hyperliquid (More > API), authorize it, and paste its private key.');
    }
    const owner = role.data?.user?.toLowerCase();
    if (owner === this.addr) return;
    const sub = await this.read(() => info<Role>(this.net, { type: 'userRole', user: this.addr }));
    if (sub.role === 'subAccount' && sub.data?.master?.toLowerCase() === owner) {
      this.signer.vault = this.addr as Hex; // a sub-account is traded by its master's API wallet through vaultAddress
      return;
    }
    throw new VenueError('bad_signature', `This API wallet was authorized by ${short(owner)}, not by ${short(this.addr)}. Give the address of the account that authorized it, or one of its sub-accounts.`);
  }

  private async read<T>(fn: () => Promise<T>): Promise<T> {
    try {
      const v = await fn();
      if (this.closed) throw new VenueError('disconnected', 'venue closed');
      return v;
    } catch (e) {
      throw e instanceof VenueError ? e : new VenueError('disconnected', `Hyperliquid unavailable: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** The account state (and its open orders): one REST read. */
  private async reload(withOrders: boolean): Promise<void> {
    const [st, spot, orders] = await Promise.all([
      info<WireState>(this.net, { type: 'clearinghouseState', user: this.addr }),
      this.mode === 'unified' ? info<WireSpot>(this.net, { type: 'spotClearinghouseState', user: this.addr }) : null,
      withOrders ? info<WireOrder[]>(this.net, { type: 'frontendOpenOrders', user: this.addr }) : null,
    ]);
    this.onState(st);
    if (spot) this.onSpot(spot);
    if (orders) this.onOrders(orders);
  }

  // ---- quotes and orders ----

  private async applyQuote(m: HlMarket, side: Side, slot: string, target: QuoteTarget | null, leverage: number): Promise<void> {
    this.requireReady();
    const cur = this.resting(slot);
    if (!target) return cur ? this.cancelKey(cur.key) : undefined;
    const buy = side === 'bid';
    const px = passivePx(target.price, m.szDecimals, buy);
    const sz = hlSize(target.size, m.szDecimals);
    if (!(px > 0 && sz > 0)) throw new VenueError('rejected', `invalid quote ${target.size} @ ${target.price}`);
    if (cur && cur.px === px && Math.abs(cur.left - sz) < 1e-12) return;
    await this.ensureLeverage(m, leverage);
    const cloid = newCloid('quote');
    const wire = orderWire(m.asset, buy, px, sz, false, { limit: { tif: 'Alo' } }, cloid);
    // A resting quote is amended in place (batchModify): one action, and no moment with nothing on the book.
    const st = await this.send(cur ? { kind: 'modify', oid: cur.oid, wire } : { kind: 'order', alo: true, wire }, cloid);
    if (typeof st === 'object' && st.resting) {
      const key = `${m.coin}:${st.resting.oid}`;
      if (cur && cur.key !== key) this.drop(cur.key); // a modified order may come back under a new id
      this.remember(key);
      this.track({ key, sym: m.sym, coin: m.coin, asset: m.asset, oid: st.resting.oid, cloid, side, px, left: sz, size: sz, reduceOnly: false, trigger: false, t: { limit: { tif: 'Alo' } } }, slot);
      return;
    }
    const why = statusText(st);
    // The quote was filled or cancelled under us: the slot is empty, which the caller's next setQuote fills afresh.
    // Counting it as an order failure would be wrong.
    if (cur && orderGone(why)) return this.drop(cur.key);
    // A refused modify may or may not have taken the old order with it: the next look at the account settles it.
    if (cur) this.ordersDue = 0;
    throw new VenueError(errorCode(why), `Hyperliquid: ${why}`);
  }

  private async sendOrder(m: HlMarket, buy: boolean, size: number, reduceOnly: boolean, t: OrderType, px: number): Promise<string> {
    const cloid = newCloid('plan');
    const alo = 'limit' in t && t.limit.tif === 'Alo';
    const st = await this.send({ kind: 'order', alo, wire: orderWire(m.asset, buy, px, size, reduceOnly, t, cloid) }, cloid).catch((e) => {
      if (e instanceof VenueError && e.code === 'disconnected') this.giveUp(cloid);
      throw e;
    });
    const oid = typeof st === 'object' ? st.resting?.oid ?? st.filled?.oid : undefined;
    if (oid === undefined) {
      if (typeof st === 'object' && st.error) throw new VenueError(errorCode(st.error), `Hyperliquid: ${st.error}`);
      // A status in words (a trigger "waiting"): its cloid names it.
      const found = await this.lookup(cloid).catch(() => null);
      if (!found) {
        this.giveUp(cloid);
        throw new VenueError('rejected', `Hyperliquid: ${statusText(st)}`);
      }
      return this.placed(m, found.oid, found.open, cloid, buy, px, size, reduceOnly, t);
    }
    if (st && typeof st === 'object' && st.filled) this.ordersDue = this.fillsDue = 0; // a poll fetches its fill sooner
    return this.placed(m, oid, Boolean(typeof st === 'object' && st.resting), cloid, buy, px, size, reduceOnly, t);
  }

  /** No answer, and no word of the order either: cancelled if it rests, now or once it shows up. */
  private giveUp(cloid: string): void {
    const o = [...this.orders.values()].find((x) => x.cloid === cloid);
    if (o) pull(this, o.key);
    else this.gaveUp.add(cloid);
  }

  private placed(m: HlMarket, oid: number, resting: boolean, cloid: string, buy: boolean, px: number, size: number, reduceOnly: boolean, t: OrderType): string {
    const key = `${m.coin}:${oid}`;
    this.remember(key);
    // A GTC may have filled in part on arrival: a snapshot that beat this answer knows how much is left.
    const left = Math.min(size, this.orders.get(key)?.left ?? size);
    if (resting) this.track({ key, sym: m.sym, coin: m.coin, asset: m.asset, oid, cloid, side: buy ? 'bid' : 'ask', px, left, size, reduceOnly, trigger: 'trigger' in t, t });
    return key;
  }

  private async cancelKey(key: string, extra = false): Promise<void> {
    const o = this.orders.get(key);
    if (!o) return;
    if (extra) this.extra++;
    let st: HlStatus;
    try {
      st = await this.submit({ kind: 'cancel', asset: o.asset, oid: o.oid });
    } catch (e) {
      throw this.fault(e);
    }
    const why = statusText(st);
    if (st === 'success' || orderGone(why)) return this.drop(key);
    throw new VenueError(errorCode(why), `Hyperliquid: ${why}`);
  }

  /**
   * Leverage is a per-market setting of the account on Hyperliquid, not per order: set once per market and session
   * before the first order that can add to a position, rounded up (a fraction would need more margin than asked) and
   * kept under the market's maximum. The margin mode a position there already uses is kept: switching it is refused.
   */
  private async ensureLeverage(m: HlMarket, leverage: number): Promise<void> {
    const lev = Math.min(m.maxLeverage, Math.max(1, Math.ceil(leverage - 1e-9)));
    const held = this.positions.get(m.coin);
    if ((this.levSet.get(m.coin) ?? held?.lev?.value) === lev) return;
    this.levSet.set(m.coin, lev);
    this.extra++;
    try {
      await exchange(this.net, this.signer, { type: 'updateLeverage', asset: m.asset, isCross: !m.isolatedOnly && held?.lev?.type !== 'isolated', leverage: lev });
    } catch (e) {
      const err = this.fault(e);
      // Refused (not enough margin to lower it, say): the order still goes, at the account's current leverage.
      if (err.code === 'rejected') return void console.warn(`[hyperliquid] leverage ${m.coin} ${lev}x: ${err.message}`);
      this.levSet.delete(m.coin);
      throw err;
    }
  }

  /** A taking order's limit: `bps` from the mid (the mark when the book is one-sided). */
  private marketPx(m: HlMarket, buy: boolean, bps: number): number {
    const snap = this.feed.snapshot(m.sym);
    const ref = snap?.mid ?? snap?.mark;
    if (!ref) throw new VenueError('disconnected', `No Hyperliquid market data for ${m.sym}`);
    return aggressivePx(ref * (buy ? 1 + bps / 1e4 : 1 - bps / 1e4), m.szDecimals, buy);
  }

  /** Submit, and when no answer came back for a new order, ask by its cloid whether it landed. */
  private async send(op: Op, cloid: string | null): Promise<HlStatus> {
    if (cloid) this.inflight.add(cloid);
    try {
      return await this.submit(op);
    } catch (e) {
      const err = this.fault(e);
      if (err.code !== 'disconnected' || op.kind !== 'order') throw err;
      const found = cloid ? await this.lookup(cloid).catch(() => null) : null;
      if (!found) throw err;
      return found.open ? { resting: { oid: found.oid } } : { filled: { oid: found.oid, totalSz: '0', avgPx: '0' } };
    } finally {
      if (cloid) this.inflight.delete(cloid);
    }
  }

  private async lookup(cloid: string): Promise<{ oid: number; open: boolean } | null> {
    const r = await info<{ status: string; order?: { order: { oid: number }; status: string } }>(this.net, { type: 'orderStatus', user: this.addr, oid: cloid });
    if (r.status !== 'order' || !r.order) return null;
    if (r.order.status !== 'open' && r.order.status !== 'filled' && r.order.status !== 'triggered') return null;
    return { oid: r.order.order.oid, open: r.order.status === 'open' };
  }

  /** Queue an order, modify or cancel; everything queued in one tick goes out together (one action per kind). */
  private submit(op: Op): Promise<HlStatus> {
    if (!this.ready || this.closed) return Promise.reject(new VenueError('disconnected', 'Hyperliquid session is closed'));
    return new Promise((resolve, reject) => {
      if (!this.batch.length) setImmediate(() => void this.flush());
      this.batch.push({ op, resolve, reject });
    });
  }

  private async flush(): Promise<void> {
    const all = this.batch.splice(0);
    const pick = (f: (op: Op) => boolean) => all.filter((q) => f(q.op));
    // Post-only orders go in a batch of their own: validators put ALO-only batches first (nonces-and-api-wallets).
    const alo = pick((op) => op.kind === 'order' && op.alo);
    const take = pick((op) => op.kind === 'order' && !op.alo);
    const mods = pick((op) => op.kind === 'modify');
    const cancels = pick((op) => op.kind === 'cancel');
    const actions: [Action, Queued[]][] = [];
    const wires = (qs: Queued[]) => qs.map((q) => (q.op as { wire: Action }).wire);
    if (alo.length) actions.push([{ type: 'order', orders: wires(alo), grouping: 'na' }, alo]);
    if (take.length) actions.push([{ type: 'order', orders: wires(take), grouping: 'na' }, take]);
    if (mods.length) actions.push([{ type: 'batchModify', modifies: mods.map((q) => ({ oid: (q.op as { oid: number }).oid, order: (q.op as { wire: Action }).wire })) }, mods]);
    if (cancels.length) actions.push([{ type: 'cancel', cancels: cancels.map((q) => ({ a: (q.op as { asset: number }).asset, o: (q.op as { oid: number }).oid })) }, cancels]);
    await Promise.all(actions.map(async ([action, qs]) => {
      try {
        const statuses = await exchange(this.net, this.signer, action, qs.length);
        // A payload refused before matching comes back as one error for the whole batch (error-responses).
        qs.forEach((q, i) => q.resolve(statuses[i] ?? (statuses.length === 1 ? statuses[0] : { error: 'Hyperliquid sent no status for this item' })));
      } catch (e) {
        const err = e instanceof VenueError ? e : new VenueError('rejected', String(e));
        for (const q of qs) q.reject(err);
      }
    }));
  }

  // ---- account streams and polls ----

  private onState(st: WireState): void {
    const positions = new Map<string, Held>();
    for (const { position: p } of st.assetPositions ?? []) {
      const size = Number(p.szi);
      if (size) positions.set(p.coin, { size, entry: Number(p.entryPx) || 0, margin: Number(p.marginUsed) || 0, upnl: Number(p.unrealizedPnl) || 0, lev: p.leverage });
    }
    this.positions = positions;
    this.perpValue = Number(st.marginSummary?.accountValue) || 0;
    this.stateTime = Math.max(this.stateTime, Number(st.time) || 0);
    // A state as new as a fill counts it: the fill's own view of the position is no longer needed.
    for (const [sym, p] of this.pending) {
      const coin = this.feed.market(sym)?.coin;
      if (this.stateTime >= p.fillTime || Math.abs((coin ? positions.get(coin)?.size ?? 0 : 0) - p.size) < 1e-12) this.pending.delete(sym);
    }
    this.alive();
  }

  private onSpot(sp: WireSpot): void {
    this.spotUsdc = usdcOf(sp);
  }

  /** The account's whole open-order list (the main dex's), reconciled with what Flume just did itself. */
  private onOrders(list: WireOrder[]): void {
    const now = Date.now();
    for (const [k, until] of this.fresh) if (until < now) this.fresh.delete(k);
    for (const [k, until] of this.gone) if (until < now) this.gone.delete(k);
    const next = new Map<string, Resting>();
    for (const o of list) {
      const m = this.feed.marketOfCoin(o.coin);
      const key = `${o.coin}:${o.oid}`;
      // Other dexes' markets (and delisted ones) are not Flume's to touch; an order just cancelled or filled is gone.
      if (!m || this.gone.has(key)) continue;
      const left = Number(o.sz);
      const prev = this.orders.get(key);
      next.set(key, {
        key, sym: m.sym, coin: o.coin, asset: m.asset, oid: o.oid, cloid: o.cloid ?? null, side: o.side === 'B' ? 'bid' : 'ask',
        px: Number(o.limitPx), left, reduceOnly: Boolean(o.reduceOnly), trigger: Boolean(o.isTrigger),
        // The total Flume knows (it survives a modify, which may restate origSz as what was left), else the venue's.
        size: Math.max(prev?.size ?? (Number(o.origSz) || left), left),
        t: typeOf(o) ?? prev?.t ?? { limit: { tif: 'Gtc' } },
      });
    }
    for (const k of this.fresh.keys()) {
      const o = this.orders.get(k);
      if (o && !next.has(k)) next.set(k, o);
    }
    const before = this.orders;
    this.orders = next;
    for (const k of before.keys()) if (!next.has(k)) this.forget(k);
    for (const [k, o] of next) if (!before.has(k)) this.adopt(o);
    this.alive();
  }

  /**
   * An order Flume did not just place itself. Which orders are Flume's quotes is decided by what Flume sent (the saved
   * list, or the quote tag in its cloid), never by where they sit: the user's own orders are tracked, so a Kill sweeps
   * them, but never adopted or cancelled here. A key check (no store) treats nothing on the account as Flume's.
   */
  private adopt(o: Resting): void {
    if (o.cloid && this.gaveUp.delete(o.cloid)) return pull(this, o.key);
    if (!this.store || (o.cloid && this.inflight.has(o.cloid))) return;
    if (!(this.own.has(o.key) || cloidKind(o.cloid) === 'quote') || o.reduceOnly || o.trigger) return;
    this.own.add(o.key);
    this.saveOwn();
    const slot = `${o.sym}:${o.side}`;
    if (!this.slots.has(slot)) this.slots.set(slot, o.key);
    else if (this.slots.get(slot) !== o.key) {
      if (this.ready) void this.cancelKey(o.key, true).catch(() => {});
      else this.strays.push(o.key);
    }
  }

  private onFills(fills: WireFill[]): void {
    // Oldest first, so each fill's position builds on the one before. Fills from before connect are history.
    for (const f of [...fills].sort((a, b) => a.time - b.time)) if (f.time >= this.fillsFrom) this.onFill(f);
  }

  /** `history`: read back after the account's state and orders, which count it already. */
  private onFill(f: WireFill, history = false): void {
    const m = this.feed.marketOfCoin(f.coin);
    if (!m) return;
    const id = `hyperliquid:${this.addr}:${f.coin}:${f.tid}:${f.oid}`;
    if (this.seenFills.has(id)) return;
    if (this.seenFills.size > 10_000) this.seenFills.clear(); // coarse bound; a replay would have to span 10k fills
    this.seenFills.add(id);
    this.lastFillAt = Math.max(this.lastFillAt, f.time);
    const size = Number(f.sz), price = Number(f.px), buy = f.side === 'B';
    const key = `${f.coin}:${f.oid}`;
    this.applyFill(m, buy ? size : -size, price, Number(f.startPosition), f.time);
    const o = this.orders.get(key);
    if (o && !history) {
      o.left = Number((o.left - size).toFixed(m.szDecimals));
      if (o.left <= 0) this.drop(key);
    }
    this.emit('fill', {
      id,
      sym: m.sym,
      side: buy ? 'bid' : 'ask',
      price,
      size,
      feeUsd: Number(f.fee) || 0, // negative is a rebate; builder fees included
      realizedUsd: Number(f.closedPnl) || 0, // before fees (checked against average cost on mainnet fills)
      isMaker: !f.crossed,
      ts: f.time,
      external: !(cloidKind(f.cloid) || this.mine.has(key)),
      orderKey: key,
    });
  }

  /**
   * The position after a fill, from the fill itself: Hyperliquid reports where the position started, so the size is
   * exact; the entry is average cost. It stands until an account state that includes the fill arrives.
   */
  private applyFill(m: HlMarket, delta: number, price: number, start: number, time: number): void {
    if (time <= this.stateTime) return; // the account state already counts it
    const cur = this.position(m.sym);
    const entry0 = Math.abs(cur.size - start) < 1e-12 || Math.sign(cur.size) === Math.sign(start) ? cur.entryPrice : price;
    const size = Number((start + delta).toFixed(m.szDecimals));
    const entry = size === 0 ? 0
      : start === 0 || Math.sign(size) !== Math.sign(start) ? price // opened from flat, or turned through it
      : Math.abs(size) > Math.abs(start) ? (entry0 * Math.abs(start) + price * Math.abs(delta)) / Math.abs(size) // added to
      : entry0; // reduced
    this.pending.set(m.sym, { size, entry, fillTime: time, at: Date.now() });
  }

  async readFills(since: number): Promise<void> {
    const fills = await this.read(() => info<WireFill[]>(this.net, { type: 'userFillsByTime', user: this.addr, startTime: since, aggregateByTime: false }));
    for (const f of [...fills].sort((a, b) => a.time - b.time)) this.onFill(f, f.time <= this.stateTime);
  }

  /** Polls stand in for the socket: the state every round, open orders and fills when a position moved or every 15 s. */
  private async poll(): Promise<void> {
    if (!this.ready || this.closed || this.wsLive || this.polling) return;
    const now = Date.now();
    if (ipWeight(now) > POLL_CEILING) return; // made up two seconds later
    this.polling = true;
    try {
      if (now - this.modeAt > MODE_EVERY_MS) {
        this.modeAt = now;
        this.mode = await accountMode(this.net, this.addr).catch(() => this.mode);
      }
      const before = this.positionsKey();
      await this.reload(now >= this.ordersDue);
      const moved = before !== this.positionsKey();
      if (moved && now < this.ordersDue) await this.reload(true);
      if (moved || now >= this.ordersDue) this.ordersDue = now + POLL_SLOW_MS;
      if (moved || now >= this.fillsDue) {
        const from = Math.max(this.fillsFrom, this.lastFillAt - FILL_OVERLAP_MS);
        this.onFills(await info<WireFill[]>(this.net, { type: 'userFillsByTime', user: this.addr, startTime: from, aggregateByTime: false }));
        this.fillsDue = now + POLL_SLOW_MS;
      }
    } catch (e) {
      if (!this.downNoted && Date.now() - this.polledAt > STALE_MS) {
        this.downNoted = true;
        this.emit('error', new VenueError('disconnected', `Hyperliquid account data unavailable: ${e instanceof Error ? e.message : e}`));
      }
    } finally {
      this.polling = false;
    }
  }

  private positionsKey(): string {
    return [...this.positions].map(([c, p]) => `${c}:${p.size}`).sort().join(',');
  }

  private alive(): void {
    this.polledAt = Date.now();
    this.downNoted = false;
  }

  // ---- bookkeeping ----

  private cash(): number {
    const upnl = [...this.positions.values()].reduce((a, p) => a + p.upnl, 0);
    return (this.mode === 'unified' ? this.spotUsdc : this.perpValue) - upnl;
  }

  /**
   * The account's positions, fills the state has not caught up with included: Flume trades every market the main dex
   * lists. Positions on HIP-3 dexes are not in this state and are left alone.
   */
  private openPositions(): { m: HlMarket; size: number }[] {
    const syms = new Set<MarketSym>(this.pending.keys());
    for (const coin of this.positions.keys()) {
      const m = this.feed.marketOfCoin(coin);
      if (m) syms.add(m.sym);
    }
    const out: { m: HlMarket; size: number }[] = [];
    for (const sym of syms) {
      const m = this.feed.market(sym);
      const size = this.position(sym).size;
      if (m && size) out.push({ m, size });
    }
    return out;
  }

  private resting(slot: string): Resting | undefined {
    const k = this.slots.get(slot);
    return k ? this.orders.get(k) : undefined;
  }

  private track(o: Resting, slot?: string): void {
    this.orders.set(o.key, o);
    this.fresh.set(o.key, Date.now() + GRACE_MS);
    this.gone.delete(o.key);
    if (!slot) return;
    this.slots.set(slot, o.key);
    this.own.add(o.key);
    this.saveOwn();
  }

  /** Done (cancelled, filled, replaced): forgotten now, and a snapshot that still lists it for a moment is not believed. */
  private drop(key: string): void {
    this.orders.delete(key);
    this.fresh.delete(key);
    this.gone.set(key, Date.now() + GRACE_MS);
    this.forget(key);
  }

  private forget(key: string): void {
    for (const [slot, k] of this.slots) if (k === key) this.slots.delete(slot);
    if (this.own.delete(key)) this.saveOwn();
  }

  private remember(key: string): void {
    this.mine.add(key);
    if (this.mine.size > 5_000) for (const k of [...this.mine].slice(0, 1_000)) this.mine.delete(k); // oldest first
  }

  private saveOwn(): void {
    const s = [...this.own].sort().join(',');
    if (s === this.savedOwn) return;
    this.savedOwn = s;
    try {
      this.store?.save([...this.own]);
    } catch (e) {
      console.error('[hyperliquid] could not save Flume\'s orders:', e instanceof Error ? e.message : e);
    }
  }

  private requireReady(): void {
    if (!this.ready || this.closed) throw new VenueError('disconnected', 'Hyperliquid session is closed');
  }

  /**
   * What a failed action means for the session. A key Hyperliquid stopped knowing (expired, replaced, account emptied)
   * ends it; no answer means the account may have changed, so the next poll looks at everything.
   */
  private fault(e: unknown): VenueError {
    const err = e instanceof VenueError ? e : new VenueError('rejected', e instanceof Error ? e.message : String(e));
    if (err.code === 'revoked' && !this.closed) {
      this.close();
      this.emit('error', err);
    }
    if (err.code === 'disconnected') this.ordersDue = this.fillsDue = 0;
    return err;
  }

  private emit<E extends keyof VenueEvents>(event: E, arg: Parameters<VenueEvents[E]>[0]): void {
    for (const cb of this.handlers[event]) {
      try {
        (cb as (a: typeof arg) => void)(arg);
      } catch (e) {
        console.error(`[hyperliquid] ${event} listener failed:`, e instanceof Error ? e.message : e);
      }
    }
  }
}

const statusText = (st: HlStatus | undefined): string =>
  typeof st === 'object' && st ? st.error ?? JSON.stringify(st) : String(st);

/** An open order's type as its wire names it, from the open-order list; null when the list does not say. */
function typeOf(o: WireOrder): OrderType | null {
  if (!o.isTrigger) return o.tif === 'Alo' || o.tif === 'Ioc' || o.tif === 'Gtc' ? { limit: { tif: o.tif } } : null;
  if (!o.orderType || !(Number(o.triggerPx) > 0)) return null;
  return { trigger: { isMarket: /market/i.test(o.orderType), triggerPx: floatToWire(Number(o.triggerPx)), tpsl: /^take profit/i.test(o.orderType) ? 'tp' : 'sl' } };
}

const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : 'another account');

async function allOrThrow(requests: Promise<unknown>[]): Promise<void> {
  const failed = (await Promise.allSettled(requests)).find((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed) throw failed.reason;
}
