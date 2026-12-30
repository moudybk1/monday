// Delta Neutral: the same market held long on one venue and short on another (any two Flume trades, in the same mode),
// so the price cancels out and what is left is the difference in funding between the two. The numbers it implies and the
// checks it must pass live here, so the setup page shows exactly what the server enforces.

import { slipOnBook, type VenueBook } from './book';
import { usd } from './format';
import { liquidationAt, type Bias } from './plan';
import type { MarketSpec, MarketSym } from './types';
import { VENUES, type VenueId } from './venues';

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
  /** Its average over the last 24 hours, same unit and sign; null until that history has been read. */
  fundingDayHourly: number | null;
  mark: number;
  /** Its smallest order, USD; absent where it has none. */
  minNotionalUsd?: number;
  roomUsd: Room;
}

/** What a book holds for a buy and for a sell within NEUTRAL_RULES.hedgeSlipBps of its mid, USD; null when the levels it shows end sooner. */
export interface Room { buy: number | null; sell: number | null }

/** One market's funding on both venues, per hour, and what the pair earns each way. For the setup page. */
export interface NeutralRate {
  sym: MarketSym;
  venueHourly: number | null;
  hedgeHourly: number | null;
  /** The venue's average over the last 24 hours; the hedge venue's is in `hedge`. Null until it has been read. */
  venueDayHourly: number | null;
  venueRoomUsd: Room | null;
  /** Long on the venue and short on the hedge venue: what that pair earns, as a yearly percentage of one leg. */
  longAprPct: number | null;
  shortAprPct: number | null;
  /** The side on the venue that earned more over the last 24 hours (right now, until both averages are read). */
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
  /** A hedge order fills at most this far from the mid, basis points, and a pair begins only while both books hold a chunk that near. */
  hedgeSlipBps: 30,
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

/**
 * What the pair earned over the last 24 hours, a yearly percentage; null until both venues' averages are read. A rate
 * spikes for an hour or two and falls back, so the day says more about the days ahead than the rate now does.
 */
export const dayApr = (bias: Bias, venueDayHourly: number | null, hedgeDayHourly: number | null) =>
  (venueDayHourly == null || hedgeDayHourly == null ? null : aprOf(carryHourly(bias, venueDayHourly, hedgeDayHourly)));

/**
 * Which leg's book is too thin for this pair, or null: a chunk is more than it holds near its price, so that order would
 * fill far from it or not at all. A room that is not known passes.
 */
export function thinBook(p: Pick<NeutralInput, 'sym' | 'bias'>, notionalUsd: number, venue: { name: string; room: Room | null }, hedge: { name: string; room: Room | null }): string | null {
  const chunk = notionalUsd / neutralChunks(notionalUsd);
  for (const [leg, buys] of [[venue, p.bias === 'long'], [hedge, p.bias === 'short']] as const) {
    const has = buys ? leg.room?.buy : leg.room?.sell;
    if (has != null && has < chunk) return `${leg.name} has only ${usd(has, 2)} of ${p.sym} within ${NEUTRAL_RULES.hedgeSlipBps / 100}% of its price, and each order there would be ${usd(chunk, 2)}`;
  }
  return null;
}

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
  /** What it averaged over the last 24 hours; null until that is read. */
  dayAprPct: number | null;
  /** Funding per day in dollars, at the 24-hour average (at the rate now until that is read). */
  carryDayUsd: number;
  /** Taker in and out on both legs. */
  feesUsd: number;
  /** What both legs' orders pay past the mid, in a chunk at a time and out whole; null when the books given do not hold that much. */
  slipUsd: number | null;
  /** Hours of that funding that pay the fees and slippage back. Null when it is not positive. */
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

function slipUsdOf(bias: Bias, notionalUsd: number, venue: VenueBook, hedge: VenueBook): number | null {
  const chunk = notionalUsd / neutralChunks(notionalUsd);
  const [long, short] = bias === 'long' ? [venue, hedge] : [hedge, venue];
  let bps = 0;
  for (const [levels, mid, size] of [[long.asks, long.mid, chunk], [short.bids, short.mid, chunk], [long.bids, long.mid, notionalUsd], [short.asks, short.mid, notionalUsd]] as const) {
    const s = slipOnBook(levels, mid, size);
    if (s == null) return null;
    bps += s;
  }
  return (notionalUsd * bps) / 1e4;
}

export function neutralNumbers(input: NeutralInput, spec: MarketSpec, hedge: HedgeMarket, mark: number, venueHourly: number, venueDayHourly: number | null = null, books?: { venue: VenueBook; hedge: VenueBook }): NeutralNumbers {
  const size = floorTo((input.marginUsd * input.leverage) / mark, pairStep(spec, hedge));
  const notionalUsd = size * mark;
  const carry = carryHourly(input.bias, venueHourly, hedge.fundingHourly);
  const feesUsd = (notionalUsd * 2 * (spec.takerFeeBps + hedge.takerFeeBps)) / 1e4;
  const aprPct = aprOf(carry);
  const dayAprPct = dayApr(input.bias, venueDayHourly, hedge.fundingDayHourly);
  const carryDayUsd = ((dayAprPct ?? aprPct) / 100 / 365) * notionalUsd;
  const slipUsd = books ? slipUsdOf(input.bias, notionalUsd, books.venue, books.hedge) : null;
  const venueLiq = liquidationAt(input.bias, mark, size || 1, input.leverage, spec);
  const hedgeLiq = hedgeLiquidation(input.bias === 'short', mark, input.leverage, hedge);
  return {
    size, notionalUsd, carryHourly: carry, aprPct, dayAprPct, carryDayUsd, feesUsd, slipUsd,
    breakEvenHours: carryDayUsd > 0 ? ((feesUsd + (slipUsd ?? 0)) / carryDayUsd) * 24 : null, venueLiq, hedgeLiq, ...neutralBand(input.bias, mark, venueLiq, hedgeLiq),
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
  /** Enter once the pair earns at least this, now and on average over the last 24 hours: a yearly percentage of one leg. */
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
  /** The account's own venue: its name, and what its book holds near the price (null when not known). */
  venueName: string;
  venueRoomUsd: Room | null;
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
    else {
      const thin = thinBook(p, size * mark, { name: ctx.venueName, room: ctx.venueRoomUsd }, { name: VENUES[p.hedgeVenue].name, room: ctx.hedge.roomUsd });
      if (thin) out.marginUsd = `${thin}. Lower the margin, or pick another market or venue.`;
    }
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
