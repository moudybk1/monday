// A Delta Neutral pair's hedge leg on any venue: the user's account there, traded through that account's own runner and
// session. One session per account, so a venue's nonces (Hyperliquid, Lighter) are never shared between two connections,
// and the account's runner is told which orders are the pair's, so their fills never count as its market maker's.

import { NEUTRAL_RULES, VENUES, hourlyOf, roomOnBook, type MarketSym } from '@monday/core';
import type { Runner } from '../runner';
import { VenueError, refused, tracked, type MarketFeed, type Venue, type VenueFill } from '../venue/types';
import type { HedgeBand, HedgeFill, HedgeMarketNow, HedgeOrder, HedgePosition, HedgeVenue, RestingBand } from './types';

/** How long an IOC hedge order may take to show its fills before it counts as done with what arrived. */
const FILL_WAIT_MS = 5_000;
/** After the order is done, a fill message may still be on its way. */
const FILL_GRACE_MS = 600;
/** An order whose fills have not all shown by then: the account's fills are read this much later (sooner once some have). */
const SHOW_MS = 10_000;
const PART_MS = 3_000;
/** One that got no answer: a dYdX order can still land some 32 blocks after it was sent. */
const LOST_MS = 40_000;
/** Between two such reads, and how long a position may go on not adding up before it is taken as it stands. */
const READ_MS = 5_000;
const GIVE_UP_MS = 90_000;
/** Filled whole. GMX sizes orders in dollars, so what fills is a little off the size asked for. */
const WHOLE = 0.98;

/** The last order in a market, until the position accounts for it. */
interface Unseen {
  buy: boolean;
  size: number;
  key: string | null;
  sentAt: number;
  before: number;
  /** Every fill of the market since: with `before` they add up to the position. */
  fills: VenueFill[];
  /** When its result may be read back: never while its answer is awaited. */
  readAt: number;
  nextAt: number;
}
const net = (fills: VenueFill[]) => fills.reduce((a, f) => a + (f.side === 'bid' ? f.size : -f.size), 0);

/** What the hedge needs of the account's runner (runner.ts): its venue, market data and trading session. */
export type HedgeRunner = Pick<Runner, 'venueId' | 'feed' | 'tradingSession' | 'sessionNow' | 'sessionUp' | 'foreign' | 'freeUsd'> & Partial<Pick<Runner, 'makerMarkets' | 'plans' | 'openAfterFills' | 'legSends'>>;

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
  private bands = new Map<MarketSym, RestingBand>();
  private listening = new WeakSet<Venue>();
  private unseen = new Map<MarketSym, Unseen>();
  private reading: Promise<void> | null = null;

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

  synced(sym: MarketSym): boolean {
    const v = this.r.sessionNow();
    if (v?.settling?.()) return false;
    const u = this.unseen.get(sym);
    // Moved by the whole order: whatever fill messages are still on their way, the position has it.
    return !u || (v != null && (v.position(sym).size - u.before) * (u.buy ? 1 : -1) >= u.size * WHOLE);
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
    return p ? { size: this.r.openAfterFills?.(sym) ?? p.size, entryPrice: p.entryPrice } : { size: 0, entryPrice: 0 };
  }

  market(sym: MarketSym, maxAgeMs?: number): HedgeMarketNow | null {
    return hedgeMarketOf(this.r.feed, sym, maxAgeMs);
  }

  /**
   * An IOC order through the account's session. What filled is read from the session's fills of that order (or, while
   * its key is not known yet, of that market); failing those, from how the position moved. Until the position accounts
   * for the whole order, or a later read of the account says no more of it filled, the market is not `synced`: no message
   * is not the same as no fill, and an order sent again on that ground doubles the leg.
   */
  order(o: HedgeOrder): Promise<HedgeFill> {
    return tracked(this.r.legSends ?? new Set(), this.send(o));
  }

  private async send(o: HedgeOrder): Promise<HedgeFill> {
    const v = await this.r.tradingSession();
    this.listen(v);
    if (!v.connected()) throw new VenueError('disconnected', `Not connected to ${VENUES[this.venue].name}.`);
    const u: Unseen = { buy: o.buy, size: o.size, key: null, sentAt: Date.now(), before: v.position(o.sym).size, fills: [], readAt: Infinity, nextAt: 0 };
    this.unseen.set(o.sym, u);
    this.r.foreign(o.sym);
    // A simulated venue keeps no history to read back, and needs none: its position is always exact.
    const settle = (known: boolean, readIn: number) => (known || !v.readFills ? void this.unseen.delete(o.sym) : void (u.readAt = Date.now() + readIn));
    try {
      u.key = (await v.placeOrder({ sym: o.sym, side: o.buy ? 'bid' : 'ask', size: o.size, leverage: o.leverage, slippageBps: o.slippageBps, close: o.reduceOnly || undefined })) || null;
    } catch (e) {
      settle(refused(e), LOST_MS); // without a refusal it may have filled, or still may
      throw e;
    }
    if (u.key) this.r.foreign(o.sym, u.key);
    const until = Date.now() + FILL_WAIT_MS;
    while (u.key && v.working(u.key) && Date.now() < until) await new Promise((res) => setTimeout(res, 100));
    if (this.graceMs) await new Promise((res) => setTimeout(res, this.graceMs));
    const fills = u.fills.filter((f) => u.key == null || f.orderKey == null || f.orderKey === u.key);
    const size = fills.reduce((a, f) => a + f.size, 0);
    settle(size >= o.size * WHOLE, size ? PART_MS : SHOW_MS);
    if (size > 0) {
      const price = fills.reduce((a, f) => a + f.price * f.size, 0) / size;
      return { size, price, feeUsd: fills.reduce((a, f) => a + f.feeUsd, 0) };
    }
    // No fill message (some venues report fills only by polling): the position says what happened.
    const moved = Math.abs(v.position(o.sym).size - u.before);
    return { size: moved, price: moved ? this.r.feed.snapshot(o.sym)?.mark ?? 0 : 0, feeUsd: 0 };
  }

  /** Reduce-only stop-market orders above and below, for the position's whole size, resting on the venue. */
  setBand(sym: MarketSym, band: HedgeBand | null, was?: RestingBand | null, resting?: (b: RestingBand | null) => void): Promise<void> {
    return tracked(this.r.legSends ?? new Set(), this.rest(sym, band, was, resting));
  }

  private async rest(sym: MarketSym, band: HedgeBand | null, was?: RestingBand | null, resting?: (b: RestingBand | null) => void): Promise<void> {
    const v = await this.r.tradingSession();
    const on = (k: string) => k !== '' && v.working(k);
    const old = this.bands.get(sym) ?? was; // after a restart only the pair still knows what it left here
    const same = old != null && band != null && old.up === band.up && old.down === band.down && old.size === band.size;
    const b: RestingBand = {
      ...(band ?? { up: 0, down: 0, size: 0 }),
      keys: same ? old.keys.map((k) => (on(k) ? k : '')) : ['', ''],
      stale: [...(old?.stale ?? []), ...(old && !same ? old.keys : [])].filter(on),
    };
    // Kept at every step, not once all of it is done: an order this forgets rests on after the pair has ended.
    const keep = () => {
      const any = b.keys.some(Boolean) || b.stale.length > 0;
      if (any) this.bands.set(sym, b);
      else this.bands.delete(sym);
      resting?.(any ? { ...b, keys: [...b.keys], stale: [...b.stale] } : null);
    };
    if (b.stale.length) {
      await Promise.allSettled(b.stale.map((k) => v.cancelOrder(k)));
      b.stale = b.stale.filter(on);
    }
    keep();
    if (!band || !(band.size > 0)) {
      if (b.stale.length) throw new VenueError('rejected', `${b.stale.length} stop order(s) still rest.`);
      return;
    }
    const pos = v.position(sym).size;
    if (!pos) return;
    const side = pos > 0 ? 'ask' : 'bid';
    for (const [i, price, when] of [[0, band.up, 'gte'], [1, band.down, 'lte']] as const) {
      if (b.keys[i]) continue;
      this.r.foreign(sym);
      const k = await v.placeOrder({ sym, side, size: band.size, leverage: 1, close: true, slippageBps: 300, trigger: { price, when } });
      if (!k) continue;
      this.r.foreign(sym, k);
      b.keys[i] = k;
      keep();
    }
  }

  bandResting(sym: MarketSym, size: number): boolean {
    const b = this.bands.get(sym);
    const v = this.r.sessionNow();
    return Boolean(b && v && Math.abs(b.size - size) < 1e-9 && b.keys.every((k) => k !== '' && v.working(k)));
  }

  /** The session streams the account: only an order the position does not account for is read back, from its fills. */
  refresh(): Promise<void> {
    return (this.reading ??= this.readBack().finally(() => (this.reading = null)));
  }

  private async readBack(): Promise<void> {
    const v = this.r.sessionNow();
    if (!v?.connected() || !v.readFills) return;
    this.listen(v);
    for (const [sym, u] of this.unseen) {
      const now = Date.now();
      if (now < u.readAt || now < u.nextAt) continue;
      u.nextAt = now + READ_MS;
      await v.readFills(u.sentAt - 60_000);
      // Every fill is in, none included: the position is right once it equals them.
      const off = Math.abs(v.position(sym).size - u.before - net(u.fills));
      if ((off <= u.size * (1 - WHOLE) || now > u.readAt + GIVE_UP_MS) && this.unseen.get(sym) === u) this.unseen.delete(sym);
    }
  }

  close(): void {
    this.unseen.clear();
  }

  private listen(v: Venue) {
    if (this.listening.has(v)) return;
    this.listening.add(v);
    v.on('fill', (f) => void this.unseen.get(f.sym)?.fills.push(f));
  }
}
