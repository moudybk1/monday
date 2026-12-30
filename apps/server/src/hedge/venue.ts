// A Delta Neutral pair's hedge leg on any venue: the user's account there, traded through that account's own runner and
// session. One session per account, so a venue's nonces (Hyperliquid, Lighter) are never shared between two connections,
// and the account's runner is told which orders are the pair's, so their fills never count as its market maker's.

import { NEUTRAL_RULES, hourlyOf, roomOnBook, type MarketSym } from '@monday/core';
import type { Runner } from '../runner';
import type { MarketFeed, Venue, VenueFill } from '../venue/types';
import type { HedgeBand, HedgeFill, HedgeMarketNow, HedgeOrder, HedgePosition, HedgeVenue } from './types';

/** How long an IOC hedge order may take to show its fills before it counts as done with what arrived. */
const FILL_WAIT_MS = 5_000;
/** After the order is done, a fill message may still be on its way. */
const FILL_GRACE_MS = 600;

/** What the hedge needs of the account's runner (runner.ts): its venue, market data and trading session. */
export type HedgeRunner = Pick<Runner, 'venueId' | 'feed' | 'tradingSession' | 'sessionNow' | 'sessionUp' | 'foreign' | 'freeUsd'> & Partial<Pick<Runner, 'makerMarkets' | 'plans'>>;

const decimalsOf = (step: number) => Math.max(0, Math.ceil(-Math.log10(step) - 1e-9));

/** A day's average moves by a 24th an hour at most: read this often, and sooner after a read that failed. */
const DAY_EVERY_MS = 15 * 60_000;
const DAY_RETRY_MS = 60_000;
interface FundingDay { hourly: number | null; next: number; read: Promise<void> }
const fundingDays = new WeakMap<MarketFeed, Map<MarketSym, FundingDay>>();

/**
 * A market's average funding over the last 24 hours, per hour, shared by every account on the feed. Asking starts a read
 * when one is due (`read` is that read) unless `ask` is false; `hourly` is what is known now: null before the first answer
 * and after a failed one.
 */
export function fundingDay(feed: MarketFeed, sym: MarketSym, ask = true): FundingDay {
  let all = fundingDays.get(feed);
  if (!all) fundingDays.set(feed, (all = new Map()));
  let d = all.get(sym);
  if (!d) all.set(sym, (d = { hourly: null, next: 0, read: Promise.resolve() }));
  if (ask && Date.now() >= d.next) {
    const day = d;
    day.next = Date.now() + DAY_EVERY_MS;
    day.read = feed.fundingDay(sym).then((rates) => rates.reduce((a, r) => a + r, 0) / rates.length, () => NaN).then((avg) => {
      day.hourly = Number.isFinite(avg) ? avg : null;
      if (day.hourly == null) day.next = Date.now() + DAY_RETRY_MS;
    });
  }
  return d;
}

/**
 * A venue's market as Delta Neutral reads it, from its feed, for either leg: null when older than `maxAgeMs`. `askDay` false
 * takes the 24-hour average only if it is known already (a list of every market must not ask for each).
 */
export function hedgeMarketOf(feed: MarketFeed, sym: MarketSym, maxAgeMs = 120_000, askDay = true): HedgeMarketNow | null {
  const snap = feed.snapshot(sym, Infinity);
  const spec = feed.specs()[sym];
  if (!snap || !spec || !(snap.mark > 0) || Date.now() - snap.updatedAt > maxAgeMs) return null;
  // A market nobody watches has no book here (MarketFeed.watch): what it holds is not known, not nothing.
  const room = (levels: typeof snap.bids) => !snap.bids.length && !snap.asks.length ? null : roomOnBook(levels, snap.mid ?? snap.mark, NEUTRAL_RULES.hedgeSlipBps);
  return {
    sym, szDecimals: decimalsOf(spec.sizeStep), sizeStep: spec.sizeStep, maxLeverage: spec.maxLeverage, takerFeeBps: spec.takerFeeBps,
    fundingHourly: hourlyOf(snap.fundingRate, spec.fundingIntervalSec ?? 3600), fundingDayHourly: fundingDay(feed, sym, askDay).hourly,
    mark: snap.mark, mid: snap.mid, at: snap.updatedAt, minNotionalUsd: spec.minNotionalUsd, roomUsd: { buy: room(snap.asks), sell: room(snap.bids) },
  };
}

export class VenueHedge implements HedgeVenue {
  readonly venue;
  readonly paper: boolean;
  private bands = new Map<MarketSym, { band: HedgeBand; keys: string[] }>();
  private collectors = new Set<(f: VenueFill) => void>();
  private listening = new WeakSet<Venue>();
  private unsure = 0;

  constructor(private r: HedgeRunner, paper: boolean, private graceMs = FILL_GRACE_MS) {
    this.venue = r.venueId;
    this.paper = paper;
  }

  async connect(): Promise<void> {
    this.listen(await this.r.tradingSession());
  }

  connected(): boolean {
    return this.r.sessionUp();
  }

  synced(): boolean {
    return this.unsure === 0;
  }

  equityUsd(): number {
    const v = this.r.sessionNow();
    if (!v) return 0;
    let upnl = 0;
    for (const sym of Object.keys(this.r.feed.specs())) {
      const p = v.position(sym);
      const mark = p.size ? this.r.feed.snapshot(sym)?.mark : undefined;
      if (p.size && mark) upnl += p.size * (mark - p.entryPrice);
    }
    return v.account().balanceUsd + upnl;
  }

  freeUsd(): number {
    return this.r.freeUsd();
  }

  busy(sym: MarketSym): string | null {
    if (this.r.makerMarkets?.().includes(sym)) return 'The market maker';
    if (this.r.plans?.markets().includes(sym)) return 'A running plan';
    return null;
  }

  position(sym: MarketSym): HedgePosition {
    const p = this.r.sessionNow()?.position(sym);
    return p ? { size: p.size, entryPrice: p.entryPrice } : { size: 0, entryPrice: 0 };
  }

  market(sym: MarketSym, maxAgeMs?: number): HedgeMarketNow | null {
    return hedgeMarketOf(this.r.feed, sym, maxAgeMs);
  }

  /**
   * An IOC order through the account's session. What filled is read from the session's fills of that order (or, while
   * its key is not known yet, of that market); failing those, from how the position moved.
   */
  async order(o: HedgeOrder): Promise<HedgeFill> {
    const v = await this.r.tradingSession();
    this.listen(v);
    const before = v.position(o.sym).size;
    const fills: VenueFill[] = [];
    let key: string | null = null;
    const take = (f: VenueFill) => {
      if (f.sym === o.sym && (key == null || f.orderKey == null || f.orderKey === key)) fills.push(f);
    };
    this.collectors.add(take);
    this.r.foreign(o.sym);
    this.unsure++;
    try {
      key = (await v.placeOrder({ sym: o.sym, side: o.buy ? 'bid' : 'ask', size: o.size, leverage: o.leverage, slippageBps: o.slippageBps, close: o.reduceOnly || undefined })) || null;
      if (key) this.r.foreign(o.sym, key);
      const until = Date.now() + FILL_WAIT_MS;
      while (key && v.working(key) && Date.now() < until) await new Promise((res) => setTimeout(res, 100));
      if (this.graceMs) await new Promise((res) => setTimeout(res, this.graceMs));
      const size = fills.reduce((a, f) => a + f.size, 0);
      if (size > 0) {
        const price = fills.reduce((a, f) => a + f.price * f.size, 0) / size;
        return { size, price, feeUsd: fills.reduce((a, f) => a + f.feeUsd, 0) };
      }
      // No fill message (some venues report fills only by polling): the position says what happened.
      const moved = Math.abs(v.position(o.sym).size - before);
      return { size: moved, price: moved ? this.r.feed.snapshot(o.sym)?.mark ?? 0 : 0, feeUsd: 0 };
    } finally {
      this.collectors.delete(take);
      this.unsure--;
    }
  }

  /** Reduce-only stop-market orders above and below, for the position's whole size, resting on the venue. */
  async setBand(sym: MarketSym, band: HedgeBand | null): Promise<void> {
    const v = await this.r.tradingSession();
    const old = this.bands.get(sym);
    if (old && band && old.band.up === band.up && old.band.down === band.down && old.band.size === band.size && old.keys.every((k) => v.working(k))) return;
    if (old) {
      this.bands.delete(sym);
      await Promise.allSettled(old.keys.filter((k) => v.working(k)).map((k) => v.cancelOrder(k)));
    }
    if (!band || !(band.size > 0)) return;
    const pos = v.position(sym).size;
    if (!pos) return;
    const side = pos > 0 ? 'ask' : 'bid';
    const keys: string[] = [];
    for (const [price, when] of [[band.up, 'gte'], [band.down, 'lte']] as const) {
      this.r.foreign(sym);
      const k = await v.placeOrder({ sym, side, size: band.size, leverage: 1, close: true, slippageBps: 300, trigger: { price, when } });
      if (k) {
        this.r.foreign(sym, k);
        keys.push(k);
      }
    }
    this.bands.set(sym, { band, keys });
  }

  bandResting(sym: MarketSym, size: number): boolean {
    const b = this.bands.get(sym);
    const v = this.r.sessionNow();
    return Boolean(b && v && Math.abs(b.band.size - size) < 1e-9 && b.keys.length === 2 && b.keys.every((k) => v.working(k)));
  }

  /** The session streams the account; nothing to read again on demand. */
  async refresh(): Promise<void> {}

  close(): void {
    this.collectors.clear();
  }

  private listen(v: Venue) {
    if (this.listening.has(v)) return;
    this.listening.add(v);
    v.on('fill', (f) => {
      for (const c of this.collectors) c(f);
    });
  }
}
