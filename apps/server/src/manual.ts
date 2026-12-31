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
/** Perpl acknowledges an order before the frame with the new position: how long a market entry waits for its fill. */
const FILL_WAIT_MS = 3_000;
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
  /** Orders found off the book at the last look: their last fill can still be on its way, so they are judged at the next. */
  private off = new Set<string>();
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
        if (o.then && !this.isOff(o.key)) continue;
        this.protectFilled(v, o);
        this.forget(o.key);
        this.come(o.sym, o.side, this.worth(o), LATE_FILL_MS); // it may have filled, with the position a moment behind
      } else if (o.expiresAt != null && now >= o.expiresAt) void this.cancel(o.key).catch(() => {});
    }
  }

  /** An order not working now: was it off the book a tick ago already? */
  private isOff(key: string): boolean {
    if (this.off.delete(key)) return true;
    this.off.add(key);
    return false;
  }

  /** A resting entry is done: its take profit and stop loss for what it filled (never more than the position). */
  private protectFilled(v: Venue, o: ManualOrderView) {
    if (!o.then || !((o.filled ?? 0) > 0)) return;
    const pos = v.position(o.sym).size;
    const long = o.side === 'bid';
    if (!(pos !== 0 && (pos > 0) === long)) return;
    const size = Math.min(o.filled ?? 0, Math.abs(pos));
    for (const [p, role] of [[o.then.tpPrice, 'tp'], [o.then.slPrice, 'sl']] as const) {
      if (p == null) continue;
      void this.send(v, {
        sym: o.sym, side: long ? 'ask' : 'bid', size, leverage: o.leverage, close: true, slippageBps: DEFAULT_SLIPPAGE_BPS,
        trigger: { price: p, when: (role === 'tp') === long ? 'gte' : 'lte' },
      }, { kind: 'stop', role, price: null, triggerPrice: p }).catch((e) => this.alert('critical', `The ${o.sym} order filled but its ${role === 'tp' ? 'take profit' : 'stop loss'} was refused: ${e instanceof Error ? e.message : e}. Set it from Positions.`));
    }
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
    this.busy.add(o.key);
    const size = Math.min(o.size, Math.abs(pos));
    void this.send(v, { sym: o.sym, side: o.side, size, leverage: o.leverage, close: true, slippageBps: DEFAULT_SLIPPAGE_BPS }, { kind: 'market', role: 'close', price: null, triggerPrice: null })
      .then(() => {
        this.forget(o.key);
        this.alert('info', `${o.sym} trailing stop fired at about ${mark}: closed ${size} at the market.`);
      })
      .catch((e) => this.alert('critical', `The ${o.sym} trailing stop fired but its close was refused: ${e instanceof Error ? e.message : e}. Close the position from Positions.`))
      .finally(() => this.busy.delete(o.key));
  }

  /** An iceberg: while its clip works, wait; once it is gone, count what filled and show the next clip, until all has. */
  private ice(v: Venue, o: ManualOrderView) {
    if (o.child && (v.working(o.child) || !this.isOff(o.child))) return;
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
    if (tp != null && (long ? tp <= entryAt : tp >= entryAt)) throw new ManualError(`A take profit for a ${long ? 'long' : 'short'} sits ${long ? 'above' : 'below'} the entry (about ${entryAt}).`, 'tpPrice');
    if (sl != null && (long ? sl >= entryAt : sl <= entryAt)) throw new ManualError(`A stop loss for a ${long ? 'long' : 'short'} sits ${long ? 'below' : 'above'} the entry (about ${entryAt}).`, 'slPrice');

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
    const entry = await this.send(v, spec0, { kind, role: reduceOnly ? 'close' : 'entry', price: price ?? null, triggerPrice: trigger ?? null, tif: tif ?? null, expiresAt: tif === 'gtd' ? input.expiresAt! : null, when: when ?? null }, size * at);
    if (entry) placed.push(entry);
    if (tp == null && sl == null) return placed;
    // Resting: its take profit and stop loss wait for it (tick). Taken at once (an IOC that filled): protected below.
    if (kind !== 'market' && entry) {
      entry.then = { tpPrice: tp ?? null, slPrice: sl ?? null };
      this.save(entry);
      return placed;
    }

    // The acknowledgement can come before the position frame: wait for the entry's fill, then protect what it opened.
    const filled = () => (long ? v.position(sym).size > pos : v.position(sym).size < pos);
    for (const until = Date.now() + FILL_WAIT_MS; !filled() && Date.now() < until; ) await new Promise((r) => setTimeout(r, 100));
    const now = v.position(sym).size;
    if (!filled() || now === 0 || (now > 0) !== long) {
      this.alert('warn', `The ${sym} market order did not fill, so no take profit or stop loss was placed.`);
      return placed;
    }
    const exit: Side = long ? 'ask' : 'bid';
    for (const [p, role] of [[tp, 'tp'], [sl, 'sl']] as const) {
      if (p == null) continue;
      try {
        const o = await this.send(v, {
          sym, side: exit, size: Math.abs(now), leverage: input.leverage, close: true, slippageBps: DEFAULT_SLIPPAGE_BPS,
          trigger: { price: p, when: (role === 'tp') === long ? 'gte' : 'lte' },
        }, { kind: 'stop', role, price: null, triggerPrice: p });
        if (o) placed.push(o);
      } catch (e) {
        this.alert('critical', `The ${sym} position is open but its ${role === 'tp' ? 'take profit' : 'stop loss'} was rejected: ${e instanceof Error ? e.message : e}. Set it again from Positions.`);
      }
    }
    return placed;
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
    // A new level replaces the old one of the same kind.
    for (const o of [...this.orders.values()]) {
      if (o.sym === sym && ((o.role === 'tp' && tp != null) || (o.role === 'sl' && sl != null))) await this.cancel(o.key);
    }
    const out: ManualOrderView[] = [];
    for (const [p, role] of [[tp, 'tp'], [sl, 'sl']] as const) {
      if (p == null) continue;
      const o = await this.send(v, {
        sym, side: long ? 'ask' : 'bid', size: Math.abs(pos), leverage: 1, close: true, slippageBps: DEFAULT_SLIPPAGE_BPS,
        trigger: { price: p, when: (role === 'tp') === long ? 'gte' : 'lte' },
      }, { kind: 'stop', role, price: null, triggerPrice: p });
      if (o) out.push(o);
    }
    return out;
  }

  /** Close one market's position at the market, and drop the take profit and stop loss that guarded it. */
  async close(sym: MarketSym, taken: MarketSym[]): Promise<void> {
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    if (taken.includes(sym)) throw new ManualError(`${sym} is managed by the market maker or a running plan; close it from there.`, 'sym', 409);
    const pos = v.position(sym).size;
    if (pos) {
      await this.send(v, { sym, side: pos > 0 ? 'ask' : 'bid', size: Math.abs(pos), leverage: 1, close: true, slippageBps: DEFAULT_SLIPPAGE_BPS }, { kind: 'market', role: 'close', price: null, triggerPrice: null });
    }
    await this.dropExits(sym);
  }

  /** Cancel a market's reduce-only orders: its position is closed, and they would act on the next one. */
  async dropExits(sym: MarketSym): Promise<void> {
    for (const o of [...this.orders.values()]) if (o.sym === sym && o.reduceOnly) await this.cancel(o.key).catch(() => {});
  }

  /** Every market with a position that the market maker and the plans do not hold. */
  async closeAll(taken: MarketSym[]): Promise<MarketSym[]> {
    const v = this.venue();
    if (!v?.connected()) throw new ManualError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    const syms = Object.keys(this.feed.specs()).filter((s) => !taken.includes(s) && v.position(s).size !== 0);
    for (const s of syms) await this.close(s, taken);
    return syms;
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
    if (protect) this.protectFilled(v, o);
    this.forget(key);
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
  async amend(key: string, change: { price?: number; size?: number; triggerPrice?: number; callbackPct?: number }, ctx: Pick<ManualContext, 'capNotionalUsd'>): Promise<ManualOrderView> {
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
    const next: ManualOrderView = { ...o, price: price ?? o.price, triggerPrice: trigger ?? o.triggerPrice, ...(o.kind === 'iceberg' ? { total: size ?? o.total } : { size: size ?? o.size }) };
    // More size, or a higher price, is more on order: under the ceiling like a new order, and counted while it is on its way.
    const more = Math.max(0, this.worth(next) - this.worth(o));
    if (more > 0) this.underCap(ctx, v, snap, o.side, more);
    if (o.kind === 'iceberg') {
      if (size != null && size < (o.filled ?? 0)) throw new ManualError(`${o.filled} has filled already: the total cannot be less.`, 'size');
      if (size != null) o.total = size;
      if (price != null && price !== o.price) {
        o.price = price;
        // The clip resting at the old price goes; the tick shows the next one at the new price.
        if (o.child && v.working(o.child)) await v.cancelOrder(o.child).catch(() => {});
        this.misses.delete(o.key);
      }
      this.save(o);
      return o;
    }
    this.come(o.sym, o.side, more);
    try {
      return await this.change(v, o, next, { price, size, triggerPrice: trigger }, spec.sizeStep);
    } finally {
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
      const left = clean(next.size - (o.filled ?? 0));
      if (left < sizeStep) throw new ManualError(`${o.filled} of it has filled: nothing would be left at the new size.`, 'size');
      await v.cancelOrder(key);
      this.forget(key);
      if (this.sweeps !== sweeps) throw new ManualError('A kill or Cancel All came first: the order is cancelled, not changed.', undefined, 409);
      const placed = await this.send(v, {
        sym: o.sym, side: o.side, size: left, leverage: o.leverage, close: o.reduceOnly || undefined, price: next.price ?? undefined,
        postOnly: o.tif === 'post' ? true : undefined, tif: o.tif === 'gtc' || o.tif === 'gtd' ? 'gtc' : undefined,
        slippageBps: next.price == null || o.kind === 'stop' ? DEFAULT_SLIPPAGE_BPS : undefined,
        trigger: next.triggerPrice != null && o.when ? { price: next.triggerPrice, when: o.when } : undefined,
      }, { kind: o.kind, role: o.role, price: next.price, triggerPrice: next.triggerPrice, tif: o.tif ?? null, expiresAt: o.expiresAt ?? null, when: o.when ?? null }, this.worth({ ...next, size: left, filled: 0 }));
      // What had filled before the change gets its take profit and stop loss now; the new order brings its own.
      this.protectFilled(v, o);
      if (!placed) throw new ManualError('The changed order filled at once, or the venue dropped it.', undefined, 409);
      if (o.then) {
        placed.then = o.then;
        this.save(placed);
      }
      return placed;
    }
    this.forget(key);
    // Its own count, not the one from before the change: some of it may have filled meanwhile.
    const already = this.answered(newKey);
    this.come(o.sym, o.side, this.worth({ ...next, size: already, filled: 0 }), LATE_FILL_MS);
    return this.manage({ ...next, key: newKey, filled: clean((o.filled ?? 0) + already) || undefined });
  }

  /** `worthUsd`: what the order opens at most, counted from here until it rests, is refused, or its fill must have arrived. */
  private async send(v: Venue, o: OrderSpec, view: { kind: ManualKind; role: ManualRole; price: number | null; triggerPrice: number | null; tif?: ManualTif | null; expiresAt?: number | null; when?: 'gte' | 'lte' | null }, worthUsd = 0): Promise<ManualOrderView | null> {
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
    if (!key || !v.working(key)) return null;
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
