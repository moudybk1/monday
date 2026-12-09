// Delta Neutral: the same market held long on one venue and short on the other, Perpl against Hyperliquid, so the
// price cancels out and what is left is the difference in funding between the two. The numbers it implies and the
// checks it must pass live here, so the setup page shows exactly what the server enforces.

import { usd } from './format';
import { liquidationAt, type Bias } from './plan';
import type { MarketSpec, MarketSym } from './types';

/** A Hyperliquid perp as the hedge leg needs it. */
export interface HedgeMarket {
  sym: MarketSym;
  szDecimals: number;
  maxLeverage: number;
  takerFeeBps: number;
  /** Hyperliquid pays funding every hour: this is that hour's rate, a fraction (positive: longs pay shorts). */
  fundingHourly: number;
  mark: number;
}

/** One market's funding on both venues, per hour, and what the pair earns each way. For the setup page. */
export interface NeutralRate {
  sym: MarketSym;
  perplHourly: number | null;
  hlHourly: number | null;
  /** Perpl long and Hyperliquid short: what that pair earns, as a yearly percentage of one leg. */
  longAprPct: number | null;
  shortAprPct: number | null;
  /** The side for Perpl that earns more right now. */
  best: Bias | null;
  hl: HedgeMarket | null;
  perplMark: number | null;
}

export const NEUTRAL_RULES = {
  /** Each leg is margined on its own venue, so a move that helps one leg can liquidate the other: leverage stays low. */
  maxLeverage: 5,
  minAprPct: 1,
  maxAprPct: 500,
  minLossLimitPct: 1,
  maxLossLimitPct: 50,
  maxExpiryHours: 720,
  /** The pair closes once the price has gone this share of the way to either leg's liquidation. */
  bandShareOfLiq: 0.7,
  /** The carry must stay under the exit rate this long before the pair is closed: funding is noisy minute to minute. */
  exitConfirmMin: 30,
  /** Entered in this many chunks, this far apart: Perpl's book is thin. */
  chunks: 4,
  chunkGapSec: 15,
  /** Hyperliquid refuses an order worth less than this. */
  hlMinOrderUsd: 10,
} as const;

/** Every chunk, and so every hedge order, is worth at least this: Hyperliquid's minimum with room for the price to move. */
export const NEUTRAL_MIN_CHUNK_USD = NEUTRAL_RULES.hlMinOrderUsd * 1.2;

/** How many chunks a pair this size enters in: up to NEUTRAL_RULES.chunks, fewer where a chunk would fall under the minimum. */
export const neutralChunks = (notionalUsd: number) => Math.max(1, Math.min(NEUTRAL_RULES.chunks, Math.floor(notionalUsd / NEUTRAL_MIN_CHUNK_USD + 1e-9)));

export const NEUTRAL_DEFAULTS = { leverage: 2, minAprPct: 15, exitAprPct: 0, lossLimitPct: 10, expiryHours: 168 };

export const HOURS_PER_YEAR = 24 * 365;
/** A rate paid every `intervalSec`, per hour. */
export const hourlyOf = (rate: number, intervalSec: number) => (rate * 3600) / Math.max(1, intervalSec);
export const aprOf = (hourly: number) => hourly * HOURS_PER_YEAR * 100;

/**
 * What the pair earns per hour, a fraction of one leg's notional. A long pays the rate and a short receives it, so the
 * Perpl long and Hyperliquid short earn Hyperliquid's rate less Perpl's.
 */
export const carryHourly = (bias: Bias, perplHourly: number, hlHourly: number) => (bias === 'long' ? hlHourly - perplHourly : perplHourly - hlHourly);

/** The Perpl side that earns the funding difference: short where funding is higher. */
export const bestBias = (perplHourly: number, hlHourly: number): Bias => (perplHourly > hlHourly ? 'short' : 'long');

/** The coarser of the two size grids (both are powers of ten), so one size is valid on either venue. */
export const pairStep = (spec: Pick<MarketSpec, 'sizeStep'>, hl: Pick<HedgeMarket, 'szDecimals'>) => Math.max(spec.sizeStep, 10 ** -hl.szDecimals);
const floorTo = (v: number, step: number) => Number((Math.floor(v / step + 1e-9) * step).toPrecision(12));

/** Hyperliquid's liquidation for an isolated position: maintenance margin is half the initial margin at its max leverage. */
export function hlLiquidation(long: boolean, entry: number, leverage: number, maxLeverage: number): number {
  const d = Math.max(0, 1 / leverage - 1 / (2 * maxLeverage));
  return long ? entry * (1 - d) : entry * (1 + d);
}

export interface NeutralNumbers {
  /** Base units on each leg. */
  size: number;
  notionalUsd: number;
  carryHourly: number;
  aprPct: number;
  /** Funding per day at today's rates, in dollars. */
  carryDayUsd: number;
  /** Taker in and out on both legs. */
  feesUsd: number;
  /** Hours of today's carry that pay the fees back. Null when the carry is not positive. */
  breakEvenHours: number | null;
  perplLiq: number;
  hlLiq: number;
  /** The pair closes beyond these: they rest as stops on both venues. */
  bandUp: number;
  bandDown: number;
  lossUsd: number;
}

/** The band from both legs' liquidation prices: the Perpl leg's on its losing side, Hyperliquid's on the other. */
export function neutralBand(bias: Bias, entry: number, perplLiq: number, hlLiq: number) {
  const k = NEUTRAL_RULES.bandShareOfLiq;
  const down = bias === 'long' ? perplLiq : hlLiq;
  const up = bias === 'long' ? hlLiq : perplLiq;
  return { bandUp: entry + k * (up - entry), bandDown: entry - k * (entry - down) };
}

export function neutralNumbers(input: NeutralInput, spec: MarketSpec, hl: HedgeMarket, mark: number, perplHourly: number): NeutralNumbers {
  const size = floorTo((input.marginUsd * input.leverage) / mark, pairStep(spec, hl));
  const notionalUsd = size * mark;
  const carry = carryHourly(input.bias, perplHourly, hl.fundingHourly);
  const feesUsd = (notionalUsd * 2 * (spec.takerFeeBps + hl.takerFeeBps)) / 1e4;
  const carryHourUsd = carry * notionalUsd;
  const perplLiq = liquidationAt(input.bias, mark, size || 1, input.leverage, spec);
  const hlLiq = hlLiquidation(input.bias === 'short', mark, input.leverage, hl.maxLeverage);
  return {
    size, notionalUsd, carryHourly: carry, aprPct: aprOf(carry), carryDayUsd: carryHourUsd * 24, feesUsd,
    breakEvenHours: carryHourUsd > 0 ? feesUsd / carryHourUsd : null, perplLiq, hlLiq, ...neutralBand(input.bias, mark, perplLiq, hlLiq),
    lossUsd: (input.marginUsd * input.lossLimitPct) / 100,
  };
}

/** The Delta Neutral input: `bias` is the Perpl leg's side; Hyperliquid holds the other. `marginUsd` is each leg's. */
export interface NeutralInput {
  kind: 'neutral';
  sym: MarketSym;
  bias: Bias;
  marginUsd: number;
  leverage: number;
  /** Enter once the pair earns at least this, a yearly percentage of one leg. */
  minAprPct: number;
  /** Close once it has earned less than this for NEUTRAL_RULES.exitConfirmMin minutes. */
  exitAprPct: number;
  /** Close once the pair (both legs' prices, fees and funding) has lost this share of one leg's margin. */
  lossLimitPct: number;
  expiryHours: number;
}

export interface NeutralContext {
  hl: HedgeMarket | null;
  /** Free collateral on Hyperliquid, less what running pairs hold there; null when not known. */
  hlFreeUsd: number | null;
  /** The hedge account already holds this market. */
  hlHeld: boolean;
}

/** The checks only Delta Neutral has. `planProblems` runs the rest (market, margin on Perpl, leverage on Perpl). */
export function neutralProblems(p: NeutralInput, spec: MarketSpec | undefined, mark: number | null, ctx: NeutralContext): Partial<Record<'sym' | 'leverage' | 'marginUsd' | 'minAprPct' | 'exitAprPct' | 'lossLimitPct' | 'expiryHours' | 'hedge', string>> {
  const out: ReturnType<typeof neutralProblems> = {};
  const R = NEUTRAL_RULES;
  if (!ctx.hl) out.hedge = `${p.sym} is not listed on Hyperliquid, or its prices have not arrived yet.`;
  else if (ctx.hlHeld) out.hedge = `Your Hyperliquid account already holds ${p.sym}. Close it there first, or pick another market.`;
  const maxLev = Math.min(R.maxLeverage, spec?.maxLeverage ?? R.maxLeverage, ctx.hl?.maxLeverage ?? R.maxLeverage);
  if (!(Number.isInteger(p.leverage) && p.leverage >= 1 && p.leverage <= maxLev)) out.leverage = `Between 1x and ${maxLev}x: each leg is margined on its own venue, so a big move must not liquidate either.`;
  if (ctx.hlFreeUsd != null && p.marginUsd > ctx.hlFreeUsd) out.marginUsd = `Each leg takes this margin, and only ${usd(ctx.hlFreeUsd, 2)} is free on Hyperliquid.`;
  if (!(p.minAprPct >= R.minAprPct && p.minAprPct <= R.maxAprPct)) out.minAprPct = `Between ${R.minAprPct}% and ${R.maxAprPct}% a year.`;
  if (!(p.exitAprPct < p.minAprPct)) out.exitAprPct = 'Below the entry rate, or the pair would close as soon as it opens.';
  else if (!(p.exitAprPct >= -R.maxAprPct)) out.exitAprPct = `At least -${R.maxAprPct}%.`;
  if (!(p.lossLimitPct >= R.minLossLimitPct && p.lossLimitPct <= R.maxLossLimitPct)) out.lossLimitPct = `Between ${R.minLossLimitPct}% and ${R.maxLossLimitPct}% of one leg's margin.`;
  if (!(p.expiryHours >= 1 && p.expiryHours <= R.maxExpiryHours)) out.expiryHours = `Between 1 hour and ${R.maxExpiryHours / 24} days.`;
  if (spec && ctx.hl && mark && !out.leverage && !out.marginUsd) {
    const step = pairStep(spec, ctx.hl);
    const size = floorTo((p.marginUsd * p.leverage) / mark, step);
    if (size < step) out.marginUsd = `Too small: one ${p.sym} step on both venues is ${step} (${usd(step * mark, 2)} at this price, before leverage).`;
    else if (size * mark < NEUTRAL_MIN_CHUNK_USD) out.marginUsd = `Too small: each leg must be worth at least ${usd(NEUTRAL_MIN_CHUNK_USD, 2)} (margin times leverage). Hyperliquid refuses orders under ${usd(NEUTRAL_RULES.hlMinOrderUsd, 0)}.`;
  }
  return out;
}

export interface NeutralView {
  hedgeVenue: 'hyperliquid' | 'paper';
  /** Signed base units, long positive. */
  perplSize: number;
  hlSize: number;
  hlEntry: number | null;
  /** The two legs' sizes added up, in dollars: zero is fully hedged. */
  deltaUsd: number;
  perplAprPct: number | null;
  hlAprPct: number | null;
  /** What the pair earns now on its side, a yearly percentage. */
  carryAprPct: number | null;
  /** Funding earned so far, from the rates seen each second (an estimate: each venue settles its own). */
  fundingUsd: number;
  /** Both legs' price results less both venues' fees. */
  basisUsd: number;
  hlFeesUsd: number;
  pnlUsd: number;
  bandUp: number | null;
  bandDown: number | null;
  /** The band rests as stops on Hyperliquid too. */
  hedgeStopsOnVenue: boolean;
  lossLimitUsd: number;
  endsAt: number;
  /** Since when the carry has been under the exit rate; null while it is not. */
  belowExitSince: number | null;
  /** Both legs are being closed: nothing more to ask of it. */
  closing: boolean;
}
