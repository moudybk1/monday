// Public market data for Flume's markets on Hyperliquid's main perp dex, over one WebSocket: a 20-level book per market
// kept from the documented `l2` stream (a snapshot, then diffs every block or so), the asset context (mark, oracle,
// hourly funding, open interest) from `activeAssetCtx`, and the trade tape. Specs and candles come over REST, and REST
// stands in for the socket while it is down.
//
// Why `l2` and not `l2Book`: on 2026-12-17 `l2Book` pushed a market's book only every ~12 s, far too slow to quote
// against; `l2` diffs arrive every ~0.5 s and, applied to its snapshot, matched `l2Book` level for level.

import { inflateRawSync } from 'node:zlib';
import { MARKETS, type BookLevel, type MarketSpec, type MarketSym } from '@monday/core';
import { openLink, type Link } from '../../link';
import type { Candle, MarketFeed, MarketSnapshot, TapeTrade } from '../types';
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
const META_EVERY_MS = 10 * 60_000;
// The asset contexts arrive every ~2 s. A mark older than this holds the snapshot's age back, so Flume never quotes on
// a fresh book with a stale mark.
const CTX_STALE_MS = 10_000;
// REST while the socket is silent: books every 4 s (weight 2 each), contexts every 12 s (weight 20 for all of them).
// About 400 weight a minute for 11 markets, a third of the IP's budget, and only while the socket is down.
const FALLBACK_AFTER_MS = 3_000;
const FALLBACK_BOOK_MS = 4_000;
const FALLBACK_CTX_MS = 12_000;
const MAX_CANDLES = 5_000; // per request, and all Hyperliquid keeps of an interval
const INTERVALS: [number, string][] = [
  [604_800, '1w'], [259_200, '3d'], [86_400, '1d'], [43_200, '12h'], [28_800, '8h'], [14_400, '4h'], [7_200, '2h'],
  [3_600, '1h'], [1_800, '30m'], [900, '15m'], [300, '5m'], [180, '3m'], [60, '1m'],
];
const ZERO = '0x0000000000000000000000000000000000000000';

export class HyperliquidFeed implements MarketFeed {
  private markets: Partial<Record<MarketSym, HlMarket>> = {};
  private byCoin = new Map<string, HlMarket>();
  private fees = { makerBps: 0, takerBps: 0 };
  private books = new Map<MarketSym, Book>();
  private ctxs = new Map<MarketSym, Ctx>();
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

  /** Resolves once the specs and every market's book and context are in; throws if Hyperliquid cannot be reached. */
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
    this.starting = null;
  }

  market(sym: MarketSym): HlMarket | undefined {
    return this.markets[sym];
  }

  marketOfCoin(coin: string): HlMarket | undefined {
    return this.byCoin.get(coin);
  }

  specs(): Partial<Record<MarketSym, MarketSpec>> {
    const out: Partial<Record<MarketSym, MarketSpec>> = {};
    for (const m of Object.values(this.markets)) {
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

  snapshot(sym: MarketSym, depth = DEPTH): MarketSnapshot | null {
    const book = this.books.get(sym);
    const ctx = this.ctxs.get(sym);
    if (!this.markets[sym] || !book || !ctx) return null;
    const bids = book.bids.slice(0, depth);
    const asks = book.asks.slice(0, depth);
    const bestBid = bids[0]?.price ?? null;
    const bestAsk = asks[0]?.price ?? null;
    const bookAt = this.live.has(sym) ? this.lastFrameAt : book.at;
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
      updatedAt: Math.min(bookAt, ctx.at + CTX_STALE_MS),
    };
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
    if (!Object.keys(this.markets).length) throw new Error('Hyperliquid lists none of Flume\'s markets');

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
    if (Object.values(this.markets).some((m) => !this.books.has(m.sym))) await this.fallback(true);
    this.timers.push(
      setInterval(() => void this.fallback(), 1_000),
      setInterval(() => this.link?.send({ method: 'ping' }), PING_MS),
      setInterval(() => void info<MetaAndCtxs>(this.net, { type: 'metaAndAssetCtxs' }).then((m) => this.loadMeta(m), () => {}), META_EVERY_MS),
    );
    for (const t of this.timers) t.unref();
  }

  /** The main dex's universe: HIP-3 markets live in other dexes' universes ("dex:COIN") and never appear in it. */
  private loadMeta([meta, ctxs]: MetaAndCtxs): void {
    const markets: Partial<Record<MarketSym, HlMarket>> = {};
    meta.universe.forEach((u, asset) => {
      if (u.isDelisted || !(MARKETS as readonly string[]).includes(u.name)) return;
      const sym = u.name as MarketSym;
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
    this.byCoin = new Map(Object.values(markets).map((m) => [m.coin, m]));
  }

  private setCtx(sym: MarketSym, c: { markPx?: string; oraclePx?: string; funding?: string; openInterest?: string }): void {
    const mark = Number(c.markPx);
    if (!(mark > 0)) return;
    this.ctxs.set(sym, { mark, oracle: Number(c.oraclePx) || mark, funding: Number(c.funding) || 0, oi: Number(c.openInterest) || 0, at: Date.now() });
  }

  // ---- socket ----

  private onOpen(): void {
    this.live.clear();
    this.tapeLive.clear();
    for (const m of Object.values(this.markets)) {
      for (const subscription of [{ type: 'l2', c: m.coin }, { type: 'trades', coin: m.coin }, { type: 'activeAssetCtx', coin: m.coin }]) {
        this.link?.send({ method: 'subscribe', subscription });
      }
    }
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
    if (this.onReady && Object.values(this.markets).every((mk) => this.live.has(mk.sym) && this.ctxs.has(mk.sym))) this.onReady();
  }

  private onL2(d: { s?: { coin: string; levels: [WireLevel[], WireLevel[]] }; u?: WireDiff; c?: string }): void {
    if (d.s) {
      const mk = this.byCoin.get(d.s.coin);
      if (!mk) return;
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
    if (!mk) return;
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

  // ---- REST fallback ----

  /** While the socket is silent (or one market's book stream is not up), keep books and contexts current over REST. */
  private async fallback(force = false): Promise<void> {
    if (this.polling) return;
    const now = Date.now();
    if (now - this.lastFrameAt > FALLBACK_AFTER_MS && this.live.size) {
      // Eleven books stream diffs every half second: a silent socket has stalled. It can no longer vouch for its books,
      // and diffs after a gap would land on the wrong base, so reconnect for fresh snapshots and poll until then.
      this.live.clear();
      this.link?.bounce();
    }
    const markets = Object.values(this.markets);
    const books = markets.filter((m) => !this.live.has(m.sym));
    const booksDue = books.length > 0 && (force || now - this.lastBookPoll >= FALLBACK_BOOK_MS);
    const ctxDue = (force || now - this.lastCtxPoll >= FALLBACK_CTX_MS) && markets.some((m) => now - (this.ctxs.get(m.sym)?.at ?? 0) > CTX_STALE_MS);
    if (!booksDue && !ctxDue) return;
    this.polling = true;
    try {
      const jobs: Promise<unknown>[] = [];
      if (booksDue) {
        this.lastBookPoll = now;
        for (const m of books) {
          jobs.push(info<{ levels: [WireLevel[], WireLevel[]] }>(this.net, { type: 'l2Book', coin: m.coin }, 1).then((b) => {
            // The socket may have restated the book while this was on its way; its copy is the newer one.
            if (!this.live.has(m.sym)) this.books.set(m.sym, { bids: levelsOf(b.levels[0]), asks: levelsOf(b.levels[1]), at: Date.now() });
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
        console.warn('[hyperliquid] REST fallback:', failed.reason instanceof Error ? failed.reason.message : failed.reason);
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
