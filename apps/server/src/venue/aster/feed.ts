// Public market data on one combined socket: every market's mark, index and funding each second from the all-market
// stream, and diff depth and aggregate trades for the markets with a live book: the core markets always, any other
// only while watched (MarketFeed.watch), subscribed and unsubscribed on the same socket. A local L2 book per live
// market is kept in sync the documented way (REST snapshot + `pu` chaining); open interest and candles come over REST.

import { CORE_MARKETS, hourlyOf, type BookLevel, type MarketSpec, type MarketSym } from '@monday/core';
import { WATCH_TTL_MS, type Candle, type MarketFeed, type MarketSnapshot, type TapeTrade } from '../types';
import { getPublic, type AsterConfig, type AsterContext } from './rest';
import { openLink, type Link } from './socket';

const DEPTH = 15;
const SNAPSHOT_LIMIT = 1000; // weight 20; the core books and every watched one resync for 1,420 of the 2,400 a minute
const START_TIMEOUT_MS = 15_000;
// Every market's mark arrives each second on the same socket, so 10 s of silence is a dead link.
const SILENCE_MS = 10_000;
const OI_TICK_MS = 5_000; // one live market per tick; a market without a live book keeps its last open interest
const BUFFER_MAX = 5_000;
const KLINE_LIMIT = 1000; // weight 5 (1,500 would be 10)
/** Mark, index and funding of every market, each second, in one stream. */
const MARK_STREAM = '!markPrice@arr@1s';
/** Watched markets beyond the core ones: two streams each, so with the core's 23 a socket stays under Aster's 200. */
export const MAX_WATCHED = 60;
const SWEEP_MS = 30_000; // how often watches older than WATCH_TTL_MS are dropped
// Subscription changes go out batched, at most two messages per SEND_MS: well under the 10 a second a socket may send
// (our pings count too), past which Aster drops it.
const SEND_MS = 500;

type Op = 'SUBSCRIBE' | 'UNSUBSCRIBE';
const streamsOf = (symbol: string) => [`${symbol.toLowerCase()}@depth@100ms`, `${symbol.toLowerCase()}@aggTrade`];

/** Aster's kline intervals by length in seconds. */
const INTERVALS: Record<number, string> = {
  60: '1m', 180: '3m', 300: '5m', 900: '15m', 1800: '30m', 3600: '1h', 7200: '2h', 14400: '4h', 21600: '6h',
  28800: '8h', 43200: '12h', 86400: '1d', 259200: '3d', 604800: '1w',
};

type Levels = Map<number, number>; // price -> size, base units
type Wire = [string, string][];

interface DepthEvent { s: string; U: number; u: number; pu: number; b: Wire; a: Wire }

interface Book {
  bids: Levels;
  asks: Levels;
  /** Bumped on every reset, so a snapshot that was asked for before it is thrown away. */
  gen: number;
  fetchGen: number | null; // the generation a snapshot request is in flight for
  snapId: number | null; // lastUpdateId of the snapshot the levels came from
  lastU: number | null; // `u` of the last diff applied; set once the stream is bridged onto the snapshot
  buffer: DepthEvent[];
  failures: number;
  retry?: ReturnType<typeof setTimeout>;
  loaded: boolean; // has ever held a snapshot
  /** When the book was last known good: the moment it lost sync, kept until it is bridged again. */
  staleSince: number;
  sorted: { bids: BookLevel[]; asks: BookLevel[] } | null;
}

interface Mark { mark: number; index: number; funding: number; at: number }

const newBook = (): Book => ({
  bids: new Map(), asks: new Map(), gen: 0, fetchGen: null, snapId: null, lastU: null, buffer: [], failures: 0, loaded: false,
  staleSince: Date.now(), sorted: null,
});

export class AsterFeed implements MarketFeed {
  private ctx: AsterContext | null = null;
  private link: Link | null = null;
  private books = new Map<string, Book>(); // the live ones, by Aster symbol
  private core = new Set<string>(); // the core markets this network lists: their books are live always
  private watched = new Map<string, number>(); // other markets with a live book -> last watch(), least recent first
  private ops = new Map<string, Op>(); // stream -> subscription change not sent yet
  private opsTimer?: ReturnType<typeof setTimeout>;
  private opsSentAt = 0;
  private opsId = 0;
  private sweepTimer?: ReturnType<typeof setInterval>;
  private marks = new Map<string, Mark>();
  private oi = new Map<string, number>();
  private seenAt = new Map<string, number>(); // last frame of any stream for a symbol
  private tradeCbs: ((t: TapeTrade) => void)[] = [];
  private oiTimer?: ReturnType<typeof setInterval>;
  private oiNext = 0;
  private onReady: (() => void) | null = null;
  private starting: Promise<void> | null = null;

  constructor(private cfg: AsterConfig, private loadCtx: () => Promise<AsterContext>) {}

  /** Resolves once the context is loaded and every core book and mark is in, or after 15 s; throws if Aster is unreachable. */
  start(): Promise<void> {
    // One start at a time; a failed one (no context) may be tried again.
    return (this.starting ??= this.run().catch((e) => {
      this.starting = null;
      throw e;
    }));
  }

  private async run(): Promise<void> {
    const ctx = (this.ctx = await this.loadCtx());
    this.books.clear();
    this.core = new Set(CORE_MARKETS.flatMap((sym) => ctx.markets[sym]?.symbol ?? []));
    for (const s of this.core) this.books.set(s, newBook());
    // Seed marks and funding over REST so a snapshot exists before the first markPrice frame.
    await this.seedMarks().catch((e) => console.warn(`[aster] mark seed failed: ${e instanceof Error ? e.message : e}`));
    const streams = [...[...this.core].flatMap(streamsOf), MARK_STREAM];
    await new Promise<void>((resolve) => {
      // If the socket cannot connect it keeps retrying; snapshot() stays null for a market until its mark arrives.
      const timer = setTimeout(() => {
        this.onReady = null;
        const missing = [...this.core].filter((s) => !this.books.get(s)?.loaded);
        if (missing.length) console.warn(`[aster] started without a book for ${missing.join(', ')}; still syncing`);
        resolve();
      }, START_TIMEOUT_MS);
      this.onReady = () => (clearTimeout(timer), resolve());
      // Combined-stream URL for the streams that are always on; watched markets come and go by SUBSCRIBE frames.
      this.link = openLink(`${this.cfg.wsUrl}/stream?streams=${streams.join('/')}`, {
        open: () => this.onOpen(),
        frame: (m) => this.onFrame(m),
        closed: () => true, // always reconnect
      }, { name: 'market data', silenceMs: SILENCE_MS });
      for (const s of this.core) void this.loadOi(s);
    });
    this.oiTimer = setInterval(() => {
      const live = [...this.books.keys()];
      if (live.length) void this.loadOi(live[this.oiNext++ % live.length]);
    }, OI_TICK_MS);
    this.sweepTimer = setInterval(() => this.sweep(), SWEEP_MS);
    this.oiTimer.unref?.();
    this.sweepTimer.unref?.();
  }

  stop(): void {
    this.starting = null;
    clearInterval(this.oiTimer);
    clearInterval(this.sweepTimer);
    clearTimeout(this.opsTimer);
    this.opsTimer = undefined;
    this.ops.clear();
    this.watched.clear();
    for (const b of this.books.values()) clearTimeout(b.retry);
    this.link?.stop();
    this.link = null;
  }

  onTrade(cb: (t: TapeTrade) => void): void {
    this.tradeCbs.push(cb);
  }

  specs(): Partial<Record<MarketSym, MarketSpec>> {
    const out: Partial<Record<MarketSym, MarketSpec>> = {};
    for (const m of this.ctx?.bySymbol.values() ?? []) out[m.spec.sym] = m.spec;
    return out;
  }

  /**
   * Keep a market's book (and its trades) live until WATCH_TTL_MS after the last call. The core markets always are; past
   * MAX_WATCHED others, the least recently watched one goes. A market Aster does not list here is ignored.
   */
  watch(sym: MarketSym): void {
    const m = this.ctx?.markets[sym];
    if (!m || this.core.has(m.symbol)) return;
    const known = this.watched.delete(m.symbol); // set again below, so the map stays least recently watched first
    this.watched.set(m.symbol, Date.now());
    if (known) return;
    this.books.set(m.symbol, newBook());
    this.change(m.symbol, 'SUBSCRIBE');
    void this.loadOi(m.symbol);
    if (this.watched.size > MAX_WATCHED) this.unwatch(this.watched.keys().next().value!);
  }

  /**
   * Any listed market with a mark. Without a live book (not watched), or before its book has loaded, the snapshot has
   * the mark, index and funding and no levels: bestBid, bestAsk and mid are null.
   */
  snapshot(sym: MarketSym, depth = DEPTH): MarketSnapshot | null {
    const m = this.ctx?.markets[sym];
    const mk = m && this.marks.get(m.symbol);
    if (!m || !mk) return null;
    const b = this.books.get(m.symbol);
    const book = b?.loaded ? (b.sorted ??= {
      bids: [...b.bids].sort((x, y) => y[0] - x[0]).map(([price, size]) => ({ price, size })),
      asks: [...b.asks].sort((x, y) => x[0] - y[0]).map(([price, size]) => ({ price, size })),
    }) : null;
    const bids = book?.bids.slice(0, depth) ?? [];
    const asks = book?.asks.slice(0, depth) ?? [];
    const bestBid = bids[0]?.price ?? null;
    const bestAsk = asks[0]?.price ?? null;
    return {
      sym,
      mark: mk.mark,
      oracle: mk.index,
      mid: bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null,
      bestBid,
      bestAsk,
      bids,
      asks,
      fundingRate: mk.funding, // per the market's funding interval (4 h or 8 h on Aster)
      openInterest: this.oi.get(m.symbol) ?? 0,
      // A bridged book is as fresh as its socket, which carries this market's mark every second; a book out of sync
      // is as old as the moment it lost sync (a new one, as the moment it was asked for). No book: the mark's age.
      updatedAt: !b ? mk.at : b.lastU !== null ? this.seenAt.get(m.symbol) ?? 0 : b.staleSince,
    };
  }

  /** Candles from /fapi/v3/klines, paged 1,000 at a time. A width Aster has no interval for comes back as minutes. */
  async candles(sym: MarketSym, fromMs: number, toMs: number, resSec = 60): Promise<Candle[]> {
    const m = this.ctx?.markets[sym];
    if (!m) return [];
    const sec = INTERVALS[resSec] ? resSec : 60;
    const step = sec * 1000;
    const out: Candle[] = [];
    for (let from = Math.floor(fromMs / step) * step; from < toMs;) {
      const rows = (await getPublic(this.cfg, '/fapi/v3/klines', { symbol: m.symbol, interval: INTERVALS[sec], startTime: from, endTime: toMs - 1, limit: KLINE_LIMIT })) as unknown[][];
      for (const k of rows) {
        const t = Number(k[0]);
        // [open time, o, h, l, c, base volume, close time, quote volume, ...]: `v` is the USD notional.
        if (t >= fromMs && t < toMs) out.push({ t, o: Number(k[1]), h: Number(k[2]), l: Number(k[3]), c: Number(k[4]), v: Number(k[7]) });
      }
      if (rows.length < KLINE_LIMIT) break;
      from = Number(rows[rows.length - 1][0]) + step;
    }
    return out;
  }

  /** One row per funding interval (8 hours, 4 on some markets), each as its rate per hour. */
  async fundingDay(sym: MarketSym): Promise<number[]> {
    const m = this.ctx?.markets[sym];
    if (!m) return [];
    const rows = (await getPublic(this.cfg, '/fapi/v3/fundingRate', { symbol: m.symbol, startTime: Date.now() - 86_400_000, limit: 100 })) as { fundingRate: string }[];
    return rows.map((r) => hourlyOf(Number(r.fundingRate), m.spec.fundingIntervalSec!));
  }

  // ---- socket ----

  private onOpen(): void {
    // Every book is out of sync until a new snapshot is bridged onto this socket's diffs.
    for (const [s, b] of this.books) this.reset(s, b, 0);
    // A new socket carries only its URL's streams: the watched markets are subscribed again.
    this.ops.clear();
    for (const s of this.watched.keys()) this.change(s, 'SUBSCRIBE');
  }

  private onFrame(msg: any): void {
    // {result: null, id} acknowledges a subscription change; {error: {code, msg}, id} refuses one.
    if (msg?.error) return console.warn(`[aster] market data subscription refused: ${msg.error.msg ?? msg.error.code}`);
    const d = msg?.data;
    const now = Date.now();
    if (Array.isArray(d)) {
      // The all-market mark stream: one markPriceUpdate per market.
      for (const x of d) {
        if (!x?.s || !this.ctx?.bySymbol.has(x.s)) continue;
        this.seenAt.set(x.s, now);
        if (Number(x.p) > 0 && Number(x.i) > 0) this.marks.set(x.s, { mark: Number(x.p), index: Number(x.i), funding: Number(x.r), at: now });
      }
    } else if (d?.s) {
      this.onEvent(d, now);
    } else return;
    if (this.onReady && [...this.core].every((s) => this.books.get(s)?.lastU != null && this.marks.has(s))) {
      this.onReady();
      this.onReady = null;
    }
  }

  private onEvent(d: any, now: number): void {
    this.seenAt.set(d.s, now);
    switch (d.e) {
      case 'depthUpdate': this.onDepth(d as DepthEvent); break;
      case 'aggTrade': {
        const m = this.ctx?.bySymbol.get(d.s);
        if (!m) break;
        // `m`: the buyer was the maker, so the taker sold.
        const t: TapeTrade = { sym: m.spec.sym, price: Number(d.p), size: Number(d.q), side: d.m ? 'sell' : 'buy', ts: Number(d.T) || now };
        for (const cb of this.tradeCbs) cb(t);
        break;
      }
    }
  }

  // ---- watched markets ----

  private unwatch(s: string): void {
    this.watched.delete(s);
    const b = this.books.get(s);
    if (b) {
      clearTimeout(b.retry);
      b.gen++; // a snapshot in flight for it is dropped
    }
    this.books.delete(s);
    this.change(s, 'UNSUBSCRIBE');
  }

  /** Drops the watches older than WATCH_TTL_MS. */
  private sweep(): void {
    const now = Date.now();
    for (const [s, at] of this.watched) {
      if (now - at < WATCH_TTL_MS) break; // least recently watched first: the rest are younger
      this.unwatch(s);
    }
  }

  /** Queues a subscription change for the market's streams. One that undoes a change not sent yet cancels it instead. */
  private change(symbol: string, op: Op): void {
    for (const stream of streamsOf(symbol)) {
      const queued = this.ops.get(stream);
      if (queued && queued !== op) this.ops.delete(stream);
      else this.ops.set(stream, op);
    }
    this.opsTimer ??= setTimeout(() => this.flush(), Math.max(0, this.opsSentAt + SEND_MS - Date.now()));
  }

  private flush(): void {
    this.opsTimer = undefined;
    const by: Record<Op, string[]> = { UNSUBSCRIBE: [], SUBSCRIBE: [] };
    for (const [stream, op] of this.ops) by[op].push(stream);
    this.ops.clear();
    for (const method of ['UNSUBSCRIBE', 'SUBSCRIBE'] as const) {
      if (!by[method].length) continue;
      this.opsSentAt = Date.now();
      // No socket open: dropped, and the next socket subscribes every watched market as it opens.
      this.link?.send({ method, params: by[method], id: ++this.opsId });
    }
  }

  /** The documented sync: buffer diffs, load a snapshot, drop what it covers, bridge, then require pu == last u. */
  private onDepth(e: DepthEvent): void {
    const b = this.books.get(e.s);
    if (!b) return;
    if (b.lastU !== null) {
      if (e.pu !== b.lastU) return this.reset(e.s, b, 1); // a missed diff: the book is wrong until resynced
      return this.apply(b, e);
    }
    if (b.snapId === null) {
      b.buffer.push(e);
      if (b.buffer.length > BUFFER_MAX) b.buffer.shift();
      return this.fetchSnapshot(e.s, b);
    }
    if (e.u < b.snapId) return; // already in the snapshot
    // The first diff must straddle the snapshot (U <= id <= u), or start right after it.
    if ((e.U <= b.snapId && e.u >= b.snapId) || e.pu === b.snapId) {
      b.failures = 0;
      return this.apply(b, e);
    }
    this.reset(e.s, b, 1); // the snapshot is older than the stream it should join
  }

  private apply(b: Book, e: DepthEvent): void {
    set(b.bids, e.b);
    set(b.asks, e.a);
    b.lastU = e.u;
    b.sorted = null;
  }

  /** Out of sync: keep showing the old levels (marked stale) and ask for a new snapshot, backing off on repeats. */
  private reset(s: string, b: Book, failed: 0 | 1): void {
    if (b.lastU !== null) b.staleSince = this.seenAt.get(s) ?? Date.now();
    b.gen++;
    b.snapId = null;
    b.lastU = null;
    b.buffer = [];
    b.fetchGen = null;
    b.failures += failed;
    clearTimeout(b.retry);
    b.retry = undefined;
    if (b.failures) b.retry = setTimeout(() => (b.retry = undefined, this.fetchSnapshot(s, b)), Math.min(30_000, 500 * 2 ** b.failures));
  }

  private fetchSnapshot(s: string, b: Book): void {
    if (b.fetchGen === b.gen || b.retry) return;
    const gen = (b.fetchGen = b.gen);
    getPublic(this.cfg, '/fapi/v3/depth', { symbol: s, limit: SNAPSHOT_LIMIT }).then((r) => {
      if (b.gen !== gen) return; // the socket moved on while this was in flight
      const snap = r as { lastUpdateId: number; bids: Wire; asks: Wire };
      b.bids = new Map();
      b.asks = new Map();
      set(b.bids, snap.bids);
      set(b.asks, snap.asks);
      b.sorted = null;
      b.loaded = true;
      b.snapId = snap.lastUpdateId;
      const buffered = b.buffer;
      b.buffer = [];
      for (const e of buffered) this.onDepth(e);
    }, (e) => {
      if (b.gen !== gen) return;
      console.warn(`[aster] ${s} book snapshot failed: ${e instanceof Error ? e.message : e}`);
      this.reset(s, b, 1);
    });
  }

  private async seedMarks(): Promise<void> {
    const rows = (await getPublic(this.cfg, '/fapi/v3/premiumIndex')) as { symbol: string; markPrice: string; indexPrice: string; lastFundingRate: string }[];
    const now = Date.now();
    for (const r of rows) {
      if (this.ctx?.bySymbol.has(r.symbol) && !this.marks.has(r.symbol) && Number(r.markPrice) > 0 && Number(r.indexPrice) > 0) this.marks.set(r.symbol, { mark: Number(r.markPrice), index: Number(r.indexPrice), funding: Number(r.lastFundingRate), at: now });
    }
  }

  private async loadOi(s: string): Promise<void> {
    try {
      // Not in the V3 docs' index, but served (as on /fapi/v1): {"symbol","openInterest" (base units),"time"}.
      const r = (await getPublic(this.cfg, '/fapi/v3/openInterest', { symbol: s })) as { openInterest?: string };
      const oi = Number(r.openInterest);
      if (Number.isFinite(oi)) this.oi.set(s, oi);
    } catch {
      // keep the last value; the next round asks again
    }
  }
}

function set(side: Levels, levels: Wire | undefined): void {
  for (const [p, q] of levels ?? []) {
    const size = Number(q);
    if (size > 0) side.set(Number(p), size);
    else side.delete(Number(p)); // quantity 0 removes the level (removing an unknown level is normal)
  }
}

