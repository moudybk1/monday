// Delta Neutral: the same market held long on one venue and short on another (any two Flume trades, in the same mode),
// so the price cancels out and what is left is the difference in funding between the two. The numbers it implies and the
// checks it must pass live here, so the setup page shows exactly what the server enforces.

import { usd } from './format';
import { liquidationAt, type Bias } from './plan';
import type { MarketSpec, MarketSym } from './types';
import type { VenueId } from './venues';

/** The hedge venue's market, as Delta Neutral reads it. */
export interface HedgeMarket {
  sym: MarketSym;
  szDecimals: number;
  /** Its size grid, base units. */
  sizeStep: number;
  maxLeverage: number;
  /** The leverage it liquidates at (maintenance margin); absent where the venue does not say. */
  maintLeverage?: number;
  takerFeeBps: number;
  /** Funding per hour, a fraction (positive: longs pay shorts), whatever interval the venue pays it on. */
  fundingHourly: number;
  mark: number;
  /** Its smallest order, USD; absent where it has none. */
  minNotionalUsd?: number;
}

/** One market's funding on both venues, per hour, and what the pair earns each way. For the setup page. */
export interface NeutralRate {
  sym: MarketSym;
  venueHourly: number | null;
  hedgeHourly: number | null;
  /** Long on the venue and short on the hedge venue: what that pair earns, as a yearly percentage of one leg. */
  longAprPct: number | null;
  shortAprPct: number | null;
  /** The side on the venue that earns more right now. */
  best: Bias | null;
  hedge: HedgeMarket | null;
  venueMark: number | null;
}

export const NEUTRAL_RULES = {
  /** Each leg is margined on its own venue, so a move that helps one leg can liquidate the other: leverage stays low. */
  maxLeverage: 5,
  minAprPct: 1,
  maxAprPct: 500,
  minLossLimitPct: 1,
  maxLossLimitPct: 90, // the BD report's presets are 50, 75 and 90% (NEUTRAL_LOSS_PRESETS)
  maxExpiryHours: 720,
  /** The pair closes once the price has gone this share of the way to either leg's liquidation. */
  bandShareOfLiq: 0.7,
  /** The carry must stay under the exit rate this long before the pair is closed: funding is noisy minute to minute. */
  exitConfirmMin: 30,
  /** Entered in this many chunks, this far apart: neither venue's book has to take the whole size at once. */
  chunks: 4,
  chunkGapSec: 15,
  /** The smallest order either leg sends, USD: the venues' common minimum (Hyperliquid, Paradex, Lighter: $10). */
  minOrderUsd: 10,
} as const;

/** Every chunk, and so every hedge order, is worth at least this: the minimum order with room for the price to move. */
export const NEUTRAL_MIN_CHUNK_USD = NEUTRAL_RULES.minOrderUsd * 1.2;

/** How many chunks a pair this size enters in: up to NEUTRAL_RULES.chunks, fewer where a chunk would fall under the minimum. */
export const neutralChunks = (notionalUsd: number) => Math.max(1, Math.min(NEUTRAL_RULES.chunks, Math.floor(notionalUsd / NEUTRAL_MIN_CHUNK_USD + 1e-9)));

export const NEUTRAL_DEFAULTS = { leverage: 2, minAprPct: 15, exitAprPct: 0, lossLimitPct: 10, expiryHours: 168 };

export const HOURS_PER_YEAR = 24 * 365;
/** A rate paid every `intervalSec`, per hour. */
export const hourlyOf = (rate: number, intervalSec: number) => (rate * 3600) / Math.max(1, intervalSec);
export const aprOf = (hourly: number) => hourly * HOURS_PER_YEAR * 100;

/**
 * What the pair earns per hour, a fraction of one leg's notional. A long pays the rate and a short receives it, so a long
 * on the venue with a short on the hedge venue earns the hedge venue's rate less the venue's.
 */
export const carryHourly = (bias: Bias, venueHourly: number, hedgeHourly: number) => (bias === 'long' ? hedgeHourly - venueHourly : venueHourly - hedgeHourly);

/** The venue's side that earns the funding difference: short where funding is higher. */
export const bestBias = (venueHourly: number, hedgeHourly: number): Bias => (venueHourly > hedgeHourly ? 'short' : 'long');

/** The coarser of the two size grids (powers of ten on every venue Flume trades), so one size is valid on either venue. */
export const pairStep = (spec: Pick<MarketSpec, 'sizeStep'>, hedge: Pick<HedgeMarket, 'sizeStep'>) => Math.max(spec.sizeStep, hedge.sizeStep);
const floorTo = (v: number, step: number) => Number((Math.floor(v / step + 1e-9) * step).toPrecision(12));

/**
 * The hedge leg's liquidation for an isolated position: its margin used up down to the venue's maintenance margin
 * (half the initial margin at max leverage where the venue does not say, as on Hyperliquid).
 */
export function hedgeLiquidation(long: boolean, entry: number, leverage: number, hedge: Pick<HedgeMarket, 'maxLeverage' | 'maintLeverage'>): number {
  const d = Math.max(0, 1 / leverage - 1 / (hedge.maintLeverage ?? 2 * hedge.maxLeverage));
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
  venueLiq: number;
  hedgeLiq: number;
  /** The pair closes beyond these: they rest as stops on both venues. */
  bandUp: number;
  bandDown: number;
  lossUsd: number;
}

/** The band from both legs' liquidation prices: the venue leg's on its losing side, the hedge leg's on the other. */
export function neutralBand(bias: Bias, entry: number, venueLiq: number, hedgeLiq: number) {
  const k = NEUTRAL_RULES.bandShareOfLiq;
  const down = bias === 'long' ? venueLiq : hedgeLiq;
  const up = bias === 'long' ? hedgeLiq : venueLiq;
  return { bandUp: entry + k * (up - entry), bandDown: entry - k * (entry - down) };
}

export function neutralNumbers(input: NeutralInput, spec: MarketSpec, hedge: HedgeMarket, mark: number, venueHourly: number): NeutralNumbers {
  const size = floorTo((input.marginUsd * input.leverage) / mark, pairStep(spec, hedge));
  const notionalUsd = size * mark;
  const carry = carryHourly(input.bias, venueHourly, hedge.fundingHourly);
  const feesUsd = (notionalUsd * 2 * (spec.takerFeeBps + hedge.takerFeeBps)) / 1e4;
  const carryHourUsd = carry * notionalUsd;
  const venueLiq = liquidationAt(input.bias, mark, size || 1, input.leverage, spec);
  const hedgeLiq = hedgeLiquidation(input.bias === 'short', mark, input.leverage, hedge);
  return {
    size, notionalUsd, carryHourly: carry, aprPct: aprOf(carry), carryDayUsd: carryHourUsd * 24, feesUsd,
    breakEvenHours: carryHourUsd > 0 ? feesUsd / carryHourUsd : null, venueLiq, hedgeLiq, ...neutralBand(input.bias, mark, venueLiq, hedgeLiq),
    lossUsd: (input.marginUsd * input.lossLimitPct) / 100,
  };
}

/**
 * The Delta Neutral input: `bias` is the leg on the account's own venue; `hedgeVenue` holds the other, on the user's
 * account there in the same mode. `marginUsd` is each leg's.
 */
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
  /** The venue holding the opposite leg. */
  hedgeVenue: VenueId;
  /**
   * funding (the default): enter once the pair earns minAprPct, close once it earns under exitAprPct. now: a two-leg
   * entry straight away, whatever funding pays, held until its time, its loss limit or a close; the rates are not used.
   */
  entryMode?: 'funding' | 'now';
  /** Spread the entry over this many minutes, its chunks evenly apart (at least NEUTRAL_RULES.chunkGapSec). */
  entryMinutes?: number;
  startAt?: number | null;
  repeatDaily?: boolean;
}
/** The stop loss presets the setup offers, as shares of one leg's margin. */
export const NEUTRAL_LOSS_PRESETS = [50, 75, 90] as const;

export interface NeutralContext {
  hedge: HedgeMarket | null;
  /** Free collateral on the hedge venue, less what running pairs hold there; null when not known. */
  hedgeFreeUsd: number | null;
  /** The hedge account already holds this market. */
  hedgeHeld: boolean;
  /** The hedge venue's name, for what the checks say. */
  hedgeName: string;
}

/** The checks only Delta Neutral has. `planProblems` runs the rest (market, margin and leverage on the account's own venue). */
export function neutralProblems(p: NeutralInput, spec: MarketSpec | undefined, mark: number | null, ctx: NeutralContext): Partial<Record<'sym' | 'leverage' | 'marginUsd' | 'minAprPct' | 'exitAprPct' | 'lossLimitPct' | 'expiryHours' | 'hedge', string>> {
  const out: ReturnType<typeof neutralProblems> = {};
  const R = NEUTRAL_RULES;
  if (!ctx.hedge) out.hedge = `${p.sym} is not listed on ${ctx.hedgeName}, or its prices have not arrived yet.`;
  else if (ctx.hedgeHeld) out.hedge = `Your ${ctx.hedgeName} account already holds ${p.sym}. Close it there first, or pick another market.`;
  const maxLev = Math.min(R.maxLeverage, spec?.maxLeverage ?? R.maxLeverage, ctx.hedge?.maxLeverage ?? R.maxLeverage);
  if (!(Number.isInteger(p.leverage) && p.leverage >= 1 && p.leverage <= maxLev)) out.leverage = `Between 1x and ${maxLev}x: each leg is margined on its own venue, so a big move must not liquidate either.`;
  if (ctx.hedgeFreeUsd != null && p.marginUsd > ctx.hedgeFreeUsd) out.marginUsd = `Each leg takes this margin, and only ${usd(ctx.hedgeFreeUsd, 2)} is free on ${ctx.hedgeName}.`;
  if (p.entryMode !== 'now') {
    if (!(p.minAprPct >= R.minAprPct && p.minAprPct <= R.maxAprPct)) out.minAprPct = `Between ${R.minAprPct}% and ${R.maxAprPct}% a year.`;
    if (!(p.exitAprPct < p.minAprPct)) out.exitAprPct = 'Below the entry rate, or the pair would close as soon as it opens.';
    else if (!(p.exitAprPct >= -R.maxAprPct)) out.exitAprPct = `At least -${R.maxAprPct}%.`;
  }
  if (p.entryMinutes != null && !(p.entryMinutes >= 0 && p.entryMinutes <= 24 * 60)) out.expiryHours = 'Spread the entry over at most 24 hours.';
  if (!(p.lossLimitPct >= R.minLossLimitPct && p.lossLimitPct <= R.maxLossLimitPct)) out.lossLimitPct = `Between ${R.minLossLimitPct}% and ${R.maxLossLimitPct}% of one leg's margin.`;
  if (!(p.expiryHours >= 1 && p.expiryHours <= R.maxExpiryHours)) out.expiryHours = `Between 1 hour and ${R.maxExpiryHours / 24} days.`;
  if (spec && ctx.hedge && mark && !out.leverage && !out.marginUsd) {
    const step = pairStep(spec, ctx.hedge);
    const size = floorTo((p.marginUsd * p.leverage) / mark, step);
    if (size < step) out.marginUsd = `Too small: one ${p.sym} step on both venues is ${step} (${usd(step * mark, 2)} at this price, before leverage).`;
    else if (size * mark < NEUTRAL_MIN_CHUNK_USD) out.marginUsd = `Too small: each leg must be worth at least ${usd(NEUTRAL_MIN_CHUNK_USD, 2)} (margin times leverage). The venues refuse orders under ${usd(NEUTRAL_RULES.minOrderUsd, 0)}.`;
  }
  return out;
}

export interface NeutralView {
  /** The venue of the hedge leg, and whether its orders are simulated. */
  hedgeVenue: VenueId;
  hedgePaper: boolean;
  /** Signed base units, long positive. */
  venueSize: number;
  hedgeSize: number;
  hedgeEntry: number | null;
  /** The two legs' sizes added up, in dollars: zero is fully hedged. */
  deltaUsd: number;
  venueAprPct: number | null;
  hedgeAprPct: number | null;
  /** What the pair earns now on its side, a yearly percentage. */
  carryAprPct: number | null;
  /** Funding earned so far, from the rates seen each second (an estimate: each venue settles its own). */
  /** Funding earned so far, read each hour: the pair's carry over time. */
  carry?: { t: number; usd: number }[];
  fundingUsd: number;
  /** Both legs' price results less both venues' fees. */
  basisUsd: number;
  hedgeFeesUsd: number;
  pnlUsd: number;
  bandUp: number | null;
  bandDown: number | null;
  /** The band rests as stops on the hedge venue too. */
  hedgeStopsOnVenue: boolean;
  lossLimitUsd: number;
  endsAt: number;
  /** Since when the carry has been under the exit rate; null while it is not. */
  belowExitSince: number | null;
  /** Both legs are being closed: nothing more to ask of it. */
  closing: boolean;
}
