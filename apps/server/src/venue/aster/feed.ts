// Public market data: one combined socket for every market (diff depth, aggregate trades, mark price each second), a
// local L2 book per market kept in sync the documented way (REST snapshot + `pu` chaining), open interest over REST,
// and candles over REST.

import { hourlyOf, type BookLevel, type MarketSpec, type MarketSym } from '@monday/core';
import type { Candle, MarketFeed, MarketSnapshot, TapeTrade } from '../types';
import { getPublic, type AsterConfig, type AsterContext } from './rest';
import { openLink, type Link } from './socket';

const DEPTH = 15;
const SNAPSHOT_LIMIT = 1000; // weight 20; eleven markets resync for 220 of the 2,400 a minute
const START_TIMEOUT_MS = 15_000;
// Every market's mark arrives each second on the same socket, so 10 s of silence is a dead link.
const SILENCE_MS = 10_000;
const OI_TICK_MS = 5_000; // one market per tick: each open interest is about a minute old at worst
const BUFFER_MAX = 5_000;
const KLINE_LIMIT = 1000; // weight 5 (1,500 would be 10)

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

interface Mark { mark: number; index: number; funding: number }

const newBook = (): Book => ({
  bids: new Map(), asks: new Map(), gen: 0, fetchGen: null, snapId: null, lastU: null, buffer: [], failures: 0, loaded: false,
  staleSince: Date.now(), sorted: null,
});

export class AsterFeed implements MarketFeed {
  private ctx: AsterContext | null = null;
  private link: Link | null = null;
  private books = new Map<string, Book>(); // by Aster symbol
  private marks = new Map<string, Mark>();
  private oi = new Map<string, number>();
  private seenAt = new Map<string, number>(); // last frame of any stream for a symbol
  private tradeCbs: ((t: TapeTrade) => void)[] = [];
  private oiTimer?: ReturnType<typeof setInterval>;
  private oiNext = 0;
  private onReady: (() => void) | null = null;
  private starting: Promise<void> | null = null;

  constructor(private cfg: AsterConfig, private loadCtx: () => Promise<AsterContext>) {}

  /** Resolves once the context is loaded and every book and mark is in, or after 15 s; throws if Aster is unreachable. */
  start(): Promise<void> {
    // One start at a time; a failed one (no context) may be tried again.
    return (this.starting ??= this.run().catch((e) => {
      this.starting = null;
      throw e;
    }));
  }

  private async run(): Promise<void> {
    const ctx = (this.ctx = await this.loadCtx());
    const symbols = [...ctx.bySymbol.keys()];
    for (const s of symbols) this.books.set(s, newBook());
    // Seed marks and funding over REST so a snapshot exists before the first markPrice frame.
    await this.seedMarks().catch((e) => console.warn(`[aster] mark seed failed: ${e instanceof Error ? e.message : e}`));
    const streams = symbols.flatMap((s) => [`${s.toLowerCase()}@depth@100ms`, `${s.toLowerCase()}@aggTrade`, `${s.toLowerCase()}@markPrice@1s`]);
    await new Promise<void>((resolve) => {
      // If the socket cannot connect it keeps retrying; snapshot() stays null for a market until its data arrives.
      const timer = setTimeout(() => {
        this.onReady = null;
        const missing = symbols.filter((s) => !this.books.get(s)!.loaded);
        if (missing.length) console.warn(`[aster] started without a book for ${missing.join(', ')}; still syncing`);
        resolve();
      }, START_TIMEOUT_MS);
      this.onReady = () => (clearTimeout(timer), resolve());
      // Combined-stream URL: no SUBSCRIBE frames, so nothing counts against the 10 incoming messages a second.
      this.link = openLink(`${this.cfg.wsUrl}/stream?streams=${streams.join('/')}`, {
        open: () => this.onOpen(),
        frame: (m) => this.onFrame(m),
        closed: () => true, // always reconnect
      }, { name: 'market data', silenceMs: SILENCE_MS });
      for (const s of symbols) void this.loadOi(s);
    });
    this.oiTimer = setInterval(() => {
      const s = symbols[this.oiNext++ % symbols.length];
      void this.loadOi(s);
    }, OI_TICK_MS);
    this.oiTimer.unref?.();
  }

  stop(): void {
    this.starting = null;
    clearInterval(this.oiTimer);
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

  snapshot(sym: MarketSym, depth = DEPTH): MarketSnapshot | null {
    const m = this.ctx?.markets[sym];
    const b = m && this.books.get(m.symbol);
    const mk = m && this.marks.get(m.symbol);
    if (!m || !b || !mk || !b.loaded) return null;
    b.sorted ??= {
      bids: [...b.bids].sort((x, y) => y[0] - x[0]).map(([price, size]) => ({ price, size })),
      asks: [...b.asks].sort((x, y) => x[0] - y[0]).map(([price, size]) => ({ price, size })),
    };
    const bids = b.sorted.bids.slice(0, depth);
    const asks = b.sorted.asks.slice(0, depth);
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
      // is as old as the moment it lost sync.
      updatedAt: b.lastU !== null ? this.seenAt.get(m.symbol) ?? 0 : b.staleSince,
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
  }

  private onFrame(msg: any): void {
    const d = msg?.data;
    if (!d?.s) return;
    const now = Date.now();
    this.seenAt.set(d.s, now);
    switch (d.e) {
      case 'depthUpdate': this.onDepth(d as DepthEvent); break;
      case 'markPriceUpdate': // a price that is no price never replaces a good one
        if (Number(d.p) > 0 && Number(d.i) > 0) this.marks.set(d.s, { mark: Number(d.p), index: Number(d.i), funding: Number(d.r) });
        break;
      case 'aggTrade': {
        const m = this.ctx?.bySymbol.get(d.s);
        if (!m) break;
        // `m`: the buyer was the maker, so the taker sold.
        const t: TapeTrade = { sym: m.spec.sym, price: Number(d.p), size: Number(d.q), side: d.m ? 'sell' : 'buy', ts: Number(d.T) || now };
        for (const cb of this.tradeCbs) cb(t);
        break;
      }
    }
    if (this.onReady && [...this.books].every(([s, b]) => b.lastU !== null && this.marks.has(s))) {
      this.onReady();
      this.onReady = null;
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
    for (const r of rows) {
      if (this.books.has(r.symbol) && !this.marks.has(r.symbol) && Number(r.markPrice) > 0 && Number(r.indexPrice) > 0) this.marks.set(r.symbol, { mark: Number(r.markPrice), index: Number(r.indexPrice), funding: Number(r.lastFundingRate) });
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

