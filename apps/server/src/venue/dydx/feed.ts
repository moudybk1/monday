// Public market data from dYdX's indexer: one socket carrying block heights (the heartbeat), market state (oracle,
// funding, open interest) for every market, and a book and the trades for CORE_MARKETS and the markets watched lately;
// candles over REST.

import { CORE_MARKETS, type BookLevel, type MarketSpec, type MarketSym } from '@monday/core';
import { WATCH_TTL_MS, type Candle, type MarketFeed, type MarketSnapshot, type TapeTrade } from '../types';
import { fetchCandles, getJson, type DydxContext, type DydxMarket } from './rest';
import { openLink, type Link } from './socket';

const DEPTH = 15;
// Long enough for the subscription snapshots (BTC and ETH each send 100 levels per side) on a slow link.
const START_TIMEOUT_MS = 15_000;
// A book not restated this long after a (re)connect is asked for again, well before the runner's 30 s stale kill.
const RESUBSCRIBE_MS = 10_000;
// Deleveraging and final settlement move positions off the book: no maker was hit, so paper trading must not fill on them.
const OFF_BOOK_TRADES = new Set(['DELEVERAGED', 'FINAL_SETTLEMENT']);
// A level's age is (message id, position inside a batch): updates inside one batch keep their order.
const BATCH = 10_000;
const CORE = new Set<MarketSym>(CORE_MARKETS);

// The indexer is reported to take 32 subscriptions a channel on one socket. One it refuses never sends its book, and
// check() then starts the socket over for every market: so the core ones and this many more. Past it a watch displaces the
// market watched longest ago, unless that one is still in use (runners re-watch theirs every 30 s): then it is refused.
export const MAX_WATCHED = 20;
const EVICT_AFTER_MS = 60_000;

type Levels = Map<number, { size: number; seq: number }>; // price -> size, and the message that last set it
interface Book { bid: Levels; ask: Levels }
type WireLevel = { price: string; size: string } | [string, string];

export interface FeedConfig {
  indexerUrl: string;
  wsUrl: string;
}

export class DydxFeed implements MarketFeed {
  private ctx: DydxContext | null = null;
  private link: Link | null = null;
  private books = new Map<MarketSym, Book>();
  private oracle = new Map<MarketSym, number>();
  private funding = new Map<MarketSym, number>(); // next hourly rate, a fraction
  private oi = new Map<MarketSym, number>();
  // A book is only as fresh as its last snapshot on the current socket: block heights keep arriving after a failed book
  // subscription, so they cannot vouch for it. `staleSince` is when a market's book was last known good.
  private live = new Set<MarketSym>();
  private staleSince = new Map<MarketSym, number>();
  // Books (and tapes) asked for on the current socket, and when. CORE_MARKETS always; any other only while watched.
  private subscribed = new Map<MarketSym, number>();
  private watched = new Map<MarketSym, number>(); // markets outside CORE_MARKETS kept live, and until when
  private sweeper?: ReturnType<typeof setTimeout>;
  private lastFrameAt = 0;
  private resubscribe?: ReturnType<typeof setTimeout>;
  private tradeCbs: ((t: TapeTrade) => void)[] = [];
  private onReady: (() => void) | null = null;
  private abortStart?: () => void;

  constructor(private cfg: FeedConfig, private loadCtx: () => Promise<DydxContext>) {}

  async start(): Promise<void> {
    if (this.link) return;
    const ctx = (this.ctx = await this.loadCtx());
    if (!Object.keys(ctx.markets).length) throw new Error('dYdX lists no active market');
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.onReady = null;
        // Some books arrived: the rest keep retrying on the open socket. None at all: the indexer is not reachable.
        if (this.books.size) return resolve();
        this.stop();
        reject(new Error(`dYdX indexer sent no order book within ${START_TIMEOUT_MS / 1000} s (${this.cfg.wsUrl})`));
      }, START_TIMEOUT_MS);
      this.onReady = () => (clearTimeout(timer), resolve());
      this.abortStart = () => (clearTimeout(timer), reject(new Error('dYdX feed stopped while starting')));
      this.link = openLink(this.cfg.wsUrl, {
        open: () => this.onOpen(),
        frame: (m) => this.onFrame(m),
        closed: () => true, // always reconnect
      });
    });
  }

  stop(): void {
    if (this.onReady) this.abortStart?.();
    this.onReady = null;
    clearTimeout(this.resubscribe);
    clearTimeout(this.sweeper);
    this.sweeper = undefined;
    this.watched.clear();
    this.link?.stop();
    this.link = null;
  }

  /** CORE_MARKETS are always live; any other listed market from now until WATCH_TTL_MS after the last call. */
  watch(sym: MarketSym): void {
    if (CORE.has(sym) || (this.ctx && !this.ctx.markets[sym])) return;
    const known = this.watched.delete(sym); // set again below, so the map stays least recently watched first
    if (!known && this.watched.size >= MAX_WATCHED) {
      const [oldest, until] = this.watched.entries().next().value!;
      if (until - WATCH_TTL_MS > Date.now() - EVICT_AFTER_MS) return;
      this.unwatch(oldest);
    }
    this.watched.set(sym, Date.now() + WATCH_TTL_MS);
    const m = this.ctx?.markets[sym];
    if (m && this.subscribe(m)) this.check();
    // The earliest expiry is never later than this one's, so a pending sweep comes first and plans the next.
    this.sweeper ??= setTimeout(() => this.sweep(), WATCH_TTL_MS);
  }

  onTrade(cb: (t: TapeTrade) => void): void {
    this.tradeCbs.push(cb);
  }

  specs(): Partial<Record<MarketSym, MarketSpec>> {
    const ctx = this.ctx;
    const out: Partial<Record<MarketSym, MarketSpec>> = {};
    for (const m of ctx?.byClob.values() ?? []) {
      out[m.sym] = {
        sym: m.sym, marketId: m.clobPairId, priceTick: m.tick, sizeStep: m.step,
        makerFeeBps: ctx!.params.makerFeeBps, takerFeeBps: ctx!.params.takerFeeBps,
        maxLeverage: 1 / m.imf, maintLeverage: 1 / m.mmf,
        fundingIntervalSec: 3_600, // dYdX pays funding every hour; nextFundingRate is that hour's rate
      };
    }
    return out;
  }

  /** Every listed market once the indexer has sent its oracle price; the book is empty until it is live (watch). */
  snapshot(sym: MarketSym, depth = DEPTH): MarketSnapshot | null {
    const book = this.books.get(sym);
    const oracle = this.oracle.get(sym);
    if (oracle === undefined) return null;
    const top = (side: Levels | undefined, dir: 1 | -1): BookLevel[] =>
      [...(side ?? [])].sort((a, b) => dir * (a[0] - b[0])).slice(0, depth).map(([price, l]) => ({ price, size: l.size }));
    const bids = top(book?.bid, -1);
    const asks = top(book?.ask, 1);
    const bestBid = bids[0]?.price ?? null;
    const bestAsk = asks[0]?.price ?? null;
    return {
      sym,
      // dYdX margins, liquidates and triggers on the oracle price; it has no separate mark.
      mark: oracle,
      oracle,
      mid: bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null,
      bestBid,
      bestAsk,
      bids,
      asks,
      fundingRate: this.funding.get(sym) ?? 0,
      openInterest: this.oi.get(sym) ?? 0,
      // Block heights arrive every ~0.6 s, so while the book is live the receive clock is its age; otherwise the last good
      // time. A market without a book to wait for is as fresh as the markets channel, which this socket carries.
      updatedAt: this.live.has(sym) ? this.lastFrameAt : this.staleSince.get(sym) ?? this.lastFrameAt,
    };
  }

  /** The indexer serves 1m, 5m, 15m, 30m, 1h, 4h and 1d candles; other widths get the widest of those that divides them. */
  async candles(sym: MarketSym, fromMs: number, toMs: number, resSec = 60): Promise<Candle[]> {
    const m = this.ctx?.markets[sym];
    return m ? fetchCandles(this.cfg.indexerUrl, m.ticker, fromMs, toMs, resSec) : [];
  }

  /** One row an hour: the rate that hour was charged. */
  async fundingDay(sym: MarketSym): Promise<number[]> {
    const m = this.ctx?.markets[sym];
    const r = m && ((await getJson(`${this.cfg.indexerUrl}/historicalFunding/${m.ticker}?limit=24`)) as { historicalFunding: { rate: string }[] } | null);
    return r ? r.historicalFunding.map((f) => Number(f.rate)) : [];
  }

  private onOpen(): void {
    // Every book is stale until this socket restates it: since its last frame on the old socket. A market already
    // stale keeps its earlier time; one that never had a book is stale from its subscription.
    for (const sym of this.subscribed.keys()) {
      if (!this.staleSince.has(sym)) this.staleSince.set(sym, this.live.has(sym) ? this.lastFrameAt : Date.now());
      this.live.delete(sym);
    }
    this.subscribed.clear();
    // Batched: the indexer folds a market's updates into one message every few hundred ms (BTC: 81 messages in 20 s
    // instead of ~3,600), and the order inside a batch is kept. Oracle, funding and open interest of every market come
    // on the one markets channel; books and tapes only for the markets kept live.
    this.link?.send({ type: 'subscribe', channel: 'v4_block_height' });
    this.link?.send({ type: 'subscribe', channel: 'v4_markets', batched: true });
    const now = Date.now();
    for (const m of Object.values(this.ctx!.markets)) {
      if (m && (CORE.has(m.sym) || (this.watched.get(m.sym) ?? 0) > now)) this.subscribe(m);
    }
    this.check();
  }

  /** Asks for a market's book and tape on the current socket, unless it has them. False when nothing was sent. */
  private subscribe(m: DydxMarket): boolean {
    if (this.subscribed.has(m.sym) || !this.link?.send({ type: 'subscribe', channel: 'v4_orderbook', id: m.ticker, batched: true })) return false;
    this.link.send({ type: 'subscribe', channel: 'v4_trades', id: m.ticker, batched: true });
    const now = Date.now();
    this.subscribed.set(m.sym, now);
    if (!this.staleSince.has(m.sym)) this.staleSince.set(m.sym, now);
    return true;
  }

  /** A book asked for and not restated within RESUBSCRIBE_MS: its subscription failed or never answered, so start over. */
  private check(): void {
    clearTimeout(this.resubscribe);
    let first = Infinity;
    for (const [sym, at] of this.subscribed) if (!this.live.has(sym)) first = Math.min(first, at);
    if (first === Infinity) return;
    const due = first + RESUBSCRIBE_MS - Date.now();
    if (due <= 0) return void this.link?.bounce();
    this.resubscribe = setTimeout(() => this.check(), due);
  }

  /** Watched markets nobody asked for in WATCH_TTL_MS lose their book and tape; oracle and funding stay. */
  private sweep(): void {
    const now = Date.now();
    for (const [sym, until] of this.watched) if (until <= now) this.unwatch(sym);
    this.sweeper = this.watched.size ? setTimeout(() => this.sweep(), Math.min(...this.watched.values()) - now) : undefined;
  }

  private unwatch(sym: MarketSym): void {
    this.watched.delete(sym);
    const m = this.ctx?.markets[sym];
    if (m && this.subscribed.delete(sym)) {
      this.link?.send({ type: 'unsubscribe', channel: 'v4_orderbook', id: m.ticker });
      this.link?.send({ type: 'unsubscribe', channel: 'v4_trades', id: m.ticker });
    }
    this.books.delete(sym);
    this.live.delete(sym);
    this.staleSince.delete(sym);
  }

  private onFrame(m: any): void {
    this.lastFrameAt = Date.now();
    if (m.type === 'error') return void console.warn(`[dydx] indexer: ${String(m.message ?? '').slice(0, 200)}`);
    if (m.type === 'unsubscribed') return;
    const contents: any[] = m.type === 'channel_batch_data' ? m.contents ?? [] : [m.contents ?? {}];
    switch (m.channel) {
      case 'v4_block_height':
        if (m.type === 'channel_data') this.link?.ok();
        break;
      case 'v4_markets':
        if (m.type === 'subscribed') this.onMarkets(m.contents?.markets);
        else for (const c of contents) {
          this.onMarkets(c.trading);
          for (const [ticker, p] of Object.entries<any>(c.oraclePrices ?? {})) {
            const sym = this.ctx!.byTicker.get(ticker)?.sym;
            if (sym && Number(p.oraclePrice) > 0) this.oracle.set(sym, Number(p.oraclePrice));
          }
        }
        break;
      case 'v4_orderbook': {
        const sym = this.ctx!.byTicker.get(m.id)?.sym;
        if (!sym || !this.subscribed.has(sym)) break; // an unwatched market's last frames, sent before its unsubscribe landed
        // Its number is what says which level is older (uncross). Without one the book cannot be trusted: start it over.
        if (!Number.isInteger(m.message_id)) return void this.link?.bounce();
        if (m.type === 'subscribed') {
          const book: Book = { bid: new Map(), ask: new Map() };
          applyLevels(book.bid, m.contents?.bids, m.message_id * BATCH);
          applyLevels(book.ask, m.contents?.asks, m.message_id * BATCH);
          this.books.set(sym, book);
          this.live.add(sym);
          this.staleSince.delete(sym);
        } else {
          const book = this.books.get(sym);
          if (!book) break;
          contents.forEach((c, i) => {
            applyLevels(book.bid, c.bids, m.message_id * BATCH + i);
            applyLevels(book.ask, c.asks, m.message_id * BATCH + i);
          });
          uncross(book);
        }
        break;
      }
      case 'v4_trades': {
        const sym = this.ctx!.byTicker.get(m.id)?.sym;
        if (!sym || m.type === 'subscribed' || !this.subscribed.has(sym)) break; // the snapshot is history, not prints
        for (const c of contents) {
          for (const t of c.trades ?? []) {
            if (OFF_BOOK_TRADES.has(t.type)) continue;
            const trade: TapeTrade = { sym, price: Number(t.price), size: Number(t.size), side: t.side === 'BUY' ? 'buy' : 'sell', ts: Date.parse(t.createdAt) || this.lastFrameAt };
            for (const cb of this.tradeCbs) cb(trade);
          }
        }
        break;
      }
    }
    if (this.onReady && CORE_MARKETS.every((s) => !this.ctx!.markets[s] || (this.books.has(s) && this.oracle.has(s)))) {
      this.onReady();
      this.onReady = null;
    }
  }

  /** The subscription's full markets, or a `trading` update with only what changed. */
  private onMarkets(markets: Record<string, any> | undefined): void {
    for (const [ticker, mk] of Object.entries(markets ?? {})) {
      const sym = this.ctx!.byTicker.get(ticker)?.sym;
      if (!sym) continue;
      if (mk.oraclePrice != null && Number(mk.oraclePrice) > 0) this.oracle.set(sym, Number(mk.oraclePrice));
      if (mk.nextFundingRate != null) this.funding.set(sym, Number(mk.nextFundingRate));
      if (mk.openInterest != null) this.oi.set(sym, Number(mk.openInterest));
    }
  }
}

/** Snapshot levels are objects, updates are [price, size] pairs; size 0 removes the level. */
function applyLevels(side: Levels, levels: WireLevel[] | undefined, seq: number): void {
  for (const l of levels ?? []) {
    const [p, s] = Array.isArray(l) ? l : [l.price, l.size];
    const price = Number(p), size = Number(s);
    if (size > 0) side.set(price, { size, seq });
    else side.delete(price);
  }
}

/**
 * The indexer's book can cross for a moment: a maker that was just taken stays on its level until the block with the
 * fill is processed, while the taker's remainder already rests across it. The level updated longer ago is the one the
 * match consumed, so it goes (both, when one message set them or nobody can tell: every pass must remove one).
 */
export function uncross(book: Book): void {
  for (;;) {
    let bid: [number, number] | null = null, ask: [number, number] | null = null; // [price, seq]
    for (const [p, l] of book.bid) if (!bid || p > bid[0]) bid = [p, l.seq];
    for (const [p, l] of book.ask) if (!ask || p < ask[0]) ask = [p, l.seq];
    if (!bid || !ask || bid[0] < ask[0]) return;
    const bidOlder = bid[1] <= ask[1], askOlder = ask[1] <= bid[1];
    if (bidOlder || !askOlder) book.bid.delete(bid[0]);
    if (askOlder || !bidOlder) book.ask.delete(ask[0]);
  }
}
