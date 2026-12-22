// Agentic Trade and TWAP: trading the user directs and Flume carries out. The numbers a plan implies and the checks it
// must pass live here once, so the setup page shows exactly what the server enforces.

import { ALGO_RULES, type ScheduleShape, type Trajectory } from './algo';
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
  // When it starts: at once, unless one of these is set. It sends nothing before that, and is sized and priced then.
  /** At this time (ms). */
  startAt?: number;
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
/** What the user picks to close a position in slices; the server works out the rest from the position. */
export type TwapExitInput = Pick<TwapInput, 'sym' | 'durationMin' | 'style' | 'limitPrice'> & { sharePct: number };
export type PlanInput = TradeInput | TwapInput | NeutralInput;
export type PlanField =
  | 'sym' | 'marginUsd' | 'leverage' | 'frame' | 'lossLimitPct' | 'profitTargetPct' | 'expiryHours'
  | 'stopLossPct' | 'takeProfitPct' | 'durationMin' | 'slices' | 'limitPrice' | 'minAprPct' | 'exitAprPct' | 'hedge'
  | 'trajectory' | 'tilt' | 'targetPct' | 'clipUsd' | 'povLimitPct' | 'startAt' | 'startPrice';

export type PlanStatus = 'waiting' | 'entering' | 'open' | 'done';
export type PlanOutcome = 'take_profit' | 'stop_loss' | 'closed' | 'cancelled' | 'expired' | 'killed' | 'failed';

/** A plan as the terminal shows it. */
export interface PlanView {
  id: number;
  input: PlanInput;
  status: PlanStatus;
  outcome: PlanOutcome | null;
  /** One plain sentence: what the plan is doing now, or why it ended. */
  note: string;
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

/** What may change on a TWAP while it runs. Its size, leverage and schedule stay as it started. */
export type TwapAmend = Partial<Pick<TwapInput, 'limitPrice' | 'stopLossPct' | 'takeProfitPct' | 'clipUsd' | 'povLimitPct'>>;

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
  if (p.kind === 'trade' || p.kind === 'neutral') {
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
    const wait = p.startAt != null ? p.startAt - Date.now() : 1;
    if (!(wait > 0 && wait <= R.maxWaitDays * 86_400_000)) out.startAt = `A time from now, up to ${R.maxWaitDays} days ahead.`;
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
  }
  return out;
}

/** A TWAP's schedule shape, with the defaults of plans saved before these fields existed. */
export const shapeOf = (p: TwapInput): ScheduleShape => ({ trajectory: p.trajectory ?? 'even', tilt: p.tilt ?? 0, target: (p.targetPct ?? 50) / 100 });

export const TRAJECTORY_LABEL: Record<Trajectory, string> = { even: 'Even (TWAP)', volume: 'Volume (VWAP)', target: 'Target Time' };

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

export const KIND_LABEL: Record<PlanInput['kind'], string> = { trade: 'Agentic Trade', twap: 'TWAP', neutral: 'Delta Neutral' };
export const BIAS_LABEL: Record<Bias, string> = { long: 'Long', short: 'Short' };
export const STYLE_LABEL: Record<TwapStyle, string> = { passive: 'Passive', balanced: 'Balanced', aggressive: 'Aggressive' };
export const OUTCOME_LABEL: Record<PlanOutcome, string> = {
  take_profit: 'Take profit', stop_loss: 'Stop loss', closed: 'Closed', cancelled: 'Cancelled', expired: 'Expired', killed: 'Killed', failed: 'Failed',
};
