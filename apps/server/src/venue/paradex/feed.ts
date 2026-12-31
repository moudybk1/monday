// Public market data on one WebSocket. The core markets and any market watched lately: the API order book (15 levels,
// restated whole every 100 ms when it changes), the trade tape and the market summary (mark, oracle, funding, open
// interest; about once a second on its own channel). Every other perpetual: its summary only, from one subscription
// scoped to them all. So 76 listings (mainnet, 2026-12-18) cost 34 subscriptions plus three per watched market. What
// the socket does not carry is polled over REST. Candles are REST.

import { CORE_MARKETS, type BookLevel, type MarketSym } from '@monday/core';
import { WATCH_TTL_MS, type Candle, type MarketFeed, type MarketSnapshot, type TapeTrade } from '../types';
import { call, type ParadexConfig, type ParadexContext, type ParadexMarket } from './rest';
import { openLink, type ChannelMessage, type Link } from './socket';

const DEPTH = 15;
const START_TIMEOUT_MS = 8_000;
// A market with a book is heard from (its own summary channel) about once a second, so one quiet this long while its
// socket lives has lost its stream: the socket's own liveness no longer vouches for it, and its book is polled over REST.
const MARKET_SILENCE_MS = 15_000;
const POLL_MS = 3_000;
// The scoped channel sends a quiet market's summary only every 15 to 30 s (mainnet, 2026-12-18: median gap 8 to 14 s;
// testnet 5 s), so one market's silence there says nothing: the summaries are polled when every summary has gone quiet,
// and once a minute anyway, which also covers a market the channel never mentions.
const SUMMARY_SWEEP_MS = 60_000;
// GET /markets/klines refuses a range of more than about a thousand bars ("time range exceeds maximum allowed bars").
const KLINE_MAX = 1000;
const RESOLUTIONS_MIN = [60, 30, 15, 5, 3, 1]; // the resolutions the klines endpoint serves, widest first
// Prints of the book: plain fills and fills against Retail Price Improvement orders. Liquidations, settlements and block
// trades are transfers off the book, which no resting order could have met.
const BOOK_TRADES = new Set(['FILL', 'RPI']);
const SUMMARY_ID = 1;
const CORE = new Set<string>(CORE_MARKETS);

interface MarketState {
  m: ParadexMarket;
  /** Its book is wanted until then (watch); Infinity for a core market, 0 for one never watched. */
  until: number;
  /** Its book, tape and own summary channel are subscribed on the current socket. */
  subscribed: boolean;
  bids: BookLevel[] | null; // best first; null while its book is not held
  asks: BookLevel[] | null;
  mark: number;
  oracle: number;
  funding: number;
  oi: number;
  summary: boolean;
  /** Its book arrived on the current socket. */
  live: boolean;
  /** Receive time of its last message on the current socket. */
  heardAt: number;
  /** When its data was last known good, from either source: what `updatedAt` falls back to. */
  dataAt: number;
}

export class ParadexFeed implements MarketFeed {
  private ctx: ParadexContext | null = null;
  private link: Link | null = null;
  private states = new Map<string, MarketState>(); // by Paradex symbol
  private tradeCbs: ((t: TapeTrade) => void)[] = [];
  private openedAt = 0;
  private summaryAt = 0; // receive time of the last summary of any market on the current socket
  private sweptAt = 0;
  private nextId = SUMMARY_ID;
  private monitor?: ReturnType<typeof setInterval>;
  private polling = false;
  private onReady: (() => void) | null = null;

  constructor(private cfg: ParadexConfig, private loadCtx: () => Promise<ParadexContext>) {}

  async start(): Promise<void> {
    if (this.link) return;
    const ctx = (this.ctx = await this.loadCtx()); // throws when Paradex is unreachable
    for (const m of ctx.bySymbol.values()) {
      this.states.set(m.symbol, {
        m, until: CORE.has(m.spec.sym) ? Infinity : 0, subscribed: false, bids: null, asks: null, mark: 0, oracle: 0, funding: 0, oi: 0,
        summary: false, live: false, heardAt: 0, dataAt: 0,
      });
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, START_TIMEOUT_MS);
      this.onReady = () => (clearTimeout(timer), resolve());
      // SBE is required for public channels; the schema the docs name (id 1, version 1).
      this.link = openLink(`${this.cfg.wsUrl}?sbeSchemaId=1&sbeSchemaVersion=1`, {
        open: () => this.onOpen(),
        message: (msg) => this.onMessage(msg),
        answer: (a) => a.error && console.warn(`[paradex feed] request ${a.id} refused: ${a.error.code} ${a.error.message}`),
        closed: () => {
          for (const st of this.states.values()) st.live = st.subscribed = false;
          return true; // always reconnect
        },
      }, 'feed');
    });
    this.onReady = null;
    // Whatever the socket has not brought yet comes over REST, so a slow socket never leaves a market without data.
    await this.poll();
    if (!this.link) throw new Error('Paradex feed stopped while starting');
    if (![...this.states.values()].some((st) => st.bids && st.summary)) {
      this.stop();
      throw new Error(`Paradex ${this.cfg.network} market data is unreachable`);
    }
    this.monitor = setInterval(() => this.upkeep(), POLL_MS);
  }

  stop(): void {
    clearInterval(this.monitor);
    this.link?.stop();
    this.link = null;
    this.onReady?.(); // a start() still waiting ends now
  }

  onTrade(cb: (t: TapeTrade) => void): void {
    this.tradeCbs.push(cb);
  }

  specs() {
    const out: ReturnType<MarketFeed['specs']> = {};
    for (const m of this.ctx?.bySymbol.values() ?? []) out[m.spec.sym] = m.spec;
    return out;
  }

  /**
   * Subscribes `sym`'s book, tape and summary if they are not already, for WATCH_TTL_MS from now; upkeep lets them go after.
   * The core markets are always subscribed. Its first book comes from the socket, or the next REST poll.
   */
  watch(sym: MarketSym): void {
    const m = this.ctx?.markets[sym];
    const st = m && this.states.get(m.symbol);
    if (!st || st.until === Infinity) return;
    st.until = Date.now() + WATCH_TTL_MS;
    if (!st.subscribed) this.subscribeBook(st);
  }

  /** A market whose book is not held (not watched, or not arrived yet) has its summary, an empty book and no touch. */
  snapshot(sym: MarketSym, depth = DEPTH): MarketSnapshot | null {
    const m = this.ctx?.markets[sym];
    const st = m && this.states.get(m.symbol);
    if (!st || !st.summary) return null;
    const bids = st.bids?.slice(0, depth) ?? [];
    const asks = st.asks?.slice(0, depth) ?? [];
    const bestBid = bids[0]?.price ?? null;
    const bestAsk = asks[0]?.price ?? null;
    return {
      sym,
      mark: st.mark,
      oracle: st.oracle,
      mid: bestBid !== null && bestAsk !== null ? (bestBid + bestAsk) / 2 : null,
      bestBid,
      bestAsk,
      bids,
      asks,
      fundingRate: st.funding,
      openInterest: st.oi,
      updatedAt: this.freshAt(st),
    };
  }

  /**
   * Paradex serves 1, 3, 5, 15, 30 and 60-minute candles of the last price; a wider `resSec` gets the widest of those
   * that divides it, for the caller to roll up. Its candles skip minutes without a trade and open at the previous close
   * (so a high can sit under the open): ranges are widened to include the open, and the skipped bars filled flat at the
   * last close with no volume, which is what happened in them. `v` is notional in USD.
   */
  async candles(sym: MarketSym, fromMs: number, toMs: number, resSec = 60): Promise<Candle[]> {
    const m = this.ctx?.markets[sym];
    if (!m) return [];
    const res = RESOLUTIONS_MIN.find((r) => resSec % (r * 60) === 0) ?? 1;
    const step = res * 60_000;
    const raw: Candle[] = [];
    for (let from = Math.floor(fromMs / step) * step; from < toMs; from += KLINE_MAX * step) {
      const to = Math.min(toMs, from + KLINE_MAX * step) - 1;
      const body = await call(`${this.cfg.apiUrl}/markets/klines?symbol=${m.symbol}&resolution=${res}&start_at=${from}&end_at=${to}`);
      for (const k of (body?.results ?? []) as number[][]) {
        const [t, o, h, l, c, v] = k.map(Number);
        if (t >= fromMs && t < toMs && (!raw.length || t > raw[raw.length - 1].t)) raw.push({ t, o, h: Math.max(h, o, c), l: Math.min(l, o, c), c, v });
      }
    }
    return fillGaps(raw, step, Math.min(toMs, Date.now()));
  }

  /**
   * Paradex accrues funding every 5 s into an index (USD per base unit), so the day's rate is what the index rose by, over
   * the mark and the hours between the two rows.
   */
  async fundingDay(sym: MarketSym): Promise<number[]> {
    const m = this.ctx?.markets[sym];
    const mark = m ? this.states.get(m.symbol)?.mark : undefined;
    if (!m || !mark) return [];
    const row = async (end = '') => (await call(`${this.cfg.apiUrl}/funding/data?market=${m.symbol}&page_size=1${end}`))?.results?.[0] as { funding_index: string; created_at: number } | undefined;
    const [now, then] = await Promise.all([row(), row(`&end_at=${Date.now() - 86_400_000}`)]);
    if (!now || !then) return [];
    return [(Number(now.funding_index) - Number(then.funding_index)) / mark / ((now.created_at - then.created_at) / 3_600_000)];
  }

  // ---- socket ----

  private onOpen(): void {
    this.openedAt = Date.now();
    this.summaryAt = 0;
    for (const st of this.states.values()) {
      st.live = st.subscribed = false;
      st.heardAt = 0;
    }
    // One summary subscription scoped to the markets that are not core (the unscoped firehose also carries every option),
    // plus three per book: 34 with the core markets, inside the 200 a connection may hold (a refused one leaves its market
    // to the REST poll). A watched market has its summary on both, which is harmless. Requests past 10 a second are delayed
    // by the server, not refused, so they all go at once.
    const others = [...this.states.values()].filter((st) => st.until !== Infinity).map((st) => st.m.symbol);
    if (others.length) this.link?.send('subscribe', { channel: 'markets_summary', markets: others }, SUMMARY_ID);
    const now = Date.now();
    for (const st of this.states.values()) if (st.until > now) this.subscribeBook(st);
  }

  private subscribeBook(st: MarketState): void {
    st.subscribed = true; // when the socket is down, its next open subscribes what is wanted then
    for (const channel of bookChannels(st.m.symbol)) this.link?.send('subscribe', { channel }, ++this.nextId);
  }

  /** A watch ran out: its book, tape and own summary channel go; the scoped channel keeps its summary coming. */
  private release(st: MarketState): void {
    if (st.subscribed) for (const channel of bookChannels(st.m.symbol)) this.link?.send('unsubscribe', { channel }, ++this.nextId);
    st.subscribed = st.live = false;
    st.bids = st.asks = null;
  }

  private onMessage(msg: ChannelMessage): void {
    const st = msg.market ? this.states.get(msg.market) : undefined;
    if (!st) return;
    const now = Date.now();
    st.heardAt = now;
    const d = msg.data;
    switch (msg.channel) {
      case 'order_book':
        // The snapshot feed restates the whole top 15 every time; `d` (deltas) only comes on the deltas feed. One still in
        // flight when its watch ran out is dropped, so a book that is no longer kept never looks current.
        if (d.update_type !== 's' || !st.subscribed) return;
        st.bids = levels(d.inserts, 'BUY', -1);
        st.asks = levels(d.inserts, 'SELL', 1);
        st.live = true;
        st.dataAt = now;
        this.link?.ok();
        break;
      case 'markets_summary':
        this.applySummary(st, d);
        this.summaryAt = now;
        // A market without a book is all summary; one with a book is as fresh as its book.
        if (st.live || !st.subscribed) st.dataAt = now;
        break;
      case 'trades': {
        if (!BOOK_TRADES.has(d.trade_type) || !st.subscribed) return;
        const t: TapeTrade = { sym: st.m.spec.sym, price: Number(d.price), size: Number(d.size), side: d.side === 'BUY' ? 'buy' : 'sell', ts: d.created_at ?? now };
        for (const cb of this.tradeCbs) cb(t);
        break;
      }
    }
    if (this.onReady && [...this.states.values()].every((s) => !s.subscribed || (s.bids && s.summary))) this.onReady();
  }

  private applySummary(st: MarketState, d: any): void {
    st.mark = Number(d.mark_price) || st.mark;
    st.oracle = Number(d.underlying_price) || st.oracle;
    // The raw rate over the market's own funding period (8 h here), not normalised: exactly what `fundingRate` means.
    if (d.funding_rate !== undefined && d.funding_rate !== '') st.funding = Number(d.funding_rate);
    if (d.open_interest !== undefined && d.open_interest !== '') st.oi = Number(d.open_interest);
    st.summary = st.mark > 0;
  }

  /**
   * A market the socket carries is as fresh as the socket: the book is restated only when it changes, and the socket's
   * pings prove nothing was missed. Otherwise it is as old as its last good data.
   */
  private freshAt(st: MarketState): number {
    const sock = this.link?.lastFrameAt() ?? 0;
    return st.live && sock && Date.now() - st.heardAt < MARKET_SILENCE_MS ? Math.max(sock, st.dataAt) : st.dataAt;
  }

  // ---- upkeep and the REST fallback ----

  private upkeep(): void {
    const now = Date.now();
    for (const st of this.states.values()) if (st.until <= now && (st.subscribed || st.bids)) this.release(st);
    // A core market that flowed on this socket and has gone quiet lost its stream: reopen the socket, which subscribes
    // again, at most once per silence window. One that never answered (a refused subscription) is left to the REST poll,
    // so a market Paradex has paused cannot keep bouncing the others. So is a watched market, whichever way it went
    // quiet: one market looked at for a while never resets every book.
    if (this.link?.lastFrameAt() && now - this.openedAt > MARKET_SILENCE_MS && [...this.states.values()].some((st) => st.until === Infinity && st.subscribed && st.heardAt && now - st.heardAt > MARKET_SILENCE_MS)) {
      this.openedAt = now;
      this.link.bounce();
    }
    void this.poll();
  }

  /**
   * Over REST, whatever the socket does not carry right now: the book of each market whose book is wanted, and every
   * perpetual's summary in one request (see SUMMARY_SWEEP_MS). Failures wait for the next round.
   */
  private async poll(): Promise<void> {
    if (this.polling) return;
    this.polling = true;
    try {
      const now = Date.now();
      const all = [...this.states.values()];
      const books = all.filter((st) => st.until > now && !(st.live && now - st.heardAt < MARKET_SILENCE_MS));
      const summaries = now - this.summaryAt >= MARKET_SILENCE_MS || now - this.sweptAt >= SUMMARY_SWEEP_MS;
      await Promise.allSettled([
        ...books.map(async (st) => {
          const book = await call(`${this.cfg.apiUrl}/orderbook/${encodeURIComponent(st.m.symbol)}?depth=${DEPTH}`);
          if (st.until <= Date.now()) return; // its watch ran out meanwhile
          st.bids = restLevels(book?.bids, -1);
          st.asks = restLevels(book?.asks, 1);
          st.dataAt = Date.now();
        }),
        summaries && this.pollSummaries(),
      ]);
    } finally {
      this.polling = false;
    }
  }

  private async pollSummaries(): Promise<void> {
    // Filtered to perpetuals: an unfiltered ALL is mostly options and draws on a per-client budget.
    const body = await call(`${this.cfg.apiUrl}/markets/summary?market=ALL&asset_kind=PERP`);
    const now = (this.sweptAt = Date.now());
    for (const s of body?.results ?? []) {
      const st = this.states.get(s?.symbol);
      if (!st) continue;
      this.applySummary(st, s);
      if (!(st.until > now)) st.dataAt = now; // one with a book is as fresh as its book
    }
  }
}

const bookChannels = (symbol: string) => [`order_book.${symbol}.snapshot@15@100ms`, `trades.${symbol}`, `markets_summary.${symbol}`];

/** One side of an SBE book snapshot, best first, empty levels dropped. */
function levels(inserts: { side: string; price: string; size: string }[] | undefined, side: 'BUY' | 'SELL', dir: 1 | -1): BookLevel[] {
  return (inserts ?? [])
    .filter((l) => l.side === side)
    .map((l) => ({ price: Number(l.price), size: Number(l.size) }))
    .filter((l) => l.size > 0)
    .sort((a, b) => dir * (a.price - b.price));
}

function restLevels(rows: [string, string][] | undefined, dir: 1 | -1): BookLevel[] {
  return (rows ?? []).map(([p, s]) => ({ price: Number(p), size: Number(s) })).filter((l) => l.size > 0).sort((a, b) => dir * (a.price - b.price));
}

/** Bars with no trade filled flat at the previous close, from the first bar through the one holding `untilMs`. */
export function fillGaps(cs: Candle[], step: number, untilMs: number): Candle[] {
  const out: Candle[] = [];
  for (const c of cs) {
    const prev = out[out.length - 1];
    for (let t = prev ? prev.t + step : c.t; t < c.t; t += step) out.push({ t, o: prev.c, h: prev.c, l: prev.c, c: prev.c, v: 0 });
    out.push(c);
  }
  const last = out[out.length - 1];
  if (last) for (let t = last.t + step; t < untilMs; t += step) out.push({ t, o: last.c, h: last.c, l: last.c, c: last.c, v: 0 });
  return out;
}
