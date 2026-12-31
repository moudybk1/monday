// Agentic Trade (a scalping session) and TWAP for one account, carried out on the runner's venue connection.
// Flume watches every entry, so a server that is down simply does not enter. Once a position exists its stop loss and
// take profit rest on the exchange, linked to the position: they hold whatever happens to Flume, and the exchange
// drops the other one as soon as either closes the position.

import {
  D1_SEC, FRAME_SEC, H4_SEC, OUTCOME_LABEL, READ_BARS, SCALP_MAX_BARS, SCALP_MIN_TARGET_FEES, SCALP_DIP_ATR, TREND_LABEL,
  closedBars, liquidationAt, marketRead, planNumbers, planProblems, priceAway, rollUp, scalpExits, scalpMode, scalpSignal, sizeFor, toTick, trendOf, usd,
  ALGO_RULES, conditionsHold, conditionsText, costBps, hourlyProfile, marketStats, plannedCurve, shapeOf, sliceShare, sliceWeights, volumeAtFor, vwapOf,
  CORE_MARKETS, DEFAULT_VENUE, KIND_LABEL, NEUTRAL_MIN_CHUNK_USD, NEUTRAL_RULES, VENUES, aprOf, bestBias, carryHourly, dayApr, hedgeLiquidation, hourlyOf, neutralBand, neutralChunks, neutralNumbers, neutralProblems, pairStep, thinBook,
  PLAN_RULES, exitOf, exitSchedule, sideOf, unstarted,
  type Bar, type MarketRead, type MarketSym, type NeutralInput, type NeutralRate, type NeutralView, type PlanField, type PlanInput, type PlanOutcome, type PlanStatus, type PlanView,
  type MarketStats, type ScalpMode, type Side, type TradeInput, type Trend, type TwapAmend, type TwapExec, type TwapExitInput, type TwapInput, type VenueId, type LiquidityInput, floorTo, type BotRow, executionScore,
} from '@monday/core';
import type { HedgeBand, HedgePosition, HedgeVenue, RestingBand } from './hedge/types';
import { fundingDay, hedgeMarketOf } from './hedge/venue';
import { AWAY_NOTE } from './accounts';
import { config } from './config';
import { db, journal, tryWrite } from './db';
import { VenueError, refused, tracked, type MarketFeed, type MarketSnapshot, type OrderSpec, type Venue, type VenueFill } from './venue/types';

/** A plan cannot go: the field and the words the setup page shows next to it. */
export class PlanError extends Error {
  constructor(message: string, public field?: string, public status = 400) {
    super(message);
  }
}

/** One scalp: from its signal until its position is flat again. */
interface Scalp {
  entry: number;
  tp: number;
  sl: number;
  size: number;
  why: string;
  signalAt: number;
  filledAt: number | null;
  /** The session's totals when it began, so its own result is the difference. */
  from: { realized: number; fees: number };
}

export interface PlanState {
  /** TWAP trailing exit: the best mark since the position opened. */
  peak?: number | null;
  /** TWAP trailing exit: stops it moved past, kept until the venue has let go of each. */
  oldStops?: string[];
  /** TWAP stepped exit: the take-profit order of each step, by step index (null: not placed or done). */
  stepKeys?: (string | null)[];
  /** And when a step whose order is gone, or was refused, may be placed again; null while nothing is wrong with it. */
  stepAt?: (number | null)[];
  /** strictDuration: the last take at the end of the duration was sent. */
  strictDone?: boolean;
  /** Max OTC: this slice asked for a quote already (whatever came of it, the book gets the rest). */
  otcTried?: boolean;
  /** Scheduled and not started yet: when it starts. (A TWAP waits by its input instead: startDue.) */
  scheduledFor?: number | null;
  /** Liquidity Bot: the cycle, the orders resting (by slot: side and level; `size`: what is left of it, base units), each level's fills this cycle, the centre. `away`: lays no more (standDown). */
  liq?: { runsDone: number; cycleEnds: number; center: number | null; orders: { key: string; slot: string; side: Side; price: number; size?: number }[]; fills: Record<string, number>; shedKey: string | null; volumeUsd: number; away?: boolean };
  /** The resting entry: a scalp's limit, or the TWAP slice working now. */
  entryKey: string | null;
  /** When the last entry order was answered or taken off: what it filled can still be a moment behind. */
  landedAt?: number;
  slKey: string | null;
  tpKey: string | null;
  /** Base units opened and closed, and the cost of the opening fills. */
  filled: number;
  cost: number;
  closed: number;
  realized: number;
  fees: number;
  makerSize: number;
  /** Which of the plan's exits filled last. */
  exitBy: 'sl' | 'tp' | null;
  /** The stop and target resting now: the TWAP position's, or the scalp's. */
  slPrice: number | null;
  tpPrice: number | null;
  /** Slippage for the stop's next placing: it widens each time a fired stop leaves part of the position open. */
  slSlipBps: number;
  slFailures: number;
  closing: boolean;
  /** TWAP: when it started and the mark then (null while it waits to), the schedule and the slice working now. */
  startedAt: number | null;
  arrival: number | null;
  /** It waits for a price above where the mark was when it was made, so the mark has to rise to it. */
  startsAbove: boolean;
  slicesDone: number;
  nextAt: number | null;
  sliceEnds: number | null;
  sliceTarget: number;
  sliceFrom: number;
  slicePrice: number | null;
  chases: number;
  /** TWAP: each slice's share of the size, worked out at the first slice; the market's usual volume per minute. */
  weights: number[] | null;
  volPerMinUsd: number | null;
  /** Paused, outside the limit or by the user: the time waited so far, and since when it is waiting now. */
  pausedMs: number;
  pausedSince: number | null;
  /** The user paused it: no entry order goes out, and a scalping session starts no scalp, until they resume it. */
  userPaused: boolean;
  /** The entry's own fees, when entering ended and the mark then, and the market's VWAP and volume over the entry. */
  entryFees: number;
  enteredAt: number | null;
  departure: number | null;
  marketVwap: number | null;
  marketVolUsd: number | null;
  benchAt: number;
  /** Agentic Trade: the higher timeframes as last read, the trigger bar last looked at, and the session's scalps. */
  d1: Trend;
  h4: Trend;
  readAt: number;
  lastBarT: number;
  scalp: Scalp | null;
  lastAtr: number | null;
  scalps: number;
  wins: number;
  losses: number;
  cooldownUntil: number;
  /** The session is over: how it ends, and whether a position still open is closed (a user's plain Stop lets it run out). */
  ending: PlanOutcome | null;
  endClose: boolean;
  retryAt: number;
  note: string;
  /** Delta Neutral: the Hyperliquid leg's own results, the funding both legs earned, and the band. */
  hlRealized: number;
  hlFees: number;
  fundingUsd: number;
  carry?: { t: number; usd: number }[];
  fundAt: number;
  belowSince: number | null;
  bandUp: number | null;
  bandDown: number | null;
  chunksDone: number;
  nextChunkAt: number;
  hedgeFails: number;
  hedgeRetryAt: number;
  bandFails: number;
  bandRetryAt: number;
  /** The band's stops on the hedge venue, saved as they are placed: after a restart only this knows them. */
  hedgeBand?: RestingBand | null;
  /** Tries to take them off that failed, once both legs are flat. */
  bandOff?: number;
  /** The leg on the hedge venue as last seen there, for when it cannot be read. */
  hedgeSize: number;
  hedgeEntry: number;
  /** Since when it cannot be read, and what the user has been told of that. */
  blindSince: number | null;
  blindTold: '' | 'down' | 'closing';
  /** Hyperliquid close orders that failed in a row while the pair winds down. */
  closeFails: number;
  /** Why the pair is being closed, for the note it ends with. */
  endWhy: string | null;
  /** The user ended it themselves, so its end is not news to them. */
  byUser: boolean;
}

interface Plan {
  id: number;
  input: PlanInput;
  status: PlanStatus;
  outcome: PlanOutcome | null;
  createdAt: number;
  endedAt: number | null;
  targetSize: number;
  st: PlanState;
}

const insPlan = db.prepare('insert into plans (user_id, kind, sym, input, state, status, target_size, created_at) values (?,?,?,?,?,?,?,?)');
const savePlan = db.prepare('update plans set state = ?, status = ?, outcome = ?, ended_at = ?, target_size = ? where id = ?');
const saveInput = db.prepare('update plans set input = ? where id = ?');
const saveStart = db.prepare('update plans set created_at = ? where id = ?');
/** At a stop: how long the position of an order that was just answered may still be on its way. */
const SETTLE_MS = 1_500;
/** How long after an entry order was answered or taken off a fill of it may still arrive. */
const LANDING_MS = 5_000;
/** A take-profit step the venue refused is sent again after this long: most refusals (too small, out of range) would only come back. */
const STEP_RETRY_MS = 30_000;
/** What a TWAP the user paused says. */
const PAUSED_NOTE = 'Paused by you: no new orders until you resume.';

/** Entries and the exits Flume sends itself: market orders taken at most this far from the mark. */
const ENTRY_SLIP_BPS = 50;
const EXIT_SLIP_BPS = 100;
/** A stop that fired and left part of the position open is placed again with this much more room, up to the cap. */
const SL_SLIP_STEP_BPS = 100;
const SL_SLIP_MAX_BPS = 500;
/** The higher timeframes are read again this often; their bars close every four hours at the quickest. */
const READ_EVERY_MS = 15 * 60_000;
/** A scalp's stop never sits further than this share of the way to liquidation. */
const STOP_SHARE_OF_LIQ = 0.8;
/** A TWAP that waits for its start begins on a price at most this old, and at most this long after its time: a server that was down does not start it hours late. */
const START_STALE_MS = 30_000;
const START_LATE_MS = 15 * 60_000;
/** The part of a plan that no longer fits when a TWAP is due, in words. */
const START_FIELD: Partial<Record<PlanField, string>> = { marginUsd: 'margin', leverage: 'leverage', stopLossPct: 'stop loss', slices: 'slicing', takeProfitSteps: 'stepped take profit' };
/** How long a TWAP's position may exceed its fills before the difference is taken as a fill that was lost. */
const ADOPT_MS = 15_000;
/** A TWAP's schedule runs from its start; plans saved before it could start later (2026-12-22) started when they were made. */
const startOf = (p: Plan) => p.st.startedAt ?? p.createdAt;
/** A plan's input to start again now: its old start is past, and a limit that was worked out from the arrival price is worked out again. */
const afresh = (i: PlanInput): PlanInput => ({ ...i, startAt: null, ...(i.kind === 'twap' && { startPrice: undefined, ...(i.limitBps != null && { limitPrice: null }) }) });

const fresh = (): PlanState => ({
  entryKey: null, slKey: null, tpKey: null, filled: 0, cost: 0, closed: 0, realized: 0, fees: 0, makerSize: 0, exitBy: null,
  slPrice: null, tpPrice: null, slSlipBps: EXIT_SLIP_BPS, slFailures: 0, closing: false,
  startedAt: null, arrival: null, startsAbove: false, slicesDone: 0, nextAt: null, sliceEnds: null, sliceTarget: 0, sliceFrom: 0, slicePrice: null, chases: 0,
  weights: null, volPerMinUsd: null, pausedMs: 0, pausedSince: null, userPaused: false, entryFees: 0, enteredAt: null, departure: null, marketVwap: null, marketVolUsd: null, benchAt: 0,
  d1: 'neutral', h4: 'neutral', readAt: 0, lastBarT: 0, scalp: null, lastAtr: null, scalps: 0, wins: 0, losses: 0, cooldownUntil: 0,
  ending: null, endClose: true, retryAt: 0, note: '',
  hlRealized: 0, hlFees: 0, fundingUsd: 0, fundAt: 0, belowSince: null, bandUp: null, bandDown: null, chunksDone: 0, nextChunkAt: 0,
  hedgeFails: 0, hedgeRetryAt: 0, bandFails: 0, bandRetryAt: 0, hedgeSize: 0, hedgeEntry: 0, blindSince: null, blindTold: '', closeFails: 0, endWhy: null, byUser: false,
});
/** Hedge orders fail this many times in a row and the pair is closed: it never stays one-legged for long. */
const HEDGE_MAX_FAILS = 5;
/** The hedge account is read again this often while a pair runs: a band stop that fired there shows up within it. */
const HEDGE_REFRESH_MS = 5_000;
/** A hedge venue that cannot be reached for this long is not just reconnecting: the pair looks after the leg it can reach. */
const BLIND_MS = 15_000;
/** The same for one that is connected, while it does not say what became of an order. */
const UNSURE_MS = 60_000;
/** A pair that only waits for a leg it cannot reach is given up after this long. */
const LET_GO_MS = 86_400_000;

/**
 * Both venues' funding per hour for each market both list, now and over the last 24 hours, and what each side of the pair
 * earns. For the setup page. The averages cost a request per market and venue and a venue can list hundreds, so they are
 * read for the core markets and `picked`, the one on screen; the others show an average only once something has read it.
 */
export async function neutralRates(feed: MarketFeed, hedgeFeed: MarketFeed, picked?: MarketSym): Promise<NeutralRate[]> {
  const syms = Object.keys(feed.specs()).filter((sym) => hedgeFeed.specs()[sym]);
  const read = syms.filter((sym) => sym === picked || (CORE_MARKETS as readonly string[]).includes(sym));
  // The first visit waits for the 24-hour averages, but not for long: a slow venue's come with the page's next refresh.
  await Promise.race([Promise.all(read.flatMap((sym) => [fundingDay(feed, sym).read, fundingDay(hedgeFeed, sym).read])), new Promise((r) => setTimeout(r, 3_000))]);
  return syms.map((sym) => {
    const own = hedgeMarketOf(feed, sym, undefined, false);
    const hedge = hedgeMarketOf(hedgeFeed, sym, undefined, false);
    const venueHourly = own?.fundingHourly ?? null, venueDayHourly = own?.fundingDayHourly ?? null;
    const hedgeHourly = hedge?.fundingHourly ?? null;
    const both = venueHourly != null && hedgeHourly != null;
    return {
      sym, venueHourly, hedgeHourly, venueDayHourly, venueRoomUsd: own?.roomUsd ?? null, hedge, venueMark: own?.mark ?? null,
      longAprPct: both ? aprOf(carryHourly('long', venueHourly, hedgeHourly)) : null,
      shortAprPct: both ? aprOf(carryHourly('short', venueHourly, hedgeHourly)) : null,
      best: !both ? null : venueDayHourly != null && hedge?.fundingDayHourly != null ? bestBias(venueDayHourly, hedge.fundingDayHourly) : bestBias(venueHourly, hedgeHourly),
    };
  });
}

// ---- candles, shared by every account on a feed: one request per market and width, however many plans read it ----
const barCache = new WeakMap<MarketFeed, Map<string, { at: number; data: Promise<Bar[]> }>>();
/** The last `n` closed bars of `resSec` width. Fresh for `ttlMs`; a feed that only keeps minutes is rolled up. */
export function barsOf(feed: MarketFeed, sym: MarketSym, resSec: number, n: number, ttlMs: number): Promise<Bar[]> {
  let cache = barCache.get(feed);
  if (!cache) barCache.set(feed, (cache = new Map()));
  const key = `${sym}:${resSec}`;
  const now = Date.now();
  let hit = cache.get(key);
  if (!hit || now - hit.at > ttlMs) {
    const data = feed.candles(sym, now - (n + 1) * resSec * 1000, now, resSec).then((cs) => closedBars(rollUp(cs, resSec * 1000), resSec, Date.now()).slice(-n));
    cache.set(key, (hit = { at: now, data }));
    data.catch(() => cache.delete(key));
  }
  return hit.data;
}

/** Whether barsOf would answer without asking the venue. */
export const barsKnown = (feed: MarketFeed, sym: MarketSym, resSec: number, ttlMs: number): boolean =>
  Date.now() - (barCache.get(feed)?.get(`${sym}:${resSec}`)?.at ?? 0) <= ttlMs;

/** D1 and H4 as the scalper reads them; also what the setup page shows before a session starts. */
export async function readMarket(feed: MarketFeed, sym: MarketSym): Promise<{ d1: Trend; h4: Trend; market: MarketRead }> {
  const [d1, h4] = await Promise.all([barsOf(feed, sym, D1_SEC, READ_BARS, READ_EVERY_MS), barsOf(feed, sym, H4_SEC, READ_BARS, READ_EVERY_MS)]);
  const t1 = trendOf(d1), t4 = trendOf(h4);
  return { d1: t1, h4: t4, market: marketRead(t1, t4) };
}

/**
 * How a TWAP's entry went against the market: arrival, the market's VWAP, fees, participation and the market's own
 * move. From its saved state too, for plans long done (fields a plan saved before 2026-12-16 lacks read as missing).
 */
export function twapExecOf(input: TwapInput, st: Partial<PlanState>): TwapExec | null {
  const filled = st.filled ?? 0, cost = st.cost ?? 0, arrival = st.arrival ?? 0;
  if (!(filled > 0) || !arrival) return null;
  const avg = cost / filled;
  return {
    arrivalBps: costBps(input.bias, avg, arrival),
    vwapBps: st.marketVwap ? costBps(input.bias, avg, st.marketVwap) : null,
    marketVwap: st.marketVwap ?? null,
    vwapByVolume: st.marketVolUsd != null,
    feeBps: cost && st.entryFees != null ? (st.entryFees / cost) * 1e4 : 0,
    participationPct: st.marketVolUsd ? (cost / st.marketVolUsd) * 100 : null,
    moveBps: st.departure ? costBps(input.bias, st.departure, arrival) : null,
    departureBps: st.departure ? costBps(input.bias, avg, st.departure) : null,
  };
}

export class PlanBook {
  private plans = new Map<number, Plan>();
  /** Every order key a plan placed, so its fills (late ones too) are claimed. */
  private keys = new Map<string, number>();
  /** A request in flight per plan: one at a time, so a tick never sends the same order twice. */
  private busy = new Set<number>();
  /** Fills that land before the order that made them is named (an IOC fills at once) belong to the plan placing it. */
  private placing = new Map<MarketSym, number>();
  /** Orders sent and not answered yet: a kill's sweep cannot see them, so it waits for them. */
  readonly sending = new Set<Promise<unknown>>();
  /** The process is stopping: no more entries, only what closes or protects. */
  private stopping = false;
  /** Markets with a fill that is not booked yet: a plan there knows less than it holds, so it enters and concludes nothing. */
  unbooked: ReadonlySet<MarketSym> = new Set();
  /** Old trailing stops whose cancel is on its way. */
  private leaving = new Set<string>();
  /** TWAPs holding more than their fills add up to, and since when. */
  private unexplained = new Map<number, number>();
  /** Plans whose last save failed. */
  private unsaved = new Set<Plan>();
  private hedgeAt = 0;

  constructor(
    private userId: number,
    private feed: MarketFeed,
    private venue: () => Venue | null,
    private alert: (severity: 'info' | 'warn' | 'critical', message: string, how?: 'quiet' | 'push') => void,
    /** Delta Neutral's other leg: the user's account on that venue, in the same mode; null without one. */
    private hedge: (venue: VenueId) => HedgeVenue | null = () => null,
    /** The venue this book's account trades, for what the plans say. */
    private venueId: VenueId = DEFAULT_VENUE,
    /** A TWAP has closed a position no plan held, or starts later in a market that is flat: the orders placed by hand to guard one have nothing left to close. */
    private onFlat: (sym: MarketSym) => void = () => {},
    /** An order placed by hand would still open a position in this market (ManualDesk.opening). */
    private handOrder: (sym: MarketSym) => boolean = () => false,
  ) {
    const rows = db.prepare("select * from plans where user_id = ? and (status != 'done' or id in (select id from plans where user_id = ? order by id desc limit 12)) order by id")
      .all(userId, userId) as Record<string, never>[];
    for (const r of rows) {
      const p: Plan = { id: r.id, input: JSON.parse(r.input), status: r.status, outcome: r.outcome, createdAt: r.created_at, endedAt: r.ended_at, targetSize: r.target_size, st: { ...fresh(), ...JSON.parse(r.state) } };
      p.st.blindSince = null; // the other leg's venue is connecting afresh too
      // A take-profit step whose answer the last process never got: placed again, or its share would have no order.
      p.st.stepKeys = p.st.stepKeys?.map((k) => (k === 'placing' ? null : k));
      this.plans.set(p.id, p);
      for (const k of [p.st.entryKey, p.st.slKey, p.st.tpKey, ...(p.st.oldStops ?? []), ...(p.st.stepKeys ?? [])]) if (k && k !== 'done' && k !== 'placing') this.keys.set(k, p.id);
    }
  }

  running(): Plan[] {
    return [...this.plans.values()].filter((p) => p.status !== 'done');
  }
  /** Every running plan's market: new plans and the market maker stay out of them. */
  markets(): MarketSym[] {
    return this.running().map((p) => p.input.sym);
  }
  /** The ones a plan trades now. In a TWAP's market before it starts, a position and the orders are still the user's own. */
  trading(): MarketSym[] {
    return this.running().filter((p) => !unstarted(p)).map((p) => p.input.sym);
  }

  /** A pair's other leg: as its venue reports it, or as last seen there while that cannot be reached. */
  private otherLeg(p: Plan, h: HedgeVenue | null): HedgePosition {
    return h?.connected() ? h.position(p.input.sym) : { size: p.st.hedgeSize, entryPrice: p.st.hedgeEntry };
  }

  /** The open Delta Neutral pairs' hedge legs, marked to the hedge venue's price (this venue's when that is stale). */
  hedgeUnrealizedUsd(): number {
    let u = 0;
    for (const p of this.running()) {
      const { input } = p;
      if (input.kind !== 'neutral') continue;
      const h = this.hedge(input.hedgeVenue);
      const sym = input.sym;
      const pos = this.otherLeg(p, h);
      const m = h?.market(sym);
      const mark = m ? m.mid ?? m.mark : this.feed.snapshot(sym)?.mark;
      if (pos.size && mark) u += pos.size * (mark - pos.entryPrice);
    }
    return u;
  }

  /** What the pairs' hedge legs booked since `from`, less fees. Their legs on this venue are in the account's equity. */
  hedgeBookedSince(from: number): number {
    if (![...this.plans.values()].some((p) => p.input.kind === 'neutral')) return 0;
    const r = db.prepare("select coalesce(sum(json_extract(detail, '$.realized') - json_extract(detail, '$.fee')), 0) as v from journal where user_id = ? and kind = 'hedge_fill' and at >= ?")
      .get(this.userId, from) as { v: number };
    return r.v;
  }

  /**
   * A fill of a pair's leg on `venue`, from the account there: the pair's result, whether its own order filled, a band stop,
   * a kill there or a trade by hand. `live`: only a pair that still runs takes it. False when no pair here does.
   */
  onHedgeFill(venue: VenueId, f: VenueFill, reduces: boolean, live: boolean): boolean {
    const p = [...this.plans.values()].reverse().find((x) => x.input.kind === 'neutral' && x.input.hedgeVenue === venue && x.input.sym === f.sym && (!live || x.status !== 'done'));
    if (!p) return false;
    const st = p.st;
    const size = st.hedgeSize + (f.side === 'bid' ? f.size : -f.size);
    if (!reduces) st.hedgeEntry = size ? (Math.abs(st.hedgeSize) * st.hedgeEntry + f.size * f.price) / (Math.abs(st.hedgeSize) + f.size) : 0;
    st.hedgeSize = size;
    st.hlFees += f.feeUsd;
    st.hlRealized += f.realizedUsd;
    // The Performance page reads this leg from here: this venue's fills table holds only this venue's.
    tryWrite(() => journal(this.userId, 'hedge_fill', f.sym, f.size * f.price, { plan: p.id, venue, buy: f.side === 'bid', size: f.size, price: f.price, fee: f.feeUsd, reduces, realized: f.realizedUsd }));
    this.save(p);
    return true;
  }

  /**
   * Check and start a plan. Throws PlanError with the field to fix. Its margin must fit in what the account has left after
   * the running plans' margins and `makerReservedUsd`, what the market maker holds.
   */
  create(input: PlanInput, makerMarkets: MarketSym[], makerReservedUsd = 0): PlanView {
    const v = this.venue();
    if (!v?.connected()) throw new PlanError('Flume is still connecting to the exchange. Try again in a few seconds.', undefined, 409);
    const spec = this.feed.specs()[input.sym];
    const mark = this.feed.snapshot(input.sym)?.mark ?? null;
    const free = v.account().balanceUsd - makerReservedUsd - this.running().reduce((a, p) => a + p.input.marginUsd, 0);
    const problems = planProblems(input, spec, { mark, balanceUsd: Math.max(0, free), makerMarkets, planMarkets: this.markets(), activePlans: this.running().filter((p) => !exitOf(p.input)).length });
    const first = Object.entries(problems)[0];
    if (first) throw new PlanError(first[1], first[0]);
    // One position per market per account: a plan in a market that already holds one would take it over.
    const held = v.position(input.sym).size;
    if (held) throw new PlanError(`This account already holds a ${input.sym} position (${+held.toFixed(6)}). Close it first, or pick another market.`, 'sym');
    // Its fill would be the plan's too: a position larger than the plan's size, and than what its stop loss closes.
    if (this.handOrder(input.sym)) throw new PlanError(`You have an open ${input.sym} order on Trade. Cancel it first, or pick another market.`, 'sym');
    const n = planNumbers(input, spec!, mark!);
    const size = input.kind === 'neutral' ? this.checkNeutral(input, mark!) : n.size;
    return this.begin(input, size, mark!, n.notionalUsd, { size: n.size, ref: n.ref, lossUsd: n.lossUsd });
  }

  private begin(input: PlanInput, size: number, mark: number, notionalUsd: number, detail: object): PlanView {
    const now = Date.now();
    const st = fresh();
    // A TWAP set to start later waits: its clock, its size and its prices run from when it does (startDue).
    const later = input.kind === 'twap' && (input.startAt != null || input.startPrice != null || Boolean(input.startWhen?.length));
    if (later) st.startsAbove = ((input as TwapInput).startPrice ?? 0) > mark;
    else if (input.kind === 'twap') Object.assign(st, { startedAt: now, arrival: mark, nextAt: now });
    else if (input.startAt) st.scheduledFor = input.startAt;
    const status: PlanStatus = input.kind === 'twap' && !later ? 'entering' : 'waiting';
    const id = Number(insPlan.run(this.userId, input.kind, input.sym, JSON.stringify(input), JSON.stringify(st), status, size, now).lastInsertRowid);
    const p: Plan = { id, input, status, outcome: null, createdAt: now, endedAt: null, targetSize: size, st };
    this.plans.set(id, p);
    journal(this.userId, 'plan_start', input.sym, notionalUsd, { plan: id, input, ...detail });
    this.step(p, now);
    return this.view(p);
  }

  /**
   * Close a position in slices: a TWAP on the other side of it whose orders only reduce. The position is a TWAP's, whose
   * stop loss and take profit stay on it until it is flat, or one no plan holds (opened by hand, left by the market
   * maker), held at `leverage`. Throws PlanError.
   */
  async exit(o: TwapExitInput, leverage: number): Promise<PlanView> {
    const { sym, sharePct, durationMin, style, limitPrice } = o;
    const v = this.venue();
    const spec = this.feed.specs()[sym];
    const mark = this.feed.snapshot(sym)?.mark;
    if (!v?.connected() || !spec || !mark) throw new PlanError('Not connected to the exchange right now. Try again in a few seconds.', undefined, 409);
    const look = () => {
      const mine = this.running().filter((p) => p.input.sym === sym && !unstarted(p));
      const of = mine[0] as Plan | undefined;
      if (mine.some((p) => exitOf(p.input)) || of?.st.closing) throw new PlanError(`Your ${sym} position is already being closed.`, 'sym', 409);
      if (of && of.input.kind !== 'twap') throw new PlanError(`${KIND_LABEL[of.input.kind]} closes its own ${sym} position. End it from Plans.`, 'sym', 409);
      const pos = v.position(sym);
      if (!pos.size) throw new PlanError(`This account holds no ${sym} position.`, 'sym', 409);
      return { of, pos };
    };
    let { of, pos } = look();
    if (of?.status === 'entering') {
      // Still building: it stops there, and what it holds is what gets closed.
      await this.cancel(of.id, false);
      ({ of, pos } = look());
    }
    const { size, slices } = exitSchedule(Math.abs(pos.size), sharePct, durationMin, spec, mark);
    if (!size) throw new PlanError(`Too small to close in slices: one ${sym} size step is ${spec.sizeStep}. Close it at market instead.`, 'sharePct');
    // A position no plan holds brings its margin along, so it still counts as given out. (Not where the venue has taken it
    // out of the balance already, and a TWAP's is counted by that TWAP.)
    const marginUsd = of || pos.marginUsd != null ? 0 : (Math.abs(pos.size) * mark) / leverage;
    return this.begin({
      kind: 'twap', sym, bias: pos.size > 0 ? 'short' : 'long', marginUsd, leverage: of?.input.leverage ?? leverage, durationMin, slices, style,
      limitPrice: limitPrice != null ? toTick(limitPrice, spec.priceTick) : null,
      stopLossPct: 0, takeProfitPct: null, exit: { sharePct, plan: of?.id ?? null },
    }, size, mark, size * mark, { size, ref: mark });
  }

  /** Delta Neutral's own checks against the hedge account; the size both legs will hold. */
  private checkNeutral(input: NeutralInput, mark: number): number {
    const B = VENUES[input.hedgeVenue].name;
    if (input.hedgeVenue === this.venueId) throw new PlanError(`The hedge leg needs another venue than ${B}: pick one where you have an account.`, 'hedge');
    const h = this.hedge(input.hedgeVenue);
    if (!h) throw new PlanError(`Connect your ${B} account first, on the Venues page: it holds the other leg.`, 'hedge', 409);
    if (!h.connected()) throw new PlanError(`Flume is still connecting to ${B}. Try again in a few seconds.`, 'hedge', 409);
    // The leg must be the pair's alone: not a market the account there makes markets in or runs a plan on.
    const busy = h.busy?.(input.sym);
    if (busy) throw new PlanError(`${busy} trades ${input.sym} on your ${B} account, and it would share the leg's position. Pick another market, or end it there first.`, 'sym', 409);
    const spec = this.feed.specs()[input.sym];
    const hedge = h.market(input.sym);
    // Running pairs on the same hedge venue will take their whole margin there: what their leg does not hold yet is
    // spoken for.
    const reserved = this.running().reduce((a, p) => {
      if (p.input.kind !== 'neutral' || p.input.hedgeVenue !== input.hedgeVenue) return a;
      const pos = h.position(p.input.sym);
      return a + Math.max(0, p.input.marginUsd - (Math.abs(pos.size) * pos.entryPrice) / p.input.leverage);
    }, 0);
    const problems = neutralProblems(input, spec, mark, {
      venueName: VENUES[this.venueId].name, venueRoomUsd: hedgeMarketOf(this.feed, input.sym)?.roomUsd ?? null,
      hedge, hedgeFreeUsd: Math.max(0, h.freeUsd() - reserved), hedgeHeld: h.position(input.sym).size !== 0, hedgeName: B,
    });
    const first = Object.entries(problems)[0];
    if (first) throw new PlanError(first[1], first[0]);
    return neutralNumbers(input, spec!, hedge!, mark, 0).size;
  }

  /**
   * Stop a plan. `close` also closes its position at market. Without it a TWAP position keeps its stop loss and take
   * profit, a scalping session takes no new scalp but lets the one open reach its own exits, and a TWAP that closes a
   * position leaves the rest of it open.
   */
  async cancel(id: number, close: boolean): Promise<PlanView> {
    const p = this.plans.get(id);
    if (!p) throw new PlanError('No such plan.', undefined, 404);
    if (p.status === 'done') return this.view(p);
    if (unstarted(p) || p.st.scheduledFor != null) {
      // Nothing of it is on the exchange, and a position in its market is not its own.
      p.st.byUser = true;
      this.end(p, 'cancelled', 'Cancelled before it started.');
      return this.view(p);
    }
    const v = this.venue();
    if (!v?.connected()) throw new PlanError('Not connected to the exchange right now. Try again in a few seconds.', undefined, 409);
    // The rest of a TWAP's position is that TWAP's to close: its stop loss comes off with it.
    const exit = exitOf(p.input);
    if (close && exit?.plan != null) return this.cancel(exit.plan, true);
    // Closing a TWAP's position at market: the TWAP that was closing it in slices stops first.
    if (close) {
      for (const q of this.running()) {
        if (exitOf(q.input)?.plan !== id) continue;
        q.st.endWhy = 'The rest was closed at market.';
        await this.cancel(q.id, false);
      }
    }
    let out = false;
    if (p.st.entryKey && v.working(p.st.entryKey)) {
      await v.cancelOrder(p.st.entryKey);
      p.st.landedAt = Date.now(); // it may have filled on its way off
      out = true;
    }
    out ||= this.busy.has(p.id);
    p.st.entryKey = null;
    p.st.sliceEnds = null;
    const held = this.held(p, v);
    // A position left to its own exits ends without the user: that they hear about.
    p.st.byUser = close || !held || p.input.kind === 'neutral' || p.input.kind === 'liquidity' || exit != null;
    if (exit) {
      this.stopEntering(p);
      p.st.closing ||= close;
      this.save(p);
      // An order still in flight lands first: the next tick pulls what is left of it.
      if (!this.busy.has(p.id)) this.step(p, Date.now());
      return this.view(p);
    }
    if (p.input.kind === 'neutral') {
      // Already closing (a second click while it winds down, both legs flat but not yet ended): the first reason stands.
      // Flat by then, it would otherwise read as cancelled before anything filled.
      if (p.st.ending) return this.view(p);
      // A pair is only neutral while Flume keeps both legs equal: stopping it always closes both.
      // An order in flight may be filling: count it as something held.
      const any = this.busy.has(p.id) || v.position(p.input.sym).size !== 0 || this.otherLeg(p, this.hedge(p.input.hedgeVenue)).size !== 0;
      Object.assign(p.st, { ending: any ? 'closed' : 'cancelled', endClose: true, endWhy: any ? 'Closed by you' : null, retryAt: 0 });
      this.save(p);
      // An order still in flight finishes first: the next tick closes from what it left, never alongside it.
      if (!this.busy.has(p.id)) this.step(p, Date.now());
      return this.view(p);
    }
    if (p.input.kind === 'trade' || p.input.kind === 'liquidity') {
      // A Liquidity Bot pulls its orders first; then, with close, works out what it holds (its step does both).
      Object.assign(p.st, { ending: close ? 'closed' : 'cancelled', endClose: close });
      this.save(p);
      // An order still in flight finishes first: the next tick closes from what it left, never alongside it.
      if (!this.busy.has(p.id)) this.step(p, Date.now());
      return this.view(p);
    }
    if (!held && (out || Date.now() - (p.st.landedAt ?? 0) < LANDING_MS)) {
      // An order still on its way, or only just answered, may have filled. Ended now, the plan would leave that position
      // with no stop loss and nobody watching: it stays until it has closed what landed, or seen that nothing did.
      this.stopEntering(p);
      Object.assign(p.st, { closing: true, note: 'Cancelling: making sure its last order leaves nothing open.' });
      this.save(p);
    } else if (!held) {
      await this.cancelExits(p, v);
      this.end(p, p.st.filled ? 'closed' : 'cancelled', p.st.filled ? 'Closed.' : 'Cancelled before anything filled.');
    } else if (close) {
      // Close means all of it: entering stops too, and the plan finishes once the position is flat.
      this.stopEntering(p);
      p.st.closing = true;
      if (!out) p.st.landedAt = undefined; // no order was out: over as soon as it is flat
      await this.closeNow(p, v, EXIT_SLIP_BPS * 2);
    } else {
      // Entering stops here; the position keeps its stop loss and take profit.
      this.stopEntering(p);
      this.save(p);
    }
    return this.view(p);
  }

  /** A plan the user can pause and resume: a TWAP that is still entering, or a scalping session until it ends. */
  private pausable(id: number): Plan {
    const p = this.plans.get(id);
    if (!p) throw new PlanError('No such plan.', undefined, 404);
    if (p.input.kind === 'neutral') throw new PlanError('A Delta Neutral pair cannot pause: its two legs must stay equal. Close it instead.', undefined, 409);
    const ok = p.input.kind === 'trade' ? p.status !== 'done' && !p.st.ending : p.input.kind === 'twap' && p.status === 'entering' && !p.st.closing;
    if (!ok) throw new PlanError('Only a TWAP that is still entering, or a running Agentic Trade, can be paused or resumed.', undefined, 409);
    return p;
  }

  /**
   * Pause a TWAP's entering (its working order comes off and the schedule waits) or a scalping session (no new scalp). A
   * position it holds keeps its stop loss.
   */
  pause(id: number, now = Date.now()): PlanView {
    const p = this.pausable(id);
    if (!p.st.userPaused) {
      Object.assign(p.st, { userPaused: true, note: PAUSED_NOTE });
      this.save(p);
      journal(this.userId, 'plan_pause', p.input.sym, null, { plan: p.id });
      // An order in flight finishes first: the next tick pulls what it left.
      if (!this.busy.has(p.id)) this.step(p, now);
    }
    return this.view(p);
  }

  /** Carry on with what the user paused. A TWAP's clock stood still meanwhile: the time paused is added on. */
  resume(id: number, now = Date.now()): PlanView {
    const p = this.pausable(id);
    const st = p.st;
    if (st.userPaused) {
      const waited = st.pausedSince != null ? now - st.pausedSince : 0;
      // The slice that was due waits what it had left; one cut short by the pause is due at once.
      Object.assign(st, { userPaused: false, pausedMs: st.pausedMs + waited, pausedSince: null, nextAt: st.nextAt != null ? st.nextAt + waited : null, note: '' });
      this.save(p);
      journal(this.userId, 'plan_resume', p.input.sym, null, { plan: p.id, waitedMs: waited });
      if (!this.busy.has(p.id)) this.step(p, now);
    }
    return this.view(p);
  }

  /**
   * Change a running TWAP's limit price, stop loss, take profit, clip or participation limit, and, until it has entered,
   * a longer duration or another size (its margin, never under what has filled). The stop and the target stay priced from
   * where the TWAP started; ones already resting come off and go back at the new price. `maxLossUsd` and
   * `maxNotionalUsd` are the operator's ceilings (real funds); `makerReservedUsd`: what the market maker holds, as in create.
   */
  async amend(id: number, patch: TwapAmend, maxLossUsd: number | null = null, maxNotionalUsd: number | null = null, makerReservedUsd = 0): Promise<PlanView> {
    const p = this.plans.get(id);
    if (!p) throw new PlanError('No such plan.', undefined, 404);
    const input = p.input, st = p.st;
    if (input.kind !== 'twap' || input.exit || p.status === 'done' || st.closing) throw new PlanError('Only a running TWAP can be changed.', undefined, 409);
    const v = this.venue();
    const snap = this.feed.snapshot(input.sym);
    const spec = this.feed.specs()[input.sym];
    if (!v?.connected() || !snap || !spec) throw new PlanError('Not connected to the exchange right now. Try again in a few seconds.', undefined, 409);
    if (this.busy.has(p.id)) throw new PlanError('Flume is sending an order for this plan. Try again in a second.', undefined, 409);
    // A limit set by hand replaces one worked out from the arrival price, or slice() would put that one back.
    const next: TwapInput = { ...input, ...patch, ...(patch.limitPrice !== undefined && { limitBps: null }) };
    const fields = (Object.keys(patch) as (keyof TwapAmend)[]).filter((f) => patch[f] !== undefined);
    const resized = patch.marginUsd != null || patch.durationMin != null;
    if (resized && p.status === 'open') throw new PlanError('It has finished entering: its size and duration no longer change.', patch.marginUsd != null ? 'marginUsd' : 'durationMin', 409);
    if (patch.durationMin != null) {
      if (patch.durationMin < input.durationMin) throw new PlanError(`The duration can only grow (it is ${input.durationMin} min).`, 'durationMin');
      if (p.status === 'entering' && patch.durationMin < (Date.now() - startOf(p) - st.pausedMs) / 60_000) throw new PlanError('That is already past.', 'durationMin');
    }
    // The same checks a new plan passes, for the fields that change. More margin must be free too: what the others leave,
    // and what this one holds already where the venue has taken that out of the balance.
    const grows = (patch.marginUsd ?? 0) > input.marginUsd;
    const free = this.running().reduce((a, q) => (q === p ? a : a - q.input.marginUsd), v.account().balanceUsd + (v.position(input.sym).marginUsd ?? 0) - makerReservedUsd);
    const problems = planProblems(next, spec, { mark: snap.mark, balanceUsd: grows ? Math.max(0, free) : null, makerMarkets: [], planMarkets: [], activePlans: 0 });
    for (const f of [...fields, ...(resized ? (['slices'] as const) : [])]) if (problems[f]) throw new PlanError(problems[f]!, f);
    const ref = st.arrival ?? input.startPrice ?? snap.mark;
    const target = patch.marginUsd != null ? sizeFor(patch.marginUsd * input.leverage, ref, spec) : p.targetSize;
    if (target < st.filled - spec.sizeStep / 2) throw new PlanError(`${+st.filled.toPrecision(12)} ${input.sym} has filled already: the size cannot go under it.`, 'marginUsd');
    if (maxNotionalUsd != null && patch.marginUsd != null && target * ref > maxNotionalUsd) {
      throw new PlanError(`Position size is capped at ${usd(maxNotionalUsd)} on this server while it trades real funds.`, 'marginUsd');
    }
    if (maxLossUsd != null && (fields.includes('stopLossPct') || patch.marginUsd != null) && planNumbers(next, spec, snap.mark).lossUsd > maxLossUsd) {
      throw new PlanError(`A stop loss may risk at most ${usd(maxLossUsd)} on this server while it trades real funds.`, patch.marginUsd != null ? 'marginUsd' : 'stopLossPct');
    }
    const long = input.bias === 'long';
    const sl = toTick(priceAway(input.bias, ref, next.stopLossPct, true), spec.priceTick);
    const tp = next.takeProfitPct ? toTick(priceAway(input.bias, ref, next.takeProfitPct, false), spec.priceTick) : null;
    // A level the price is already past would fire the moment it is placed and close the position.
    if (fields.includes('stopLossPct') && (long ? snap.mark <= sl : snap.mark >= sl)) {
      throw new PlanError(`The price (${snap.mark}) is already past a stop loss there (${sl}). Pick a wider one, or close the plan.`, 'stopLossPct');
    }
    if (fields.includes('takeProfitPct') && tp != null && (long ? snap.mark >= tp : snap.mark <= tp)) {
      throw new PlanError(`The price (${snap.mark}) is already past a take profit there (${tp}). Pick a further one, or close the plan.`, 'takeProfitPct');
    }
    // Levels are fixed at the first fill: before it there is nothing resting to move.
    const placed = st.slPrice != null;
    // Only what the user changed moves: a trailing stop has left its first price, and must not go back to it.
    const slMoved = placed && fields.includes('stopLossPct') && sl !== st.slPrice, tpMoved = placed && fields.includes('takeProfitPct') && tp !== st.tpPrice;
    // The order resting now has the old limit and size: it comes off, and its slice is done again with the new ones.
    const requote = ['limitPrice', 'marginUsd', 'clipUsd', 'povLimitPct'].some((f) => fields.includes(f as keyof TwapAmend));
    // The tick stays away while the old orders come off, so it never places one alongside.
    this.busy.add(p.id);
    try {
      if (requote && st.entryKey && v.working(st.entryKey)) {
        await v.cancelOrder(st.entryKey);
        // From the next second on: a fill that crossed with the cancel counts first.
        Object.assign(st, { entryKey: null, sliceEnds: null, chases: 0, landedAt: Date.now(), nextAt: Date.now() + 1_000 });
      }
      if (slMoved && st.slKey && v.working(st.slKey)) await v.cancelOrder(st.slKey);
      if (tpMoved && st.tpKey && v.working(st.tpKey)) await v.cancelOrder(st.tpKey);
    } catch (e) {
      // Nothing is changed: a stop that did come off goes back at its old price on the next tick.
      throw new PlanError(`The exchange did not take the change (${e instanceof Error ? e.message : e}). Nothing was changed; try again.`, undefined, 502);
    } finally {
      this.busy.delete(p.id);
    }
    // A kill may have ended it while the orders came off.
    if ((p.status as PlanStatus) === 'done') return this.view(p);
    p.input = next;
    p.targetSize = target;
    saveInput.run(JSON.stringify(next), p.id);
    Object.assign(st, { ...(slMoved && { slPrice: sl, slKey: null, slFailures: 0 }), ...(tpMoved && { tpPrice: tp, tpKey: null }) });
    // The schedule (and the market's usual volume, which a participation limit needs) is worked out again at the next slice.
    if (resized || patch.povLimitPct != null) st.weights = null;
    this.save(p);
    journal(this.userId, 'plan_amend', input.sym, null, { plan: p.id, patch });
    // Places the stop at its new price now, not a tick later.
    this.step(p, Date.now());
    return this.view(p);
  }

  /**
   * What to start again from a finished plan: the same plan, or, for a TWAP, only what it had not bought or sold (its
   * margin scaled to the part left).
   */
  againOf(id: number, remaining: boolean): PlanInput {
    const p = this.plans.get(id);
    if (!p) throw new PlanError('No such plan.', undefined, 404);
    if (p.status !== 'done') throw new PlanError('It is still running.', undefined, 409);
    if (exitOf(p.input)) throw new PlanError('It closed a position. Start another from the position itself.', undefined, 409);
    if (!remaining) return afresh(p.input);
    if (p.input.kind !== 'twap') throw new PlanError('Only a TWAP has a remaining size to start again.', undefined, 409);
    const left = p.targetSize > 0 ? Math.max(0, 1 - p.st.filled / p.targetSize) : 0;
    if (left < 0.01) throw new PlanError('It filled completely: nothing remains.', undefined, 409);
    return { ...afresh(p.input), marginUsd: Math.round(p.input.marginUsd * left * 100) / 100 };
  }

  /**
   * The plan that owns this fill, if any: by its order, by who is sending one in that market right now, else the plan
   * that holds the market, whose every fill is its own. A TWAP that closes a position no plan holds owns only its own
   * orders: a stop loss placed by hand (`hand`: this fill is an order of the Trade tab's) may fill beside it. One that
   * has not started has no orders, so no fill is its own; nor is one from before it started, read back since.
   */
  claim(f: VenueFill, hand = false): number | null {
    const byKey = f.orderKey ? this.keys.get(f.orderKey) : undefined;
    if (byKey != null) return byKey;
    const holder = this.running().find((p) => p.input.sym === f.sym && exitOf(p.input)?.plan !== null && !unstarted(p) && f.ts > startOf(p) - 60_000); // a minute for clocks that differ
    return hand && !holder ? null : this.placing.get(f.sym) ?? holder?.id ?? null;
  }

  onFill(f: VenueFill, id: number) {
    const p = this.plans.get(id);
    if (!p) return;
    const st = p.st;
    if (p.input.kind === 'liquidity') {
      // Both sides trade: fees, realized PnL and volume, and the level that filled counts one refill used.
      st.fees += f.feeUsd;
      st.realized += f.realizedUsd;
      if (f.isMaker) st.makerSize += f.size;
      const L = st.liq;
      if (L) {
        L.volumeUsd += f.price * f.size;
        const o = L.orders.find((x) => x.key === f.orderKey);
        if (o) {
          L.fills[o.slot] = (L.fills[o.slot] ?? 0) + 1;
          if (o.size != null) o.size = Math.max(0, o.size - f.size);
        }
      }
      return void this.save(p);
    }
    const long = p.input.bias === 'long';
    const opening = (f.side === 'bid') === long;
    const exit = exitOf(p.input);
    // Closing a TWAP's position: the result belongs to the TWAP that built it, and is counted there only.
    const of = exit?.plan != null ? this.plans.get(exit.plan) : undefined;
    const book = (of ?? p).st;
    book.fees += f.feeUsd;
    book.realized += f.realizedUsd;
    if (of) {
      Object.assign(of.st, { closed: of.st.closed + f.size, exitBy: null });
      this.save(of);
    }
    if (opening) {
      st.filled += f.size;
      st.cost += f.price * f.size;
      st.entryFees += f.feeUsd;
      if (f.isMaker) st.makerSize += f.size;
      if (p.input.kind === 'trade') {
        if (st.scalp && st.scalp.filledAt == null) st.scalp.filledAt = Date.now();
        if (p.status !== 'done') p.status = 'open'; // a fill that lands after a kill does not start the session again
      } else if (p.input.kind === 'twap' && !exit && st.slPrice == null) {
        // A TWAP's levels are fixed once, at the first fill, from where it started.
        const ref = st.arrival ?? f.price;
        const tick = this.feed.specs()[p.input.sym]?.priceTick ?? 0;
        const round = (x: number) => (tick ? toTick(x, tick) : x);
        st.slPrice = round(priceAway(p.input.bias, ref, p.input.stopLossPct, true));
        st.tpPrice = p.input.takeProfitPct ? round(priceAway(p.input.bias, ref, p.input.takeProfitPct, false)) : null;
      }
    } else {
      st.closed += f.size;
      // By the order that filled; and by price, in case the venue gives a fired trigger's order a key of its own.
      const at = (level: number | null, beyond: boolean) => level != null && (beyond === long ? f.price >= level : f.price <= level);
      st.exitBy = (f.orderKey && f.orderKey === st.slKey) || at(st.slPrice, false) ? 'sl' : (f.orderKey && f.orderKey === st.tpKey) || at(st.tpPrice, true) ? 'tp' : null;
    }
    this.save(p);
  }

  /** Once a second, on a connected venue. */
  tick(now: number) {
    if (now - this.hedgeAt > HEDGE_REFRESH_MS) {
      this.hedgeAt = now;
      for (const p of this.running()) {
        if (p.input.kind !== 'neutral') continue;
        const h = this.hedge(p.input.hedgeVenue);
        // A failed read (a rate limit shared by every user on this server) backs off for half a minute.
        if (h?.connected()) void h.refresh().catch(() => void (this.hedgeAt = now + 25_000));
      }
    }
    for (const p of this.running()) if (!this.busy.has(p.id) && now >= p.st.retryAt) this.step(p, now);
    // A TWAP that ended soon after entering (its stop loss, a close) still gets its benchmark read.
    for (const p of this.plans.values()) if (p.status === 'done' && p.input.kind === 'twap') this.bench(p, p.input, now);
  }

  /**
   * A kill closed everything on Perpl: the plans it interrupted are over. A Delta Neutral pair's other leg is on
   * Hyperliquid, so the pair winds down like any close (saved, so a restart finishes it) and ends once both are flat.
   * `on`: the kill was on the user's account there, so it is only for the pairs with their other leg on that venue.
   */
  onKill(on?: VenueId) {
    for (const p of this.running()) {
      if (on && !(p.input.kind === 'neutral' && p.input.hedgeVenue === on)) continue;
      const waiting = unstarted(p) || p.st.scheduledFor != null; // a pair too: nothing of it is open yet
      if (p.input.kind !== 'neutral' || waiting) {
        this.end(p, 'killed', waiting ? 'Kill ended it before it started.' : 'Kill cancelled its orders and closed the position.');
        continue;
      }
      Object.assign(p.st, { ending: 'killed', endClose: true, endWhy: 'Kill closed both legs', retryAt: 0 });
      this.save(p);
    }
  }

  /**
   * The process is stopping: pull the entries Flume watches (a scalp's limit, a TWAP slice) so none fills with nobody
   * here to place its stop. The stop losses and take profits stay: they are what protects a position meanwhile.
   */
  async shutdown() {
    this.stopping = true;
    const v = this.venue();
    if (!v?.connected()) return;
    // Entries, and a Liquidity Bot's resting orders: nobody would refill, shed or cap them. The next start lays them again.
    const resting = () => this.running().flatMap((p) => [p.st.entryKey, p.st.liq?.shedKey, ...(p.st.liq?.orders ?? []).map((o) => o.key)]).filter((k): k is string => Boolean(k) && v.working(k!));
    const pull = () => Promise.allSettled(resting().map((k) => v.cancelOrder(k)));
    await pull();
    if (this.sending.size) {
      // One on its way could not be pulled: it may rest by now, or have filled, with its position a moment behind.
      await Promise.allSettled(this.sending);
      await pull();
      await new Promise((r) => setTimeout(r, SETTLE_MS));
    }
    for (const p of this.running()) {
      const snap = this.feed.snapshot(p.input.sym);
      if (p.input.kind === 'neutral' || unstarted(p) || !snap || !this.held(p, v)) continue;
      if (p.st.scalp) Object.assign(p.st, { slPrice: p.st.scalp.sl, tpPrice: p.st.scalp.tp });
      this.protect(p, v, snap);
    }
    await Promise.allSettled(this.sending);
  }

  /** Bot analytics: this account's last `limit` plans, from what each saved, ranked. */
  botRows(limit = 200): BotRow[] {
    const rows = db.prepare('select id, kind, sym, input, state, status, outcome, target_size, created_at, ended_at from plans where user_id = ? order by id desc limit ?')
      .all(this.userId, limit) as { id: number; kind: PlanInput['kind']; sym: string; input: string; state: string; status: PlanStatus; outcome: PlanOutcome | null; target_size: number; created_at: number; ended_at: number | null }[];
    return rows.map((r) => {
      const input = JSON.parse(r.input) as PlanInput;
      const st = JSON.parse(r.state) as Partial<PlanState>;
      const live = this.plans.get(r.id);
      // A running plan's open position counts at the mark; an ended one has only what it realized.
      const unreal = live && live.status !== 'done' ? this.view(live).unrealizedUsd : 0;
      const filled = st.filled ?? 0;
      const pnlUsd = input.kind === 'neutral'
        ? (live && live.status !== 'done' ? this.view(live).neutral?.pnlUsd ?? 0 : (st.realized ?? 0) - (st.fees ?? 0) + (st.hlRealized ?? 0) - (st.hlFees ?? 0) + (st.fundingUsd ?? 0))
        : (st.realized ?? 0) - (st.fees ?? 0) + unreal;
      const volumeUsd = input.kind === 'liquidity' ? st.liq?.volumeUsd ?? 0 : ((st.cost ?? 0) + (st.closed ?? 0) * (filled ? (st.cost ?? 0) / filled : 0)) * (input.kind === 'neutral' ? 2 : 1);
      const exec = input.kind === 'twap' ? twapExecOf(input, st) : null;
      const makerPct = filled > 0 && input.kind !== 'liquidity' ? (100 * (st.makerSize ?? 0)) / filled : null;
      const costBps = exec ? exec.arrivalBps + exec.feeBps : null;
      const completionPct = input.kind === 'twap' && r.target_size > 0 ? Math.min(100, (100 * filled) / r.target_size) : null;
      return {
        id: r.id, kind: input.kind, sym: r.sym, status: r.status, outcome: r.outcome, createdAt: r.created_at, endedAt: r.ended_at,
        pnlUsd, volumeUsd, makerPct, costBps, completionPct, score: volumeUsd > 0 ? executionScore({ costBps, makerPct, completionPct }) : null,
      };
    });
  }

  views(): PlanView[] {
    return [...this.plans.values()].sort((a, b) => Number(a.status === 'done') - Number(b.status === 'done') || b.id - a.id).slice(0, 12).map((p) => this.view(p));
  }

  // ---- one step of one plan ----
  /** Set by the runner: starts a plan again with the market maker's markets and margin taken into account (repeatDaily). */
  again?: (input: PlanInput) => PlanView;

  private step(p: Plan, now: number) {
    const v = this.venue();
    const snap = this.feed.snapshot(p.input.sym);
    // Scheduled: nothing happens before its time; at it, the plan starts as if created then. (A TWAP: startDue.)
    if (p.st.scheduledFor != null) {
      if (now < p.st.scheduledFor) return void (p.st.note = 'Waiting for its start time.'); // the page shows when, on the user's own clock
      if (!v?.connected() || !snap) return;
      p.createdAt = now;
      saveStart.run(now, p.id);
      Object.assign(p.st, { scheduledFor: null, note: '' });
      this.save(p);
    }
    if (!v?.connected() || !snap) return;
    // Perpl reports a fill and its position separately: decide nothing about the position until both are in.
    if (v.settling?.()) return;
    if (p.input.kind === 'trade') return this.scalpStep(p, p.input, v, snap, now);
    if (p.input.kind === 'neutral') return this.neutralStep(p, p.input, v, snap, now);
    if (p.input.kind === 'liquidity') return this.liquidityStep(p, p.input, v, snap, now);
    this.twapStep(p, p.input, v, snap, now);
  }

  // ---- Liquidity Bot: resting orders both sides, refilled, inside an exposure cap, in cycles ----
  private liquidityStep(p: Plan, input: LiquidityInput, v: Venue, snap: MarketSnapshot, now: number) {
    const st = p.st;
    const spec = this.feed.specs()[input.sym];
    if (!spec || snap.bestBid == null || snap.bestAsk == null) return;
    const L = (st.liq ??= { runsDone: 0, cycleEnds: now + input.cycleHours * 3_600_000, center: null, orders: [], fills: {}, shedKey: null, volumeUsd: 0 });
    p.status = 'open';
    // With a fill not booked yet it only ends (its loss limit, its time, the user): nothing new is laid, nothing concluded.
    const behind = this.unbooked.has(input.sym);
    if (!behind) L.orders = L.orders.filter((o) => v.working(o.key));
    if (L.shedKey && !v.working(L.shedKey)) L.shedKey = null;
    const pos = v.position(input.sym);
    const posUsd = pos.size * snap.mark;
    const pnl = st.realized - st.fees + (pos.size ? pos.size * (snap.mark - pos.entryPrice) : 0);
    // An order whose cancel the venue refused still rests: it is kept, and tried again. `close`: the position does not wait
    // for that, and what such an order fills meanwhile is closed at the next try.
    const pull = (close = false) => this.run(p, Promise.allSettled([...L.orders.map((o) => o.key), ...(L.shedKey ? [L.shedKey] : [])].map((k) => v.cancelOrder(k))).then(async (sent) => {
      L.orders = L.orders.filter((o) => v.working(o.key));
      if (L.shedKey && !v.working(L.shedKey)) L.shedKey = null;
      if (sent.every((r) => r.status === 'fulfilled')) return;
      Object.assign(st, { retryAt: Date.now() + 3_000, note: 'The exchange did not take an order off the book. Trying again.' });
      if (close) await this.closeNow(p, v, EXIT_SLIP_BPS * 2);
    }));
    // The loss limit ends it; the last cycle ending ends it; both close what it holds.
    const ending = pnl <= -(input.marginUsd * input.lossLimitPct) / 100 ? 'stop_loss' : now >= L.cycleEnds && L.runsDone + 1 >= input.runs ? 'expired' : null;
    // Kept: closing it can leave a result just inside the limit, which must not start it again.
    if (ending && !st.ending) Object.assign(st, { ending, endClose: true });
    if (st.ending) {
      if (L.orders.length || L.shedKey) return pull(Boolean(ending) || st.endClose);
      if (pos.size !== 0 && (ending || st.endClose)) return void (st.retryAt = now + 3_000, this.run(p, this.closeNow(p, v, EXIT_SLIP_BPS * 2)));
      if (behind) return;
      const why = st.ending === 'cancelled' ? `Stopped by you${pos.size ? `, leaving its ${input.sym} position open` : ''}.` : st.ending === 'closed' ? 'Stopped and closed by you.' : st.ending === 'stop_loss' ? `Its loss reached ${input.lossLimitPct}% of the margin.` : `All ${input.runs} cycle${input.runs > 1 ? 's' : ''} done.`;
      return this.end(p, st.ending, `${why} ${usd(L.volumeUsd, 0)} traded, ${pnl >= 0 ? 'made' : 'lost'} ${usd(Math.abs(pnl), 2)}.`);
    }
    if (behind) return;
    if (now >= L.cycleEnds) {
      // A cycle over: the orders come down, and the next one lays them again with its refills renewed.
      Object.assign(L, { runsDone: L.runsDone + 1, cycleEnds: now + input.cycleHours * 3_600_000, fills: {}, center: null });
      st.note = `Cycle ${L.runsDone} of ${input.runs} done; starting the next.`;
      return pull();
    }
    // Flume was away for long (standDown): it lays nothing new by itself, and ends once it holds nothing.
    if (L.away) {
      if (L.orders.length || L.shedKey) return pull();
      if (pos.size === 0) return this.end(p, 'cancelled', AWAY_NOTE);
      return void (st.note = 'Flume was away for over an hour, so it lays no new orders. Its loss limit still watches what it holds: stop it, or stop and close.');
    }
    const mid = snap.mid ?? (snap.bestBid + snap.bestAsk) / 2;
    // Re-centred once the mid has moved by half a grid step (levels: a quarter of the nearest depth): never a stale ladder.
    const moveBps = input.mode === 'grid' ? (input.stepBps ?? 20) / 2 : Math.max(2, (Math.min(...(input.depthsPct ?? [0.1])) * 100) / 4);
    if (L.center == null || Math.abs(mid / L.center - 1) * 1e4 > moveBps) {
      L.center = null; // until every old order is off: a new ladder beside one would double it
      if (L.orders.length) return pull();
      L.center = mid;
    }
    const c = L.center;
    const cap = input.maxExposureUsd;
    const shedAt = ((input.shedAtPct ?? 80) / 100) * cap, shedTo = ((input.shedToPct ?? 50) / 100) * cap;
    const shedding = Math.abs(posUsd) >= shedAt;
    // What a side would leave it holding if every order there filled at once: one fast move can do that. Its position (as a
    // resting shed order will leave it) and all that rests on that side count toward the cap.
    const after = L.shedKey ? Math.sign(posUsd) * Math.min(Math.abs(posUsd), shedTo) : posUsd;
    const worst = (side: Side) => L.orders.reduce((a, o) => a + (o.side === side ? (o.size ?? input.sizeUsd / o.price) * o.price : 0), side === 'bid' ? after : -after);
    // Half a percent of room: sizes are rounded, and what it holds is worth a little more or less every second.
    const full = (side: Side) => worst(side) + input.sizeUsd > cap * 1.005 || (shedding && (side === 'bid') === posUsd > 0);
    const want: { slot: string; side: Side; price: number }[] = [];
    if (input.mode === 'levels') {
      (input.depthsPct ?? []).forEach((d, i) => {
        for (const side of ['bid', 'ask'] as const) {
          const slot = `${side}:${i}`;
          if ((L.fills[slot] ?? 0) > (input.refills ?? 0)) continue; // used up this cycle
          want.push({ slot, side, price: c * (1 + ((side === 'bid' ? -1 : 1) * d) / 100) });
        }
      });
    } else {
      const lean = Math.round(input.lean ?? 0);
      const n = input.perSide ?? 3;
      const count = { bid: posUsd > 0 ? Math.max(0, n - lean) : posUsd < 0 ? n + lean : n, ask: posUsd < 0 ? Math.max(0, n - lean) : posUsd > 0 ? n + lean : n };
      for (const side of ['bid', 'ask'] as const) {
        for (let k = 1; k <= count[side]; k++) {
          const jitter = 1 + ((Math.random() * 2 - 1) * (input.jitterPct ?? 0)) / 100;
          want.push({ slot: `${side}:${k}`, side, price: c * (1 + ((side === 'bid' ? -1 : 1) * k * (input.stepBps ?? 20) * jitter) / 1e4) });
        }
      }
    }
    // More rests than the cap leaves room for (the position shrank under the other side's orders): the furthest comes off.
    const over = L.orders.filter((o) => worst(o.side) > cap * 1.01).sort((a, b) => Math.abs(b.price - c) - Math.abs(a.price - c))[0];
    if (over) return this.run(p, v.cancelOrder(over.key).then(() => void (L.orders = L.orders.filter((o) => v.working(o.key)))));
    // One request a step: post the first order missing, nearest the mid first.
    const open = want.filter((w) => !L.orders.some((o) => o.slot === w.slot));
    const missing = open.filter((w) => !full(w.side)).sort((a, b) => Math.abs(a.price - c) - Math.abs(b.price - c));
    // Shedding: a reduce-only order at the touch for what is over the shed target, before any new order.
    if (shedding && !L.shedKey && pos.size !== 0) {
      const size = floorTo(Math.min(Math.abs(pos.size), (Math.abs(posUsd) - shedTo) / snap.mark), spec.sizeStep);
      if (size >= spec.sizeStep) {
        const side: Side = pos.size > 0 ? 'ask' : 'bid';
        const price = side === 'ask' ? snap.bestAsk : snap.bestBid;
        st.note = `Over ${input.shedAtPct ?? 80}% of the exposure cap: working the position down to ${input.shedToPct ?? 50}%.`;
        return this.run(p, this.post(p, v, { sym: input.sym, side, size, leverage: input.leverage, price, postOnly: true, close: true }).then((k) => {
          L.shedKey = k;
        }, () => {}));
      }
    }
    const w = missing[0];
    if (!w) return void (st.note = st.note || `${L.orders.length} orders resting, cycle ${L.runsDone + 1} of ${input.runs}.${open.length ? ' More could pass the exposure cap.' : ''}`);
    const price = toTick(w.price, spec.priceTick);
    // Post-only never crosses: a level the book has moved through waits for the re-centre.
    if (w.side === 'bid' ? price >= snap.bestAsk : price <= snap.bestBid) return;
    const size = floorTo(input.sizeUsd / price, spec.sizeStep);
    if (size < spec.sizeStep || (spec.minNotionalUsd && size * price < spec.minNotionalUsd)) return;
    st.note = '';
    this.run(p, this.post(p, v, { sym: input.sym, side: w.side, size, leverage: input.leverage, price, postOnly: true }).then((k) => {
      if (v.working(k)) L.orders.push({ key: k, slot: w.slot, side: w.side, price, size });
    }, (e) => {
      if (!(e instanceof VenueError && e.code === 'crosses_book')) st.note = `An order was refused (${e instanceof Error ? e.message : e}). Retrying.`;
      st.retryAt = Date.now() + 3_000;
    }));
  }

  // ---- Agentic Trade: a scalping session ----
  private scalpStep(p: Plan, input: TradeInput, v: Venue, snap: MarketSnapshot, now: number) {
    const st = p.st;
    const frameMs = FRAME_SEC[input.frame] * 1000;
    const held = this.held(p, v);
    const pos = v.position(input.sym);
    const pnl = st.realized - st.fees + (held ? pos.size * (snap.mark - pos.entryPrice) : 0);
    const lossLimit = (input.marginUsd * input.lossLimitPct) / 100;
    const target = input.profitTargetPct != null ? (input.marginUsd * input.profitTargetPct) / 100 : null;
    const entryOpen = Boolean(st.entryKey && v.working(st.entryKey));
    if (!held && this.unbooked.has(input.sym)) return;

    // A scalp that went flat: book its result before anything else.
    if (st.scalp?.filledAt != null && !held) {
      const result = st.realized - st.fees - (st.scalp.from.realized - st.scalp.from.fees);
      st.scalps++;
      if (result > 0) st.wins++;
      else st.losses++;
      st.note = `Scalp ${st.scalps} ${result >= 0 ? 'made' : 'lost'} ${usd(Math.abs(result), 2)}${st.exitBy === 'tp' ? ' at its target' : st.exitBy === 'sl' ? ' at its stop' : ''}.`;
      Object.assign(st, { scalp: null, slPrice: null, tpPrice: null, exitBy: null, cooldownUntil: now + frameMs, slSlipBps: EXIT_SLIP_BPS });
      p.status = 'waiting';
      return this.run(p, this.cancelExits(p, v));
    }

    // The session's own limits, shares of the margin, and its time.
    if (!st.ending) {
      if (pnl <= -lossLimit) Object.assign(st, { ending: 'stop_loss', endClose: true });
      else if (target != null && pnl >= target) Object.assign(st, { ending: 'take_profit', endClose: true });
      else if (now >= p.createdAt + input.expiryHours * 3_600_000) Object.assign(st, { ending: 'expired', endClose: true });
    }
    if (st.ending) {
      if (entryOpen) return this.run(p, v.cancelOrder(st.entryKey!).then(() => void (st.entryKey = null)));
      if (held && st.endClose) {
        st.retryAt = now + 3_000;
        st.note = 'Session over: closing the open scalp.';
        return this.run(p, this.closeNow(p, v, EXIT_SLIP_BPS * 2));
      }
      // A plain Stop: the scalp in progress runs to its own target or stop, then the session ends.
      if (held) return this.protect(p, v, snap);
      if (st.scalp?.filledAt === null && now - (st.landedAt ?? 0) < LANDING_MS) return; // an entry just answered: its fill may be a moment behind
      return this.run(p, this.cancelExits(p, v).then(() => this.endSession(p, pnl)));
    }

    if (held) {
      // A position with no scalp on record (a restart mid-fill): adopt it with the last range seen, or a fifth of a percent.
      if (!st.scalp) {
        const range = st.lastAtr ?? pos.entryPrice * 0.002;
        const ex = scalpExits(input.bias, pos.entryPrice, range);
        st.scalp = { entry: pos.entryPrice, tp: ex.tp, sl: ex.sl, size: Math.abs(pos.size), why: 'Position found on restart', signalAt: now, filledAt: now, from: { realized: st.realized, fees: st.fees } };
      }
      st.scalp.filledAt ??= now;
      Object.assign(st, { slPrice: st.scalp.sl, tpPrice: st.scalp.tp });
      p.status = 'open';
      // A scalp that has not worked within its bars is closed: holding it would make it a swing trade.
      if (now - st.scalp.filledAt > SCALP_MAX_BARS * frameMs) {
        st.note = `Time stop: the scalp had not reached its target after ${SCALP_MAX_BARS} ${input.frame} bars.`;
        st.retryAt = now + 3_000;
        return this.run(p, this.closeNow(p, v, EXIT_SLIP_BPS * 2));
      }
      return this.protect(p, v, snap);
    }

    // Entries are taken at market and never rest: one found working (left by an earlier version) is pulled.
    if (entryOpen) return this.run(p, v.cancelOrder(st.entryKey!).then(() => void Object.assign(st, { entryKey: null, scalp: null })));
    // A market entry that found nothing to take: its moment has passed. A few seconds' grace for a fill still on its way.
    if (st.scalp && st.scalp.filledAt == null && now - st.scalp.signalAt > 5_000) st.scalp = null;
    if (st.scalp) return;
    p.status = 'waiting';
    // Paused by the user: the session's limits and its time still run, but no new scalp starts.
    if (st.userPaused) return void (st.note = 'Paused by you: no new scalp until you resume it.');

    if (now - st.readAt > READ_EVERY_MS) return this.run(p, this.read(p, now));
    const mode = scalpMode(input.bias, marketRead(st.d1, st.h4));
    if (mode !== 'follow') {
      st.note = `D1 ${TREND_LABEL[st.d1].toLowerCase()}, H4 ${TREND_LABEL[st.h4].toLowerCase()}: waiting until both point ${input.bias === 'long' ? 'up' : 'down'}, your side.`;
      return;
    }
    if (now < st.cooldownUntil) return;
    this.run(p, this.trigger(p, input, v, mode, lossLimit, now));
  }

  private async read(p: Plan, now: number) {
    const r = await readMarket(this.feed, p.input.sym);
    Object.assign(p.st, { d1: r.d1, h4: r.h4, readAt: now });
  }

  /** On each newly closed trigger bar: look for the setup and, on one, enter at market, sized to the loss limit left. */
  private async trigger(p: Plan, input: TradeInput, v: Venue, mode: ScalpMode, lossLimit: number, now: number) {
    const st = p.st;
    const bars = await barsOf(this.feed, input.sym, FRAME_SEC[input.frame], 80, 5_000);
    // A kill, a stop or a pause came while the bars were on their way.
    if (p.status === 'done' || this.stopping || st.ending || st.userPaused) return;
    const last = bars[bars.length - 1];
    // Once per closed bar: what it showed stays the note until the next one.
    if (!last || last.t <= st.lastBarT) return;
    st.lastBarT = last.t;
    st.note = `Watching the ${input.frame} chart for ${input.bias === 'long' ? `a dip (a close ${SCALP_DIP_ATR} bar ranges under the 20-bar average) to buy` : `a bounce (a close ${SCALP_DIP_ATR} bar ranges over the 20-bar average) to sell`}.`;
    const sig = scalpSignal(bars, input.bias, mode);
    if (!sig) return;
    const long = input.bias === 'long';
    const snap = this.feed.snapshot(input.sym);
    const spec = this.feed.specs()[input.sym];
    // Taken at market: a resting entry only filled when the price came back through it, and missed the moves that ran.
    const price = long ? snap?.bestAsk : snap?.bestBid;
    if (!snap || !spec || price == null) return;
    let size = sizeFor(input.marginUsd * input.leverage, price, spec);
    const liq = liquidationAt(input.bias, price, size, input.leverage, spec);
    const ex = scalpExits(input.bias, price, sig.atr, STOP_SHARE_OF_LIQ * Math.abs(price - liq));
    // A target the fees would eat is no scalp: on a quiet market or a short timeframe the setup is skipped.
    const fees = (price * 2 * spec.takerFeeBps) / 1e4;
    if (Math.abs(ex.tp - price) < SCALP_MIN_TARGET_FEES * fees) {
      st.note = `${sig.why}, but skipped: a ${((Math.abs(ex.tp - price) / price) * 100).toFixed(3)}% target does not clear the ${((fees / price) * 100).toFixed(3)}% of fees ${SCALP_MIN_TARGET_FEES} times. A longer timeframe gives it room.`;
      return;
    }
    // One scalp may lose at most the loss limit left: its stop distance plus fees, times its size.
    const stopDist = Math.abs(price - ex.sl);
    const perUnit = stopDist + fees;
    const left = Math.min(lossLimit, lossLimit + st.realized - st.fees);
    if (size * perUnit > left) size = sizeFor((left / perUnit) * price, price, spec);
    if (!(size >= spec.sizeStep)) {
      Object.assign(st, { ending: 'stop_loss', endClose: true, note: 'The loss limit left is too small for another scalp.' });
      return;
    }
    st.lastAtr = sig.atr;
    st.scalp = { entry: price, tp: toTick(ex.tp, spec.priceTick), sl: toTick(ex.sl, spec.priceTick), size, why: sig.why, signalAt: now, filledAt: null, from: { realized: st.realized, fees: st.fees } };
    p.status = 'entering';
    st.note = `${sig.why}: ${long ? 'buying' : 'selling'} ${size} near ${price}.`;
    try {
      await this.send(p, v, { sym: input.sym, side: long ? 'bid' : 'ask', size, leverage: input.leverage, slippageBps: ENTRY_SLIP_BPS }, 'entry');
    } catch (e) {
      if ((p.status as PlanStatus) === 'done') return;
      Object.assign(st, { scalp: null, entryKey: null });
      p.status = 'waiting';
      st.note = `The entry was refused: ${e instanceof Error ? e.message : e}`;
    }
  }

  private endSession(p: Plan, pnl: number) {
    const st = p.st;
    const how = st.ending ?? 'closed';
    const why = how === 'stop_loss' ? 'Session loss limit reached' : how === 'take_profit' ? 'Session target reached' : how === 'expired' ? 'Session time over' : OUTCOME_LABEL[how];
    this.end(p, how, `${why}: ${pnl >= 0 ? '+' : '-'}${usd(Math.abs(pnl), 2)} after ${st.scalps} scalp${st.scalps === 1 ? '' : 's'} (${st.wins} won).`);
  }

  // ---- Delta Neutral: this venue against the hedge venue (another of the user's accounts, same mode) ----
  /**
   * Waits until the pair earns the user's minimum, now and on average over the last 24 hours, and both books hold a chunk
   * near the price. Then enters this venue in chunks and hedges each fill on the hedge venue at once,
   * then holds both legs with the band resting as stops on both venues. It closes both when the carry stays under the exit
   * rate, the loss limit or the band is reached, either leg closes on its own, or the time is up.
   */
  private neutralStep(p: Plan, input: NeutralInput, v: Venue, snap: MarketSnapshot, now: number) {
    const st = p.st;
    const h = this.hedge(input.hedgeVenue);
    const A = VENUES[this.venueId].name, B = VENUES[input.hedgeVenue].name;
    const own = v.position(input.sym).size;
    // Not connected, or an order there whose outcome is not known yet: size nothing from a stale position.
    if (!h?.connected() || !h.synced(input.sym)) return this.neutralBlind(p, input, v, h, own, snap, now);
    if (st.blindTold) this.alert('info', `${input.sym} Delta Neutral: ${B} can be reached again.`, 'push');
    const leg = h.position(input.sym);
    Object.assign(st, { blindSince: null, blindTold: '', hedgeSize: leg.size, hedgeEntry: leg.entryPrice });
    // the hedge venue's numbers gone stale (its API down or rate limited): a pair that holds a leg, or is closing, still
    // watches its exits, with this venue's price standing in for the hedge venue's. Nothing new is entered or hedged meanwhile.
    const fresh = h.market(input.sym);
    const holding = st.ending != null || p.status === 'open' || own !== 0 || h.position(input.sym).size !== 0;
    const hm = fresh ?? (holding ? h.market(input.sym, Infinity) : null);
    const spec = this.feed.specs()[input.sym];
    if (!hm || !spec) return void (st.note = `Waiting for ${B} prices.`);
    const theirs = h.position(input.sym).size;
    const hedgeStep = hm.sizeStep;
    const minUsd = Math.max(hm.minNotionalUsd ?? 0, NEUTRAL_RULES.minOrderUsd);
    const hedgeMark = fresh ? hm.mid ?? hm.mark : snap.mark;
    const venueHourly = hourlyOf(snap.fundingRate, spec.fundingIntervalSec ?? 3600);
    const apr = aprOf(carryHourly(input.bias, venueHourly, hm.fundingHourly));
    // Funding as both venues charge it: a long pays the rate on its notional, a short receives it.
    if (st.fundAt) st.fundingUsd += ((now - st.fundAt) / 3_600_000) * (-own * snap.mark * venueHourly - theirs * hedgeMark * hm.fundingHourly);
    // The carry, read each hour (the last 30 days of it).
    if ((own || theirs) && (!st.carry?.length || now - st.carry[st.carry.length - 1].t >= 3_600_000)) (st.carry ??= []).push({ t: now, usd: st.fundingUsd }), st.carry.length > 720 && st.carry.shift();
    st.fundAt = now;
    const pnl = this.neutralPnl(p, v, h, snap.mark, hedgeMark);
    const venueHeld = Math.abs(own) >= spec.sizeStep / 2;
    const hedgeHeld = Math.abs(theirs) >= hedgeStep / 2;
    const crossed = st.bandUp != null && st.bandDown != null && (snap.mark >= st.bandUp || snap.mark <= st.bandDown);

    // A protective stop that could not be placed asks for the pair to close.
    if (st.closing && !st.ending) Object.assign(st, { ending: 'failed', endWhy: `A stop loss could not be placed on ${A}` });
    // One leg closed by itself while the pair was open: a band stop fired, a liquidation, or the user by hand.
    // Not while a hedge is being retried: that leg is missing because Flume has not placed it yet.
    if (!st.ending && p.status === 'open' && venueHeld !== hedgeHeld && st.hedgeFails === 0) {
      const which = venueHeld ? B : A;
      Object.assign(st, { ending: crossed ? 'stop_loss' : 'closed', endWhy: `The ${which} leg closed${crossed ? ' at the band' : ' on its own'}` });
      this.alert('warn', `${input.sym} Delta Neutral: the ${which} leg closed${crossed ? ' at the band' : ' on its own'}. Closing the other leg.`);
    }
    // Both closed by themselves (the band's stops on both venues, or the user on both): nothing is left to close.
    if (!st.ending && p.status === 'open' && !venueHeld && !hedgeHeld) Object.assign(st, { ending: crossed ? 'stop_loss' : 'closed', endWhy: `Both legs closed${crossed ? ' at the band' : ' on their own'}` });
    if (!st.ending) {
      const lossLimit = (input.marginUsd * input.lossLimitPct) / 100;
      if (pnl <= -lossLimit) Object.assign(st, { ending: 'stop_loss', endWhy: 'Loss limit reached' });
      else if (now >= p.createdAt + input.expiryHours * 3_600_000) Object.assign(st, { ending: 'expired', endWhy: 'Time is up' });
      else if (crossed) Object.assign(st, { ending: 'stop_loss', endWhy: 'The price reached the band, near a leg\'s liquidation' });
      // The carry is only known from fresh funding: the exit rate waits for it.
      else if (fresh && p.status === 'open' && input.entryMode !== 'now' && apr < input.exitAprPct) {
        st.belowSince ??= now;
        if (now - st.belowSince >= NEUTRAL_RULES.exitConfirmMin * 60_000) Object.assign(st, { ending: 'closed', endWhy: `Funding turned: the pair earned under ${input.exitAprPct}% a year for ${NEUTRAL_RULES.exitConfirmMin} minutes` });
      } else if (fresh) st.belowSince = null;
    }
    if (st.ending) return this.neutralClose(p, input, v, h, own, theirs, pnl, now, spec.sizeStep, hedgeStep, hedgeMark);
    if (!fresh) return void (st.note = `${B} prices are stale: watching the loss limit and band from ${A}'s price until they are back.`);

    // The hedge follows this venue, fill by fill: the hedge venue holds the opposite of whatever this venue holds.
    const diff = -own - theirs;
    const hedgeSize = Number((Math.round(Math.abs(diff) / hedgeStep) * hedgeStep).toFixed(hm.szDecimals));
    if (hedgeSize < hedgeStep / 2) st.hedgeFails = 0; // matched, by an order that seemed to have failed too
    const buy = diff > 0;
    const reduceOnly = theirs !== 0 && (buy ? theirs < 0 : theirs > 0) && hedgeSize <= Math.abs(theirs) + hedgeStep / 2;
    // the hedge venue refuses an order under its minimum: a smaller gap (a partly filled chunk) waits for the next chunk, and
    // what is left of it once the pair is open stays unhedged, a few dollars at most.
    const underMin = !reduceOnly && hedgeSize * hedgeMark < minUsd * 1.05;
    if (hedgeSize >= hedgeStep / 2 && underMin && p.status === 'entering') st.note = `Waiting for the next chunk: ${hedgeSize} ${input.sym} is under ${B}'s ${usd(minUsd, 0)} minimum order.`;
    if (hedgeSize >= hedgeStep / 2 && !underMin && now >= st.hedgeRetryAt) {
      st.note = `Hedging on ${B}: ${buy ? 'buying' : 'selling'} ${hedgeSize} ${input.sym}.`;
      return this.run(p, h.order({ sym: input.sym, buy, size: hedgeSize, leverage: input.leverage, slippageBps: NEUTRAL_RULES.hedgeSlipBps, reduceOnly }).then((f) => {
        if (f.size > 0) st.hedgeFails = 0;
        else throw new Error('nothing filled within the slippage limit');
      }).catch((e) => {
        st.hedgeFails++;
        st.hedgeRetryAt = Date.now() + 3_000;
        const why = e instanceof Error ? e.message : String(e);
        st.note = `The hedge did not go through (${why}). Retrying.`;
        if (st.hedgeFails === 2) this.alert('warn', `${input.sym} Delta Neutral: the ${B} hedge did not go through (${why}). Retrying.`);
        // Fail closed: a pair never stays one-legged for long.
        if (st.hedgeFails >= HEDGE_MAX_FAILS) {
          this.alert('critical', `${input.sym} Delta Neutral: the ${B} hedge failed ${HEDGE_MAX_FAILS} times (${why}). Closing both legs.`);
          Object.assign(st, { ending: 'failed', endWhy: `The ${B} hedge failed (${why})` });
        }
      }));
    }

    if (p.status === 'waiting') {
      // Two legs straight away (entryMode now) do not ask what funding pays.
      if (input.entryMode !== 'now' && apr < input.minAprPct) return void (st.note = `Waiting: the pair earns ${apr.toFixed(1)}% a year now, under your ${input.minAprPct}%.`);
      const vm = hedgeMarketOf(this.feed, input.sym);
      if (input.entryMode !== 'now') {
        const day = dayApr(input.bias, vm?.fundingDayHourly ?? null, hm.fundingDayHourly);
        if (day == null) return void (st.note = `Waiting for the last 24 hours of funding on ${A} and ${B}.`);
        if (day < input.minAprPct) return void (st.note = `Waiting: the pair earns ${apr.toFixed(1)}% a year now but averaged ${day.toFixed(1)}% over the last 24 hours, under your ${input.minAprPct}%.`);
      }
      // Only before the first chunk: a pair that has begun carries on, since its band rests on the venues once it is in.
      const thin = thinBook(input, p.targetSize * snap.mark, { name: A, room: vm?.roomUsd ?? null }, { name: B, room: hm.roomUsd });
      if (thin) return void (st.note = `Waiting: ${thin}.`);
      Object.assign(st, { chunksDone: 0, nextChunkAt: now });
      p.status = 'entering';
    }
    if (p.status === 'entering') {
      const step = pairStep(spec, hm);
      const left = p.targetSize - Math.abs(own);
      const chunks = neutralChunks(p.targetSize * snap.mark);
      // Done: the size is in, what is left is under the smallest chunk, or this venue's book would not give more after three
      // rounds of chunks.
      if (left < step || (venueHeld && left * snap.mark < NEUTRAL_MIN_CHUNK_USD) || st.chunksDone >= chunks * 3) {
        if (!venueHeld) return this.end(p, 'failed', `Nothing filled on ${A}: its book had nothing to take within the slippage limit.`);
        const venueUsd = Math.abs(own) * snap.mark;
        if (!hedgeHeld && venueUsd < minUsd * 1.05) {
          Object.assign(st, { ending: 'failed', endWhy: `${A} filled only ${usd(venueUsd, 2)}, under ${B}'s ${usd(minUsd, 0)} minimum, so it could not be hedged` });
          return;
        }
        p.status = 'open';
        this.save(p);
        this.alert('info', `${this.nameOf(p)}: both legs are open, earning ${apr.toFixed(1)}% a year now.`, 'push');
      } else {
        if (now < st.nextChunkAt) return;
        let chunk = Math.min(left, Math.ceil(p.targetSize / chunks / step - 1e-9) * step);
        // No tail under the minimum: the last chunk takes it.
        if ((left - chunk) * snap.mark < NEUTRAL_MIN_CHUNK_USD) chunk = left;
        const size = Number((Math.floor(chunk / step + 1e-9) * step).toPrecision(12));
        st.chunksDone++;
        // Spread over entryMinutes when set: its chunks evenly apart, never closer than the usual gap.
        st.nextChunkAt = now + Math.max(NEUTRAL_RULES.chunkGapSec * 1000, input.entryMinutes ? (input.entryMinutes * 60_000) / chunks : 0);
        st.note = `Entering: chunk ${st.chunksDone}, ${input.bias === 'long' ? 'buying' : 'selling'} ${size} ${input.sym} on ${A} at ${apr.toFixed(1)}% a year.`;
        return this.place(p, v, { sym: input.sym, side: input.bias === 'long' ? 'bid' : 'ask', size, leverage: input.leverage, slippageBps: ENTRY_SLIP_BPS }, 'entry', (err) => {
          st.note = `A ${A} chunk was refused (${err}). Retrying.`;
          st.retryAt = Date.now() + 5_000;
        });
      }
    }

    // Open: the band rests as stops on both venues, at the same prices, so the pair closes together with nobody watching.
    if (!venueHeld || !hedgeHeld) return;
    if (st.bandUp == null || st.bandDown == null) {
      const pos = v.position(input.sym);
      const hp = h.position(input.sym);
      const venueLiq = liquidationAt(input.bias, pos.entryPrice, Math.abs(own), input.leverage, spec);
      const hedgeLiq = hedgeLiquidation(input.bias === 'short', hp.entryPrice || hedgeMark, input.leverage, hm);
      const b = neutralBand(input.bias, pos.entryPrice, venueLiq, hedgeLiq);
      st.bandUp = toTick(b.bandUp, spec.priceTick);
      st.bandDown = toTick(b.bandDown, spec.priceTick);
    }
    const long = input.bias === 'long';
    st.slPrice = long ? st.bandDown : st.bandUp;
    st.tpPrice = long ? st.bandUp : st.bandDown;
    this.protect(p, v, snap);
    if (this.busy.has(p.id)) return;
    if (!h.bandResting(input.sym, Math.abs(theirs)) && now >= st.bandRetryAt) {
      const band = { up: st.bandUp!, down: st.bandDown!, size: Math.abs(theirs) };
      // Even when it went through, not again for a while: a band the venue does not list as resting is not re-placed every second.
      return this.run(p, this.setBand(p, h, band).then(() => void Object.assign(st, { bandFails: 0, bandRetryAt: Date.now() + 30_000 }), (e) => {
        st.bandFails++;
        st.bandRetryAt = Date.now() + 10_000;
        if (st.bandFails === 3) this.alert('warn', `${input.sym} Delta Neutral: the band stops could not be placed on ${B} (${e instanceof Error ? e.message : e}). Flume still watches the band itself.`);
      }));
    }
    if (!st.note.startsWith('Waiting') || p.status === 'open') st.note = '';
  }

  /** Close both legs at market, then pull what still rests on either venue and end the pair. */
  private neutralClose(p: Plan, input: NeutralInput, v: Venue, h: HedgeVenue, own: number, theirs: number, pnl: number, now: number, venueStep: number, hedgeStep: number, hedgeMark: number) {
    const st = p.st;
    const B = VENUES[input.hedgeVenue].name;
    if (st.entryKey && v.working(st.entryKey)) return this.run(p, v.cancelOrder(st.entryKey).then(() => void (st.entryKey = null)));
    const work: Promise<unknown>[] = [];
    if (Math.abs(own) >= venueStep / 2) work.push(this.closeNow(p, v, EXIT_SLIP_BPS * 2));
    if (Math.abs(theirs) >= hedgeStep / 2) {
      work.push(h.order({ sym: input.sym, buy: theirs < 0, size: Math.abs(theirs), leverage: input.leverage, slippageBps: EXIT_SLIP_BPS * 2, reduceOnly: true, refPrice: hedgeMark })
        .then((f) => {
          if (!(f.size > 0)) throw new Error('nothing filled within the slippage limit');
          st.closeFails = 0;
        })
        .catch((e) => {
          const why = e instanceof Error ? e.message : String(e);
          st.note = `Closing the ${B} leg: ${why}. Retrying.`;
          // this venue's leg is usually flat by now: the one left on the hedge venue is unhedged, so the user hears of it, once.
          if (++st.closeFails === HEDGE_MAX_FAILS) this.alert('critical', `${input.sym} Delta Neutral: the ${B} leg could not be closed after ${HEDGE_MAX_FAILS} tries (${why}). It is no longer hedged. Flume keeps trying; close it on ${B} if it stays open.`);
        }));
    }
    if (work.length) {
      st.retryAt = now + 3_000;
      if (!st.note.startsWith(`Closing the ${B}`)) st.note = 'Closing both legs.';
      return this.run(p, Promise.all(work));
    }
    this.run(p, Promise.all([this.cancelExits(p, v), this.setBand(p, h, null).then(() => true, () => false)]).then(([, off]) => {
      if (!off) {
        // A stop of the pair still rests there. Tried a few times more; then the user hears of it rather than a pair that never ends.
        st.bandOff = (st.bandOff ?? 0) + 1;
        if (st.bandOff < HEDGE_MAX_FAILS) return void Object.assign(st, { retryAt: Date.now() + 3_000, note: `Both legs are closed. Taking the last stops off ${B}.` });
        this.bandLeft(p, B);
      }
      const how = st.ending ?? 'closed';
      const why = st.endWhy ?? OUTCOME_LABEL[how];
      this.end(p, how, `${why}: ${pnl >= 0 ? '+' : '-'}${usd(Math.abs(pnl), 2)}, of which funding ${st.fundingUsd >= 0 ? '+' : '-'}${usd(Math.abs(st.fundingUsd), 2)}.`);
    }));
  }

  /** Put the pair's band on the hedge venue, or take it off (null). What rests there is saved as it changes, for a restart to find. */
  private setBand(p: Plan, h: HedgeVenue, band: HedgeBand | null): Promise<void> {
    return h.setBand(p.input.sym, band, p.st.hedgeBand, (resting) => {
      p.st.hedgeBand = resting;
      this.save(p);
    });
  }

  private bandLeft(p: Plan, B: string) {
    this.alert('warn', `${p.input.sym} Delta Neutral: both legs are closed, but a stop order of the pair may still rest on ${B}. Cancel it there, or it could close part of your next ${p.input.sym} position.`);
  }

  /**
   * The other leg cannot be read. For a moment that is a reconnect, or an order still being settled: only wait. After that
   * the leg here is looked after on its own: any part of it with no hedge is closed, and Close, the loss limit and the band
   * still close all of it. The pair stays until the other leg can be read, and closed. Its time running out does not count
   * here: past it a hedged pair is safe, one leg of it is not.
   */
  private neutralBlind(p: Plan, input: NeutralInput, v: Venue, h: HedgeVenue | null, own: number, snap: MarketSnapshot, now: number) {
    const st = p.st, sym = input.sym;
    const A = VENUES[this.venueId].name, B = VENUES[input.hedgeVenue].name;
    const up = h?.connected() ?? false;
    const theirs = Math.abs(st.hedgeSize);
    const step = this.feed.specs()[sym]?.sizeStep ?? 0;
    const held = Math.abs(own) >= step / 2;
    st.blindSince ??= now;
    st.retryAt = now + (up ? 2_000 : 5_000);
    const pnl = this.neutralPnl(p, v, h, snap.mark, snap.mark);
    const result = `${pnl >= 0 ? '+' : '-'}${usd(Math.abs(pnl), 2)}`;
    // Both legs are flat, and no order is out that could change that: nothing to wait for.
    if (!held && !theirs && (h?.synced(sym) ?? true)) {
      if (!st.ending && now >= p.createdAt + input.expiryHours * 3_600_000) Object.assign(st, { ending: 'expired', endWhy: 'Time is up' });
      const how = st.ending;
      // Its band still rests there: a reconnect gets a moment to take it off first.
      const left = Boolean(st.hedgeBand) && !up;
      if (how && left && now - st.blindSince >= BLIND_MS) this.bandLeft(p, B);
      if (how && !(left && now - st.blindSince < BLIND_MS)) return this.run(p, this.cancelExits(p, v).then(() => this.end(p, how, `${st.endWhy ?? OUTCOME_LABEL[how]}: ${result}.`)));
    }
    // Asked on the side: a connection that hangs must not hold up what follows.
    if (h) void (up ? h.refresh() : h.connect()).catch(() => {});
    if (now - st.blindSince < (up ? UNSURE_MS : BLIND_MS)) return void (st.note = `${st.ending ? 'Closing: waiting for' : up ? 'Waiting for the last order on' : 'Connecting to'} ${B}.`);

    if (!st.ending) {
      const crossed = st.bandUp != null && st.bandDown != null && (snap.mark >= st.bandUp || snap.mark <= st.bandDown);
      if (st.closing) Object.assign(st, { ending: 'failed', endWhy: `A stop loss could not be placed on ${A}` });
      else if (p.status === 'open' && !held && theirs) Object.assign(st, { ending: crossed ? 'stop_loss' : 'closed', endWhy: `The ${A} leg closed${crossed ? ' at the band' : ' on its own'}` });
      else if (held && pnl <= -(input.marginUsd * input.lossLimitPct) / 100) Object.assign(st, { ending: 'stop_loss', endWhy: 'Loss limit reached' });
      else if (held && crossed) Object.assign(st, { ending: 'stop_loss', endWhy: 'The price reached the band, near a leg\'s liquidation' });
    }
    const bare = Number((Math.round(Math.max(0, Math.abs(own) - theirs) / (step || 1e-9)) * (step || 1e-9)).toPrecision(12));
    const close = !held ? 0 : st.ending ? Math.abs(own) : bare * snap.mark >= NEUTRAL_MIN_CHUNK_USD ? bare : 0;
    const lost = up ? `${B} does not say what became of an order` : `Flume cannot reach ${B}`;
    const say = (told: 'down' | 'closing', severity: 'warn' | 'critical', text: string) => {
      if (st.blindTold === told) return;
      st.blindTold = told;
      this.alert(severity, `${sym} Delta Neutral: ${text}`);
    };
    if (st.ending) {
      const why = st.endWhy ?? OUTCOME_LABEL[st.ending];
      const left = theirs ? `the ${B} leg (${+theirs.toPrecision(6)} ${sym})` : `anything still open on ${B}`;
      say('closing', 'critical', `${why}, but ${lost}. ${close ? `The ${A} leg is being closed; ` : ''}${left} stays open with no hedge until Flume can close it. Close it on ${B} if you can.`);
      st.note = `${why}. ${lost}, so ${left} waits to be closed.`;
      if (!close && now - st.blindSince > LET_GO_MS) {
        this.alert('critical', `${sym} Delta Neutral: a day without ${B}. Flume has stopped waiting to close ${left}: check it there.`);
        return this.end(p, 'failed', `${why}. Flume could not close ${left}: check it there.`, true);
      }
    } else if (held || theirs) {
      say('down', close ? 'critical' : 'warn', `${lost}. ${close ? `${+close.toPrecision(6)} ${sym} on ${A} has no hedge there and is being closed.` : `The pair stays open and Flume watches its loss limit and band from ${A}.`} Check your ${B} key and account.`);
      st.note = `${lost}: watching the pair from ${A}.`;
    } else st.note = `Connecting to ${B}.`;
    if (close) this.run(p, this.closeNow(p, v, EXIT_SLIP_BPS * 2, close));
  }

  /** Both legs' results less both venues' fees, plus the funding earned. */
  private neutralPnl(p: Plan, v: Venue | null, h: HedgeVenue | null, mark: number | null, hedgeMark: number | null): number {
    const st = p.st;
    const pos = p.status !== 'done' && v ? v.position(p.input.sym) : null;
    const hp = p.status !== 'done' ? this.otherLeg(p, h) : null;
    const venueU = pos && mark ? pos.size * (mark - pos.entryPrice) : 0;
    const hedgeU = hp && hedgeMark ? hp.size * (hedgeMark - hp.entryPrice) : 0;
    return st.realized - st.fees + venueU + st.hlRealized - st.hlFees + hedgeU + st.fundingUsd;
  }

  private neutralView(p: Plan, input: NeutralInput): NeutralView {
    const st = p.st;
    const v = this.venue();
    const h = this.hedge(input.hedgeVenue);
    const snap = this.feed.snapshot(input.sym);
    const spec = this.feed.specs()[input.sym];
    const hm = h?.market(input.sym) ?? null;
    const live = p.status !== 'done';
    const venueSize = live && v ? v.position(input.sym).size : 0;
    const hp = live ? this.otherLeg(p, h) : null;
    const hedgeMark = hm ? hm.mid ?? hm.mark : null;
    const venueHourly = snap && spec ? hourlyOf(snap.fundingRate, spec.fundingIntervalSec ?? 3600) : null;
    const pnl = this.neutralPnl(p, v, h, snap?.mark ?? null, hedgeMark);
    return {
      hedgeVenue: input.hedgeVenue, hedgePaper: h?.paper ?? false, venueSize, hedgeSize: hp?.size ?? 0, hedgeEntry: hp?.size ? hp.entryPrice : null,
      deltaUsd: (venueSize + (hp?.size ?? 0)) * (snap?.mark ?? 0),
      venueAprPct: venueHourly != null ? aprOf(venueHourly) : null, hedgeAprPct: hm ? aprOf(hm.fundingHourly) : null,
      carryAprPct: venueHourly != null && hm ? aprOf(carryHourly(input.bias, venueHourly, hm.fundingHourly)) : null,
      fundingUsd: st.fundingUsd, basisUsd: pnl - st.fundingUsd, hedgeFeesUsd: st.hlFees, pnlUsd: pnl, carry: st.carry ?? [],
      bandUp: st.bandUp, bandDown: st.bandDown, hedgeStopsOnVenue: Boolean(live && h && hp?.size && h.bandResting(input.sym, Math.abs(hp.size))),
      lossLimitUsd: (input.marginUsd * input.lossLimitPct) / 100, endsAt: p.createdAt + input.expiryHours * 3_600_000, belowExitSince: st.belowSince,
      closing: live && st.ending != null,
    };
  }

  // ---- TWAP ----
  private twapStep(p: Plan, input: TwapInput, v: Venue, snap: MarketSnapshot, now: number) {
    if (unstarted(p) && !this.startDue(p, input, v, snap, now)) return;
    const st = p.st;
    const held = this.held(p, v);
    const entryOpen = st.entryKey !== null && st.entryKey !== '' && v.working(st.entryKey);
    const behind = this.unbooked.has(input.sym);
    if (behind && !held) return;
    if (!input.exit && !behind) this.adopt(p, v, held, now);
    // An exit filled while still entering (the stop loss hit mid-way): stop entering. One that closes is done once flat.
    if (p.status === 'entering' && (input.exit ? !held : st.exitBy)) this.stopEntering(p);
    // Nothing of it rests on once it has stopped, an order that was on its way at that moment included.
    if (entryOpen && p.status !== 'entering') return this.run(p, v.cancelOrder(st.entryKey!).then(() => void (st.entryKey = null)));
    if (p.status === 'entering' && !st.closing && !behind) this.slice(p, input, v, snap, now);
    if (p.status !== 'entering') this.bench(p, input, now);
    // Closing is over when its slices are, whatever is left of the position.
    if (input.exit && p.status !== 'entering' && !(st.closing && held)) return this.finishExit(p, input, held, now);
    if (!held) {
      // Told to close, it is over only once its last order has had time to show what it filled.
      if (entryOpen || p.status === 'entering' || (st.closing && now - (st.landedAt ?? 0) < LANDING_MS)) return;
      // Flat after filling: the stop loss, the take profit or the user closed it.
      if (st.filled > 0) this.run(p, this.cancelExits(p, v).then(() => this.finish(p)));
      else if (st.closing) this.end(p, 'cancelled', 'Cancelled before anything filled.');
      return;
    }
    if (st.closing) return void (st.retryAt = now + 3_000, this.run(p, this.closeNow(p, v, EXIT_SLIP_BPS * 2)));
    if (input.trailingPct) this.trail(p, input, v, snap);
    // Steps are shares of what filled, placed once: not before all of it is booked.
    if (input.takeProfitSteps?.length && !behind && !this.unexplained.has(p.id)) this.steps(p, input, v, now);
    this.protect(p, v, snap);
  }

  /**
   * Every fill in a TWAP's market is its own, so a position its fills do not add up to is a fill Flume never heard of
   * (made while it was away, and the venue could not say). Booked at the entry price: the position gets its stop loss
   * and is not built twice. Only after a while: a fill can trail its position.
   */
  private adopt(p: Plan, v: Venue, held: number, now: number) {
    const missing = held - (p.st.filled - p.st.closed);
    if (missing < (this.feed.specs()[p.input.sym]?.sizeStep ?? 0) / 2 || missing <= 0) return void this.unexplained.delete(p.id);
    const since = this.unexplained.get(p.id) ?? now;
    this.unexplained.set(p.id, since);
    if (now - since < ADOPT_MS) return;
    this.unexplained.delete(p.id);
    const { entryPrice } = v.position(p.input.sym);
    this.onFill({ id: '', sym: p.input.sym, side: p.input.bias === 'long' ? 'bid' : 'ask', price: entryPrice, size: missing, feeUsd: 0, realizedUsd: 0, isMaker: false, ts: now }, p.id);
    this.alert('warn', `${this.nameOf(p)}: ${+missing.toPrecision(12)} of its position filled without Flume seeing it. It is counted at ${entryPrice}, with the stop loss at ${p.st.slPrice}.`);
  }

  /**
   * Trailing exit: once the price has moved the trailing distance in favour of the entry, the stop loss follows the best
   * mark at that distance, never back. Moving it re-places the resting stop at the new price.
   */
  private trail(p: Plan, input: TwapInput, v: Venue, snap: MarketSnapshot) {
    const st = p.st;
    const spec = this.feed.specs()[input.sym];
    if (!spec || !st.filled || st.slPrice == null) return;
    const long = input.bias === 'long';
    const peak = st.peak == null ? snap.mark : long ? Math.max(st.peak, snap.mark) : Math.min(st.peak, snap.mark);
    if (peak !== st.peak) st.peak = peak;
    const entry = st.cost / st.filled;
    const stop = toTick(peak * (1 + ((long ? -1 : 1) * input.trailingPct!) / 100), spec.priceTick);
    // Only a stop that locks in more than the one resting, and only once it is past the entry: no trailing at a loss.
    const better = long ? stop > st.slPrice + spec.priceTick / 2 && stop > entry : stop < st.slPrice - spec.priceTick / 2 && stop < entry;
    if (!better) return;
    const old = st.slKey && v.working(st.slKey) ? st.slKey : null;
    // Remembered until it is off (protect tries again): forgotten, it would outlive the plan and close part of the next position.
    if (old) st.oldStops = [...(st.oldStops ?? []).filter((k) => v.working(k)), old];
    Object.assign(st, { slPrice: stop, slKey: null, note: `Trailing: the stop follows the best price at ${input.trailingPct}%, now at ${stop}.` });
    this.save(p);
    // Sent before the new one is placed: a venue may take only one closing stop per position.
    if (!old) return;
    this.leaving.add(old);
    void v.cancelOrder(old).catch(() => {}).finally(() => this.leaving.delete(old));
  }

  /**
   * Stepped take profit: a reduce-only limit for each step's share of the position, at its distance from the entry.
   * Placed once the entry is done; a step is done once what has come off the position covers it. One whose order is gone
   * without that (a paper restart, a cancel on the venue) is placed again, for what is left of it.
   */
  private steps(p: Plan, input: TwapInput, v: Venue, now: number) {
    const st = p.st;
    const spec = this.feed.specs()[input.sym];
    if (!spec || p.status !== 'open' || !st.filled || this.busy.has(p.id)) return;
    const long = input.bias === 'long';
    const entry = st.cost / st.filled;
    const all = input.takeProfitSteps!;
    const keys = (st.stepKeys ??= all.map(() => null)), at = (st.stepAt ??= all.map(() => null));
    const grid = (x: number) => Number((Math.floor(x / spec.sizeStep + 1e-9) * spec.sizeStep).toFixed(10));
    const share = (j: number) => grid((st.filled * all[j].sharePct) / 100);
    // Shares adding up to the whole: the last step takes what the others leave, so no dust stays open.
    const whole = all.reduce((a, x) => a + x.sharePct, 0) >= 99.999;
    const sizeOf = (i: number) => (whole && i === all.length - 1 ? Number((st.filled - all.slice(0, i).reduce((a, _x, j) => a + share(j), 0)).toFixed(10)) : share(i));
    // What has come off the position beyond the steps already done. The position says it, not the fills: it survives a
    // restart, and a venue may give a triggered order's fill another key.
    let sold = st.filled - this.held(p, v) - all.reduce((a, _x, j) => a + (keys[j] === 'done' ? sizeOf(j) : 0), 0);
    all.forEach((step, i) => {
      const key = keys[i];
      if (key === 'done' || key === 'placing' || (key && v.working(key))) return;
      const full = sizeOf(i);
      const size = key ? grid(full - Math.max(0, sold)) : full;
      if (key) sold -= full - size; // counted for this step, not for the next one too
      if (size < spec.sizeStep) {
        keys[i] = 'done';
        at[i] = null;
        return;
      }
      // Gone just now: the position may be a moment behind its fill.
      if (key) at[i] ??= now + LANDING_MS;
      if (now < (at[i] ?? 0)) return;
      const price = toTick(entry * (1 + ((long ? 1 : -1) * step.pct) / 100), spec.priceTick);
      keys[i] = 'placing';
      void this.post(p, v, { sym: input.sym, side: long ? 'ask' : 'bid', size, leverage: input.leverage, close: true, price, tif: 'gtc' })
        .then((k) => {
          keys[i] = k;
          at[i] = null;
          this.save(p);
          // The plan ended while this was on its way: nothing is left for it to close.
          if ((p.status as PlanStatus) === 'done' && v.working(k)) void v.cancelOrder(k).catch(() => {});
        }, (e) => {
          keys[i] = key;
          at[i] = Date.now() + STEP_RETRY_MS;
          st.note = `Take-profit step ${i + 1} not placed yet (${e instanceof Error ? e.message : e}). Trying again in half a minute.`;
        });
    });
  }

  /**
   * A TWAP that waits for a time, a price or conditions on the market (startWhen): true once it has just started. It passes
   * the checks of a new plan again and is sized by the price it starts at; its schedule, arrival price and stop loss count
   * from here. What keeps it from starting ends it: nothing it did not set out to do is traded instead.
   */
  private startDue(p: Plan, input: TwapInput, v: Venue, snap: MarketSnapshot, now: number): boolean {
    const { sym, startAt, startPrice, startWhen } = input;
    if (Date.now() - snap.updatedAt > START_STALE_MS) return false;
    const spreadBps = snap.bestBid != null && snap.bestAsk != null && snap.mark > 0 ? ((snap.bestAsk - snap.bestBid) / snap.mark) * 1e4 : null;
    const reached = startAt != null ? now >= startAt : startPrice == null || (p.st.startsAbove ? snap.mark >= startPrice : snap.mark <= startPrice);
    if (!reached || (startWhen?.length && !conditionsHold(startWhen, { mark: snap.mark, fundingRate: snap.fundingRate, spreadBps }))) {
      if (now - (startAt ?? p.createdAt) >= PLAN_RULES.maxWaitDays * 86_400_000) {
        this.end(p, 'expired', `${reached ? 'Its start conditions did not all hold' : `The price did not reach ${startPrice}`} in ${PLAN_RULES.maxWaitDays} days. Nothing was traded.`);
      }
      return false;
    }
    const today: TwapInput = { ...input, startAt: undefined, startPrice: undefined };
    const spec = this.feed.specs()[sym];
    const held = v.position(sym).size;
    // What the other plans leave of the balance. One of 0 may just not have been reported yet: the exchange checks the margin too.
    const { balanceUsd } = v.account();
    const free = this.running().reduce((a, q) => (q === p ? a : a - q.input.marginUsd), balanceUsd);
    const [field, problem] = Object.entries(planProblems(today, spec, { mark: snap.mark, balanceUsd: balanceUsd ? Math.max(0, free) : null, makerMarkets: [], planMarkets: [], activePlans: 0 }))[0] ?? [];
    const why = !config.plansLive ? 'TWAP is switched off on this server.'
      : startAt != null && !startWhen?.length && now - startAt > START_LATE_MS ? 'Flume was not connected to the exchange at its start time.'
      : held ? `this account already holds a position in ${sym} (${+held.toFixed(6)}).`
        : this.handOrder(sym) ? `you had an open ${sym} order on Trade.`
        : problem ? `its ${START_FIELD[field as PlanField] ?? 'market'} no longer fits. ${problem}` : null;
    if (why) {
      this.end(p, 'failed', `Not started: ${why}`);
      return false;
    }
    const n = planNumbers(today, spec!, snap.mark);
    Object.assign(p, { status: 'entering', targetSize: n.size });
    Object.assign(p.st, { startedAt: now, arrival: snap.mark, nextAt: now });
    this.save(p);
    this.onFlat(sym); // a stop left from a position the user had here while it waited would act on this one
    journal(this.userId, 'plan_begin', sym, n.notionalUsd, { plan: p.id, size: n.size, ref: snap.mark, waitedMs: now - p.createdAt });
    this.alert('info', `${this.nameOf(p)}: started at ${toTick(snap.mark, spec!.priceTick)}.`, 'push');
    return true;
  }

  /**
   * One slice at a time on the schedule; maker first, the rest taken at the slice's end if the style says so. Each slice
   * takes its share of what is left as the schedule's shape says (sliceShare), capped by the participation limit.
   */
  private slice(p: Plan, input: TwapInput, v: Venue, snap: MarketSnapshot, now: number) {
    const st = p.st;
    if (!st.weights && !this.prepare(p, input)) return;
    const spec = this.feed.specs()[input.sym]!;
    const long = input.bias === 'long';
    const order = { sym: input.sym, side: (long ? 'bid' : 'ask') as Side, leverage: input.leverage, ...(input.exit && { close: true }) };
    // A limit set as bps from the arrival price becomes a price once, so every check below reads it as one.
    if (input.limitPrice == null && input.limitBps != null && st.arrival) {
      input.limitPrice = toTick(st.arrival * (1 + ((long ? 1 : -1) * input.limitBps) / 1e4), spec.priceTick);
      saveInput.run(JSON.stringify(input), p.id);
    }
    const interval = (input.durationMin * 60_000) / input.slices;
    const working = st.entryKey !== null && v.working(st.entryKey);
    const sliceLeft = () => Math.max(0, st.sliceTarget - (st.filled - st.sliceFrom));
    // What a slice that takes may pay: the discretion past the touch, and never past the user's limit. The tighter of the
    // two is the order's price, because a venue given a price bounds the order by that alone.
    const slippageBps = input.discretionBps ?? ENTRY_SLIP_BPS;
    const far = long ? snap.bestAsk : snap.bestBid;
    const most = far == null ? null : toTick(far * (1 + ((long ? 1 : -1) * slippageBps) / 1e4), spec.priceTick);
    const take = { slippageBps, ...(input.limitPrice != null && { price: most == null ? input.limitPrice : long ? Math.min(input.limitPrice, most) : Math.max(input.limitPrice, most) }) };
    const within = (px: number) => input.limitPrice == null || (long ? px <= input.limitPrice : px >= input.limitPrice);
    const nextSlice = () => {
      st.slicesDone++;
      st.sliceEnds = null;
      st.entryKey = null;
      st.chases = 0;
      // The schedule runs from the start plus any time spent paused outside the limit.
      st.nextAt = Math.max(Date.now(), startOf(p) + st.pausedMs + st.slicesDone * interval + (Math.random() - 0.5) * 0.3 * interval);
      this.save(p);
    };

    if (st.userPaused && (st.sliceEnds !== null || st.slicesDone < input.slices)) {
      // Paused by the user: the working order comes off, and the slice it was in is done again on resume at a fresh size.
      if (working) return this.run(p, v.cancelOrder(st.entryKey!).then(() => void (st.entryKey = null)));
      if (st.pausedSince == null || st.sliceEnds !== null) {
        Object.assign(st, { pausedSince: st.pausedSince ?? now, sliceEnds: null, entryKey: null, chases: 0, note: PAUSED_NOTE });
        this.save(p);
      }
      // The same day in all that a pause outside the limit gets: after it, entering stops (strictDuration takes nothing more)
      // and what filled stays protected.
      if (st.pausedMs + (now - st.pausedSince!) >= ALGO_RULES.maxPauseMs) {
        Object.assign(st, { pausedMs: st.pausedMs + (now - st.pausedSince!), pausedSince: null, userPaused: false, slicesDone: input.slices, strictDone: true, note: `Stopped ${input.exit ? 'closing' : 'entering'}: paused for ${ALGO_RULES.maxPauseMs / 3_600_000} hours.` });
        this.save(p);
      }
      return;
    }

    if (st.sliceEnds !== null) {
      const left = sliceLeft();
      // A slice that is full needs nothing more: an order still working then is one too many.
      if (working && now < st.sliceEnds && left >= spec.sizeStep / 2) {
        // Chase: the best price moved away by a tick or more; requote at the new touch, a few times per slice.
        const best = long ? snap.bestBid : snap.bestAsk;
        if (best != null && st.slicePrice != null && st.chases < 3 && (long ? best > st.slicePrice + spec.priceTick / 2 : best < st.slicePrice - spec.priceTick / 2)) {
          st.chases++;
          return this.run(p, v.cancelOrder(st.entryKey!).then(() => void (st.entryKey = null)));
        }
        return;
      }
      if (working) return this.run(p, v.cancelOrder(st.entryKey!).then(() => void (st.entryKey = null)));
      if (left >= spec.sizeStep && now < st.sliceEnds) return this.postMaker(p, input, snap, left);
      if (left >= spec.sizeStep && input.style === 'balanced') {
        const touch = long ? snap.bestAsk : snap.bestBid;
        if (touch != null && within(touch)) {
          st.entryKey = '';
          return this.place(p, v, { ...order, size: left, ...take }, 'entry', () => nextSlice(), () => nextSlice());
        }
      }
      return nextSlice();
    }
    if (st.slicesDone >= input.slices && input.strictDuration && !st.strictDone && p.targetSize - st.filled >= spec.sizeStep && !working) {
      // Strict duration: the time is up, so what is left is taken now, within the limit and the discretion.
      st.strictDone = true;
      st.entryKey = '';
      st.note = 'Time is up: taking what is left so the size completes on time.';
      return this.place(p, v, { ...order, size: Math.floor((p.targetSize - st.filled) / spec.sizeStep + 1e-9) * spec.sizeStep, ...take }, 'entry', () => this.save(p), () => this.save(p));
    }
    if (st.slicesDone >= input.slices) {
      this.entered(p, snap.mark, now);
      // `end` sets the outcome and the time, and does nothing to a plan already done: never mark it done first.
      if (st.filled > 0 || input.exit) {
        p.status = 'open';
        this.save(p);
        if (!input.exit) this.alert('info', `${this.nameOf(p)}: built ${this.filledOf(p)}. Its stop loss is at ${st.slPrice}.`, 'push');
        return;
      }
      return this.end(p, 'failed', input.limitPrice != null
        ? `Nothing filled: the price stayed outside your limit of ${input.limitPrice}.`
        : `Nothing filled in ${input.slices} slices.`);
    }
    if (st.nextAt != null && now < st.nextAt) return;

    const touch = long ? snap.bestAsk : snap.bestBid;
    const maker = long ? snap.bestBid : snap.bestAsk;
    if (input.limitPrice != null && !within(input.style === 'aggressive' ? touch ?? Infinity : maker ?? Infinity)) {
      if (input.oolPause) {
        // Pause outside the limit: the schedule waits and the time waited is added on, up to a day in all.
        if (st.pausedSince == null) {
          st.pausedSince = now;
          st.note = `Paused: the price is past your limit of ${input.limitPrice}. The schedule waits for it.`;
          this.save(p);
        }
        if (st.pausedMs + (now - st.pausedSince) >= ALGO_RULES.maxPauseMs) {
          st.note = `Stopped entering: the price stayed past your limit of ${input.limitPrice} for ${ALGO_RULES.maxPauseMs / 3_600_000} hours.`;
          Object.assign(st, { pausedMs: st.pausedMs + (now - st.pausedSince), pausedSince: null, slicesDone: input.slices });
          this.save(p);
        }
        return;
      }
      st.note = `Slice ${st.slicesDone + 1} skipped: the price is past your limit of ${input.limitPrice}.`;
      return nextSlice();
    }
    if (st.pausedSince != null) {
      Object.assign(st, { pausedMs: st.pausedMs + (now - st.pausedSince), pausedSince: null, note: '' });
      this.save(p);
    }

    // This slice: its share of what is left, give or take a fifth so the pattern is not exact.
    // One that closes trades what the position still holds: all of it, or up to its share.
    const held = this.held(p, v);
    const remaining = input.exit && input.exit.sharePct >= 100 ? held : Math.min(Math.max(0, p.targetSize - st.filled), input.exit ? held : Infinity);
    const slicesLeft = input.slices - st.slicesDone;
    const jitter = slicesLeft > 1 ? 1 + (Math.random() - 0.5) * 0.4 : 1;
    let raw = remaining * sliceShare(st.weights!, st.slicesDone) * jitter;
    // POV: each slice is the target share of what the market usually trades over it (the schedule's share without volume).
    if (input.trajectory === 'pov' && input.povTargetPct != null && st.volPerMinUsd && snap.mark > 0) {
      raw = Math.min(remaining, ((input.povTargetPct / 100) * st.volPerMinUsd * (interval / 60_000)) / snap.mark);
    }
    let capped = false;
    if (input.povLimitPct != null && st.volPerMinUsd && snap.mark > 0) {
      const cap = ((input.povLimitPct / 100) * st.volPerMinUsd * (interval / 60_000)) / snap.mark;
      if (cap < raw) [raw, capped] = [cap, true];
    }
    // A slice the schedule leaves (all but) empty, a target schedule's far tails, places nothing.
    if (raw < spec.sizeStep / 2 && slicesLeft > 1) {
      if (capped) st.note = `Slice ${st.slicesDone + 1} skipped: it would pass ${input.povLimitPct}% of the market's usual volume.`;
      return nextSlice();
    }
    // At least one size step: jitter must not floor a slice near one step to nothing and end the entering early.
    let size = Math.min(remaining, Math.max(spec.sizeStep, Math.floor(raw / spec.sizeStep + 1e-9) * spec.sizeStep));
    if (input.exit) {
      // No crumbs: never under the venue's smallest order, and all of it when this slice would leave less than that.
      const least = Math.max(spec.sizeStep, ((spec.minNotionalUsd ?? 0) * 1.05) / snap.mark);
      size = Math.min(remaining, Math.max(size, Math.ceil(least / spec.sizeStep - 1e-9) * spec.sizeStep));
      if (remaining - size < least) size = remaining;
    }
    if (!(size >= spec.sizeStep)) {
      st.slicesDone = input.slices;
      return void this.save(p);
    }
    Object.assign(st, { sliceTarget: size, sliceFrom: st.filled, chases: 0 });
    // Max OTC: a big slice asks the venue's makers first; a quote within the limit (and the discretion) is taken whole.
    if (input.otcAboveUsd != null && size * snap.mark >= input.otcAboveUsd && v.requestQuotes && v.acceptQuote && !st.otcTried) {
      st.otcTried = true;
      st.entryKey = '';
      const worst = take.price ?? snap.mark * (1 + ((long ? 1 : -1) * slippageBps) / 1e4);
      return this.run(p, v.requestQuotes({ sym: input.sym, side: order.side, size, timeoutMs: 5_000 }).then(async (quotes) => {
        const q = quotes.find((x) => (long ? x.price <= worst : x.price >= worst) && x.size >= size - spec.sizeStep / 2);
        if (!q) return void (st.note = `Slice ${st.slicesDone + 1}: no maker quote within ${worst}; it goes to the book.`);
        // Stopped, paused or killed while the makers answered: a quote taken now would be a slice nobody asked for.
        if ((p.status as PlanStatus) !== 'entering' || st.userPaused || this.stopping) return;
        const got = await tracked(this.sending, v.acceptQuote!(q)).catch((e) => {
          // No answer: it may have filled. Sent to the book as well, the slice could be traded twice; what is left of it
          // goes with the next ones.
          if (refused(e)) throw e;
          st.note = `Slice ${st.slicesDone + 1}: no word on the maker's quote (${e instanceof Error ? e.message : e}). The next slices take what it did not fill.`;
          nextSlice();
        });
        if (!got) return;
        st.note = `Slice ${st.slicesDone + 1} taken from a maker's quote: ${got.filled} at ${got.price}.`;
        // The fill arrives through the venue's fill stream like any other; the slice is done once it has.
        if (got.filled >= size - spec.sizeStep / 2) nextSlice();
      }).catch((e) => void (st.note = `Slice ${st.slicesDone + 1}: RFQ failed (${e instanceof Error ? e.message : e}); it goes to the book.`))
        .finally(() => {
          Object.assign(st, { entryKey: null, landedAt: Date.now() });
          this.save(p);
        }));
    }
    st.otcTried = false;
    st.note = capped ? `Slice ${st.slicesDone + 1} of ${input.slices}, held to ${input.povLimitPct}% of the market's usual volume.` : '';
    if (input.style === 'aggressive') {
      st.sliceEnds = now;
      st.entryKey = '';
      return this.place(p, v, { ...order, size, ...take }, 'entry', () => nextSlice(), () => nextSlice());
    }
    st.sliceEnds = now + Math.max(10_000, interval * 0.7);
    if (!capped) st.note = `Slice ${st.slicesDone + 1} of ${input.slices}.`;
    this.postMaker(p, input, snap, size);
  }

  /**
   * Before the first slice: each slice's share of the size, and the market's usual volume for the participation limit.
   * Only the volume schedule and the participation limit read the market's hourly bars; without them both, or the bars,
   * the slices are even and uncapped. True when the shares are set already; else the next step slices once they are.
   */
  private prepare(p: Plan, input: TwapInput): boolean {
    const shape = shapeOf(input);
    const done = (bars: Bar[] | null) => {
      const profile = bars ? hourlyProfile(bars) : null;
      p.st.weights = sliceWeights(input.slices, shape, profile ? volumeAtFor(profile, startOf(p), input.durationMin * 60_000) : null);
      const stats: MarketStats | null = bars ? marketStats(bars) : null;
      p.st.volPerMinUsd = stats?.volume24hUsd ? stats.volume24hUsd / 1440 : null;
      if ((shape.trajectory === 'volume' && !profile) || (input.povLimitPct != null && !p.st.volPerMinUsd)) {
        p.st.note = `No volume history for ${input.sym}: ${shape.trajectory === 'volume' ? 'slices are even' : 'slices are not capped'}.`;
      }
      this.save(p);
    };
    if (shape.trajectory !== 'volume' && shape.trajectory !== 'pov' && input.povLimitPct == null) return done(null), true;
    this.run(p, barsOf(this.feed, input.sym, 3600, ALGO_RULES.profileBars, 10 * 60_000).then(done, () => done(null)));
    return false;
  }

  /** Entering is over (all slices passed, or stopped): note when, and the mark then, once. */
  private entered(p: Plan, mark: number | null, now: number) {
    if (p.st.enteredAt != null) return;
    Object.assign(p.st, { enteredAt: now, departure: mark, pausedSince: null, userPaused: false });
  }

  /**
   * The market's VWAP and volume over the entry, read once from its 1-minute bars after entering ended (the last bar
   * closed). A failed read tries again a minute later, for an hour.
   */
  private bench(p: Plan, input: TwapInput, now: number) {
    const st = p.st;
    if (st.enteredAt == null || st.marketVwap != null || !st.filled || now - st.benchAt < 60_000 || now - st.enteredAt < 61_000 || now - st.enteredAt > 3_600_000) return;
    st.benchAt = now;
    void this.feed.candles(input.sym, startOf(p) - 60_000, st.enteredAt + 60_000, 60).then((cs) => {
      const w = vwapOf(cs.filter((c) => c.t + 60_000 > startOf(p) && c.t < st.enteredAt!));
      if (!w) return;
      Object.assign(st, { marketVwap: w.price, marketVolUsd: w.volumeUsd });
      this.save(p);
    }, () => {});
  }

  /** A PostOnly order at the touch, one tick better when the spread leaves room. */
  private postMaker(p: Plan, input: TwapInput, snap: MarketSnapshot, size: number) {
    const v = this.venue();
    if (!v) return;
    const spec = this.feed.specs()[input.sym]!;
    const long = input.bias === 'long';
    const best = long ? snap.bestBid : snap.bestAsk;
    const other = long ? snap.bestAsk : snap.bestBid;
    if (best == null || other == null) return;
    const room = Math.abs(other - best) > spec.priceTick * 1.5;
    let price = toTick(room ? best + (long ? spec.priceTick : -spec.priceTick) : best, spec.priceTick);
    // Passiveness: rest further back than the touch, by this many bps.
    if (input.passivenessBps) price = toTick(best * (1 + ((long ? -1 : 1) * input.passivenessBps) / 1e4), spec.priceTick);
    if (input.limitPrice != null) price = long ? Math.min(price, input.limitPrice) : Math.max(price, input.limitPrice);
    // Show at most the clip at once; the rest of the slice follows as it fills.
    if (input.clipUsd != null) size = Math.min(size, Math.max(spec.sizeStep, Math.floor(input.clipUsd / price / spec.sizeStep + 1e-9) * spec.sizeStep));
    p.st.slicePrice = price;
    p.st.entryKey = '';
    this.place(p, v, { sym: input.sym, side: long ? 'bid' : 'ask', size, leverage: input.leverage, price, postOnly: true, ...(input.exit && { close: true }) }, 'entry', (err, code) => {
      p.st.entryKey = null; // crossed in the meantime: the next tick quotes the new touch
      // Any other refusal (a price out of range, a balance short) would come back every second: wait before trying again.
      if (code !== 'crosses_book') Object.assign(p.st, { retryAt: Date.now() + 3_000, note: `Slice ${p.st.slicesDone + 1} not placed yet (${err}). Retrying.` });
    });
  }

  // ---- shared: protection, closing, ending ----
  /**
   * Every position a plan holds has its stop loss resting on the exchange, and its take profit when it has one: a scalp's
   * target is a maker limit, a TWAP's a trigger. Both are Close orders clamped to the position, linked to it.
   */
  private protect(p: Plan, v: Venue, snap: MarketSnapshot) {
    const st = p.st;
    const input = p.input;
    if (st.slPrice == null) return;
    const long = input.bias === 'long';
    const exit: Side = long ? 'ask' : 'bid';
    // Sized to the whole position it may grow to: a close is clamped to the position, so later entry fills are covered too.
    const size = input.kind === 'trade' ? st.scalp?.size ?? this.held(p, v) : Math.max(p.targetSize, this.held(p, v));
    const oldStop = st.oldStops?.find((k) => v.working(k) && !this.leaving.has(k));
    if (!st.slKey || !v.working(st.slKey)) {
      // Refused with an older stop still resting: that one may be why, and it guards the position meanwhile.
      if (oldStop && st.slFailures && !this.busy.has(p.id)) return this.run(p, v.cancelOrder(oldStop));
      const fired = long ? snap.mark <= st.slPrice : snap.mark >= st.slPrice;
      if (st.slKey && fired) {
        // The stop fired and the book was too thin to close it all: place it again with more room.
        st.slSlipBps = Math.min(SL_SLIP_MAX_BPS, st.slSlipBps + SL_SLIP_STEP_BPS);
        this.alert('critical', `${input.sym} stop loss fired but part of the position is still open. Closing the rest with up to ${st.slSlipBps / 100}% slippage.`);
      }
      st.slKey = null;
      return this.place(p, v, { sym: input.sym, side: exit, size, leverage: input.leverage, close: true, slippageBps: st.slSlipBps, trigger: { price: st.slPrice, when: long ? 'lte' : 'gte' } }, 'sl', (err) => {
        st.slFailures++;
        st.retryAt = Date.now() + 3_000;
        if (st.slFailures === 2) this.alert('warn', `${input.sym} stop loss could not be placed yet (${err}). Retrying.`);
        // Fail closed: a position never stays without its stop for long.
        if (st.slFailures >= 5) {
          this.alert('critical', `${input.sym} stop loss could not be placed (${err}). Closing the position instead.`);
          if (input.kind === 'trade') Object.assign(st, { ending: 'failed', endClose: true });
          else st.closing = true;
        }
      });
    }
    st.slFailures = 0;
    if (st.tpPrice != null && (!st.tpKey || !v.working(st.tpKey))) {
      st.tpKey = null;
      const tp: OrderSpec = input.kind === 'trade'
        ? { sym: input.sym, side: exit, size, leverage: input.leverage, close: true, price: st.tpPrice, postOnly: true }
        : { sym: input.sym, side: exit, size, leverage: input.leverage, close: true, slippageBps: EXIT_SLIP_BPS, trigger: { price: st.tpPrice, when: long ? 'gte' : 'lte' } };
      return this.place(p, v, tp, 'tp', (err, code) => {
        st.retryAt = Date.now() + 5_000;
        // Already past the target: take it there, never worse than the target.
        if (code === 'crosses_book' && input.kind === 'trade') return void this.place(p, v, { ...tp, postOnly: false }, 'tp', () => {});
        st.note = `Take profit not placed yet (${err}). Retrying.`;
      });
    }
    if (oldStop && !this.busy.has(p.id)) return this.run(p, v.cancelOrder(oldStop));
    if (p.status === 'open' && input.kind === 'twap' && !st.stepAt?.some(Boolean)) st.note = '';
  }

  /** No more entry orders: a TWAP has no slices left. */
  private stopEntering(p: Plan) {
    if (p.status === 'entering' || p.status === 'waiting') p.status = 'open';
    if (p.input.kind === 'twap') {
      p.st.slicesDone = p.input.slices;
      this.entered(p, this.feed.snapshot(p.input.sym)?.mark ?? null, Date.now());
    }
    p.st.sliceEnds = null;
  }

  private async closeNow(p: Plan, v: Venue, slippageBps: number, most = Infinity) {
    const held = Math.min(this.held(p, v), most);
    if (!held) return;
    const side: Side = p.input.kind === 'liquidity' ? (v.position(p.input.sym).size > 0 ? 'ask' : 'bid') : sideOf(p.input) === 'long' ? 'ask' : 'bid';
    this.placing.set(p.input.sym, p.id);
    try {
      // Remembered like every other order of the plan, so a fill that lands after the plan has ended is still the plan's,
      // never the market maker's.
      const key = await tracked(this.sending, v.placeOrder({ sym: p.input.sym, side, size: held, leverage: p.input.leverage, close: true, slippageBps }));
      if (key) this.keys.set(key, p.id);
    } catch (e) {
      p.st.note = `Closing: ${e instanceof Error ? e.message : e}. Retrying.`;
    } finally {
      setTimeout(() => this.placing.get(p.input.sym) === p.id && this.placing.delete(p.input.sym), 5_000).unref?.();
    }
  }

  /**
   * Every order a plan may still have resting, its take-profit steps included: not every venue drops a reduce-only order
   * once the position is gone, and one left behind would close part of the next. Looked up again after each, for a step
   * the venue confirms meanwhile.
   */
  private async cancelExits(p: Plan, v: Venue) {
    const tried = new Set<string>();
    const next = () => [p.st.slKey, p.st.tpKey, p.st.entryKey, ...(p.st.oldStops ?? []), ...(p.st.stepKeys ?? [])].find((k) => k && !tried.has(k) && v.working(k));
    for (let k = next(); k; k = next()) {
      tried.add(k);
      await v.cancelOrder(k).catch(() => {});
    }
  }

  /** A TWAP's position closed: say how, and keep the numbers. */
  private finish(p: Plan) {
    const st = p.st;
    const pnl = st.realized - st.fees;
    const how: PlanOutcome = st.exitBy === 'sl' ? 'stop_loss' : st.exitBy === 'tp' ? 'take_profit' : 'closed';
    this.end(p, how, `${OUTCOME_LABEL[how]}: ${pnl >= 0 ? '+' : '-'}${usd(Math.abs(pnl), 2)} after fees.`);
  }

  /** A TWAP that closes has run its slices, been stopped, or found nothing left to close: say what it did, and what stays open. */
  private finishExit(p: Plan, input: TwapInput, left: number, now: number) {
    const st = p.st;
    const step = this.feed.specs()[input.sym]?.sizeStep ?? 0;
    const own = input.exit!.plan == null; // its result is booked here, not on the TWAP that built the position
    const flat = left < step / 2;
    const done = st.filled >= p.targetSize - step / 2;
    // Its last fill may still be on its way: a few seconds' grace, unless the user stopped it and nothing was sent since.
    if (!done && !(st.byUser && !st.closing) && now - (st.enteredAt ?? 0) < 5_000) return;
    const pnl = st.realized - st.fees;
    const how: PlanOutcome = done || (flat && st.filled) ? 'closed' : st.byUser || flat ? 'cancelled' : st.filled ? 'expired' : 'failed';
    const note = [
      st.filled ? `${done ? 'Closed' : st.byUser ? 'Stopped by you after closing' : flat ? 'Closed' : 'Time is up after closing'} ${this.filledOf(p)}${own ? `, ${pnl >= 0 ? '+' : '-'}${usd(Math.abs(pnl), 2)} after fees` : ''}.`
        : flat ? '' : st.byUser ? 'Stopped by you before anything was closed.' : `Nothing was closed: ${input.limitPrice != null ? `the price stayed past your limit of ${input.limitPrice}` : 'no slice filled'}.`,
      !flat ? st.endWhy ?? `${+left.toPrecision(12)} stays open.` : done ? '' : `${st.filled ? 'The rest' : 'The position'} was closed by its stop loss, its take profit or by hand.`,
    ].filter(Boolean).join(' ');
    if (own && flat) this.onFlat(input.sym);
    // The TWAP that built the position tells how it ended once it is flat: one end, told once.
    this.end(p, how, note, flat && !own);
  }

  /** The plan in a few words, for an alert. */
  private nameOf(p: Plan): string {
    const { kind, sym, bias } = p.input;
    if (exitOf(p.input)) return `TWAP exit of your ${sideOf(p.input)} ${sym}`;
    if (kind === 'liquidity') return `${KIND_LABEL[kind]} ${sym}`; // it trades both sides
    return `${KIND_LABEL[kind]} ${kind === 'neutral' ? `${VENUES[this.venueId].name} ` : ''}${bias} ${sym}`;
  }
  /** What a TWAP has filled, of what it set out to, and its average price. */
  private filledOf(p: Plan): string {
    const { sizeStep = 0, priceTick = 0 } = this.feed.specs()[p.input.sym] ?? {};
    const { filled, cost } = p.st;
    const avg = cost / filled;
    return `${+filled.toPrecision(12)}${filled < p.targetSize - sizeStep / 2 ? ` of ${+p.targetSize.toPrecision(12)}` : ''} at ${priceTick ? toTick(avg, priceTick) : avg} on average`;
  }

  /** `told`: the user hears of it another way. */
  private end(p: Plan, outcome: PlanOutcome, note: string, told = false) {
    if (p.status === 'done') return;
    // Repeat daily: one that ended on its own runs again 24 hours after it started (or now, if that has passed).
    if (p.input.repeatDaily && !p.st.byUser && !unstarted(p) && p.st.scheduledFor == null && !['cancelled', 'killed', 'failed'].includes(outcome)) {
      const next = Math.max(startOf(p) + 86_400_000, Date.now() + 60_000);
      queueMicrotask(() => {
        try {
          this.again?.({ ...afresh(p.input), startAt: next });
        } catch (e) {
          this.alert('warn', `${this.nameOf(p)}: its daily repeat could not be scheduled (${e instanceof Error ? e.message : e}).`);
        }
      });
      note = `${note} Repeats at ${new Date(next).toISOString().slice(11, 16)} UTC.`;
    }
    if (p.input.kind === 'twap') this.entered(p, this.feed.snapshot(p.input.sym)?.mark ?? null, Date.now());
    Object.assign(p, { status: 'done', outcome, endedAt: Date.now() });
    p.st.note = note;
    this.save(p);
    tryWrite(() => journal(this.userId, 'plan_end', p.input.sym, p.st.realized - p.st.fees, { plan: p.id, outcome, filled: p.st.filled, realized: p.st.realized, fees: p.st.fees, scalps: p.st.scalps }));
    // What the user ended, or killed, themselves is not news; a kill on its own says so for all of them at once.
    this.alert(outcome === 'failed' || outcome === 'stop_loss' ? 'warn' : 'info', `${this.nameOf(p)}: ${note}`, told || p.st.byUser || outcome === 'killed' ? 'quiet' : 'push');
  }

  /** Send one order and remember it; resolves with the order's key while it works, or null once it is done. */
  private async send(p: Plan, v: Venue, o: OrderSpec, role: 'entry' | 'sl' | 'tp'): Promise<string | null> {
    if (role === 'entry' && this.stopping) throw new VenueError('disconnected', 'Flume is stopping');
    this.placing.set(o.sym, p.id);
    try {
      const key = await tracked(this.sending, v.placeOrder(o));
      if (key) this.keys.set(key, p.id);
      // An order the venue finished without naming (an IOC) holds nothing to watch.
      const working = key && v.working(key) ? key : null;
      if (role === 'entry') p.st.entryKey = working;
      else if (role === 'sl') p.st.slKey = working ?? key;
      else p.st.tpKey = working ?? key;
      return working;
    } finally {
      if (role === 'entry') p.st.landedAt = Date.now();
      setTimeout(() => this.placing.get(o.sym) === p.id && this.placing.delete(o.sym), 5_000).unref?.();
    }
  }

  /** Send an order that has no slot of its own (a take-profit step, the Liquidity Bot's) and remember it as the plan's. */
  private async post(p: Plan, v: Venue, o: OrderSpec): Promise<string> {
    if (this.stopping) throw new VenueError('disconnected', 'Flume is stopping');
    this.placing.set(o.sym, p.id);
    try {
      const key = await tracked(this.sending, v.placeOrder(o));
      if (key) this.keys.set(key, p.id);
      return key;
    } finally {
      setTimeout(() => this.placing.get(o.sym) === p.id && this.placing.delete(o.sym), 5_000).unref?.();
    }
  }

  /** `send` as a request of its own: `onError` gets the venue's reason, `onDone` runs once the venue has the order. */
  private place(p: Plan, v: Venue, o: OrderSpec, role: 'entry' | 'sl' | 'tp', onError: (message: string, code?: string) => void, onDone?: () => void) {
    this.run(p, this.send(p, v, o, role).then(() => onDone?.(), (e: unknown) => {
      if (role === 'entry') p.st.entryKey = null;
      onError(e instanceof Error ? e.message : String(e), e instanceof VenueError ? e.code : undefined);
    }));
  }

  /** One request per plan at a time; the state is saved when it settles. */
  private run(p: Plan, work: Promise<unknown>) {
    this.busy.add(p.id);
    void work.catch((e) => {
      p.st.note = `${e instanceof Error ? e.message : e}`;
      p.st.retryAt = Date.now() + 5_000;
    }).finally(() => {
      this.busy.delete(p.id);
      this.save(p);
    });
  }

  /** Base units of this plan's position (or the one it closes): the account's position in its market, on that side. */
  private held(p: Plan, v: Venue): number {
    const size = v.position(p.input.sym).size;
    if (p.input.kind === 'liquidity') return Math.abs(size);
    return (sideOf(p.input) === 'long' ? size > 0 : size < 0) ? Math.abs(size) : 0;
  }

  private save(p: Plan) {
    this.unsaved.delete(p);
    if (!tryWrite(() => savePlan.run(JSON.stringify(p.st), p.status, p.outcome, p.endedAt, p.targetSize, p.id))) this.unsaved.add(p);
  }
  /** Save again what could not be saved: a plan a kill ended must not be running after a restart. */
  saveMissed() {
    for (const p of [...this.unsaved]) this.save(p);
  }

  private view(p: Plan): PlanView {
    const st = p.st;
    const v = this.venue();
    const snap = this.feed.snapshot(p.input.sym);
    const pos = p.status !== 'done' && !unstarted(p) && v ? v.position(p.input.sym) : null;
    // A Liquidity Bot trades both sides, whatever its bias: what it holds may be either.
    const mine = pos && (p.input.kind === 'liquidity' ? pos.size !== 0 : p.input.bias === 'long' ? pos.size > 0 : pos.size < 0);
    const held = mine ? pos : null;
    const unrealizedUsd = held && snap ? held.size * (snap.mark - held.entryPrice) : 0;
    const input = p.input;
    return {
      id: p.id, input, status: p.status, outcome: p.outcome, note: st.note || this.describe(p), createdAt: p.createdAt, endedAt: p.endedAt,
      startsAt: st.scheduledFor ?? (unstarted(p) ? input.startAt ?? null : null),
      pausedByUser: st.userPaused && p.status !== 'done',
      // An exit told to close the whole position goes past the share it was for.
      targetSize: input.kind === 'trade' ? st.scalp?.size ?? 0 : exitOf(input) ? Math.max(p.targetSize, st.filled) : p.targetSize,
      filledSize: input.kind === 'twap' ? st.filled : Math.abs(held?.size ?? 0),
      avgEntry: input.kind === 'trade' ? st.scalp?.entry ?? null : input.kind === 'neutral' ? held?.entryPrice ?? null : st.filled ? st.cost / st.filled : null,
      slPrice: st.slPrice ?? (input.kind === 'trade' ? st.scalp?.sl ?? null : null), tpPrice: st.tpPrice ?? (input.kind === 'trade' ? st.scalp?.tp ?? null : null),
      stopOnVenue: Boolean(st.slKey && v?.working(st.slKey)), takeOnVenue: Boolean(st.tpKey && v?.working(st.tpKey)),
      realizedUsd: st.realized, feesUsd: st.fees, unrealizedUsd,
      twap: input.kind === 'twap'
        ? {
          slicesDone: Math.min(st.slicesDone, input.slices), slices: input.slices, nextAt: p.status === 'entering' && st.pausedSince == null && !st.userPaused ? st.nextAt : null,
          startedAt: st.startedAt ?? (st.arrival != null ? p.createdAt : null), arrival: st.arrival ?? 0, makerPct: st.filled ? (st.makerSize / st.filled) * 100 : null, trajectory: shapeOf(input).trajectory,
          paused: st.pausedSince != null || st.userPaused, pausedMs: st.pausedMs + (st.pausedSince != null ? Date.now() - st.pausedSince : 0), pausedByUser: st.userPaused, exec: twapExecOf(input, st),
          planned: st.weights ? plannedCurve(st.weights) : null,
        }
        : null,
      scalp: input.kind === 'trade'
        ? {
          frame: input.frame, d1: st.d1, h4: st.h4, market: marketRead(st.d1, st.h4), mode: st.readAt ? scalpMode(input.bias, marketRead(st.d1, st.h4)) : null,
          scalps: st.scalps, wins: st.wins, losses: st.losses, sessionPnl: st.realized - st.fees + unrealizedUsd,
          lossLimitUsd: (input.marginUsd * input.lossLimitPct) / 100, targetUsd: input.profitTargetPct != null ? (input.marginUsd * input.profitTargetPct) / 100 : null,
          endsAt: p.createdAt + input.expiryHours * 3_600_000, why: st.scalp?.why ?? null,
        }
        : null,
      neutral: input.kind === 'neutral' ? this.neutralView(p, input) : null,
      liquidity: input.kind === 'liquidity' ? {
        mode: input.mode, runsDone: st.liq?.runsDone ?? 0, runs: input.runs, cycleEndsAt: st.liq?.cycleEnds ?? null, orders: st.liq?.orders.length ?? 0,
        volumeUsd: st.liq?.volumeUsd ?? 0, positionUsd: v && snap ? v.position(input.sym).size * snap.mark : 0,
        shedding: Boolean(st.liq?.shedKey),
      } : null,
    };
  }

  private describe(p: Plan): string {
    const input = p.input;
    if (p.status === 'done') return p.outcome ? OUTCOME_LABEL[p.outcome] : 'Done.';
    if (input.kind === 'trade') return p.st.readAt ? 'Waiting for a setup.' : 'Reading D1 and H4.';
    if (input.kind === 'neutral') return p.status === 'open' ? `Both legs open${p.st.slKey ? ', the band resting as stops' : ''}.` : 'Reading both venues\' funding.';
    if (input.kind === 'liquidity') return `${p.st.liq?.orders.length ?? 0} orders resting, cycle ${(p.st.liq?.runsDone ?? 0) + 1} of ${input.runs}.`;
    if (p.status === 'waiting') {
      const first = input.startPrice != null ? 'its start price' : input.startAt != null ? 'its start time' : null;
      const until = input.startWhen?.length ? conditionsText(input.startWhen) : null;
      return first ? `Waiting for ${first}${until ? `, then until ${until}` : ''}.` : `Waiting to start until ${until}.`;
    }
    if (p.status === 'open' && input.exit) return p.st.closing ? 'Closing the rest at market.' : 'Reading its last fills.';
    if (p.status === 'open') return p.st.slKey ? `Open. Its stop loss ${p.st.tpKey ? 'and take profit rest' : 'rests'} on the exchange.` : 'Open. Placing its stop loss.';
    if (p.st.userPaused) return PAUSED_NOTE;
    if (p.st.pausedSince != null) return `Paused: the price is past your limit${input.limitPrice != null ? ` of ${input.limitPrice}` : ''}.`;
    return `Slice ${Math.min(p.st.slicesDone + 1, input.slices)} of ${input.slices}.`;
  }
}
