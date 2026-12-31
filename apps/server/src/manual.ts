// Trading by hand from the Trade tab. Each order goes to the venue as a plan order would (never a quote, so a Stop and a
// restart leave it alone; a Kill sweeps it), and its fills are the user's own: in equity and the loss limit, never in
// the market maker's or a plan's results. Markets the market maker or a plan holds are theirs alone.

import { randomUUID } from 'node:crypto';
import { SCALE_RULES, scaleLadder, usd, type Fill, type ManualKind, type ManualOrderView, type ManualRole, type ManualTif, type MarketSym, type Side } from '@monday/core';
import { db, tryWrite } from './db';
import { VenueError, refused, tracked, type MarketFeed, type MarketSnapshot, type OrderSpec, type RfqQuote, type Venue, type VenueFill } from './venue/types';

export class ManualError extends Error {
  constructor(message: string, public field?: string, public status = 400) {
    super(message);
  }
}

export interface ManualInput {
  sym: MarketSym;
  side: Side;
  kind: ManualKind;
  /** Base units. */
  size: number;
  leverage: number;
  /** Required for a limit; optional for a stop (a stop-limit), absent for a market order. */
  price?: number;
  /** A limit's time in force (ManualTif): post-only by default. An iceberg's clips are post or gtc. */
  tif?: ManualTif;
  /** gtd: when Flume cancels the order. */
  expiresAt?: number;
  /** trailing: how far behind the best mark the stop follows, in percent, and the mark it starts following from. */
  callbackPct?: number;
  activationPrice?: number;
  /** iceberg: the clip shown at a time, base units. */
  visibleSize?: number;
  /** Required for a stop: the mark price that sends it. */
  triggerPrice?: number;
  reduceOnly?: boolean;
  /** Market orders only: the reduce-only take profit and stop loss placed once the entry has filled. */
  tpPrice?: number;
  slPrice?: number;
  slippageBps?: number;
}

/** What the risk checks need from the runner at the moment of the order. */
/** A scale order: the ladder's shape (see scaleLadder) and the order around it. */
export interface ScaleInput {
  sym: MarketSym;
  side: Side;
  /** The whole ladder, base units. */
  size: number;
  leverage: number;
  from: number;
  to: number;
  count: number;
  priceSkew: number;
  sizeSkew: number;
  reduceOnly?: boolean;
}

export interface ManualContext {
  /** Collateral not given out to the market maker or a plan. */
  freeUsd: number;
  /** Markets the market maker or a running plan holds. */
  taken: MarketSym[];
  /** The operator's ceiling on one position's notional while trading real funds. */
  capNotionalUsd: number | null;
}

const DEFAULT_SLIPPAGE_BPS = 50;
/**
 * How far past the price a close may fill: first as any market order, then once more at the 2% a plan's own close takes
 * (EXIT_SLIP_BPS * 2 in plans.ts). Enough for a thin market's spread of a percent, and still no fill at any price.
 */
const CLOSE_SLIPPAGE_BPS = [DEFAULT_SLIPPAGE_BPS, 200];
/** A venue acknowledges an order before the frame with the new position: how long to wait for its fill to show. */
const FILL_WAIT_MS = 3_000;
/** The same while the venue says a fill is settling: GMX believes a changed position only once two readings agree. */
const SETTLE_WAIT_MS = 10_000;
/** A resting entry that carries a take profit and stop loss is off the book: how long its last fill, and the position, may take to show... */
const GONE_WAIT_MS = 10_000;
/** ...and while the venue says a fill is settling (GMX gives up on one after a minute). */
const GONE_SETTLING_MS = 65_000;
/** What a fired trailing stop could not close is tried again this much later. */
const TRAIL_RETRY_MS = 5_000;
/** A venue that keeps one closing stop per position refuses the next while the last stands (Aster's close-all orders). */
const ONE_ONLY = /is existing|already (exists|has|have)|closePosition/i;
const SWEPT = 'A kill or a cancel came first: the order is cancelled, not changed.';
const NOT_KEPT = 'it did not stay on the book (it fired at once, or the venue dropped it)';
/** How long a market stays ours after a request, for a fill that lands after the acknowledgement (as plans do). */
const LATE_FILL_MS = 5_000;
const FILLS_KEPT = 60;
/** How long an RFQ waits for makers' quotes. */
const RFQ_WAIT_MS = 5_000;
/** A gtd order lives at least a minute and at most 30 days. */
const GTD_MIN_MS = 60_000, GTD_MAX_MS = 30 * 86_400_000;
/** Trailing distance bounds, percent. */
const TRAIL_MIN_PCT = 0.1, TRAIL_MAX_PCT = 20;
/** An iceberg whose clip vanishes unfilled this many times in a row (refused, cancelled on the venue) stops. */
const ICEBERG_MISSES = 3;
const roundTo = (x: number, step: number) => Math.round(x / step) * step;
const clean = (x: number) => +x.toPrecision(12);
const why = (e: unknown) => (e instanceof Error ? e.message : String(e));
const EXIT_NAME = { tp: 'take profit', sl: 'stop loss' } as const;
/** A position's exits, the stop loss first: it is the one that must be there if the market moves or the second is refused. */
const exitsOf = (tp: number | null | undefined, sl: number | null | undefined) =>
  ([['sl', sl], ['tp', tp]] as const).flatMap(([role, price]) => (price == null ? [] : [{ role, price }]));

const insOrder = db.prepare('insert or replace into manual_orders (user_id, key, json, placed_at) values (?,?,?,?)');
const delOrder = db.prepare('delete from manual_orders where user_id = ? and key = ?');
const setLev = db.prepare('insert into manual_leverage (user_id, sym, leverage) values (?,?,?) on conflict(user_id, sym) do update set leverage = excluded.leverage');

export class ManualDesk {
  private orders = new Map<string, ManualOrderView>();
  /** Markets with a request in flight or just sent, until when: an IOC can fill before or after the venue answers. */
  private placing = new Map<MarketSym, number>();
  private fills: Fill[] = [];
  /** Every key placed since boot (and the ones loaded): a fill can arrive after its order is forgotten. */
  private keys = new Set<string>();
  /** The leverage of the last entry per market, for the margin of a position the venue does not report one for. */
  private lev = new Map<MarketSym, number>();
  /** An iceberg's working clip -> the iceberg, for its fills. */
  private clipOf = new Map<string, string>();
  /** Managed orders with a request in flight (a trailing stop firing, an iceberg posting its next clip). */
  private busy = new Set<string>();
  /** What filled of an order before the venue answered with its key, by that key. */
  private early = new Map<string, number>();
  /** Orders found off the book, since when: their last fill can still be on its way, so they are judged at a later look. */
  private off = new Map<string, number>();
  /** Entries with a take profit and stop loss that are off the list: a fill that comes after all still gets its own. */
  private ended = new Map<string, ManualOrderView>();
  /** Orders whose last save failed. */
  private unsaved = new Set<ManualOrderView>();
  /** Clips of an iceberg that vanished without a fill, in a row. */
  private misses = new Map<string, number>();
  /** Orders sent and not answered yet: a kill's sweep cannot see them, so it waits for them. */
  readonly sending = new Set<Promise<unknown>>();
  /** USD on its way into a position, per market and side: orders being sent, and ones that may have filled a moment ago. */
  private coming = new Map<string, number>();
  /** Bumped by a kill and by Cancel All: a ladder still being placed stops there. */
  private sweeps = 0;

  constructor(
    private userId: number,
    private feed: MarketFeed,
    private venue: () => Venue | null,
    private alert: (severity: 'info' | 'warn' | 'critical', message: string) => void,
  ) {
    for (const r of db.prepare('select json from manual_orders where user_id = ? order by placed_at').all(userId) as { json: string }[]) {
      const o = JSON.parse(r.json) as ManualOrderView;
      this.orders.set(o.key, o);
      this.keys.add(o.key);
      if (o.kind === 'iceberg' && o.child) {
        this.clipOf.set(o.child, o.key);
        this.keys.add(o.child);
      }
    }
    for (const r of db.prepare('select sym, leverage from manual_leverage where user_id = ?').all(userId) as { sym: MarketSym; leverage: number }[]) this.lev.set(r.sym, r.leverage);
    const rows = db.prepare("select * from fills where user_id = ? and json_extract(ctx, '$.manual') = 1 order by ts desc limit ?").all(userId, FILLS_KEPT) as Record<string, never>[];
    this.fills = rows.map((r) => ({
      id: r.id, sym: r.sym, side: r.side, price: r.price, size: r.size, feeUsd: r.fee, isMaker: r.is_maker === 1, ts: r.ts, regime: r.regime ?? 'calm',
      markout1sBps: null, markout5sBps: null, markout10sBps: null, markout1mBps: null, markout5mBps: null, realizedUsd: r.realized, external: true,
    }));
  }

  /**
   * Is this fill one of the user's hand-placed orders? Its order key, kept across restarts, settles it. Failing that, a
   * fill of the market while an order is being placed is taken as that order's, unless the venue says Flume never sent
   * the order (`external`): a trade made on the venue's own site at the same moment is not the Trade tab's.
   */
  owns(f: VenueFill): boolean {
    return this.placed(f) || (!f.external && (this.placing.get(f.sym) ?? 0) > Date.now());
  }
  /** By its order alone: a TWAP may be closing the same position beside the user's own stop loss. */
  placed(f: VenueFill): boolean {
    return f.orderKey != null && this.keys.has(f.orderKey);
  }

  onFill(f: VenueFill, reduces: boolean) {
    const parent = f.orderKey ? this.clipOf.get(f.orderKey) : undefined;
    const ice = parent ? this.orders.get(parent) : undefined;
    if (ice) {
      ice.filled = clean((ice.filled ?? 0) + f.size);
      this.misses.delete(ice.key);
      this.save(ice);
      if (!ice.reduceOnly) this.come(f.sym, f.side, f.size * f.price, LATE_FILL_MS); // no longer on order, and the position a moment behind
    }
    // A resting order's own fills, so a change placed again (amend without amendOrder) carries only what is left.
    const own = f.orderKey ? this.orders.get(f.orderKey) : undefined;
    if (own && !own.managed) {
      own.filled = clean((own.filled ?? 0) + f.size);
      this.save(own);
      if (!own.reduceOnly) this.come(f.sym, f.side, f.size * f.price, LATE_FILL_MS);
    }
    const late = f.orderKey && !own ? this.ended.get(f.orderKey) : undefined, v = this.venue();
    if (late && v) void this.protectFilled(v, { ...late, filled: f.size });
    if (f.orderKey && !this.keys.has(f.orderKey)) this.early.set(f.orderKey, clean((this.early.get(f.orderKey) ?? 0) + f.size));
    this.fills.unshift({
      id: f.id, sym: f.sym, side: f.side, price: f.price, size: f.size, feeUsd: f.feeUsd, isMaker: f.isMaker, ts: f.ts, regime: 'calm',
      markout1sBps: null, markout5sBps: null, markout10sBps: null, markout1mBps: null, markout5mBps: null, realizedUsd: reduces ? f.realizedUsd : null, external: true,
    });
    if (this.fills.length > FILLS_KEPT) this.fills.pop();
  }

  /** An order that would open a position in this market rests there, or is on its way: a plan holding the market would take its fill as its own. */
  opening(sym: MarketSym): boolean {
    return this.placing.get(sym) === Infinity || [...this.orders.values()].some((o) => o.sym === sym && !o.reduceOnly);
  }

  /** Markets with a working hand-placed order: the connection stays open while there is one. */
  active(): boolean {
    return this.orders.size > 0;
  }

  /** Orders that do what they say only while Flume watches them: icebergs, trailing stops, and entries whose take profit and stop loss come later. */
  tended(): boolean {
    return [...this.orders.values()].some((o) => o.managed || o.then != null);
  }

  leverageOf(sym: MarketSym): number | undefined {
    return this.lev.get(sym);
  }

  views(): { orders: ManualOrderView[]; fills: Fill[] } {
    return { orders: [...this.orders.values()].sort((a, b) => b.placedAt - a.placedAt), fills: this.fills.slice(0, 40) };
  }

  /**
   * Every runner tick, while connected (a dead socket knows nothing): forget orders the venue no longer works (filled,
   * cancelled, dropped), cancel gtd orders past their time, and work the orders Flume manages itself. `behind`: fills are
   * still to be booked, so only a trailing stop acts, which goes by the position.
   */
  tick(behind = false) {
    const v = this.venue();
    if (!v?.connected()) return;
    const now = Date.now();
    for (const o of [...this.unsaved]) this.save(o);
    for (const o of [...this.orders.values()]) {
      if (this.busy.has(o.key)) continue;
      if (o.kind === 'trailing') this.trail(v, o);
      else if (behind) continue;
      else if (o.kind === 'iceberg') this.ice(v, o);
      else if (!v.working(o.key)) {
        if (o.then && !this.isOff(o.key, this.lateFor(v, o))) continue;
        if (o.then && !o.filled && v.position(o.sym).size !== 0) this.alert('warn', `The ${o.sym} order with a take profit or stop loss left the book with no fill that Flume saw, so neither was placed. If it did fill, set them from Positions.`);
        this.end(v, o);
        this.come(o.sym, o.side, this.worth(o), LATE_FILL_MS); // it may have filled, with the position a moment behind
      } else {
        this.off.delete(o.key);
        if (o.expiresAt != null && now >= o.expiresAt) void this.cancel(o.key).catch(() => {});
      }
    }
  }

  /** An order not working now: was it off the book at an earlier look already, and at least `ms` ago? */
  private isOff(key: string, ms = 0): boolean {
    const since = this.off.get(key);
    if (since == null) this.off.set(key, Date.now());
    if (since == null || Date.now() - since < ms) return false;
    this.off.delete(key);
    return true;
  }

  /** How long an entry that left the book is still waited for: not at all once its whole fill shows in the position. */
  private lateFor(v: Venue, o: ManualOrderView): number {
    const half = (this.feed.specs()[o.sym]?.sizeStep ?? 0) / 2, filled = o.filled ?? 0;
    const held = (o.side === 'bid' ? 1 : -1) * v.position(o.sym).size;
    if (filled >= o.size - half && held >= filled - half) return 0;
    return v.settling?.() ? GONE_SETTLING_MS : GONE_WAIT_MS;
  }

  /** Wait for what an answered order did to show in the position, longer while the venue says a fill is on its way. */
  private async seen(v: Venue, done: () => boolean): Promise<void> {
    for (const from = Date.now(); !done() && Date.now() - from < (v.settling?.() ? SETTLE_WAIT_MS : FILL_WAIT_MS); ) await new Promise((r) => setTimeout(r, 100));
  }

  /** A reduce-only take profit or stop loss for `size` of a position. Throws unless it is on the book. */
  private async exit(v: Venue, sym: MarketSym, long: boolean, role: 'tp' | 'sl', price: number, size: number, leverage: number): Promise<ManualOrderView> {
    const o = await this.send(v, {
      sym, side: long ? 'ask' : 'bid', size, leverage, close: true, slippageBps: DEFAULT_SLIPPAGE_BPS,
      trigger: { price, when: (role === 'tp') === long ? 'gte' : 'lte' },
    }, { kind: 'stop', role, price: null, triggerPrice: price });
    if (!o) throw new ManualError(NOT_KEPT, undefined, 409);
    return o;
  }

  /** A fill of this order that comes after all, within minutes, still gets the take profit and stop loss it was placed with. */
  private owe(o: ManualOrderView) {
    this.ended.set(o.key, o);
    setTimeout(() => this.ended.delete(o.key), 10 * 60_000).unref();
  }

  /** An order off the book for good: what it filled gets its take profit and stop loss, now and for a fill still to come. */
  private end(v: Venue, o: ManualOrderView) {
    if (o.then) this.owe(o);
    void this.protectFilled(v, o);
    this.forget(o.key);
  }

  /**
   * A resting entry is done: its take profit and stop loss for what it filled (never more than the position, which can
   * show a moment after the fill). One that was due and is not there is always told.
   */
  private async protectFilled(v: Venue, o: ManualOrderView): Promise<void> {
    if (!o.then) return;
    const long = o.side === 'bid', filled = o.filled ?? 0, sweeps = this.sweeps;
    if (!(filled > 0)) return;
    const held = () => (long ? 1 : -1) * v.position(o.sym).size;
    await this.seen(v, () => held() >= filled - (this.feed.specs()[o.sym]?.sizeStep ?? 0) / 2);
    if (held() < 0) return; // it only made a position the other way smaller: there is nothing of it to guard
    for (const { role, price } of exitsOf(o.then.tpPrice, o.then.slPrice)) {
      if (this.sweeps !== sweeps) return; // a kill or Cancel All meanwhile
      const size = clean(Math.min(filled, held()));
      try {
        if (!(size > 0)) throw new Error('no position shows for it');
        await this.exit(v, o.sym, long, role, price, size, o.leverage);
      } catch (e) {
        this.alert('critical', `The ${o.sym} order filled but its ${EXIT_NAME[role]} was not placed: ${why(e)}. Set it from Positions.`);
      }
    }
  }

  /**
   * Close `size` of a position with reduce-only market orders and see it gone: an acknowledged one may have filled in part
   * or not at all. What the first leaves is tried once more, further from the price. Answers what of `size` is still open;
   * throws only when the venue refused and nothing was closed.
   * ponytail: judged by the position, so an entry that fills in the same seconds counts as not closed.
   */
  private async closeOut(v: Venue, sym: MarketSym, size: number, leverage: number): Promise<number> {
    const from = v.position(sym).size, keep = Math.abs(from) - size;
    const half = (this.feed.specs()[sym]?.sizeStep ?? 0) / 2;
    const left = () => {
      const now = v.position(sym).size;
      const open = now * from > 0 ? clean(Math.min(size, Math.abs(now) - keep)) : 0;
      return open > half ? open : 0;
    };
    let failed: unknown;
    for (const slippageBps of CLOSE_SLIPPAGE_BPS) {
      if (!left()) return 0;
      failed = undefined;
      await this.send(v, { sym, side: from > 0 ? 'ask' : 'bid', size: left(), leverage, close: true, slippageBps }, { kind: 'market', role: 'close', price: null, triggerPrice: null }).catch((e) => (failed = e));
      if (refused(failed)) continue; // there is no fill to wait for
      await this.seen(v, () => !left());
      if (failed || v.settling?.()) break; // it may still fill: a second one beside it could close more than was asked
    }
    if (failed && left() >= size) throw failed;
    return left();
  }

  /** Why a close that the venue took left something open. */
  private unclosed(v: Venue): string {
    return v.settling?.() ? 'its fill is still settling on the venue' : `nothing more was on offer within ${CLOSE_SLIPPAGE_BPS.at(-1)! / 100}% of the price`;
  }

  /** A trailing stop: follow the best mark once active, and close at the market when the price comes back by the distance. */
  private trail(v: Venue, o: ManualOrderView) {
    const mark = this.feed.snapshot(o.sym)?.mark;
    if (!mark) return;
    const pos = v.position(o.sym).size;
    // It closes a position: once there is none on its side (closed by hand, by a take profit), it has nothing to do.
    if (!(pos !== 0 && (pos > 0) !== (o.side === 'bid'))) return this.forget(o.key);
    const selling = o.side === 'ask';
    const active = o.activationPrice == null || o.extreme != null || (selling ? mark >= o.activationPrice : mark <= o.activationPrice);
    if (!active) return;
    const best = o.extreme == null ? mark : selling ? Math.max(o.extreme, mark) : Math.min(o.extreme, mark);
    if (best !== o.extreme) {
      o.extreme = best;
      o.triggerPrice = clean(best * (1 + ((selling ? -1 : 1) * (o.callbackPct ?? 1)) / 100));
      this.save(o);
    }
    if (selling ? mark > o.triggerPrice! : mark < o.triggerPrice!) return;
    if (this.misses.has(o.key) && v.settling?.()) return; // what the last try closed is still to show
    this.busy.add(o.key);
    void this.fire(v, o, clean(Math.min(o.size, Math.abs(pos))), mark);
  }

  /**
   * The trailing stop's price is reached: it stays, and tries again in a moment, until its size is really closed.
   * ponytail: a close the venue never confirmed (GMX) and that fills after the next try has gone out closes its size twice.
   */
  private async fire(v: Venue, o: ManualOrderView, size: number, mark: number): Promise<void> {
    let left = size, reason = this.unclosed(v);
    await this.closeOut(v, o.sym, size, o.leverage).then((n) => ((left = n), (reason = this.unclosed(v))), (e) => (reason = why(e)));
    if (this.orders.has(o.key)) {
      if (!left) {
        this.forget(o.key);
        this.alert('info', `${o.sym} trailing stop fired at about ${mark}: closed ${size} at the market.`);
      } else {
        if (left < size) {
          o.size = left;
          this.save(o);
        }
        // Told once, not at every try.
        if (!this.misses.has(o.key)) this.alert('critical', `The ${o.sym} trailing stop fired but ${left} of ${size} is still open: ${reason}. Flume keeps trying; you can also close it from Positions.`);
        this.misses.set(o.key, 1);
      }
    }
    if (left) setTimeout(() => this.busy.delete(o.key), TRAIL_RETRY_MS).unref();
    else this.busy.delete(o.key);
  }

  /** An iceberg: while its clip works, wait; once it is gone, count what filled and show the next clip, until all has. */
  private ice(v: Venue, o: ManualOrderView) {
    if (o.child && v.working(o.child)) {
      this.off.delete(o.child);
      // Past its time: the clip on the book goes first, and what it filled is counted before the iceberg ends below.
      if (o.expiresAt != null && Date.now() >= o.expiresAt) {
        this.busy.add(o.key);
        void v.cancelOrder(o.child).catch(() => {}).finally(() => this.busy.delete(o.key)); // the next tick tries again
      }
      return;
    }
    if (o.child && !this.isOff(o.child)) return;
    const total = o.total ?? o.size;
    const filled = o.filled ?? 0;
    const left = clean(total - filled);
    const spec = this.feed.specs()[o.sym];
    if (!spec || left < spec.sizeStep) {
      this.forget(o.key);
      return this.alert('info', `${o.sym} iceberg done: ${filled} of ${total} filled.`);
    }
    if (o.expiresAt != null && Date.now() >= o.expiresAt) {
      this.forget(o.key);
      return this.alert('info', `${o.sym} iceberg expired with ${filled} of ${total} filled.`);
    }
    // A clip that left the book without any fill (refused, cancelled on the venue's own site): again, but not forever.
    if (o.child) {
      if (filled <= (o.clipStart ?? 0)) {
        const n = (this.misses.get(o.key) ?? 0) + 1;
        this.misses.set(o.key, n);
        if (n >= ICEBERG_MISSES) {
          this.forget(o.key);
          return this.alert('warn', `${o.sym} iceberg stopped: its last ${n} clips left the book without filling. ${filled} of ${total} filled.`);
        }
      } else this.misses.delete(o.key);
    }
    const clip = clean(Math.min(o.size, left));
    const gtc = o.tif === 'gtc' || o.tif === 'gtd';
    this.busy.add(o.key);
    this.placing.set(o.sym, Infinity);
    void tracked(this.sending, v.placeOrder({ sym: o.sym, side: o.side, size: clip, leverage: o.leverage, price: o.price!, postOnly: gtc ? undefined : true, tif: gtc ? 'gtc' : undefined, close: o.reduceOnly || undefined }))
      .then((key) => {
        const already = this.answered(key);
        // Cancelled (or killed) while this clip was on its way: nobody would watch it.
        if (!this.orders.has(o.key)) {
          return void (v.working(key) && v.cancelOrder(key).catch(() => {}));
        }
        // (The clip before it stays known: a fill of it that comes late still counts.)
        Object.assign(o, { child: key, clipStart: o.filled ?? 0, filled: clean((o.filled ?? 0) + already) });
        this.clipOf.set(key, o.key);
        this.save(o);
        this.come(o.sym, o.side, this.worth({ ...o, total: null, size: already, filled: 0 }), LATE_FILL_MS);
      })
      .catch((e) => {
        // A post-only clip the book has moved onto waits for the next tick; anything else stops the iceberg.
        if (!this.orders.has(o.key)) return;
        const n = (this.misses.get(o.key) ?? 0) + 1;
        this.misses.set(o.key, n);
        if (n >= ICEBERG_MISSES || !(e instanceof VenueError && e.code === 'crosses_book')) {
          this.forget(o.key);
          this.alert('warn', `${o.sym} iceberg stopped: the venue refused its next clip (${e instanceof Error ? e.message : e}). ${filled} of ${total} filled.`);
        }
      })
      .finally(() => {
        this.busy.delete(o.key);
        this.placing.set(o.sym, Date.now() + LATE_FILL_MS);
      });
  }

  /** The venue answered with this order's key: it is ours from here on. Returns what of it had filled by then. */
  private answered(key: string): number {
    this.keys.add(key);
    const n = this.early.get(key) ?? 0;
    this.early.delete(key);
    return n;
  }

  /** Count USD towards what is coming on one side of a market (or, negative, no longer), for `ms` or until told otherwise. */
  private come(sym: MarketSym, side: Side, usdValue: number, ms?: number) {
    if (!usdValue) return;
    const k = `${sym}:${side}`;
    this.coming.set(k, (this.coming.get(k) ?? 0) + usdValue);
    if (ms) setTimeout(() => this.come(sym, side, -usdValue), ms).unref();
  }

  /** What is left of a working order opens at most when it fills, in USD: of an iceberg all of it, not the clip it shows. */
  private worth(o: ManualOrderView): number {
    return o.reduceOnly ? 0 : Math.max(0, (o.total ?? o.size) - (o.filled ?? 0)) * Math.max(o.price ?? 0, o.triggerPrice ?? 0, o.kind === 'market' ? this.feed.snapshot(o.sym)?.mark ?? 0 : 0);
  }

  /**
   * The operator's ceiling, for the position as it is once everything on this side has filled: what is held, the orders
   * working and on their way, and `more`. A position the other way is not taken off: it may be closed before they fill.
   * ponytail: what just filled counts for LATE_FILL_MS beside the position it made.
   */
  private underCap(ctx: Pick<ManualContext, 'capNotionalUsd'>, v: Venue, snap: MarketSnapshot, side: Side, more: number) {
    if (ctx.capNotionalUsd == null) return;
    const { sym } = snap;
    const held = Math.max(0, (side === 'bid' ? 1 : -1) * v.position(sym).size * snap.mark);
    const working = [...this.orders.values()].reduce((a, o) => a + (o.sym === sym && o.side === side ? this.worth(o) : 0), this.coming.get(`${sym}:${side}`) ?? 0);
    if (held + working + more <= ctx.capNotionalUsd) return;
    throw new ManualError(`Position size is capped at ${usd(ctx.capNotionalUsd)} on this server while it trades real funds${held + working >= 1 ? `: ${usd(held + working)} of ${sym} is held or on order on this side already` : ''}.`, 'size');
  }

  stopSending() {
    this.sweeps++;
    this.ended.clear();
  }

  /** A kill's sweep: what Flume works itself ends with it, or an iceberg would show its next clip behind the sweep. */
  onKill() {
    this.stopSending();
    for (const o of [...this.orders.values()]) if (o.managed) this.forget(o.key);
  }

  /** Check and send an order, then its take profit and stop loss. Throws ManualError or VenueError. */
  async place(input: ManualInput, ctx: ManualContext): Promise<ManualOrderView[]> {
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    const { sym, side, kind } = input;
    const spec = this.feed.specs()[sym];
    const snap = this.feed.snapshot(sym);
    if (!spec || !snap) throw new ManualError(`${sym} is not tradable right now.`, 'sym');
    if (ctx.taken.includes(sym)) throw new ManualError(`${sym} is traded by the market maker or a running plan. Pick another market, or stop that first.`, 'sym', 409);
    const long = side === 'bid';
    const pos = v.position(sym).size;

    const size = clean(roundTo(input.size, spec.sizeStep));
    if (!(size > 0)) throw new ManualError(`Too small: one ${sym} size step is ${spec.sizeStep}.`, 'size');
    // The venue's smallest order. A reduce-only close may be smaller: it only ends what is already open.
    const worth = size * (input.price ?? input.triggerPrice ?? snap.mark);
    if (spec.minNotionalUsd && !input.reduceOnly && worth < spec.minNotionalUsd) throw new ManualError(`Too small: the smallest ${sym} order here is ${usd(spec.minNotionalUsd)} (this one is ${usd(worth, 2)}).`, 'size');
    if (!(input.leverage >= 1 && input.leverage <= spec.maxLeverage)) throw new ManualError(`Leverage is between 1x and ${spec.maxLeverage}x on ${sym}.`, 'leverage');
    const tick = (p: number | undefined) => (p == null ? undefined : clean(roundTo(p, spec.priceTick)));
    const price = tick(input.price), trigger = tick(input.triggerPrice), tp = tick(input.tpPrice), sl = tick(input.slPrice);

    if ((kind === 'limit' || kind === 'iceberg') && !(price! > 0)) throw new ManualError(`${kind === 'iceberg' ? 'An iceberg' : 'A limit order'} needs a price.`, 'price');
    const tif = kind === 'limit' || kind === 'iceberg' ? input.tif ?? 'post' : undefined;
    if (kind === 'iceberg' && tif !== 'post' && tif !== 'gtc' && tif !== 'gtd') throw new ManualError('An iceberg rests: post-only, GTC or GTD.', 'tif');
    if (tif === 'gtd') {
      const at = input.expiresAt ?? 0;
      if (!(at >= Date.now() + GTD_MIN_MS && at <= Date.now() + GTD_MAX_MS)) throw new ManualError('A good-till-date order ends between a minute and 30 days from now.', 'expiresAt');
    }
    if (kind === 'stop' && !(trigger! > 0)) throw new ManualError('A stop order needs a trigger price.', 'triggerPrice');
    // A stop buys once the price rises through its trigger and sells once it falls through it, so it must sit on that side.
    if (kind === 'stop' && (long ? trigger! <= snap.mark : trigger! >= snap.mark)) {
      throw new ManualError(`A stop ${long ? 'buy' : 'sell'} triggers ${long ? 'above' : 'below'} the mark (${snap.mark}). For the other side use a limit.`, 'triggerPrice');
    }
    // A post-only limit must not cross: the venue rejects one that would take. GTC, GTD, IOC and FOK may take.
    if ((kind === 'limit' || kind === 'iceberg') && tif === 'post') {
      if (long && snap.bestAsk != null && price! >= snap.bestAsk) throw new ManualError(`A resting buy must be under the best ask (${snap.bestAsk}). To take now, choose IOC or Market.`, 'price');
      if (!long && snap.bestBid != null && price! <= snap.bestBid) throw new ManualError(`A resting sell must be above the best bid (${snap.bestBid}). To take now, choose IOC or Market.`, 'price');
    }
    // The 1% band the market maker keeps around the oracle, wider for a limit: a typo of a zero should not reach the book.
    const ref = snap.oracle || snap.mark;
    for (const [p, field] of [[price, 'price'], [trigger, 'triggerPrice']] as const) {
      if (p != null && Math.abs(p / ref - 1) > 0.25) throw new ManualError(`More than 25% from the oracle price (${ref}). Check the price.`, field);
    }

    // A trailing stop closes a position: it is reduce-only whatever the ticket said.
    const reduceOnly = Boolean(input.reduceOnly) || kind === 'trailing';
    if (reduceOnly && !(pos !== 0 && (pos > 0) !== long)) throw new ManualError(`No ${sym} ${long ? 'short' : 'long'} position for a reduce-only ${long ? 'buy' : 'sell'} to close.`, 'reduceOnly');
    if (kind === 'trailing') {
      const cb = input.callbackPct ?? 0;
      if (!(cb >= TRAIL_MIN_PCT && cb <= TRAIL_MAX_PCT)) throw new ManualError(`A trailing distance between ${TRAIL_MIN_PCT}% and ${TRAIL_MAX_PCT}%.`, 'callbackPct');
      const act = tick(input.activationPrice);
      return [this.manage({
        key: `flume:trail:${randomUUID()}`, sym, side, kind, role: 'close', size: Math.min(size, Math.abs(pos)), price: null, triggerPrice: null, reduceOnly: true,
        leverage: input.leverage, placedAt: Date.now(), managed: true, callbackPct: cb, activationPrice: act ?? null, extreme: null,
      })];
    }

    // What it can cost: a market order pays the touch whatever price it names, a sell limit gets the bid or better, a stop its trigger or its limit.
    const touch = (long ? snap.bestAsk : snap.bestBid) ?? snap.mark;
    const at = kind === 'market' ? touch : Math.max(price ?? 0, trigger ?? 0, kind !== 'stop' && !long ? touch : 0);
    if (!reduceOnly) {
      // An order against the position first closes it; only what is left opens new exposure and needs margin.
      const closing = pos !== 0 && (pos > 0) !== long ? Math.min(Math.abs(pos), size) : 0;
      const margin = ((size - closing) * at) / input.leverage;
      if (margin > ctx.freeUsd + 1e-9) throw new ManualError(`Needs ${usd(margin, 2)} of margin at ${input.leverage}x; ${usd(Math.max(0, ctx.freeUsd), 2)} is free.`, 'size');
      this.underCap(ctx, v, snap, side, size * at);
    }

    // The take profit and stop loss go in once the entry has filled: at once for a market order, and for a resting limit
    // or a stop when it is done (one-triggers-other). Not with a reduce-only order, a trailing stop or an iceberg.
    if ((tp != null || sl != null) && (reduceOnly || kind === 'iceberg')) throw new ManualError('Take profit and stop loss come with an entry: a market, limit or stop order that opens a position.', 'tpPrice');

    // Fill or kill: no venue here has a true FOK, so Flume sends IOC only when the book holds the whole size at the price.
    if (kind === 'limit' && tif === 'fok') {
      const book = this.feed.snapshot(sym, Infinity);
      const levels = (long ? book?.asks : book?.bids) ?? [];
      const there = levels.filter((l) => (long ? l.price <= price! : l.price >= price!)).reduce((a, l) => a + l.size, 0);
      if (there + 1e-12 < size) throw new ManualError(`Fill or kill: the book holds ${clean(there)} ${sym} at ${price} or better, not ${size}. Nothing was sent.`, 'size');
    }
    if (kind === 'iceberg') {
      const clip = clean(roundTo(input.visibleSize ?? 0, spec.sizeStep));
      if (!(clip > 0 && clip <= size)) throw new ManualError(`The clip shown is between one size step (${spec.sizeStep}) and the whole size.`, 'visibleSize');
      if (spec.minNotionalUsd && clip * price! < spec.minNotionalUsd) throw new ManualError(`Each clip must be at least the smallest ${sym} order here (${usd(spec.minNotionalUsd)}).`, 'visibleSize');
      if (!reduceOnly) {
        this.lev.set(sym, input.leverage);
        setLev.run(this.userId, sym, input.leverage);
      }
      const ice = this.manage({
        key: `flume:ice:${randomUUID()}`, sym, side, kind, role: reduceOnly ? 'close' : 'entry', size: clip, price: price!, triggerPrice: null, reduceOnly,
        leverage: input.leverage, placedAt: Date.now(), managed: true, tif, expiresAt: tif === 'gtd' ? input.expiresAt! : null, total: size, filled: 0, child: null,
      });
      this.ice(v, ice); // the first clip now; the tick posts the next ones
      return [ice];
    }
    const entryAt = kind === 'market' ? touch : price ?? trigger ?? snap.mark;
    this.exitsFit(long, entryAt, tp, sl);

    const rests = kind === 'limit' && (tif === 'post' || tif === 'gtc' || tif === 'gtd');
    const when: 'gte' | 'lte' | undefined = kind === 'stop' ? (long ? 'gte' : 'lte') : undefined;
    const spec0: OrderSpec = {
      sym, side, size, leverage: input.leverage, close: reduceOnly || undefined,
      // A stop with a price is a stop-limit: the limit goes in once the trigger fires.
      price: kind === 'market' ? undefined : price,
      postOnly: kind === 'limit' && tif === 'post' ? true : undefined,
      tif: kind === 'limit' && (tif === 'gtc' || tif === 'gtd') ? 'gtc' : undefined,
      slippageBps: rests ? undefined : input.slippageBps ?? DEFAULT_SLIPPAGE_BPS,
      trigger: when ? { price: trigger!, when } : undefined,
    };
    const placed: ManualOrderView[] = [];
    if (!reduceOnly) {
      this.lev.set(sym, input.leverage);
      setLev.run(this.userId, sym, input.leverage);
    }
    let done: ManualOrderView | null = null; // the entry, when it does not rest
    const sweeps = this.sweeps;
    const entry = await this.send(v, spec0, { kind, role: reduceOnly ? 'close' : 'entry', price: price ?? null, triggerPrice: trigger ?? null, tif: tif ?? null, expiresAt: tif === 'gtd' ? input.expiresAt! : null, when: when ?? null }, size * at, (o) => (done = o));
    if (entry) placed.push(entry);
    // The acknowledgement can come before the position frame.
    const filled = () => (long ? v.position(sym).size > pos : v.position(sym).size < pos);
    if (tp == null && sl == null) {
      // An order that takes at once is answered alike whether it filled or found nothing at its price: say which.
      if (!entry && (kind === 'market' || tif === 'ioc' || tif === 'fok')) {
        void this.seen(v, filled).then(() => filled() || this.alert('warn', `Your ${sym} ${kind === 'market' ? 'market' : tif!.toUpperCase()} ${long ? 'buy' : 'sell'} filled nothing: there was nothing on offer within its price. Check Positions before you send it again.`));
      }
      return placed;
    }
    // Resting: its take profit and stop loss wait for it (tick). Taken at once (an IOC that filled): protected below.
    if (kind !== 'market' && entry) {
      entry.then = { tpPrice: tp ?? null, slPrice: sl ?? null };
      this.save(entry);
      return placed;
    }

    // Wait for the entry's fill, then protect what it opened.
    await this.seen(v, filled);
    const now = v.position(sym).size;
    if (!filled() || now === 0 || (now > 0) !== long) {
      this.alert('warn', `The ${sym} ${kind === 'market' ? 'market' : tif!.toUpperCase()} order did not fill, so no take profit or stop loss was placed.`);
      if (done) this.owe({ ...(done as ManualOrderView), then: { tpPrice: tp ?? null, slPrice: sl ?? null } }); // unless a fill comes after all
      return placed;
    }
    // The first fill seen may not be the last: each covers the position with the whole entry in it, or as it is when sent if
    // that is more. Venues trim a reduce-only stop to the position when it fires, so too large is safe and too small is not.
    const whole = Math.abs(clean(pos + (long ? size : -size)));
    for (const { role, price: at } of exitsOf(tp, sl)) {
      try {
        if (this.sweeps !== sweeps) throw new ManualError('a kill or Cancel All came first', undefined, 409);
        placed.push(await this.exit(v, sym, long, role, at, Math.max(whole, Math.abs(v.position(sym).size)), input.leverage));
      } catch (e) {
        this.alert('critical', `The ${sym} position is open but its ${EXIT_NAME[role]} was not placed: ${why(e)}. Set it again from Positions.`);
      }
    }
    return placed;
  }

  /** A take profit and stop loss sit on their own sides of the entry. `field`: where to show it, when not at the exit itself. */
  private exitsFit(long: boolean, entryAt: number, tp: number | null | undefined, sl: number | null | undefined, field?: string) {
    if (tp != null && (long ? tp <= entryAt : tp >= entryAt)) throw new ManualError(`A take profit for a ${long ? 'long' : 'short'} sits ${long ? 'above' : 'below'} the entry (about ${entryAt}).`, field ?? 'tpPrice');
    if (sl != null && (long ? sl >= entryAt : sl <= entryAt)) throw new ManualError(`A stop loss for a ${long ? 'long' : 'short'} sits ${long ? 'below' : 'above'} the entry (about ${entryAt}).`, field ?? 'slPrice');
  }

  /**
   * A scale order: `count` resting post-only limits from `from` to `to`, the size spread over them as the skews say
   * (scaleLadder). All or nothing: the whole ladder is checked first, and if the venue refuses one order the ones
   * already resting are cancelled. Throws ManualError or VenueError.
   */
  async placeScale(input: ScaleInput, ctx: ManualContext): Promise<ManualOrderView[]> {
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    const { sym, side } = input;
    const spec = this.feed.specs()[sym];
    const snap = this.feed.snapshot(sym);
    if (!spec || !snap) throw new ManualError(`${sym} is not tradable right now.`, 'sym');
    if (ctx.taken.includes(sym)) throw new ManualError(`${sym} is traded by the market maker or a running plan. Pick another market, or stop that first.`, 'sym', 409);
    if (!(input.leverage >= 1 && input.leverage <= spec.maxLeverage)) throw new ManualError(`Leverage is between 1x and ${spec.maxLeverage}x on ${sym}.`, 'leverage');
    if (!(Number.isInteger(input.count) && input.count >= SCALE_RULES.minCount && input.count <= SCALE_RULES.maxCount)) {
      throw new ManualError(`Between ${SCALE_RULES.minCount} and ${SCALE_RULES.maxCount} orders.`, 'count');
    }
    const long = side === 'bid';
    const pos = v.position(sym).size;
    const size = clean(roundTo(input.size, spec.sizeStep));
    if (!(size > 0)) throw new ManualError(`Too small: one ${sym} size step is ${spec.sizeStep}.`, 'size');
    const ladder = scaleLadder({ ...input, size }, spec);
    if (ladder.some((o) => !(o.size >= spec.sizeStep))) throw new ManualError(`Some orders would be under one ${sym} size step (${spec.sizeStep}): fewer orders or more size.`, 'size');
    const minUsd = spec.minNotionalUsd;
    if (minUsd && !input.reduceOnly && ladder.some((o) => o.size * o.price < minUsd)) throw new ManualError(`Some orders would be under the smallest ${sym} order here (${usd(minUsd)}): fewer orders or more size.`, 'size');
    if (new Set(ladder.map((o) => o.price)).size < ladder.length) throw new ManualError(`Two orders would share a price: fewer orders or a wider range (one tick is ${spec.priceTick}).`, 'to');
    // Every order rests: buys under the best ask, sells over the best bid, none a typo away from the oracle.
    const ref = snap.oracle || snap.mark;
    for (const [field, p] of [['from', ladder[0].price], ['to', ladder[ladder.length - 1].price]] as const) {
      if (!(p > 0)) throw new ManualError('Prices above zero.', field);
      if (long && snap.bestAsk != null && p >= snap.bestAsk) throw new ManualError(`Every buy must rest under the best ask (${snap.bestAsk}).`, field);
      if (!long && snap.bestBid != null && p <= snap.bestBid) throw new ManualError(`Every sell must rest over the best bid (${snap.bestBid}).`, field);
      if (Math.abs(p / ref - 1) > 0.25) throw new ManualError(`More than 25% from the oracle price (${ref}). Check the price.`, field);
    }
    const reduceOnly = Boolean(input.reduceOnly);
    const notional = ladder.reduce((a, o) => a + o.price * o.size, 0);
    if (reduceOnly) {
      if (!(pos !== 0 && (pos > 0) !== long)) throw new ManualError(`No ${sym} ${long ? 'short' : 'long'} position for a reduce-only ${long ? 'buy' : 'sell'} to close.`, 'reduceOnly');
      if (size > Math.abs(pos) + 1e-12) throw new ManualError(`A reduce-only ladder closes at most the ${Math.abs(pos)} ${sym} held.`, 'size');
    } else {
      const closing = pos !== 0 && (pos > 0) !== long ? Math.min(Math.abs(pos), size) : 0;
      const margin = (notional * (1 - closing / size)) / input.leverage;
      if (margin > ctx.freeUsd + 1e-9) throw new ManualError(`Needs ${usd(margin, 2)} of margin at ${input.leverage}x; ${usd(Math.max(0, ctx.freeUsd), 2)} is free.`, 'size');
      this.underCap(ctx, v, snap, side, notional);
      this.lev.set(sym, input.leverage);
      setLev.run(this.userId, sym, input.leverage);
    }
    const placed: ManualOrderView[] = [];
    // The whole ladder counts from here, so an order sent beside it sees the rungs still to come.
    let unsent = reduceOnly ? 0 : notional;
    this.come(sym, side, unsent);
    const sweeps = this.sweeps;
    const stopped = () => {
      if (this.sweeps !== sweeps) throw new ManualError('stopped by a kill or Cancel All');
    };
    try {
      for (const o of ladder) {
        stopped();
        const rung = reduceOnly ? 0 : o.price * o.size;
        unsent -= rung;
        this.come(sym, side, -rung); // `send` counts it from here
        const view = await this.send(v, { sym, side, size: o.size, leverage: input.leverage, close: reduceOnly || undefined, price: o.price, postOnly: true }, { kind: 'limit', role: reduceOnly ? 'close' : 'entry', price: o.price, triggerPrice: null }, rung);
        if (view) placed.push(view);
      }
      stopped(); // one swept while the last order was on its way
    } catch (e) {
      for (const o of placed) await this.cancel(o.key).catch(() => {});
      const why = e instanceof Error ? e.message : String(e);
      throw new ManualError(`Order ${placed.length + 1} of ${ladder.length} was refused (${why}); the ${placed.length} already placed ${placed.length === 1 ? 'was' : 'were'} cancelled.`, 'from');
    } finally {
      this.come(sym, side, -unsent);
    }
    return placed;
  }

  /** Reduce-only take profit and/or stop loss for the position as it stands now. */
  async protect(sym: MarketSym, tpPrice: number | undefined, slPrice: number | undefined, taken: MarketSym[]): Promise<ManualOrderView[]> {
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    if (taken.includes(sym)) throw new ManualError(`${sym} is managed by the market maker or a running plan.`, 'sym', 409);
    const spec = this.feed.specs()[sym], snap = this.feed.snapshot(sym);
    if (!spec || !snap) throw new ManualError(`${sym} is not tradable right now.`, 'sym');
    const pos = v.position(sym).size;
    if (!pos) throw new ManualError(`No ${sym} position.`, 'sym');
    const long = pos > 0;
    const tp = tpPrice == null ? undefined : clean(roundTo(tpPrice, spec.priceTick));
    const sl = slPrice == null ? undefined : clean(roundTo(slPrice, spec.priceTick));
    if (tp == null && sl == null) throw new ManualError('Give a take profit, a stop loss, or both.', 'tpPrice');
    if (tp != null && (long ? tp <= snap.mark : tp >= snap.mark)) throw new ManualError(`A take profit for a ${long ? 'long' : 'short'} sits ${long ? 'above' : 'below'} the mark (${snap.mark}).`, 'tpPrice');
    if (sl != null && (long ? sl >= snap.mark : sl <= snap.mark)) throw new ManualError(`A stop loss for a ${long ? 'long' : 'short'} sits ${long ? 'below' : 'above'} the mark (${snap.mark}).`, 'slPrice');
    // A new level replaces the old one of the same kind, and one that is refused does not stop the other. Each is sized to
    // the position as it is when it goes in: an entry can still be filling.
    const out: ManualOrderView[] = [];
    const failed: { role: 'tp' | 'sl'; text: string }[] = [];
    for (const { role, price } of exitsOf(tp, sl)) {
      const old = [...this.orders.values()].filter((o) => o.sym === sym && o.role === role);
      try {
        out.push(await this.replace(v, old, () => this.exit(v, sym, long, role, price, Math.abs(v.position(sym).size), 1)));
      } catch (e) {
        const stands = [...this.orders.values()].some((o) => o.sym === sym && o.role === role);
        failed.push({ role, text: `The ${EXIT_NAME[role]} was refused: ${why(e)}.${stands ? ' The one you had still stands.' : ''}` });
      }
    }
    if (failed.length) {
      const set = out.map((o) => ` The ${EXIT_NAME[o.role as 'tp' | 'sl']} is set.`).join('');
      throw new ManualError(failed.map((f) => f.text).join(' ') + set, `${failed[0].role}Price`, 409);
    }
    return out;
  }

  /**
   * Put a new reduce-only order in the place of `old` ones. The new one goes in first, so a refusal leaves the old standing;
   * together they never close more than the position. A venue that keeps only one gets the old cancelled first, and put
   * back if it then refuses the new one.
   */
  private async replace(v: Venue, old: ManualOrderView[], put: () => Promise<ManualOrderView | null>): Promise<ManualOrderView> {
    const sweeps = this.sweeps;
    const send = async () => {
      const o = await put();
      if (!o) throw new ManualError(NOT_KEPT, undefined, 409);
      return o;
    };
    let placed: ManualOrderView;
    try {
      placed = await send();
    } catch (e) {
      if (!old.length || !(e instanceof VenueError && ONE_ONLY.test(e.message))) throw e;
      for (const o of old) await this.cancel(o.key);
      const swept = () => this.sweeps !== sweeps; // a kill or Cancel All meanwhile: nothing more goes in
      if (swept()) throw new ManualError(SWEPT, undefined, 409);
      try {
        placed = await send();
      } catch (again) {
        for (const o of old) {
          if (swept()) break;
          const back = await this.put(v, o, clean(o.size - (o.filled ?? 0))).catch(() => null);
          if (!back) this.alert('critical', `The ${o.sym} ${EXIT_NAME[o.role as 'tp' | 'sl'] ?? 'closing order'} could not be changed (${why(again)}), and the old one could not be put back: it is gone. Set it again from Positions.`);
        }
        throw again;
      }
    }
    if (this.sweeps !== sweeps) {
      await this.cancel(placed.key).catch(() => {});
      throw new ManualError(SWEPT, undefined, 409);
    }
    for (const o of old) {
      if (this.orders.has(o.key)) await this.cancel(o.key).catch((e) => this.alert('warn', `The new ${o.sym} order is in, but the one it replaces could not be cancelled: ${why(e)}. Cancel it from Open Orders.`));
    }
    return placed;
  }

  /** Send the order a view describes (a changed one, or an old one put back), for `size` of it. */
  private async put(v: Venue, x: ManualOrderView, size: number): Promise<ManualOrderView | null> {
    const placed = await this.send(v, {
      sym: x.sym, side: x.side, size, leverage: x.leverage, close: x.reduceOnly || undefined, price: x.price ?? undefined,
      postOnly: x.tif === 'post' ? true : undefined, tif: x.tif === 'gtc' || x.tif === 'gtd' ? 'gtc' : undefined,
      slippageBps: x.price == null || x.kind === 'stop' ? DEFAULT_SLIPPAGE_BPS : undefined,
      trigger: x.triggerPrice != null && x.when ? { price: x.triggerPrice, when: x.when } : undefined,
    }, { kind: x.kind, role: x.role, price: x.price, triggerPrice: x.triggerPrice, tif: x.tif ?? null, expiresAt: x.expiresAt ?? null, when: x.when ?? null }, this.worth({ ...x, size, filled: 0 }));
    if (placed && x.then) {
      placed.then = x.then;
      this.save(placed);
    }
    return placed;
  }

  /**
   * Close one market's position at the market, and drop the take profit and stop loss that guarded it once it is really
   * gone. Answers what is still open (signed, 0 when flat): its exits stay, and venues trim them to it when they fire.
   */
  async close(sym: MarketSym, taken: MarketSym[]): Promise<number> {
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    if (taken.includes(sym)) throw new ManualError(`${sym} is managed by the market maker or a running plan; close it from there.`, 'sym', 409);
    const pos = v.position(sym).size;
    if (pos && (await this.closeOut(v, sym, Math.abs(pos), 1))) {
      const left = v.position(sym).size;
      this.alert('warn', `${sym} is not closed: ${Math.abs(left)} of ${Math.abs(pos)} is still open, ${this.unclosed(v)}. Its take profit and stop loss stay. Look at Positions, then close it again or place a reduce-only limit.`);
      return left;
    }
    await this.dropExits(sym);
    return 0;
  }

  /** Cancel a market's reduce-only orders: its position is closed, and they would act on the next one. */
  async dropExits(sym: MarketSym): Promise<void> {
    for (const o of [...this.orders.values()]) if (o.sym === sym && o.reduceOnly) await this.cancel(o.key).catch(() => {});
  }

  /** Close every market with a position that the market maker and the plans do not hold: answers the ones that are flat now. */
  async closeAll(taken: MarketSym[]): Promise<MarketSym[]> {
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    const syms = Object.keys(this.feed.specs()).filter((s) => !taken.includes(s) && v.position(s).size !== 0);
    // Together, and each on its own: one market that will not close must not keep the others open.
    const flat = await Promise.all(syms.map((s) => this.close(s, taken).then((left) => left === 0, (e) => {
      this.alert('warn', `${s} is not closed: ${why(e)}. Its take profit and stop loss stay.`);
      return false;
    })));
    return syms.filter((_s, i) => flat[i]);
  }

  /** After a Close All: what of `closing` (given a moment to show) and of the other markets traded by hand is still open. */
  async stillOpen(closing: MarketSym[], taken: MarketSym[]): Promise<{ sym: MarketSym; size: number }[]> {
    const v = this.venue();
    if (!v) return [];
    const specs = this.feed.specs();
    const open = (s: MarketSym) => Math.abs(v.position(s).size) > (specs[s]?.sizeStep ?? 0) / 2; // less than a step cannot be closed
    await this.seen(v, () => !closing.some(open));
    return [...new Set([...closing, ...Object.keys(specs).filter((s) => !taken.includes(s))])].filter(open).map((sym) => ({ sym, size: v.position(sym).size }));
  }

  /** `protect`: a resting entry that filled in part gets the take profit and stop loss it was placed with. */
  async cancel(key: string, protect = true): Promise<void> {
    const o = this.orders.get(key);
    if (!o) throw new ManualError('No such order, or it is already done.', undefined, 404);
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    // A managed order has no venue order of its own; an iceberg's working clip does.
    if (o.kind === 'iceberg' && o.child && v.working(o.child)) await v.cancelOrder(o.child);
    else if (!o.managed) await v.cancelOrder(key);
    if (protect) this.end(v, o);
    else this.forget(key);
  }

  async cancelAll(): Promise<number> {
    this.stopSending();
    return this.cancelMany([...this.orders.keys()], false);
  }

  /** Quotes asked for lately (requestQuotes), by id, so only one of them can be accepted. */
  private quotes = new Map<string, RfqQuote>();

  /** Ask the venue's makers to price `size` at once (RFQ). Throws ManualError when the venue has no RFQ. */
  async requestQuotes(sym: MarketSym, side: Side, size: number, ctx: Pick<ManualContext, 'taken' | 'capNotionalUsd'>): Promise<RfqQuote[]> {
    const taken = ctx.taken;
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    if (!v.requestQuotes) throw new ManualError('This venue has no request-for-quote.', 'sym', 409);
    if (taken.includes(sym)) throw new ManualError(`${sym} is traded by the market maker or a running plan. Pick another market, or stop that first.`, 'sym', 409);
    const spec = this.feed.specs()[sym], snap = this.feed.snapshot(sym);
    if (!spec || !snap) throw new ManualError(`${sym} is not tradable right now.`, 'sym');
    this.underCap(ctx, v, snap, side, size * snap.mark);
    const quotes = await v.requestQuotes({ sym, side, size: clean(roundTo(size, spec.sizeStep)), timeoutMs: RFQ_WAIT_MS });
    for (const q of quotes) this.quotes.set(q.id, q);
    for (const [id, q] of this.quotes) if (q.expiresAt < Date.now()) this.quotes.delete(id);
    return quotes;
  }

  /** Take a quote asked for here: its fill is the Trade tab's. */
  async acceptQuote(id: string, ctx: Pick<ManualContext, 'capNotionalUsd'>): Promise<{ filled: number; price: number }> {
    const q = this.quotes.get(id);
    if (!q) throw new ManualError('No such quote, or it was already taken.', undefined, 404);
    if (q.expiresAt < Date.now()) throw new ManualError('That quote has expired. Ask again.', undefined, 409);
    const v = this.venue();
    if (!v?.acceptQuote) throw new ManualError('This venue has no request-for-quote.', undefined, 409);
    const snap = this.feed.snapshot(q.sym), worth = q.size * q.price;
    if (!snap) throw new ManualError(`${q.sym} is not tradable right now.`, 'sym');
    this.underCap(ctx, v, snap, q.side, worth); // again: other orders may have gone in since it was asked for
    this.quotes.delete(id);
    this.placing.set(q.sym, Infinity);
    this.come(q.sym, q.side, worth);
    let over = false;
    try {
      return await tracked(this.sending, v.acceptQuote(q));
    } catch (e) {
      over = refused(e);
      throw e;
    } finally {
      this.placing.set(q.sym, Date.now() + LATE_FILL_MS);
      this.come(q.sym, q.side, -worth);
      if (!over) this.come(q.sym, q.side, worth, LATE_FILL_MS);
    }
  }

  /** Cancel several orders: the ones that could be, counted. */
  async cancelMany(keys: string[], protect = true): Promise<number> {
    let n = 0;
    for (const k of keys) await this.cancel(k, protect).then(() => n++, () => {});
    return n;
  }

  /**
   * Change a working order: its price, size or trigger, a trailing stop's distance, an iceberg's price or total. In place
   * where the venue can (amendOrder), else cancelled and placed again; a managed order just takes the new numbers.
   */
  async amend(key: string, change: { price?: number; size?: number; triggerPrice?: number; callbackPct?: number }, ctx: Pick<ManualContext, 'capNotionalUsd' | 'freeUsd'>): Promise<ManualOrderView> {
    const o = this.orders.get(key);
    if (!o) throw new ManualError('No such order, or it is already done.', undefined, 404);
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    const spec = this.feed.specs()[o.sym], snap = this.feed.snapshot(o.sym);
    if (!spec || !snap) throw new ManualError(`${o.sym} is not tradable right now.`, 'sym');
    const price = change.price == null ? undefined : clean(roundTo(change.price, spec.priceTick));
    const trigger = change.triggerPrice == null ? undefined : clean(roundTo(change.triggerPrice, spec.priceTick));
    const size = change.size == null ? undefined : clean(roundTo(change.size, spec.sizeStep));
    if (size != null && !(size > 0)) throw new ManualError(`Too small: one ${o.sym} size step is ${spec.sizeStep}.`, 'size');
    const ref = snap.oracle || snap.mark;
    for (const [p, field] of [[price, 'price'], [trigger, 'triggerPrice']] as const) {
      if (p != null && Math.abs(p / ref - 1) > 0.25) throw new ManualError(`More than 25% from the oracle price (${ref}). Check the price.`, field);
    }
    const long = o.side === 'bid';
    if (price != null && o.tif === 'post' && (long ? snap.bestAsk != null && price >= snap.bestAsk : snap.bestBid != null && price <= snap.bestBid)) {
      throw new ManualError(`A post-only ${long ? 'buy' : 'sell'} must stay ${long ? 'under the best ask' : 'over the best bid'} (${long ? snap.bestAsk : snap.bestBid}).`, 'price');
    }
    if (o.kind === 'trailing') {
      if (change.callbackPct != null) {
        if (!(change.callbackPct >= TRAIL_MIN_PCT && change.callbackPct <= TRAIL_MAX_PCT)) throw new ManualError(`A trailing distance between ${TRAIL_MIN_PCT}% and ${TRAIL_MAX_PCT}%.`, 'callbackPct');
        o.callbackPct = change.callbackPct;
        if (o.extreme != null) o.triggerPrice = clean(o.extreme * (1 + ((o.side === 'ask' ? -1 : 1) * change.callbackPct) / 100));
      }
      if (size != null) o.size = size;
      this.save(o);
      return o;
    }
    // A trigger the mark has passed already would fire at once: the stop loss meant to be moved would close the position.
    if (trigger != null && o.when && (o.when === 'gte' ? trigger <= snap.mark : trigger >= snap.mark)) {
      throw new ManualError(`This ${o.role === 'tp' || o.role === 'sl' ? EXIT_NAME[o.role] : `stop ${long ? 'buy' : 'sell'}`} triggers ${o.when === 'gte' ? 'above' : 'below'} the mark (${snap.mark}).`, 'triggerPrice');
    }
    const next: ManualOrderView = { ...o, price: price ?? o.price, triggerPrice: trigger ?? o.triggerPrice, ...(o.kind === 'iceberg' ? { total: size ?? o.total } : { size: size ?? o.size }) };
    // An entry moved past the exits it brings would close as soon as it filled.
    const entryAt = next.price ?? next.triggerPrice;
    if (o.then && entryAt != null) this.exitsFit(long, entryAt, o.then.tpPrice, o.then.slPrice, price != null ? 'price' : 'triggerPrice');
    // More size, or a higher price, is more on order: under the ceiling like a new order, and counted while it is on its way.
    const more = Math.max(0, this.worth(next) - this.worth(o));
    if (more > 0) {
      // Margin as for a new order: only what does not close a position the other way needs any.
      const left = (next.total ?? next.size) - (next.filled ?? 0);
      const closing = Math.min(left, Math.max(0, (long ? -1 : 1) * v.position(o.sym).size));
      const margin = (this.worth(next) * (1 - closing / left)) / o.leverage;
      if (margin > ctx.freeUsd + 1e-9) throw new ManualError(`Needs ${usd(margin, 2)} of margin at ${o.leverage}x; ${usd(Math.max(0, ctx.freeUsd), 2)} is free.`, 'size');
      this.underCap(ctx, v, snap, o.side, more);
    }
    if (o.kind === 'iceberg') {
      const filled = o.filled ?? 0, start = o.clipStart ?? 0, total = o.total ?? o.size;
      if (size != null && size < filled) throw new ManualError(`${o.filled} has filled already: the total cannot be less.`, 'size');
      // The clip on the book goes when its price is the old one or it would fill more than the new total: the tick shows the
      // next one. First, so that a cancel the venue refuses changes nothing here.
      const resting = Math.min(o.size, total - start) - (filled - start);
      const stale = (price != null && price !== o.price) || (size != null && resting > size - filled + spec.sizeStep / 2);
      if (stale && o.child && v.working(o.child)) {
        this.busy.add(o.key);
        try {
          await v.cancelOrder(o.child);
        } finally {
          this.busy.delete(o.key);
        }
        if (!this.orders.has(o.key)) throw new ManualError('It was cancelled meanwhile.', undefined, 409);
      }
      if (stale) this.misses.delete(o.key);
      if (size != null) o.total = size;
      if (price != null) o.price = price;
      this.save(o);
      return o;
    }
    this.come(o.sym, o.side, more);
    this.busy.add(key); // the tick must not take it for done while it is between two orders
    try {
      return await this.change(v, o, next, { price, size, triggerPrice: trigger }, spec.sizeStep);
    } finally {
      this.busy.delete(key);
      this.come(o.sym, o.side, -more);
    }
  }

  /** Put `next` on the venue in the place of the working order `o`. */
  private async change(v: Venue, o: ManualOrderView, next: ManualOrderView, change: { price?: number; size?: number; triggerPrice?: number }, sizeStep: number): Promise<ManualOrderView> {
    const key = o.key;
    let newKey: string | null = null;
    const sweeps = this.sweeps;
    if (v.amendOrder) {
      try {
        newKey = await tracked(this.sending, v.amendOrder(key, change));
      } catch (e) {
        // A venue that cannot change this order in place (a trigger on Aster, say) gets it placed again below.
        if (!(e instanceof VenueError && e.code === 'rejected' && /cannot (change|amend)|not supported|in place/i.test(e.message))) throw e;
      }
    }
    if (newKey == null) {
      // Placed again: only what has not filled. The new order's size is what is left of the (new) total.
      const rest = () => {
        const left = clean(next.size - (o.filled ?? 0));
        if (left < sizeStep) throw new ManualError(`${o.filled} of it has filled: nothing would be left at the new size.`, 'size');
        return left;
      };
      rest();
      if (o.reduceOnly && o.triggerPrice != null) return this.replace(v, [o], () => this.put(v, next, rest()));
      // An entry, or a limit that closes, goes first: with both on the book both could fill.
      // ponytail: a fill the venue tells of only after it answered the cancel is not taken off the new order.
      await v.cancelOrder(key);
      await this.seen(v, () => !v.settling?.()); // a fill that beat the cancel is not placed again
      if (this.sweeps !== sweeps || !this.orders.has(key)) {
        this.forget(key);
        throw new ManualError(SWEPT, undefined, 409);
      }
      const was = clean(o.size - (o.filled ?? 0));
      this.end(v, o); // what had filled gets its take profit and stop loss now; the new order brings its own
      const left = clean(next.size - (o.filled ?? 0));
      if (left < sizeStep) throw new ManualError(`${o.filled} of it filled before the change: the rest is cancelled.`, 'size', 409);
      let placed: ManualOrderView | null;
      try {
        placed = await this.put(v, next, left);
      } catch (e) {
        const back = this.sweeps === sweeps && (await this.put(v, o, was).catch(() => null));
        throw new ManualError(`The change was refused: ${why(e)}. ${back ? 'The order is back as it was.' : 'The old order could not be put back: it is cancelled.'}`, undefined, 409);
      }
      if (!placed) {
        // A limit that takes what it can may have filled at once: that fill is still owed its take profit and stop loss.
        if (next.tif !== 'post') void this.protectFilled(v, { ...next, filled: left });
        throw new ManualError('The changed order filled at once, or the venue dropped it.', undefined, 409);
      }
      if (this.sweeps !== sweeps) {
        await this.cancel(placed.key, false).catch(() => {});
        throw new ManualError(SWEPT, undefined, 409);
      }
      return placed;
    }
    this.forget(key);
    // Its own count, not the one from before the change: some of it may have filled meanwhile.
    const already = this.answered(newKey);
    this.come(o.sym, o.side, this.worth({ ...next, size: already, filled: 0 }), LATE_FILL_MS);
    return this.manage({ ...next, key: newKey, filled: clean((o.filled ?? 0) + already) || undefined });
  }

  /** `done` gets an order that does not rest. `worthUsd`: what the order opens at most, counted from here until it rests, is refused, or its fill must have arrived. */
  private async send(v: Venue, o: OrderSpec, view: { kind: ManualKind; role: ManualRole; price: number | null; triggerPrice: number | null; tif?: ManualTif | null; expiresAt?: number | null; when?: 'gte' | 'lte' | null }, worthUsd = 0, done?: (o: ManualOrderView) => void): Promise<ManualOrderView | null> {
    const usdValue = o.close ? 0 : worthUsd;
    this.come(o.sym, o.side, usdValue);
    this.placing.set(o.sym, Infinity);
    let key: string, over = false;
    try {
      key = await tracked(this.sending, v.placeOrder(o));
      over = Boolean(key && v.working(key)); // it counts as a working order from here
    } catch (e) {
      over = refused(e);
      if (e instanceof VenueError && e.code === 'crosses_book') throw new ManualError('The price would cross the book. Use IOC or a market order to take.', 'price');
      throw e;
    } finally {
      this.placing.set(o.sym, Date.now() + LATE_FILL_MS);
      this.come(o.sym, o.side, -usdValue);
      if (!over) this.come(o.sym, o.side, usdValue, LATE_FILL_MS);
    }
    const ov: ManualOrderView = {
      key, sym: o.sym, side: o.side, kind: view.kind, role: view.role, size: o.size, price: view.price, triggerPrice: view.triggerPrice,
      reduceOnly: Boolean(o.close), leverage: o.leverage, placedAt: Date.now(), tif: view.tif ?? null, expiresAt: view.expiresAt ?? null, when: view.when ?? o.trigger?.when ?? null,
    };
    const filled = key ? this.answered(key) : 0;
    if (filled) {
      ov.filled = filled;
      if (over) this.come(o.sym, o.side, (usdValue * filled) / o.size, LATE_FILL_MS);
    }
    // An IOC or a market order is done by the time it is acknowledged: nothing left to show or watch.
    if (!key || !v.working(key)) {
      if (key) done?.(ov);
      return null;
    }
    this.orders.set(key, ov);
    this.save(ov);
    return ov;
  }

  /** Keep an order Flume works itself (or one changed in place) in the list, and on disk across restarts. */
  private manage(o: ManualOrderView): ManualOrderView {
    this.orders.set(o.key, o);
    this.keys.add(o.key);
    this.save(o);
    return o;
  }

  private save(o: ManualOrderView) {
    this.unsaved.delete(o);
    if (!this.orders.has(o.key)) return; // cancelled meanwhile: written again, a restart would bring it back
    if (!tryWrite(() => insOrder.run(this.userId, o.key, JSON.stringify(o), o.placedAt))) this.unsaved.add(o); // the tick tries again
  }

  private forget(key: string) {
    const o = this.orders.get(key);
    if (o?.child) this.clipOf.delete(o.child);
    this.misses.delete(key);
    this.off.delete(o?.child ?? key);
    this.orders.delete(key);
    tryWrite(() => delOrder.run(this.userId, key)); // on a kill's way too
  }
}
