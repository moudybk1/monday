// GMX public market data. GMX has no order book: positions open and close at the oracle price plus a price impact that
// grows with size, executed by keepers. What this feed reports:
//   mark / oracle   the index token's oracle mid, (min + max) / 2: the price triggers fire on
//   bids / asks     GMX's simulated price-impact curve (the `book:` stream): what a market order of each size would get.
//                   No one rests there. Streamed for the core markets and the watched ones (watch()) only; dropped
//                   when older than BOOK_FRESH_MS (and on testnet, which has no stream), leaving the oracle min/max as
//                   the best bid/ask: the price a small sell/buy executes at, so every market can be traded unwatched
//   fundingRate     the hourly net cost of holding a long, borrowing plus funding, positive when longs pay
// Live data comes from the Arbitrum WebSocket (prices for every market, impact curve and trades for the live ones); REST
// tickers, every market's in one call, fill in funding and open interest, and stand in for the socket whenever it is down.

import { CORE_MARKETS, type BookLevel, type MarketSpec, type MarketSym } from '@monday/core';
import WebSocket from 'ws';
import { WATCH_TTL_MS, type Candle, type MarketFeed, type MarketSnapshot, type TapeTrade } from '../types';
import type { GmxConfig } from './index';
import { fromE30, tokens, type GmxContext, type RawTicker } from './rest';
import type { IHttp } from './sdk';

const DEPTH = 15;
const BOOK_FRESH_MS = 10_000;
const WS_LIVE_MS = 5_000; // the prices stream sends every 250 ms to a few seconds; this long without a frame is a dead socket
const POLL_DOWN_MS = 2_000; // REST tickers while the socket is down (and always on testnet): keeps the snapshot fresh
const POLL_UP_MS = 15_000; // with the socket up, only funding and open interest come from REST
// Frames carry when the data was produced (whole seconds). Data this much older than its send time is a stuck oracle,
// and must not vouch for freshness however fast the frames arrive.
const ORIGIN_LAG_MS = 60_000;
const SILENCE_MS = 20_000;
const MAX_BACKOFF_MS = 30_000;
const MAX_CANDLES = 10_000; // /prices/ohlcv's per-call limit, newest first
const TIMEFRAMES: Record<number, string> = { 60: '1m', 300: '5m', 900: '15m', 3600: '1h', 14400: '4h', 86400: '1d' };
// The stream takes 64 channels a connection: 'prices', then two (book, trades) for each live market, the core ones first,
// then the most recently watched.
const MAX_LIVE = Math.floor((64 - 1) / 2);
// watch() calls in a burst go out as one subscribe: the stream allows 20 messages at once, then 2 a second.
const SUBS_DELAY_MS = 1_000;

export interface Stream {
  send(frame: unknown): boolean;
  stop(): void;
}

export interface StreamHandlers {
  open(): void;
  frame(msg: any): void;
  closed(): void;
}

/**
 * One reconnecting socket to the GMX stream: backoff capped at 30 s, an immediate reconnect on 1012 (the server ends
 * every connection after 12 to 18 minutes), and a silence watchdog. No Origin header is sent (the server refuses
 * unknown origins with 403), and permessage-deflate is offered (the prices channel is about 9x smaller compressed).
 */
export function openStream(url: string, h: StreamHandlers): Stream {
  let ws: WebSocket | undefined;
  let attempt = 0;
  let lastAt = 0;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const connect = () => {
    const sock = (ws = new WebSocket(url, { perMessageDeflate: true }));
    lastAt = Date.now();
    sock.on('open', () => h.open());
    sock.on('message', (raw) => {
      lastAt = Date.now();
      attempt = 0;
      try {
        h.frame(JSON.parse(raw.toString()));
      } catch (e) {
        console.error('[gmx] stream frame handler failed:', e instanceof Error ? e.message : e);
      }
    });
    sock.on('error', () => {}); // 'close' follows and carries the outcome
    sock.on('close', (code) => {
      if (stopped) return;
      ws = undefined;
      h.closed();
      retry = setTimeout(connect, code === 1012 ? 0 : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt++));
    });
  };
  const watchdog = setInterval(() => {
    if (ws && Date.now() - lastAt > SILENCE_MS) ws.terminate();
  }, 5_000);
  watchdog.unref();
  connect();
  return {
    send(frame) {
      if (ws?.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(frame));
      return true;
    },
    stop() {
      stopped = true;
      clearInterval(watchdog);
      clearTimeout(retry);
      ws?.terminate();
      ws = undefined;
    },
  };
}

const levels = (raw: unknown): BookLevel[] =>
  (Array.isArray(raw) ? raw : []).map(([p, s]: [string, string]) => ({ price: Number(p), size: Number(s) })).filter((l) => l.price > 0 && l.size > 0);

export class GmxFeed implements MarketFeed {
  private ctx: GmxContext | null = null;
  private prices = new Map<string, { min: number; max: number }>(); // index token (lower-cased) -> USD per whole token
  private indexTokens = new Set<string>();
  private pricesAt = 0;
  private books = new Map<MarketSym, { bids: BookLevel[]; asks: BookLevel[]; at: number }>();
  private rates = new Map<MarketSym, { fundingRate: number; openInterest: number }>();
  private streamAt = 0;
  private stream: Stream | null = null;
  private timer?: ReturnType<typeof setTimeout>;
  private tradeCbs: ((t: TapeTrade) => void)[] = [];
  private seenTrades = new Map<MarketSym, Set<string>>();
  private failures = 0;
  private watched = new Map<MarketSym, number>(); // -> until (ms epoch)
  private live = new Set<MarketSym>(); // markets whose book and trades channels the stream carries
  private subsTimer?: ReturnType<typeof setTimeout>;

  constructor(
    private cfg: Pick<GmxConfig, 'wsUrl'>,
    private http: IHttp,
    private loadCtx: () => Promise<GmxContext>,
    private connect: (url: string, h: StreamHandlers) => Stream = openStream,
  ) {}

  async start(): Promise<void> {
    if (this.ctx) return;
    const ctx = await this.loadCtx();
    this.indexTokens = new Set(Object.values(ctx.markets).map((m) => m!.index.address.toLowerCase()));
    await this.pollTickers(ctx); // first data: throws (and start fails) if GMX is unreachable
    this.ctx = ctx;
    if (this.cfg.wsUrl) {
      this.stream = this.connect(this.cfg.wsUrl, {
        // Everything in one message, on every (re)connect.
        open: () => {
          this.live = new Set(this.wanted());
          this.stream?.send({ op: 'subscribe', channels: ['prices', ...this.channels(this.live)] });
        },
        frame: (m) => this.onFrame(m),
        closed: () => {
          this.live.clear();
          this.streamAt = 0; // REST takes over at once, prices included
          this.schedule(0);
        },
      });
    }
    this.schedule();
  }

  stop(): void {
    clearTimeout(this.timer);
    clearTimeout(this.subsTimer);
    this.timer = this.subsTimer = undefined;
    this.stream?.stop();
    this.stream = null;
    this.live.clear();
    this.ctx = null;
  }

  /**
   * Stream `sym`'s impact curve and trades until WATCH_TTL_MS after the last call; the core markets always are. Prices,
   * funding and open interest come for every market regardless. No stream (testnet): nothing to do.
   */
  watch(sym: MarketSym): void {
    this.watched.set(sym, Date.now() + WATCH_TTL_MS);
    if (!this.stream || this.live.has(sym) || !this.ctx?.markets[sym] || this.subsTimer) return;
    this.subsTimer = setTimeout(() => {
      this.subsTimer = undefined;
      this.resubscribe();
    }, SUBS_DELAY_MS);
    this.subsTimer.unref();
  }

  onTrade(cb: (t: TapeTrade) => void): void {
    this.tradeCbs.push(cb);
  }

  specs(): Partial<Record<MarketSym, MarketSpec>> {
    const out: Partial<Record<MarketSym, MarketSpec>> = {};
    for (const m of Object.values(this.ctx?.markets ?? {})) out[m!.sym] = m!.spec;
    return out;
  }

  snapshot(sym: MarketSym, depth = DEPTH): MarketSnapshot | null {
    const m = this.ctx?.markets[sym];
    const p = m && this.prices.get(m.index.address.toLowerCase());
    if (!m || !p) return null;
    const book = this.books.get(sym);
    const fresh = book && Date.now() - book.at < BOOK_FRESH_MS ? book : null;
    const bids = fresh?.bids.slice(0, depth) ?? [];
    const asks = fresh?.asks.slice(0, depth) ?? [];
    const bestBid = bids[0]?.price ?? p.min;
    const bestAsk = asks[0]?.price ?? p.max;
    const r = this.rates.get(sym);
    return {
      sym,
      mark: (p.min + p.max) / 2,
      oracle: (p.min + p.max) / 2,
      mid: (bestBid + bestAsk) / 2,
      bestBid,
      bestAsk,
      bids,
      asks,
      fundingRate: r?.fundingRate ?? 0,
      openInterest: r?.openInterest ?? 0,
      updatedAt: Math.max(this.pricesAt, book?.at ?? 0),
    };
  }

  /** Oracle candles (no volume: GMX's volume candles only come hourly). 4h and wider widths GMX lacks come as minutes. */
  async candles(sym: MarketSym, fromMs: number, toMs: number, resSec = 60): Promise<Candle[]> {
    if (!this.ctx?.markets[sym]) return [];
    const timeframe = TIMEFRAMES[resSec] ?? '1m';
    const step = (TIMEFRAMES[resSec] ? resSec : 60) * 1000;
    const from = Math.floor(fromMs / step) * step;
    // Newest first from `since` up to now, at most 10,000 bars: a window further back than that returns its newest part.
    const limit = Math.max(1, Math.min(MAX_CANDLES, Math.floor((Date.now() - from) / step) + 1));
    const rows = await this.http.fetchJson<{ timestamp: number; open: string; high: string; low: string; close: string }[]>('/v1/prices/ohlcv', {
      query: { symbol: sym, timeframe, since: from, limit },
    });
    return rows
      .filter((k) => k.timestamp >= from && k.timestamp < toMs)
      .map((k) => ({ t: k.timestamp, o: Number(k.open), h: Number(k.high), l: Number(k.low), c: Number(k.close) }))
      .sort((a, b) => a.t - b.t);
  }

  /** A snapshot an hour of the rates. `netRateLong` is per second here, where the tickers give it per hour; its negative is the long's cost. */
  async fundingDay(sym: MarketSym): Promise<number[]> {
    const m = this.ctx?.markets[sym];
    if (!m) return [];
    const [r] = await this.http.fetchJson<{ ratesSnapshots: { netRateLong: string }[] }[]>('/v1/rates', { query: { period: '1d', address: m.address } });
    return (r?.ratesSnapshots ?? []).map((s) => 0 - fromE30(s.netRateLong) * 3600);
  }

  private streamLive(): boolean {
    return this.stream !== null && Date.now() - this.streamAt < WS_LIVE_MS;
  }

  private schedule(ms?: number): void {
    if (!this.ctx) return; // stopped
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.poll(), ms ?? (this.streamLive() ? POLL_UP_MS : POLL_DOWN_MS));
    this.timer.unref();
  }

  private async poll(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx) return;
    this.resubscribe(); // lets go of markets whose watch ran out
    try {
      await this.pollTickers(ctx);
      this.failures = 0;
    } catch (e) {
      // Never fatal: the snapshot ages, and the runner pulls orders at 5 s and stops at 30 s of stale data.
      if (this.failures++ % 15 === 0) console.warn(`[gmx] tickers failed: ${e instanceof Error ? e.message : e}`);
    }
    if (this.ctx === ctx) this.schedule();
  }

  private async pollTickers(ctx: GmxContext): Promise<void> {
    const tickers = await this.http.fetchJson<RawTicker[]>('/v1/markets/tickers'); // every market's, one call
    // The socket's prices are newer than REST's (which is cached): REST prices count only while the socket is down.
    const prices = !this.streamLive();
    for (const t of tickers) {
      const m = ctx.byAddress.get(t.marketTokenAddress.toLowerCase());
      if (!m || ctx.markets[m.sym] !== m) continue; // another pool of the token: its rates are not the traded pool's
      if (prices) this.prices.set(m.index.address.toLowerCase(), { min: fromE30(t.minPrice), max: fromE30(t.maxPrice) });
      this.rates.set(m.sym, {
        // netRateLong is what a long earns per hour (funding received less borrowing), 30 decimals, so its negative is
        // the long's cost. A short's own cost (netRateShort, borrowing included) differs: one rate cannot carry both.
        fundingRate: 0 - fromE30(t.netRateLong),
        openInterest: tokens(BigInt(t.longInterestInTokens) + BigInt(t.shortInterestInTokens), m.index.decimals),
      });
    }
    if (prices) this.pricesAt = Date.now();
  }

  /** The markets the stream carries a curve and tape for: the core ones, then the watched, most recent first. */
  private wanted(): MarketSym[] {
    const now = Date.now();
    for (const [s, until] of this.watched) if (until <= now) this.watched.delete(s);
    const watched = [...this.watched].sort((a, b) => b[1] - a[1]).map(([s]) => s);
    return [...new Set([...CORE_MARKETS, ...watched])].filter((s) => this.ctx?.markets[s]).slice(0, MAX_LIVE);
  }

  private channels(syms: Iterable<MarketSym>): string[] {
    return [...syms].flatMap((s) => [`book:${this.ctx!.markets[s]!.address}`, `trades:${this.ctx!.markets[s]!.address}`]);
  }

  /** Brings the stream's market channels in line with wanted(): an unsubscribe first (the cap), then a subscribe. */
  private resubscribe(): void {
    if (!this.stream || !this.ctx) return;
    const want = new Set(this.wanted());
    const drop = [...this.live].filter((s) => !want.has(s));
    const add = [...want].filter((s) => !this.live.has(s));
    if (drop.length && this.stream.send({ op: 'unsubscribe', channels: this.channels(drop) })) {
      for (const s of drop) {
        this.live.delete(s);
        this.books.delete(s);
        this.seenTrades.delete(s);
      }
    }
    if (add.length && this.stream.send({ op: 'subscribe', channels: this.channels(add) })) for (const s of add) this.live.add(s);
  }

  private onFrame(f: any): void {
    const ctx = this.ctx;
    if (!ctx) return;
    if (f.op === 'error') return console.warn(`[gmx] stream: ${f.message} ${JSON.stringify(f.channels ?? [])}`);
    if (typeof f.ch !== 'string') return; // ack
    const now = Date.now();
    this.streamAt = now;
    if (f.ch === 'prices') {
      if (typeof f.serverTs === 'number' && typeof f.originTs === 'number' && f.serverTs - f.originTs > ORIGIN_LAG_MS) return;
      // Every frame restates every token (about 150), so it vouches for all of Flume's markets at once.
      for (const [address, p] of Object.entries<{ minPrice: string; maxPrice: string }>(f.data ?? {})) {
        const key = address.toLowerCase();
        if (this.indexTokens.has(key)) this.prices.set(key, { min: fromE30(p.minPrice), max: fromE30(p.maxPrice) });
      }
      this.pricesAt = now;
      return;
    }
    const [kind, address] = f.ch.split(':');
    const m = ctx.byAddress.get(String(address).toLowerCase());
    if (!m || ctx.markets[m.sym] !== m || !this.live.has(m.sym)) return; // e.g. a frame sent before its unsubscribe
    if (kind === 'book') {
      // Every frame replaces the whole curve, so a missed one (a gap in `seq`) costs nothing.
      this.books.set(m.sym, { bids: levels(f.data?.bids), asks: levels(f.data?.asks), at: now });
    } else if (kind === 'trades') {
      let seen = this.seenTrades.get(m.sym);
      if (!seen) this.seenTrades.set(m.sym, (seen = new Set()));
      for (const t of f.data?.trades ?? []) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        // A snapshot replays the last ten minutes on every (re)subscribe: history, never fresh prints.
        if (f.type !== 'update') continue;
        const trade: TapeTrade = { sym: m.sym, price: Number(t.price), size: Number(t.size), side: t.side === 'buy' ? 'buy' : 'sell', ts: t.ts ?? now };
        for (const cb of this.tradeCbs) cb(trade);
      }
      if (seen.size > 2_000) this.seenTrades.set(m.sym, new Set([...seen].slice(-500)));
    }
  }
}
