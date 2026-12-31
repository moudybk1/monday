// Public market data for every perp on Hyperliquid's main dex (HIP-3 builder dexes are left out). Specs, candles and
// every market's asset context (mark, oracle, hourly funding, open interest) come over REST, the contexts from one
// metaAndAssetCtxs poll. One WebSocket carries the live markets, CORE_MARKETS always and any other only while watched
// (MarketFeed.watch): a 20-level book each, kept from the documented `l2` stream (a snapshot, then diffs every block
// or so), its context from `activeAssetCtx` every ~2 s, and the trade tape. REST stands in for the socket while it is
// down.
//
// Why `l2` and not `l2Book`: on 2026-12-17 `l2Book` pushed a market's book only every ~12 s, far too slow to quote
// against; `l2` diffs arrive every ~0.5 s and, applied to its snapshot, matched `l2Book` level for level.

import { inflateRawSync } from 'node:zlib';
import { CORE_MARKETS, isMarketSym, type BookLevel, type MarketSpec, type MarketSym } from '@monday/core';
import { openLink, type Link } from '../../link';
import { WATCH_TTL_MS, type Candle, type MarketFeed, type MarketSnapshot, type TapeTrade } from '../types';
import { info, tickAt, type HlNet } from './rest';

export interface HlMarket {
  sym: MarketSym;
  /** The coin's name on Hyperliquid, which every request and stream uses. Flume's symbols are the same names. */
  coin: string;
  /** The asset index orders name the market by: its place in the main dex's universe. */
  asset: number;
  szDecimals: number;
  maxLeverage: number;
  /** The market takes isolated margin only. */
  isolatedOnly: boolean;
}

interface Ctx {
  mark: number;
  oracle: number;
  funding: number; // per hour, a fraction
  oi: number; // base units
  at: number;
}

interface Book {
  bids: BookLevel[];
  asks: BookLevel[];
  at: number; // receive time of its last snapshot or diff
}

interface WireLevel {
  px: string;
  sz: string;
}
interface WireDiff {
  c: string; // coin
  l: [{ p: string; s: string }[], { p: string; s: string }[]]; // levels added or changed, by price
  r: [number[], number[]]; // indexes of levels removed from the previous book
}
interface WireCandle {
  t: number;
  o: string;
  h: string;
  l: string;
  c: string;
  v: string; // base units
}
interface UniverseEntry {
  name: string;
  szDecimals: number;
  maxLeverage: number;
  isDelisted?: boolean;
  onlyIsolated?: boolean;
  marginMode?: string;
}
type MetaAndCtxs = [{ universe: UniverseEntry[] }, ({ markPx?: string; oraclePx?: string; funding?: string; openInterest?: string } | null)[]];

const BOOK_LEVELS = 20; // what `l2` and `l2Book` carry per side
const DEPTH = 15;
const FUNDING_INTERVAL_SEC = 3600; // funding is paid every hour (trading/funding)
const START_TIMEOUT_MS = 10_000;
// The server drops a connection that sends nothing for a minute; the book streams keep the socket itself busy.
const PING_MS = 20_000;
// The asset contexts arrive every ~2 s. A mark older than this holds the snapshot's age back, so Flume never quotes on
// a fresh book with a stale mark.
const CTX_STALE_MS = 10_000;
// Every market's context (and the universe, for listings and delistings) in one request of weight 20, every 15 s: about
// 80 weight a minute. The socket streams only the live markets' contexts; a list of hundreds can wait that long.
const CTX_POLL_MS = 15_000;
// REST while the socket is silent: the live books every 4 s (weight 2 each), the contexts every 12 s. About 400 weight
// a minute for the eleven core markets, a third of the IP's budget, and only while the socket is down.
const FALLBACK_AFTER_MS = 3_000;
const FALLBACK_BOOK_MS = 4_000;
const FALLBACK_CTX_MS = 12_000;
const CORE = new Set<MarketSym>(CORE_MARKETS);
const MAX_CANDLES = 5_000; // per request, and all Hyperliquid keeps of an interval
const INTERVALS: [number, string][] = [
  [604_800, '1w'], [259_200, '3d'], [86_400, '1d'], [43_200, '12h'], [28_800, '8h'], [14_400, '4h'], [7_200, '2h'],
  [3_600, '1h'], [1_800, '30m'], [900, '15m'], [300, '5m'], [180, '3m'], [60, '1m'],
];
const ZERO = '0x0000000000000000000000000000000000000000';

/** What a live market streams: its book diffs, its trades and its asset context. */
const streamsOf = (coin: string) => [{ type: 'l2', c: coin }, { type: 'trades', coin }, { type: 'activeAssetCtx', coin }];

export class HyperliquidFeed implements MarketFeed {
  private markets: Partial<Record<MarketSym, HlMarket>> = {};
  private byCoin = new Map<string, HlMarket>();
  private fees = { makerBps: 0, takerBps: 0 };
  /** Built once per change, not per call: callers ask for a spec per market and tick, and there are hundreds. */
  private specCache: Partial<Record<MarketSym, MarketSpec>> | null = null;
  private books = new Map<MarketSym, Book>();
  private ctxs = new Map<MarketSym, Ctx>();
  /** Markets outside CORE_MARKETS someone watches, and until when (ms epoch). */
  private watched = new Map<MarketSym, number>();
  /** Markets whose streams were subscribed on the current connection. Frames for any other are late and ignored. */
  private subs = new Set<MarketSym>();
  /** Books the socket keeps: their snapshot arrived on the current connection. Any frame since vouches for them. */
  private live = new Set<MarketSym>();
  /** Markets whose first `trades` message on this connection (recent history, not new prints) has passed. */
  private tapeLive = new Set<MarketSym>();
  /** Asset contexts in a row whose mid fell outside the book. */
  private misses = new Map<MarketSym, number>();
  private tradeCbs: ((t: TapeTrade) => void)[] = [];
  private link: Link | null = null;
  private lastFrameAt = 0;
  private timers: ReturnType<typeof setInterval>[] = [];
  private polling = false;
  private lastBookPoll = 0;
  private lastCtxPoll = 0;
  private warnedAt = 0;
  private onReady: (() => void) | null = null;
  private starting: Promise<void> | null = null;

  constructor(private net: HlNet) {}

  /** Resolves once the specs and the core markets' books and contexts are in; throws if Hyperliquid is unreachable. */
  start(): Promise<void> {
    return (this.starting ??= this.boot().catch((e) => {
      this.starting = null;
      throw e;
    }));
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.link?.stop();
    this.link = null;
    this.live.clear();
    this.subs.clear();
    this.starting = null;
  }

  market(sym: MarketSym): HlMarket | undefined {
    return this.markets[sym];
  }

  marketOfCoin(coin: string): HlMarket | undefined {
    return this.byCoin.get(coin);
  }

  /** Every active perp of the main dex, by coin name; marketId is its asset index. */
  specs(): Partial<Record<MarketSym, MarketSpec>> {
    return (this.specCache ??= this.buildSpecs());
  }

  /**
   * Keep `sym`'s book, trades and context streaming until WATCH_TTL_MS from now (the core markets always stream). A
   * watch before the specs are in, or while the socket is down, is kept: the socket subscribes it once it can.
   */
  watch(sym: MarketSym): void {
    this.watched.set(sym, Date.now() + WATCH_TTL_MS);
    this.subscribe(sym);
  }

  snapshot(sym: MarketSym, depth = DEPTH): MarketSnapshot | null {
    const ctx = this.ctxs.get(sym);
    if (!this.markets[sym] || !ctx) return null;
    // An unwatched market (or a watched one whose first book is on its way) has its context and no book.
    const book = this.wanted(sym) ? this.books.get(sym) : undefined;
    const bids = book?.bids.slice(0, depth) ?? [];
    const asks = book?.asks.slice(0, depth) ?? [];
    const bestBid = bids[0]?.price ?? null;
    const bestAsk = asks[0]?.price ?? null;
    const bookAt = this.live.has(sym) ? this.lastFrameAt : book?.at ?? 0;
    return {
      sym,
      mark: ctx.mark,
      oracle: ctx.oracle,
      mid: bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null,
      bestBid,
      bestAsk,
      bids: bids.map((l) => ({ ...l })),
      asks: asks.map((l) => ({ ...l })),
      fundingRate: ctx.funding,
      openInterest: ctx.oi,
      updatedAt: book ? Math.min(bookAt, ctx.at + CTX_STALE_MS) : ctx.at,
    };
  }

  private buildSpecs(): Partial<Record<MarketSym, MarketSpec>> {
    const out: Partial<Record<MarketSym, MarketSpec>> = {};
    for (const m of this.list()) {
      out[m.sym] = {
        sym: m.sym,
        marketId: m.asset,
        priceTick: tickAt(this.ctxs.get(m.sym)?.mark ?? 0, m.szDecimals),
        sizeStep: 1 / 10 ** m.szDecimals,
        makerFeeBps: this.fees.makerBps,
        takerFeeBps: this.fees.takerBps,
        maxLeverage: m.maxLeverage,
        // Maintenance margin is half the initial margin at max leverage (trading/margin-tiers), first tier.
        maintLeverage: 2 * m.maxLeverage,
        fundingIntervalSec: FUNDING_INTERVAL_SEC,
        // Hyperliquid refuses any order worth under $10 (exchange endpoint: "Order must have minimum value of $10").
        minNotionalUsd: 10,
      };
    }
    return out;
  }

  /** Candles at the widest interval Hyperliquid serves that divides `resSec` (1m to 1w); only the latest 5,000 exist. */
  async candles(sym: MarketSym, fromMs: number, toMs: number, resSec = 60): Promise<Candle[]> {
    const m = this.markets[sym];
    if (!m) return [];
    const [sec, interval] = INTERVALS.find(([s]) => resSec % s === 0) ?? [60, '1m'];
    const step = sec * 1000;
    const from = Math.max(fromMs, Math.floor(Date.now() / step) * step - (MAX_CANDLES - 1) * step);
    const out = new Map<number, Candle>();
    for (let start = from; start < toMs; start += MAX_CANDLES * step) {
      const end = Math.min(toMs, start + MAX_CANDLES * step) - 1;
      const rows = await info<WireCandle[]>(this.net, { type: 'candleSnapshot', req: { coin: m.coin, interval, startTime: start, endTime: end } });
      for (const k of rows) if (k.t >= fromMs && k.t < toMs) out.set(k.t, candleOf(k));
    }
    return [...out.values()].sort((a, b) => a.t - b.t);
  }

  /** One row an hour: the rate that hour was charged. */
  async fundingDay(sym: MarketSym): Promise<number[]> {
    const m = this.markets[sym];
    if (!m) return [];
    const rows = await info<{ fundingRate: string }[]>(this.net, { type: 'fundingHistory', coin: m.coin, startTime: Date.now() - 86_400_000 });
    return rows.map((r) => Number(r.fundingRate));
  }

  onTrade(cb: (t: TapeTrade) => void): void {
    this.tradeCbs.push(cb);
  }

  // ---- start-up and specs ----

  private async boot(): Promise<void> {
    const [meta, fees] = await Promise.all([
      info<MetaAndCtxs>(this.net, { type: 'metaAndAssetCtxs' }),
      info<{ feeSchedule: { add: string; cross: string } }>(this.net, { type: 'userFees', user: ZERO }),
    ]);
    // The base tier, as an address with no volume, referral or staking discount pays it. A user's own tier shows in the
    // fee of each of their fills; specs are shared by every account, so they carry the base rate.
    this.fees = { makerBps: bpsOf(fees.feeSchedule.add), takerBps: bpsOf(fees.feeSchedule.cross) };
    this.loadMeta(meta);
    this.lastCtxPoll = Date.now();
    if (!Object.keys(this.markets).length) throw new Error('Hyperliquid lists no perps');

    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, START_TIMEOUT_MS);
      this.onReady = () => (clearTimeout(timer), resolve());
      this.link = openLink(this.net.wsUrl, {
        open: () => this.onOpen(),
        frame: (m) => this.onFrame(m),
        closed: () => true, // always reconnect, with backoff; REST covers the gap
      });
    });
    this.onReady = null;
    // The socket did not deliver every book in time: load the missing ones over REST before saying the feed is up.
    if (this.liveSet().some((m) => !this.books.has(m.sym))) await this.poll(true);
    this.timers.push(
      setInterval(() => (this.expire(), void this.poll()), 1_000),
      setInterval(() => this.link?.send({ method: 'ping' }), PING_MS),
    );
    for (const t of this.timers) t.unref();
  }

  /** The main dex's universe: HIP-3 markets live in other dexes' universes ("dex:COIN") and never appear in it. */
  private loadMeta([meta, ctxs]: MetaAndCtxs): void {
    const markets: Partial<Record<MarketSym, HlMarket>> = {};
    meta.universe.forEach((u, asset) => {
      if (u.isDelisted || !isMarketSym(u.name)) return;
      const sym = u.name;
      markets[sym] = {
        sym, coin: u.name, asset, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage,
        isolatedOnly: Boolean(u.onlyIsolated) || u.marginMode === 'strictIsolated' || u.marginMode === 'noCross',
      };
      // Only fills a gap: the socket's contexts are fresher than a poll.
      const c = ctxs[asset];
      const have = this.ctxs.get(sym);
      if (c && (!have || Date.now() - have.at > CTX_STALE_MS)) this.setCtx(sym, c);
    });
    this.markets = markets;
    this.byCoin = new Map(Object.values(markets).flatMap((m) => (m ? [[m.coin, m] as const] : [])));
    this.specCache = null;
  }

  private setCtx(sym: MarketSym, c: { markPx?: string; oraclePx?: string; funding?: string; openInterest?: string }): void {
    const mark = Number(c.markPx);
    if (!(mark > 0)) return;
    const was = this.ctxs.get(sym)?.mark ?? 0;
    this.ctxs.set(sym, { mark, oracle: Number(c.oraclePx) || mark, funding: Number(c.funding) || 0, oi: Number(c.openInterest) || 0, at: Date.now() });
    // The price grid moves with the price: a mark that crossed a power of ten changes the spec's tick.
    const sz = this.markets[sym]?.szDecimals;
    if (sz !== undefined && tickAt(was, sz) !== tickAt(mark, sz)) this.specCache = null;
  }

  private list(): HlMarket[] {
    return Object.values(this.markets).filter((m): m is HlMarket => m !== undefined);
  }

  // ---- live markets ----

  /** The core markets always; any other until its watch runs out. */
  private wanted(sym: MarketSym, now = Date.now()): boolean {
    return CORE.has(sym) || (this.watched.get(sym) ?? 0) > now;
  }

  /** The listed markets the socket should carry. */
  private liveSet(now = Date.now()): HlMarket[] {
    const out: HlMarket[] = [];
    for (const sym of new Set([...CORE, ...this.watched.keys()])) {
      const m = this.markets[sym];
      if (m && this.wanted(sym, now)) out.push(m);
    }
    return out;
  }

  private subscribe(sym: MarketSym): void {
    const m = this.markets[sym];
    const link = this.link;
    if (!m || !link || this.subs.has(sym)) return;
    // False while the socket is not open: onOpen subscribes every wanted market once it is.
    if (streamsOf(m.coin).every((subscription) => link.send({ method: 'subscribe', subscription }))) this.subs.add(sym);
  }

  /** Streams of markets nobody watches any more stop, and their books go: no snapshot shows a book nobody keeps. */
  private expire(now = Date.now()): void {
    for (const [sym, until] of this.watched) if (until <= now) this.watched.delete(sym);
    for (const sym of new Set([...this.subs, ...this.books.keys()])) {
      if (this.wanted(sym, now)) continue;
      if (this.subs.delete(sym)) {
        for (const subscription of streamsOf(this.markets[sym]?.coin ?? sym)) this.link?.send({ method: 'unsubscribe', subscription });
      }
      this.books.delete(sym);
      this.live.delete(sym);
      this.tapeLive.delete(sym);
      this.misses.delete(sym);
    }
  }

  // ---- socket ----

  private onOpen(): void {
    this.live.clear();
    this.tapeLive.clear();
    this.subs.clear();
    for (const m of this.liveSet()) this.subscribe(m.sym);
  }

  private onFrame(m: { channel?: string; data?: any }): void {
    this.lastFrameAt = Date.now();
    try {
      switch (m.channel) {
        case 'l2':
          this.onL2(m.data);
          break;
        case 'activeAssetCtx': {
          const mk = this.byCoin.get(m.data?.coin);
          if (mk && m.data.ctx) {
            this.setCtx(mk.sym, m.data.ctx);
            this.checkBook(mk, Number(m.data.ctx.midPx));
          }
          break;
        }
        case 'trades':
          this.onTrades(m.data ?? []);
          break;
        case 'error':
          console.warn('[hyperliquid] feed:', String(m.data).slice(0, 200));
          break;
      }
    } catch (e) {
      // One bad frame must not take the feed down. Never log the frame itself.
      console.error('[hyperliquid] feed frame failed:', e instanceof Error ? e.message : e);
    }
    if (m.channel === 'l2' || m.channel === 'activeAssetCtx') this.link?.ok();
    if (this.onReady && this.liveSet().every((mk) => this.live.has(mk.sym) && this.ctxs.has(mk.sym))) this.onReady();
  }

  private onL2(d: { s?: { coin: string; levels: [WireLevel[], WireLevel[]] }; u?: WireDiff; c?: string }): void {
    if (d.s) {
      const mk = this.byCoin.get(d.s.coin);
      if (!mk || !this.subs.has(mk.sym)) return; // late, after an unsubscribe
      this.books.set(mk.sym, { bids: levelsOf(d.s.levels[0]), asks: levelsOf(d.s.levels[1]), at: Date.now() });
      this.live.add(mk.sym);
      return;
    }
    const diff: WireDiff | undefined = d.u ?? (d.c ? JSON.parse(inflateRawSync(Buffer.from(d.c, 'base64')).toString()) : undefined);
    const mk = diff && this.byCoin.get(diff.c);
    const book = mk && this.books.get(mk.sym);
    // A diff only means something on top of the snapshot it follows on this connection.
    if (!diff || !mk || !book || !this.live.has(mk.sym)) return;
    book.bids = applyDiff(book.bids, diff.r[0], diff.l[0], 'bid');
    book.asks = applyDiff(book.asks, diff.r[1], diff.l[1], 'ask');
    book.at = Date.now();
    // There are no sequence numbers to catch a lost diff with; a crossed book is one symptom (checkBook the other).
    if (book.bids.length && book.asks.length && book.bids[0].price >= book.asks[0].price) this.resync(mk);
  }

  /**
   * The asset context carries Hyperliquid's own mid every ~2 s. Three in a row outside the book's best bid and ask mean
   * the book went wrong (a diff lost, or its stream stopped while the rest of the socket kept talking): resync it.
   */
  private checkBook(mk: HlMarket, mid: number): void {
    const book = this.books.get(mk.sym);
    if (!book || !this.live.has(mk.sym) || !(mid > 0) || !book.bids.length || !book.asks.length) return;
    const off = mid < book.bids[0].price || mid > book.asks[0].price;
    const n = off ? (this.misses.get(mk.sym) ?? 0) + 1 : 0;
    this.misses.set(mk.sym, n);
    if (n >= 3) this.resync(mk);
  }

  private resync(mk: HlMarket): void {
    this.live.delete(mk.sym);
    this.misses.delete(mk.sym);
    this.link?.send({ method: 'unsubscribe', subscription: { type: 'l2', c: mk.coin } });
    this.link?.send({ method: 'subscribe', subscription: { type: 'l2', c: mk.coin } });
  }

  private onTrades(trades: { coin: string; side: string; px: string; sz: string; time: number }[]): void {
    const mk = trades.length ? this.byCoin.get(trades[0].coin) : undefined;
    // Late prints after an unsubscribe must not pass for the history a new subscription opens with.
    if (!mk || !this.subs.has(mk.sym)) return;
    // The first message after subscribing is recent history (seen 95 s old), not new prints: paper fills must not
    // trade against it.
    if (!this.tapeLive.has(mk.sym)) return void this.tapeLive.add(mk.sym);
    for (const t of trades) {
      const price = Number(t.px), size = Number(t.sz);
      if (!(price > 0 && size > 0)) continue;
      // `side` is the taker's: B lifted an ask, A hit a bid.
      const trade: TapeTrade = { sym: mk.sym, price, size, side: t.side === 'B' ? 'buy' : 'sell', ts: Number(t.time) || Date.now() };
      for (const cb of this.tradeCbs) {
        try {
          cb(trade);
        } catch (e) {
          console.error('[hyperliquid] trade listener failed:', e instanceof Error ? e.message : e);
        }
      }
    }
  }

  // ---- REST ----

  /**
   * Every market's context every 15 s (the socket streams only the live markets'). While the socket is silent, or one
   * live market's book stream is not up, the live books every 4 s and the contexts every 12 s.
   */
  private async poll(force = false): Promise<void> {
    if (this.polling) return;
    const now = Date.now();
    if (now - this.lastFrameAt > FALLBACK_AFTER_MS && this.live.size) {
      // The live books stream diffs every half second: a silent socket has stalled. It can no longer vouch for its
      // books, and diffs after a gap would land on the wrong base: reconnect for fresh snapshots and poll until then.
      this.live.clear();
      this.link?.bounce();
    }
    const markets = this.liveSet(now);
    const books = markets.filter((m) => !this.live.has(m.sym));
    const booksDue = books.length > 0 && (force || now - this.lastBookPoll >= FALLBACK_BOOK_MS);
    const stale = markets.some((m) => now - (this.ctxs.get(m.sym)?.at ?? 0) > CTX_STALE_MS);
    const ctxDue = (force && stale) || now - this.lastCtxPoll >= (stale ? FALLBACK_CTX_MS : CTX_POLL_MS);
    if (!booksDue && !ctxDue) return;
    this.polling = true;
    try {
      const jobs: Promise<unknown>[] = [];
      if (booksDue) {
        this.lastBookPoll = now;
        for (const m of books) {
          jobs.push(info<{ levels: [WireLevel[], WireLevel[]] }>(this.net, { type: 'l2Book', coin: m.coin }, 1).then((b) => {
            // The socket may have restated the book while this was on its way (its copy is the newer one), or the
            // market's watch ran out.
            if (!this.live.has(m.sym) && this.wanted(m.sym)) this.books.set(m.sym, { bids: levelsOf(b.levels[0]), asks: levelsOf(b.levels[1]), at: Date.now() });
          }));
        }
      }
      if (ctxDue) {
        this.lastCtxPoll = now;
        jobs.push(info<MetaAndCtxs>(this.net, { type: 'metaAndAssetCtxs' }, 1).then((m) => this.loadMeta(m)));
      }
      const failed = (await Promise.allSettled(jobs)).find((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (failed && now - this.warnedAt > 60_000) {
        this.warnedAt = now;
        console.warn('[hyperliquid] REST poll:', failed.reason instanceof Error ? failed.reason.message : failed.reason);
      }
    } finally {
      this.polling = false;
    }
  }
}

/** A fee rate ("0.00015") in bps, without the float residue a plain * 1e4 leaves (1.4999999999999998). */
const bpsOf = (rate: string) => Number((Number(rate) * 1e4).toFixed(6));

const levelsOf = (side: WireLevel[]): BookLevel[] =>
  side.slice(0, BOOK_LEVELS).map((l) => ({ price: Number(l.px), size: Number(l.sz) }));

/**
 * One side of an `l2` diff: drop the levels at the given indexes of the previous book, then add or replace by price.
 * The server's view holds 20 levels a side; anything past that is cut so a level it stopped sending cannot linger.
 */
export function applyDiff(side: BookLevel[], removed: number[], upserts: { p: string; s: string }[], kind: 'bid' | 'ask'): BookLevel[] {
  const drop = new Set(removed);
  const byPx = new Map<number, number>();
  side.forEach((l, i) => drop.has(i) || byPx.set(l.price, l.size));
  for (const u of upserts) {
    const p = Number(u.p), s = Number(u.s);
    if (s > 0) byPx.set(p, s);
    else byPx.delete(p);
  }
  const dir = kind === 'bid' ? -1 : 1;
  return [...byPx].sort((a, b) => dir * (a[0] - b[0])).slice(0, BOOK_LEVELS).map(([price, size]) => ({ price, size }));
}

/** `v` is in base units; Flume's candles carry notional, estimated at the bar's typical price (h + l + c) / 3. */
function candleOf(k: WireCandle): Candle {
  const o = Number(k.o), h = Number(k.h), l = Number(k.l), c = Number(k.c);
  return { t: k.t, o, h, l, c, v: Number(k.v) * ((h + l + c) / 3) };
}
