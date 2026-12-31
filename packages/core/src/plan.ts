// Agentic Trade and TWAP: trading the user directs and Flume carries out. The numbers a plan implies and the checks it
// must pass live here once, so the setup page shows exactly what the server enforces.

import { ALGO_RULES, type ScheduleShape, type StartCondition, type Trajectory } from './algo';
import { usd } from './format';
import { liquidationPrice } from './margin';
import type { NeutralInput, NeutralView } from './neutral';
import type { MarketRead, ScalpFrame, ScalpMode, Trend } from './scalp';
import type { MarketSpec, MarketSym } from './types';

export type Bias = 'long' | 'short';
/** passive: maker orders only. balanced: maker first, the rest of each slice taken at its end. aggressive: taker every slice. */
export type TwapStyle = 'passive' | 'balanced' | 'aggressive';

interface PlanBase {
  sym: MarketSym;
  bias: Bias;
  /** Collateral each position takes from the account. */
  marginUsd: number;
  leverage: number;
  /** Scheduled: starts at this time (epoch ms) instead of now. Its margin is held for it meanwhile; a TWAP is sized and priced then. */
  startAt?: number | null;
  /** Once it ends on its own (not stopped, killed or failed), the same plan is scheduled again 24 hours after it started. */
  repeatDaily?: boolean;
}
/**
 * Agentic Trade: a scalping session. Flume reads D1 and H4 and, while both point the user's way, scalps that side on
 * the trigger timeframe, one position at a time, until the session has lost its stop loss or made its take profit (both shares of the margin), or
 * its time is up.
 */
export interface TradeInput extends PlanBase {
  kind: 'trade';
  frame: ScalpFrame;
  /** The session stops and closes once it has lost this share of the margin. */
  lossLimitPct: number;
  /** The session stops and closes once it has made this share of the margin. Null: until the stop loss or the time. */
  profitTargetPct: number | null;
  /** How long the session may run. */
  expiryHours: number;
}
/** TWAP: one position built in slices, then held under a stop loss and take profit priced from where it started. */
export interface TwapInput extends PlanBase {
  kind: 'twap';
  durationMin: number;
  slices: number;
  style: TwapStyle;
  /** The worst price a slice may fill at: at most this for a long, at least this for a short. Null: none. */
  limitPrice: number | null;
  /** A move of this many percent against the start closes the position. It rests on Perpl as a stop order. */
  stopLossPct: number;
  /** A move of this many percent in favour closes it. Null leaves the exit to the stop loss or the user. */
  takeProfitPct: number | null;
  // The schedule's shape and limits. All missing in plans saved before 2026-12-16, which ran even with none of them.
  /** How the size is spread over the duration. */
  trajectory?: Trajectory;
  /** Even and volume: -1..1, more of the size up front (+) or towards the end (-). */
  tilt?: number;
  /** Target: when most of the size goes in, in percent of the duration. */
  targetPct?: number;
  /** The biggest resting order a slice shows at once, in dollars; the rest follows as it fills. Null: the whole slice. */
  clipUsd?: number | null;
  /** A slice takes at most this percent of the volume the market usually trades over its interval. Null: no cap. */
  povLimitPct?: number | null;
  /** With a limit price: wait while the price is past it instead of skipping slices; the wait is added to the duration. */
  oolPause?: boolean;
  // Execution settings (2026-12-18). All optional: a plan without them runs as before.
  /** The preset it started from, for the record (ALGO_PRESETS). */
  preset?: string;
  /** Impact trajectory: 0..1, how urgent. */
  urgency?: number;
  /** POV trajectory: each slice is this percent of the volume the market usually trades over it. */
  povTargetPct?: number;
  /** A maker slice rests this many bps behind the touch (0: at the touch, one tick better where the spread allows). */
  passivenessBps?: number;
  /** When a slice takes, it may pay at most this many bps past the touch (else the default 50). */
  discretionBps?: number;
  /** At the end of the duration, take whatever is left (within the limit and discretion) so the size completes on time. */
  strictDuration?: boolean;
  /** A limit set as bps from the arrival price (worse for you): used when limitPrice is null. */
  limitBps?: number | null;
  /** Starts once all of these hold (StartCondition), after startAt or startPrice where one is set. Sized and priced then. */
  startWhen?: StartCondition[];
  /** Exit: once in profit, the stop loss follows the best price at this distance, in percent (a trailing stop). */
  trailingPct?: number | null;
  /** Exit in steps: take profit on a share of the position at each level (percent from the entry, percent of size). */
  takeProfitSteps?: { pct: number; sharePct: number }[];
  /** Max OTC: a slice worth at least this many dollars asks the venue's makers for a quote first (RFQ), where it has one. */
  otcAboveUsd?: number | null;
  /** Once the mark reaches this price, from whichever side of it the mark is when the plan is made. */
  startPrice?: number;
  /**
   * It closes a position instead of building one: `bias` is the side it trades (short sells a long), every order only
   * reduces, and it has no stop of its own (stopLossPct is 0): whatever protects the position stays on it.
   */
  exit?: {
    /** How much of the position it closes, in percent. */
    sharePct: number;
    /** The TWAP that built the position, holds its stop loss and books the result; null for a position no plan holds. */
    plan: number | null;
  };
}
/**
 * Liquidity Bot: resting post-only orders on both sides of the book, refilled as they fill, inside an exposure cap,
 * in cycles. levels: one order per side at each depth from the mid. grid: a ladder each side, `stepBps` apart, leaning
 * toward the side that sheds the position. Past `shedAtPct` of the cap it stops adding and works the position down to
 * `shedToPct`. `bias` is not used.
 */
export interface LiquidityInput extends PlanBase {
  kind: 'liquidity';
  mode: 'levels' | 'grid';
  /** Each order, in dollars. */
  sizeUsd: number;
  /** levels: the depths from the mid, in percent (0.01..10). */
  depthsPct?: number[];
  /** levels: how many times a filled level is posted again in a cycle. */
  refills?: number;
  /** grid: the distance between orders, bps (5..200), how many each side (1..10), the lean (0..4), the jitter (0..10%). */
  stepBps?: number;
  perSide?: number;
  lean?: number;
  jitterPct?: number;
  /** The most position it may hold, either way, in dollars. */
  maxExposureUsd: number;
  shedAtPct?: number;
  shedToPct?: number;
  /** Each cycle's length (hours), and how many cycles in all; between cycles the orders are cancelled and laid again. */
  cycleHours: number;
  runs: number;
  /** Ends (and closes what it holds) once it has lost this share of its margin. */
  lossLimitPct: number;
}
export const LIQUIDITY_RULES = { minDepthPct: 0.01, maxDepthPct: 10, maxLevels: 10, minStepBps: 5, maxStepBps: 200, maxPerSide: 10, maxLean: 4, maxJitterPct: 10, maxRuns: 20, maxCycleHours: 24, maxRefills: 50 };
export interface LiquidityView {
  mode: LiquidityInput['mode'];
  runsDone: number;
  runs: number;
  cycleEndsAt: number | null;
  orders: number;
  volumeUsd: number;
  positionUsd: number;
  shedding: boolean;
}

/** What the user picks to close a position in slices; the server works out the rest from the position. */
export type TwapExitInput = Pick<TwapInput, 'sym' | 'durationMin' | 'style' | 'limitPrice'> & { sharePct: number };
export type PlanInput = TradeInput | TwapInput | NeutralInput | LiquidityInput;
export type PlanField =
  | 'sym' | 'marginUsd' | 'leverage' | 'frame' | 'lossLimitPct' | 'profitTargetPct' | 'expiryHours'
  | 'stopLossPct' | 'takeProfitPct' | 'durationMin' | 'slices' | 'limitPrice' | 'minAprPct' | 'exitAprPct' | 'hedge'
  | 'trajectory' | 'tilt' | 'targetPct' | 'clipUsd' | 'povLimitPct'
  | 'urgency' | 'povTargetPct' | 'passivenessBps' | 'discretionBps' | 'limitBps' | 'startWhen' | 'trailingPct' | 'takeProfitSteps'
  | 'sizeUsd' | 'depthsPct' | 'refills' | 'stepBps' | 'perSide' | 'lean' | 'jitterPct' | 'maxExposureUsd' | 'shedAtPct' | 'cycleHours' | 'runs' | 'startAt' | 'startPrice';

export type PlanStatus = 'waiting' | 'entering' | 'open' | 'done';
export type PlanOutcome = 'take_profit' | 'stop_loss' | 'closed' | 'cancelled' | 'expired' | 'killed' | 'failed';

/** A plan as the terminal shows it. */
export interface PlanView {
  id: number;
  input: PlanInput;
  status: PlanStatus;
  outcome: PlanOutcome | null;
  /** Scheduled and not started yet: when it starts. */
  startsAt?: number | null;
  /** One plain sentence: what the plan is doing now, or why it ended. */
  note: string;
  /** Paused by the user (Pause): nothing new is sent until Resume. */
  pausedByUser?: boolean;
  createdAt: number;
  endedAt: number | null;
  targetSize: number;
  filledSize: number;
  /** The open position's (or the scalp's) entry. */
  avgEntry: number | null;
  /** The stop and target resting now: the TWAP's position's, or the scalp's in progress. */
  slPrice: number | null;
  tpPrice: number | null;
  /** The stop loss (and take profit) rest on the exchange itself, so they hold while Flume's server is down. */
  stopOnVenue: boolean;
  takeOnVenue: boolean;
  realizedUsd: number;
  feesUsd: number;
  unrealizedUsd: number;
  twap: TwapView | null;
  scalp: ScalpView | null;
  neutral: NeutralView | null;
  liquidity?: LiquidityView | null;
}

export interface TwapView {
  slicesDone: number;
  slices: number;
  nextAt: number | null;
  /** When it started; null while it waits for its start time or price, or when it ended before that. */
  startedAt: number | null;
  /** The mark when the plan started: the arrival price its fills are measured against. 0 before that. */
  arrival: number;
  makerPct: number | null;
  trajectory: Trajectory;
  /** Waiting: the price is past the limit (pause outside the limit) or the user paused it; and the time waited so far. */
  paused: boolean;
  pausedMs: number;
  /** The user paused it: it stays paused until they resume it. */
  pausedByUser: boolean;
  /** How the entry went against the market; null until something filled. */
  exec: TwapExec | null;
  /** The planned share filled by the end of each slice (slices + 1 points from 0 to 1); null before the first slice. */
  planned: number[] | null;
}

/** A TWAP's entry against the market. Costs are side-adjusted bps (see costBps): positive is worse than the benchmark. */
export interface TwapExec {
  /** The average entry against the arrival price. */
  arrivalBps: number;
  /** The average entry against the market's VWAP over the entry; null until entering ends and the bars are read. */
  vwapBps: number | null;
  marketVwap: number | null;
  /** The VWAP came from the market's traded volume; false: from the plain average of its bars (no volume reported). */
  vwapByVolume: boolean;
  /** Entry fees per dollar entered. */
  feeBps: number;
  /** The entry's share of the market's traded volume while it ran; null without volume. */
  participationPct: number | null;
  /** How far the market itself moved against the side between the start and the end of entering. */
  moveBps: number | null;
  /** The average entry against the mark when entering ended; null until then. Negative: the price went on in the side's favour. */
  departureBps: number | null;
}

/** What may change on a TWAP while it runs: its duration only grows, and its size (the margin) never goes under what has filled. */
export type TwapAmend = Partial<Pick<TwapInput, 'limitPrice' | 'stopLossPct' | 'takeProfitPct' | 'clipUsd' | 'povLimitPct' | 'durationMin' | 'marginUsd'>>;

/** One TWAP's entry as the execution report lists it. */
export interface TwapExecRow {
  id: number;
  sym: MarketSym;
  /** The side it traded: selling (short) for one that closed a long. */
  bias: Bias;
  /** It closed a position instead of building one. */
  exit: boolean;
  startedAt: number;
  endedAt: number | null;
  /** What it traded, in dollars at its fill prices. */
  notionalUsd: number;
  trajectory: Trajectory;
  style: TwapStyle;
  makerPct: number | null;
  exec: TwapExec;
}

export interface ScalpView {
  frame: ScalpFrame;
  d1: Trend;
  h4: Trend;
  market: MarketRead;
  mode: ScalpMode | null;
  scalps: number;
  wins: number;
  losses: number;
  /** Realised less fees, plus the open scalp at the mark. */
  sessionPnl: number;
  lossLimitUsd: number;
  targetUsd: number | null;
  endsAt: number;
  /** Why the scalp in progress (or waiting to fill) was taken. */
  why: string | null;
}

export const PLAN_RULES = {
  minMarginUsd: 1,
  minStopPct: 0.1,
  maxTakePct: 500,
  /** The stop must sit inside this share of the distance to liquidation. */
  stopShareOfLiq: 0.8,
  minLossLimitPct: 1,
  maxLossLimitPct: 100,
  maxProfitTargetPct: 1000,
  maxExpiryHours: 168,
  minDurationMin: 5,
  maxDurationMin: 1440,
  minSlices: 2,
  maxSlices: 120,
  minIntervalSec: 15,
  /** Each plan needs up to two of Perpl's 16 trigger orders per account; four plans leave room to spare. */
  maxActive: 4,
  /** A TWAP that starts later: its time is at most this many days ahead, and its price has as long to come. */
  maxWaitDays: 7,
} as const;

export const PLAN_DEFAULTS = {
  trade: { leverage: 3, frame: '15m' as ScalpFrame, lossLimitPct: 20, profitTargetPct: 30, expiryHours: 24 },
  twap: { leverage: 3, durationMin: 30, style: 'balanced' as TwapStyle, stopLossPct: 2, takeProfitPct: null as number | null },
};

const roundTo = (v: number, step: number) => Math.round(v / step) * step;
const floorTo = (v: number, step: number) => Math.floor(v / step + 1e-9) * step;
/** Strip float noise from a value on a tick grid (0.30000000000000004 -> 0.3). */
const clean = (v: number) => Number(v.toPrecision(12));
export const toTick = (v: number, tick: number) => clean(roundTo(v, tick));

/** The leverage at which a market liquidates; venues that do not say get a stricter guess than Perpl's real ones. */
export const maintLeverageOf = (spec: Pick<MarketSpec, 'maxLeverage' | 'maintLeverage'>) => spec.maintLeverage ?? spec.maxLeverage * 1.5;

/** The price `pct` percent away from `ref`: in the position's favour, or against it. */
export function priceAway(bias: Bias, ref: number, pct: number, against: boolean): number {
  const up = (bias === 'long') !== against;
  return ref * (1 + ((up ? 1 : -1) * pct) / 100);
}

/** Base units for `notional` dollars at `price`, rounded down to the market's size step. */
export const sizeFor = (notionalUsd: number, price: number, spec: Pick<MarketSpec, 'sizeStep'>) => clean(floorTo(notionalUsd / price, spec.sizeStep));

/** Perpl's liquidation price for a position of `size` at `entry` on `leverage` (its own formula, the margin as deposit). */
export const liquidationAt = (bias: Bias, entry: number, size: number, leverage: number, spec: Pick<MarketSpec, 'maxLeverage' | 'maintLeverage'>) =>
  liquidationPrice(bias === 'long', entry, size, (size * entry) / leverage, 0, maintLeverageOf(spec));

export interface PlanNumbers {
  ref: number;
  /** One position (one scalp, or the whole TWAP). */
  notionalUsd: number;
  /** Base units, rounded down to the market's size step. */
  size: number;
  /** TWAP: the position's stop and target. Agentic Trade: set per scalp from its entry, so null here. */
  slPrice: number | null;
  tpPrice: number | null;
  liqPrice: number;
  /** Percent move from the entry to liquidation. */
  liqPct: number;
  /** Fees of one round trip that ends at the stop: in, then the taker fee out. */
  feesUsd: number;
  /** What the stop loss costs: TWAP, the move plus fees; Agentic Trade, the session's whole loss limit. */
  lossUsd: number;
  profitUsd: number | null;
  /** Reward over risk. */
  rr: number | null;
  /** The stop loss as a share of the margin. */
  lossOfMarginPct: number;
  twap: { sliceSize: number; sliceUsd: number; intervalSec: number } | null;
}

export function planNumbers(p: PlanInput, spec: MarketSpec, mark: number): PlanNumbers {
  if (p.kind === 'twap' && p.startPrice && p.startPrice > 0) mark = p.startPrice; // it trades from there, not from here
  const size = sizeFor(p.marginUsd * p.leverage, mark, spec);
  const notionalUsd = size * mark;
  const liqPrice = liquidationAt(p.bias, mark, size, p.leverage, spec);
  const liqPct = Math.abs(liqPrice / mark - 1) * 100;
  // Scalps enter at market; TWAP slices enter as their style says. A stop always exits as taker.
  const makerIn = p.kind === 'twap' && p.style === 'passive';
  const feesUsd = (notionalUsd * ((makerIn ? spec.makerFeeBps : spec.takerFeeBps) + spec.takerFeeBps)) / 1e4;
  if (p.kind === 'trade' || p.kind === 'neutral' || p.kind === 'liquidity') {
    const lossUsd = (p.marginUsd * p.lossLimitPct) / 100;
    const profitUsd = p.kind === 'trade' && p.profitTargetPct ? (p.marginUsd * p.profitTargetPct) / 100 : null;
    return {
      ref: mark, notionalUsd, size, slPrice: null, tpPrice: null, liqPrice, liqPct, feesUsd, lossUsd, profitUsd,
      rr: profitUsd != null && lossUsd > 0 ? profitUsd / lossUsd : null, lossOfMarginPct: p.lossLimitPct, twap: null,
    };
  }
  const tick = spec.priceTick;
  const slPrice = toTick(priceAway(p.bias, mark, p.stopLossPct, true), tick);
  const tpPrice = p.takeProfitPct ? toTick(priceAway(p.bias, mark, p.takeProfitPct, false), tick) : null;
  const lossUsd = (notionalUsd * p.stopLossPct) / 100 + feesUsd;
  const profitUsd = p.takeProfitPct ? (notionalUsd * p.takeProfitPct) / 100 - feesUsd : null;
  return {
    ref: mark, notionalUsd, size, slPrice, tpPrice, liqPrice, liqPct, feesUsd, lossUsd, profitUsd,
    rr: profitUsd != null && lossUsd > 0 ? profitUsd / lossUsd : null, lossOfMarginPct: p.marginUsd > 0 ? (lossUsd / p.marginUsd) * 100 : 0,
    twap: p.slices > 0 ? { sliceSize: sizeFor(notionalUsd / p.slices, mark, spec), sliceUsd: notionalUsd / p.slices, intervalSec: (p.durationMin * 60) / p.slices } : null,
  };
}

export interface PlanContext {
  mark: number | null;
  /** The account's collateral; null when not known yet. */
  balanceUsd: number | null;
  /** Markets the market maker quotes: a plan there would share its position. */
  makerMarkets: MarketSym[];
  /** Markets another running plan already trades. */
  planMarkets: MarketSym[];
  activePlans: number;
}

/** Everything wrong with a plan, by field, in words for the person fixing it. Empty when it can go. */
export function planProblems(p: PlanInput, spec: MarketSpec | undefined, ctx: PlanContext): Partial<Record<PlanField, string>> {
  const out: Partial<Record<PlanField, string>> = {};
  const R = PLAN_RULES;
  if (!spec) return { sym: `${p.sym} is not listed on this venue.` };
  if (ctx.makerMarkets.includes(p.sym)) out.sym = `The market maker quotes ${p.sym}, and a plan would share its position. Pick another market, or take ${p.sym} out of the market maker first.`;
  else if (ctx.planMarkets.includes(p.sym)) out.sym = `Another plan already trades ${p.sym}. One plan per market.`;
  else if (ctx.activePlans >= R.maxActive) out.sym = `${R.maxActive} plans are running, the most at once. Let one finish or cancel it first.`;
  const wait = p.startAt != null ? p.startAt - Date.now() : 1;
  if (!(wait > 0 && wait <= R.maxWaitDays * 86_400_000)) out.startAt = `A time from now, up to ${R.maxWaitDays} days ahead.`;
  if (p.kind === 'liquidity') {
    const L = LIQUIDITY_RULES;
    if (!(p.marginUsd >= R.minMarginUsd)) out.marginUsd = `At least ${usd(R.minMarginUsd)}.`;
    else if (ctx.balanceUsd != null && p.marginUsd > ctx.balanceUsd) out.marginUsd = `Only ${usd(ctx.balanceUsd, 2)} is free.`;
    if (!(Number.isInteger(p.leverage) && p.leverage >= 1 && p.leverage <= spec.maxLeverage)) out.leverage = `Between 1x and ${spec.maxLeverage}x on ${p.sym}.`;
    const min = spec.minNotionalUsd ?? 0;
    if (!(p.sizeUsd >= Math.max(1, min))) out.sizeUsd = `Each order at least ${usd(Math.max(1, min))}${min ? ', the smallest order here' : ''}.`;
    if (!(p.maxExposureUsd >= p.sizeUsd && p.maxExposureUsd <= p.marginUsd * p.leverage)) {
      // Unset order size or margin: no bounds to quote yet.
      out.maxExposureUsd = out.sizeUsd || out.marginUsd || out.leverage || !Number.isFinite(p.sizeUsd * p.marginUsd * p.leverage)
        ? 'Between one order and margin times leverage: set those first.'
        : `Between one order (${usd(p.sizeUsd)}) and margin times leverage (${usd(p.marginUsd * p.leverage)}).`;
    }
    if (p.mode === 'levels') {
      const d = p.depthsPct ?? [];
      if (!d.length || d.length > L.maxLevels || d.some((x) => !(x >= L.minDepthPct && x <= L.maxDepthPct))) out.depthsPct = `One to ${L.maxLevels} depths, each between ${L.minDepthPct}% and ${L.maxDepthPct}%.`;
      if (!(Number.isInteger(p.refills ?? 0) && (p.refills ?? 0) >= 0 && (p.refills ?? 0) <= L.maxRefills)) out.refills = `Between 0 and ${L.maxRefills}.`;
    } else {
      if (!((p.stepBps ?? 0) >= L.minStepBps && (p.stepBps ?? 0) <= L.maxStepBps)) out.stepBps = `Between ${L.minStepBps} and ${L.maxStepBps} bps.`;
      if (!(Number.isInteger(p.perSide ?? 0) && (p.perSide ?? 0) >= 1 && (p.perSide ?? 0) <= L.maxPerSide)) out.perSide = `Between 1 and ${L.maxPerSide} orders each side.`;
      if (!((p.lean ?? 0) >= 0 && (p.lean ?? 0) <= L.maxLean)) out.lean = `Between 0 and ${L.maxLean}.`;
      if (!((p.jitterPct ?? 0) >= 0 && (p.jitterPct ?? 0) <= L.maxJitterPct)) out.jitterPct = `Between 0% and ${L.maxJitterPct}%.`;
    }
    if (!((p.shedAtPct ?? 80) > (p.shedToPct ?? 50) && (p.shedAtPct ?? 80) <= 100 && (p.shedToPct ?? 50) >= 0)) out.shedAtPct = 'Shed from a higher share of the cap than it sheds to, both within 0–100%.';
    if (!(p.cycleHours >= 1 && p.cycleHours <= L.maxCycleHours)) out.cycleHours = `Between 1 and ${L.maxCycleHours} hours.`;
    if (!(Number.isInteger(p.runs) && p.runs >= 1 && p.runs <= L.maxRuns)) out.runs = `Between 1 and ${L.maxRuns} cycles.`;
    if (!(p.lossLimitPct > 0 && p.lossLimitPct <= 100)) out.lossLimitPct = 'Between 0% and 100% of the margin.';
    return out;
  }
  else if (!ctx.mark) out.sym = `No price for ${p.sym} yet. Try again in a moment.`;

  if (!(p.leverage >= 1 && p.leverage <= spec.maxLeverage)) out.leverage = `Between 1x and ${spec.maxLeverage}x on ${p.sym}.`;
  if (!(p.marginUsd >= R.minMarginUsd)) out.marginUsd = `At least ${usd(R.minMarginUsd)}.`;
  else if (ctx.balanceUsd != null && p.marginUsd > ctx.balanceUsd) out.marginUsd = `More than the ${usd(ctx.balanceUsd, 2)} still free in your account.`;

  if (p.kind === 'trade') {
    // Only 15m is offered: on 1m and 5m the bars' range is too small against the fees and the same trigger lost in every
    // market (replay, 2026-11-17). Sessions started on them still run.
    if (p.frame !== '15m') out.frame = 'Only 15m: on 1m and 5m the fees outweigh the move.';
    if (!(p.lossLimitPct >= R.minLossLimitPct && p.lossLimitPct <= R.maxLossLimitPct)) out.lossLimitPct = `Between ${R.minLossLimitPct}% and ${R.maxLossLimitPct}% of the margin.`;
    if (p.profitTargetPct != null && !(p.profitTargetPct >= R.minLossLimitPct && p.profitTargetPct <= R.maxProfitTargetPct)) out.profitTargetPct = `Between ${R.minLossLimitPct}% and ${R.maxProfitTargetPct}% of the margin, or off.`;
    if (!(p.expiryHours >= 1 && p.expiryHours <= R.maxExpiryHours)) out.expiryHours = `Between 1 and ${R.maxExpiryHours} hours.`;
  } else if (p.kind === 'neutral') {
    // Its own fields are checked by neutralProblems, with the hedge venue's numbers.
  } else {
    if (!(p.stopLossPct >= R.minStopPct)) out.stopLossPct = `At least ${R.minStopPct}%.`;
    if (p.takeProfitPct != null && !(p.takeProfitPct >= R.minStopPct && p.takeProfitPct <= R.maxTakePct)) out.takeProfitPct = `Between ${R.minStopPct}% and ${R.maxTakePct}%.`;
    if (!(Number.isInteger(p.durationMin) && p.durationMin >= R.minDurationMin && p.durationMin <= R.maxDurationMin)) out.durationMin = `Between ${R.minDurationMin} minutes and ${R.maxDurationMin / 60} hours.`;
    if (!(Number.isInteger(p.slices) && p.slices >= R.minSlices && p.slices <= R.maxSlices)) out.slices = `Between ${R.minSlices} and ${R.maxSlices} slices.`;
    else if (!out.durationMin && (p.durationMin * 60) / p.slices < R.minIntervalSec) out.slices = `Slices must be at least ${R.minIntervalSec} s apart: fewer slices or a longer duration.`;
    if (p.limitPrice != null && !(p.limitPrice > 0)) out.limitPrice = 'A price above zero, or leave it empty.';
    if (p.tilt != null && !(p.tilt >= -1 && p.tilt <= 1)) out.tilt = 'Between -1 (towards the end) and 1 (up front).';
    if (p.targetPct != null && !(p.targetPct >= 0 && p.targetPct <= 100)) out.targetPct = 'Between 0% and 100% of the duration.';
    if (p.clipUsd != null && !(p.clipUsd >= ALGO_RULES.minClipUsd)) out.clipUsd = `At least ${usd(ALGO_RULES.minClipUsd)}, or leave it empty.`;
    if (p.povLimitPct != null && !(p.povLimitPct > 0 && p.povLimitPct <= 100)) out.povLimitPct = 'Between 0% and 100%, or leave it empty.';
    if (p.urgency != null && !(p.urgency >= 0 && p.urgency <= 1)) out.urgency = 'Between 0 and 1.';
    if (p.trajectory === 'pov' && !(p.povTargetPct != null && p.povTargetPct > 0 && p.povTargetPct <= 50)) out.povTargetPct = 'A POV takes between 0% and 50% of the market volume.';
    if (p.passivenessBps != null && !(p.passivenessBps >= 0 && p.passivenessBps <= 100)) out.passivenessBps = 'Between 0 and 100 bps behind the touch.';
    if (p.discretionBps != null && !(p.discretionBps >= 0 && p.discretionBps <= 500)) out.discretionBps = 'Between 0 and 500 bps past the touch.';
    if (p.limitBps != null && !(p.limitBps > 0 && p.limitBps <= 2000)) out.limitBps = 'Between 0 and 2,000 bps from the arrival price.';
    if (p.startWhen && (p.startWhen.length > 4 || p.startWhen.some((c) => !Number.isFinite(c.value)))) out.startWhen = 'Up to four conditions, each with a number.';
    if (p.trailingPct != null && !(p.trailingPct >= 0.1 && p.trailingPct <= 50)) out.trailingPct = 'A trailing distance between 0.1% and 50%.';
    if (p.takeProfitSteps?.length) {
      const total = p.takeProfitSteps.reduce((a, x) => a + x.sharePct, 0);
      if (p.takeProfitSteps.length > 5 || p.takeProfitSteps.some((x) => !(x.pct > 0 && x.pct <= 1000 && x.sharePct > 0)) || total > 100.0001) out.takeProfitSteps = 'Up to five steps, each above 0%, their shares adding up to 100% at most.';
    }
    if (p.startPrice != null && !(p.startPrice > 0)) out.startPrice = 'The price to wait for, above zero.';
    else if (p.startPrice != null && p.startAt != null) out.startPrice = 'A start time or a start price, not both.';
  }

  if (ctx.mark && !out.leverage && !out.marginUsd) {
    const n = planNumbers(p, spec, ctx.mark);
    if (!(n.size > 0)) out.marginUsd = `Too small: one ${p.sym} size step is ${spec.sizeStep} (${usd(spec.sizeStep * n.ref, 2)} at this price, before leverage).`;
    else if (spec.minNotionalUsd && n.notionalUsd < spec.minNotionalUsd) out.marginUsd = `Too small: the smallest ${p.sym} order here is ${usd(spec.minNotionalUsd)} of position (margin × leverage).`;
    if (p.kind === 'twap' && !out.stopLossPct && p.stopLossPct > n.liqPct * R.stopShareOfLiq) {
      out.stopLossPct = `At ${p.leverage}x the position is liquidated about ${n.liqPct.toFixed(2)}% away. Keep the stop under ${(n.liqPct * R.stopShareOfLiq).toFixed(2)}%, or lower the leverage.`;
    }
    if (p.kind === 'twap' && n.size > 0 && n.twap && !out.slices && n.twap.sliceSize < spec.sizeStep) {
      out.slices = `Each slice would be under one ${p.sym} size step. Use fewer slices or more margin.`;
    } else if (p.kind === 'twap' && n.twap && !out.slices && spec.minNotionalUsd && n.twap.sliceSize * n.ref < spec.minNotionalUsd) {
      out.slices = `Each slice would be under the smallest ${p.sym} order here (${usd(spec.minNotionalUsd)}). Use fewer slices or more margin.`;
    }
    // Each step is an order of its own, at its own price: one under the venue's smallest would never be placed.
    if (p.kind === 'twap' && !out.takeProfitSteps && spec.minNotionalUsd && n.size > 0) {
      const small = (p.takeProfitSteps ?? []).findIndex((x) => floorTo((n.size * x.sharePct) / 100, spec.sizeStep) * priceAway(p.bias, n.ref, x.pct, false) < spec.minNotionalUsd!);
      if (small >= 0) out.takeProfitSteps = `Step ${small + 1} would be under the smallest ${p.sym} order here (${usd(spec.minNotionalUsd)}). Use fewer steps, a larger share or more margin.`;
    }
  }
  return out;
}

/** A TWAP's schedule shape, with the defaults of plans saved before these fields existed. */
export const shapeOf = (p: TwapInput): ScheduleShape => ({ trajectory: p.trajectory ?? 'even', tilt: p.tilt ?? 0, target: (p.targetPct ?? 50) / 100, urgency: p.urgency ?? 0.5 });

export const TRAJECTORY_LABEL: Record<Trajectory, string> = { even: 'Even (TWAP)', volume: 'Volume (VWAP)', target: 'Target Time', impact: 'Impact Minimization', pov: 'POV' };

/** A sensible slice count for a duration: about one a minute, at most PLAN_RULES.maxSlices, at least two. */
export const twapSlicesFor = (durationMin: number) => Math.max(PLAN_RULES.minSlices, Math.min(PLAN_RULES.maxSlices, Math.round(durationMin)));

/**
 * How a TWAP closes `sharePct` of a position of `held`: the size, and about a slice a minute, fewer when a slice would
 * come near the venue's smallest order (each is given or taken a fifth). Size 0: too small to close in slices.
 */
export function exitSchedule(held: number, sharePct: number, durationMin: number, spec: Pick<MarketSpec, 'sizeStep' | 'minNotionalUsd'>, mark: number): { size: number; slices: number } {
  const size = sharePct >= 100 ? held : clean(floorTo((held * sharePct) / 100, spec.sizeStep));
  const least = Math.max(spec.sizeStep, ((spec.minNotionalUsd ?? 0) * 1.3) / mark);
  return { size: size >= spec.sizeStep ? size : 0, slices: Math.max(1, Math.min(twapSlicesFor(durationMin), Math.floor(size / least + 1e-9))) };
}
/** A TWAP that closes a position (TwapInput.exit), or undefined for every other plan. */
export const exitOf = (p: PlanInput) => (p.kind === 'twap' ? p.exit : undefined);
/** A TWAP still waiting for its start time or price: it has sent nothing and holds nothing. */
export const unstarted = (p: { input: PlanInput; status: PlanStatus }) => p.input.kind === 'twap' && p.status === 'waiting';
/** What a plan is, in words. */
export const kindName = (p: PlanInput) => `${KIND_LABEL[p.kind]}${exitOf(p) ? ' Exit' : ''}`;
/** The side of the position a plan holds, or closes. */
export const sideOf = (p: PlanInput): Bias => (exitOf(p) ? (p.bias === 'long' ? 'short' : 'long') : p.bias);

/** A plan's result so far: a scalping session's own count, else realized less fees plus the open position's. */
export const planPnl = (p: PlanView) => p.neutral?.pnlUsd ?? p.scalp?.sessionPnl ?? p.realizedUsd - p.feesUsd + p.unrealizedUsd;

export const KIND_LABEL: Record<PlanInput['kind'], string> = { trade: 'Agentic Trade', twap: 'TWAP', neutral: 'Delta Neutral', liquidity: 'Liquidity Bot' };
export const BIAS_LABEL: Record<Bias, string> = { long: 'Long', short: 'Short' };
export const STYLE_LABEL: Record<TwapStyle, string> = { passive: 'Passive', balanced: 'Balanced', aggressive: 'Aggressive' };
export const OUTCOME_LABEL: Record<PlanOutcome, string> = {
  take_profit: 'Take profit', stop_loss: 'Stop loss', closed: 'Closed', cancelled: 'Cancelled', expired: 'Expired', killed: 'Killed', failed: 'Failed',
};
