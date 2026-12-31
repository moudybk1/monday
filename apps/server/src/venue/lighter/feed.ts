// Public market data over one socket: market stats (mark, index, funding, open interest) for every market on one
// channel, and an L2 book (a snapshot, then deltas chained by nonce) and the trade tape for the core markets always and
// any other market while it is watched, plus candles over REST. No key is needed for any of it, so paper trading runs
// on this alone.

import { CORE_MARKETS, type BookLevel, type MarketSpec, type MarketSym } from '@monday/core';
import { WATCH_TTL_MS, type Candle, type MarketFeed, type MarketSnapshot, type TapeTrade } from '../types';
import { getJson, type LighterConfig, type LighterContext, type LighterMarket } from './rest';
import { openLink, type Link, type LinkHandlers } from './socket';

const DEPTH = 15;
const START_TIMEOUT_MS = 10_000;
// A market whose book has not been restated this long after a (re)connect is asked for again, well before the
// runner's 30 s stale-data kill.
const RESUBSCRIBE_MS = 10_000;
const MAX_CANDLES = 500; // per call (API reference: candles)
// Lighter takes 200 client messages a minute from an IP, subscriptions included, and a reconnect resends them all:
// 2 + 2 a market, 104 at this cap. A watch past it displaces the market watched longest ago, unless that one was
// watched within EVICT_AFTER_MS (still in use: runners re-watch theirs every 30 s), in which case it is refused.
const MAX_WATCHED = 40;
const EVICT_AFTER_MS = 60_000;
const REASK_MAX = 5; // watched books asked for again per RESUBSCRIBE_MS, longest-asked first
const BOOK_CHANNELS = ['order_book', 'trade'];
// Lighter's candle resolutions, widest first. A width it lacks is served from the widest one that divides it.
const RESOLUTIONS: [number, string][] = [[86_400, '1d'], [43_200, '12h'], [14_400, '4h'], [3_600, '1h'], [1_800, '30m'], [900, '15m'], [300, '5m'], [60, '1m']];

type Levels = Map<number, number>; // price -> size, human units
interface Book { bid: Levels; ask: Levels; nonce: number }
interface Stats { mark: number; index: number; funding: number; oiUsd: number; at: number }
interface WireLevel { price: string; size: string }

export type LinkFactory = (url: string, h: LinkHandlers) => Link;

export class LighterFeed implements MarketFeed {
  private ctx: LighterContext | null = null;
  private link: Link | null = null;
  private books = new Map<number, Book>();
  private stats = new Map<number, Stats>();
  private tradeCbs: ((t: TapeTrade) => void)[] = [];
  private seenTrades = new Set<number>();
  // A book is only as fresh as its last snapshot on the current socket, with every delta since chained by nonce.
  // While it is, every frame on the socket (height arrives every 0.5 s) vouches for it; otherwise it ages from
  // `staleSince`, the last time it was known good.
  private live = new Set<number>();
  private staleSince = new Map<number, number>();
  private bookAt = new Map<number, number>(); // market id -> when its book last changed
  private lastFrameAt = 0;
  private resubscribe?: ReturnType<typeof setTimeout>;
  private onReady: (() => void) | null = null;
  // Markets whose books are live: the core markets Lighter lists, always, and the watched ones (market id -> when last
  // watched, least recent first) until WATCH_TTL_MS after their last watch().
  private core = new Set<number>();
  private watched = new Map<number, number>();
  private expiry = new Map<number, ReturnType<typeof setTimeout>>();
  private reaskedAt = new Map<number, number>();
  private refusedAt = 0;

  constructor(private cfg: LighterConfig, private loadCtx: () => Promise<LighterContext>, private connect: LinkFactory = openLink) {}

  /** Resolves once the stats and the core markets' first books are in; throws when Lighter cannot be reached at all. */
  async start(): Promise<void> {
    if (this.link) return;
    this.ctx = await this.loadCtx();
    this.core = new Set(CORE_MARKETS.flatMap((s) => this.ctx!.markets[s]?.id ?? []));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.onReady = null;
        if (this.live.size) return resolve(); // some markets are in; the rest keep coming
        this.stop();
        reject(new Error(`Lighter ${this.cfg.network} market data did not arrive within ${START_TIMEOUT_MS / 1000} s`));
      }, START_TIMEOUT_MS);
      this.onReady = () => (clearTimeout(timer), resolve());
      this.link = this.connect(this.cfg.wsUrl, {
        open: () => this.onOpen(),
        frame: (m) => this.onFrame(m),
        closed: () => true, // public data: always reconnect
      });
    });
  }

  stop(): void {
    clearTimeout(this.resubscribe);
    this.resubscribe = undefined;
    for (const id of [...this.watched.keys()]) this.forget(id);
    this.link?.stop();
    this.link = null;
  }

  watch(sym: MarketSym): void {
    const m = this.ctx?.markets[sym];
    if (!m || !this.link || this.core.has(m.id)) return;
    const known = this.watched.delete(m.id);
    if (!known && this.watched.size >= MAX_WATCHED) {
      const [oldest, at] = this.watched.entries().next().value!;
      if (Date.now() - at < EVICT_AFTER_MS) {
        if (Date.now() - this.refusedAt > 60_000) {
          this.refusedAt = Date.now();
          console.warn(`[lighter] feed: ${MAX_WATCHED} markets already watched; ${sym}'s book stays off`);
        }
        return;
      }
      this.unwatch(oldest);
    }
    this.watched.set(m.id, Date.now()); // to the back: the least recently watched stays first
    if (known) return;
    this.staleSince.set(m.id, Date.now());
    for (const ch of BOOK_CHANNELS) this.link.send({ type: 'subscribe', channel: `${ch}/${m.id}` });
    this.armResubscribe();
    this.expireIn(m.id, WATCH_TTL_MS);
  }

  onTrade(cb: (t: TapeTrade) => void): void {
    this.tradeCbs.push(cb);
  }

  specs(): Partial<Record<MarketSym, MarketSpec>> {
    const out: Partial<Record<MarketSym, MarketSpec>> = {};
    for (const m of this.ctx?.byId.values() ?? []) out[m.spec.sym] = m.spec;
    return out;
  }

  /** A market without a live book (unwatched, or watched and not in yet) has its stats and an empty book. */
  snapshot(sym: MarketSym, depth = DEPTH): MarketSnapshot | null {
    const m = this.ctx?.markets[sym];
    const st = m && this.stats.get(m.id);
    if (!m || !st) return null;
    const book = this.books.get(m.id);
    // Sorts the whole side on every read (a few hundred levels); keep a sorted array if this shows up in a profile.
    const top = (side: Levels | undefined, dir: 1 | -1): BookLevel[] =>
      [...(side ?? [])].sort((a, b) => dir * (a[0] - b[0])).slice(0, depth).map(([price, size]) => ({ price, size }));
    const bids = top(book?.bid, -1);
    const asks = top(book?.ask, 1);
    const bestBid = bids[0]?.price ?? null;
    const bestAsk = asks[0]?.price ?? null;
    return {
      sym,
      mark: st.mark,
      oracle: st.index,
      mid: bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null,
      bestBid,
      bestAsk,
      bids,
      asks,
      fundingRate: st.funding,
      // market_stats reports open interest in USD (it tracks orderBookDetails' base-unit figure times the mark).
      openInterest: st.mark > 0 ? st.oiUsd / st.mark : 0,
      // A book is as fresh as its stream; an unwatched market's stats, as their last update.
      updatedAt: !this.wanted(m.id) ? st.at : this.live.has(m.id) ? this.lastFrameAt : this.staleSince.get(m.id) ?? 0,
    };
  }

  /** Candles from REST, paged 500 at a time. `v` is the quote volume (USD), as Flume's candles expect. */
  async candles(sym: MarketSym, fromMs: number, toMs: number, resSec = 60): Promise<Candle[]> {
    const m = this.ctx?.markets[sym];
    if (!m) return [];
    const [sec, res] = RESOLUTIONS.find(([s]) => resSec % s === 0) ?? RESOLUTIONS[RESOLUTIONS.length - 1];
    const step = sec * 1000;
    const out: Candle[] = [];
    for (let from = Math.floor(fromMs / step) * step; from < toMs; from += MAX_CANDLES * step) {
      const to = Math.min(toMs, from + (MAX_CANDLES - 1) * step);
      const r = await getJson(`${this.cfg.apiUrl}/api/v1/candles?market_id=${m.id}&resolution=${res}&start_timestamp=${from}&end_timestamp=${to}&count_back=0`);
      for (const k of (r.c ?? []) as { t: number; o: number; h: number; l: number; c: number; V?: number }[]) {
        if (k.t >= fromMs && k.t < toMs && k.t >= from && k.t <= to) out.push({ t: k.t, o: k.o, h: k.h, l: k.l, c: k.c, v: k.V ?? 0 });
      }
    }
    return out;
  }

  /** One row an hour: `rate` is a percentage without a sign, `direction` the side that paid it. */
  async fundingDay(sym: MarketSym): Promise<number[]> {
    const m = this.ctx?.markets[sym];
    if (!m) return [];
    const now = Date.now();
    const r = await getJson(`${this.cfg.apiUrl}/api/v1/fundings?market_id=${m.id}&resolution=1h&start_timestamp=${now - 86_400_000}&end_timestamp=${now}&count_back=0`);
    return ((r.fundings ?? []) as { rate: string; direction: string }[]).map((f) => ((f.direction === 'short' ? -1 : 1) * Number(f.rate)) / 100);
  }

  // ---- socket ----

  private onOpen(): void {
    const now = Date.now();
    const ids = this.wantedIds();
    // Every book is stale until this socket restates it: since its last good frame, or since now if it never had one.
    for (const id of ids) {
      if (!this.staleSince.has(id)) this.staleSince.set(id, this.live.has(id) ? this.lastFrameAt : now);
      this.live.delete(id);
    }
    // Every market's stats on one channel, then a book and a tape per live market (core first), then the heartbeat:
    // 24 for the core 11.
    this.link?.send({ type: 'subscribe', channel: 'market_stats/all' });
    for (const id of ids) for (const ch of BOOK_CHANNELS) this.link?.send({ type: 'subscribe', channel: `${ch}/${id}` });
    this.link?.send({ type: 'subscribe', channel: 'height' });
    clearTimeout(this.resubscribe);
    this.resubscribe = undefined;
    this.armResubscribe();
  }

  private wanted(id: number): boolean {
    return this.core.has(id) || this.watched.has(id);
  }

  private wantedIds(): number[] {
    return [...this.core, ...this.watched.keys()];
  }

  /**
   * RESUBSCRIBE_MS from now, a book still not restated has a stream that failed or never answered. A core market's
   * costs a reconnect. A watched market's book alone is asked for again, a few a round, so one odd listing cannot keep
   * bouncing the rest and many cannot burst the message budget.
   */
  private armResubscribe(): void {
    this.resubscribe ??= setTimeout(() => {
      this.resubscribe = undefined;
      const missing = this.wantedIds().filter((id) => !this.live.has(id));
      if (missing.some((id) => this.core.has(id))) return this.link?.bounce();
      const at = (id: number) => this.reaskedAt.get(id) ?? 0;
      for (const id of missing.sort((a, b) => at(a) - at(b)).slice(0, REASK_MAX)) {
        this.reaskedAt.set(id, Date.now());
        this.link?.send({ type: 'unsubscribe', channel: `order_book/${id}` });
        this.link?.send({ type: 'subscribe', channel: `order_book/${id}` });
      }
      if (missing.length) this.armResubscribe();
    }, RESUBSCRIBE_MS);
  }

  /** Unsubscribe a watched market WATCH_TTL_MS after its last watch(). One timer a market, re-armed for the rest. */
  private expireIn(id: number, ms: number): void {
    this.expiry.set(id, setTimeout(() => {
      const left = (this.watched.get(id) ?? 0) + WATCH_TTL_MS - Date.now();
      if (left > 0) this.expireIn(id, left);
      else this.unwatch(id);
    }, ms));
  }

  private unwatch(id: number): void {
    if (!this.watched.has(id)) return;
    for (const ch of BOOK_CHANNELS) this.link?.send({ type: 'unsubscribe', channel: `${ch}/${id}` });
    this.forget(id);
  }

  /** Drop a watched market's book: its snapshot is stats only from here. */
  private forget(id: number): void {
    clearTimeout(this.expiry.get(id));
    this.expiry.delete(id);
    this.watched.delete(id);
    this.reaskedAt.delete(id);
    this.books.delete(id);
    this.live.delete(id);
    this.staleSince.delete(id);
    this.bookAt.delete(id);
  }

  private onFrame(m: any): void {
    this.lastFrameAt = Date.now();
    if (m.error) return void console.warn(`[lighter] feed: ${m.error.code} ${m.error.message ?? ''}`);
    const id = Number(String(m.channel ?? '').split(':')[1]);
    switch (m.type) {
      case 'subscribed/order_book':
      case 'update/order_book':
        this.onBook(id, m.order_book, m.type === 'subscribed/order_book');
        break;
      case 'subscribed/market_stats':
      case 'update/market_stats':
        this.onStats(m.market_stats);
        break;
      case 'update/trade': // the subscribed/trade snapshot is history and is skipped
        this.onTrades([...(m.trades ?? []), ...(m.liquidation_trades ?? [])]);
        break;
      case 'update/height':
        this.link?.ok();
        break;
    }
    if (this.onReady && this.stats.size && [...this.core].every((k) => this.live.has(k) && this.stats.has(k))) {
      this.onReady();
      this.onReady = null;
    }
  }

  private onBook(id: number, ob: { bids?: WireLevel[]; asks?: WireLevel[]; nonce: number; begin_nonce?: number } | undefined, snapshot: boolean): void {
    if (!ob || !this.wanted(id)) return; // a frame for a market unwatched since is dropped
    let book = this.books.get(id);
    if (snapshot || !book) {
      if (!snapshot) return; // a delta before its snapshot: wait for the snapshot
      this.books.set(id, (book = { bid: new Map(), ask: new Map(), nonce: ob.nonce }));
      this.live.add(id);
      this.staleSince.delete(id);
    } else if (!this.live.has(id)) {
      return; // a gap was found; deltas wait for the fresh snapshot
    } else if (ob.begin_nonce !== book.nonce) {
      // A delta went missing: the book is wrong from here. Ask for a fresh snapshot; until then it ages.
      this.live.delete(id);
      this.staleSince.set(id, this.bookAt.get(id) ?? Date.now());
      this.link?.send({ type: 'unsubscribe', channel: `order_book/${id}` });
      this.link?.send({ type: 'subscribe', channel: `order_book/${id}` });
      this.armResubscribe();
      return;
    }
    applyLevels(book.bid, ob.bids);
    applyLevels(book.ask, ob.asks);
    book.nonce = ob.nonce;
    this.bookAt.set(id, Date.now());
  }

  /** market_stats/all sends a map of market id -> stats (an update, the markets that changed); one market's channel, one. */
  private onStats(all: any): void {
    const now = Date.now();
    for (const s of all?.market_id !== undefined ? [all] : Object.values(all ?? {}) as any[]) {
      const id = Number(s?.market_id);
      if (!this.ctx!.byId.has(id)) continue;
      if (!(Number(s.mark_price) > 0 && Number(s.index_price) > 0)) continue; // a price that is no price never replaces a good one
      // Funding is quoted in percent per hour ("0.0012" = 0.0012%); Flume wants a fraction per funding interval.
      this.stats.set(id, { mark: Number(s.mark_price), index: Number(s.index_price), funding: Number(s.current_funding_rate ?? s.funding_rate ?? 0) / 100, oiUsd: Number(s.open_interest ?? 0), at: now });
    }
  }

  private onTrades(trades: any[]): void {
    for (const t of trades) {
      const mk: LighterMarket | undefined = this.ctx!.byId.get(t.market_id);
      if (!mk || this.seenTrades.has(t.trade_id)) continue;
      if (this.seenTrades.size > 10_000) this.seenTrades.clear(); // coarse bound; a duplicate would have to span 10k prints
      this.seenTrades.add(t.trade_id);
      // is_maker_ask: the resting order was the ask, so the taker bought.
      const trade: TapeTrade = { sym: mk.spec.sym, price: Number(t.price), size: Number(t.size), side: t.is_maker_ask ? 'buy' : 'sell', ts: t.timestamp ?? Date.now() };
      for (const cb of this.tradeCbs) cb(trade);
    }
  }
}

function applyLevels(side: Levels, levels: WireLevel[] | undefined): void {
  for (const l of levels ?? []) {
    const price = Number(l.price);
    const size = Number(l.size);
    if (size > 0) side.set(price, size);
    else side.delete(price); // size "0" removes the level
  }
}
