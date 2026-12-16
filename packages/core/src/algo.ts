// How a TWAP spreads its size over time, what its fills cost against the market, and the price ladder of a scale
// order. Pure functions: the server runs them and the setup pages show the same numbers.

import type { Bias } from './plan';
import type { Bar } from './scalp';

/**
 * How a TWAP spreads its size over its duration. even: the same each slice. volume: in step with the market's usual
 * volume at that hour of the day. target: most of it around one moment, a bell curve about a tenth of the duration wide.
 */
export type Trajectory = 'even' | 'volume' | 'target';

export interface ScheduleShape {
  trajectory: Trajectory;
  /** Even and volume: -1..1. +1 puts the size up front, -1 towards the end, 0 leaves it as the trajectory says. */
  tilt: number;
  /** Target: when most of the size goes in, as a share of the duration (0..1). */
  target: number;
}

export const ALGO_RULES = {
  /** Target: the bell curve's width, as a share of the duration (two thirds of the size lands within one width). */
  targetWidth: 0.1,
  /** A slice the tilt would empty still keeps this share of an even one, so the schedule never stalls. */
  tiltFloor: 0.05,
  /** Pause outside the limit: the schedule waits at most this long in total, then entering stops. */
  maxPauseMs: 24 * 3_600_000,
  minClipUsd: 10,
  /** Hourly bars a volume schedule and the pre-trade numbers read: a week covers every hour of every weekday. */
  profileBars: 168,
};

const clamp = (x: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, x));
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/**
 * The share of the size each of `n` slices should take: positive (target's far tails may be ~0), summing to 1.
 * `volumeAt(f)` is the market's usual volume a share f of the way through; without it a volume schedule is even.
 */
export function sliceWeights(n: number, shape: ScheduleShape, volumeAt?: ((f: number) => number) | null): number[] {
  if (n <= 0) return [];
  const mids = Array.from({ length: n }, (_, i) => (i + 0.5) / n);
  let w: number[];
  if (shape.trajectory === 'target') {
    const t = clamp(shape.target, 0, 1);
    w = mids.map((f) => Math.exp(-0.5 * ((f - t) / ALGO_RULES.targetWidth) ** 2));
  } else {
    const base = shape.trajectory === 'volume' && volumeAt ? mids.map((f) => Math.max(0, volumeAt(f))) : mids.map(() => 1);
    const tilt = clamp(shape.tilt, -1, 1);
    // A straight line through the middle: endpoints 1 + tilt and 1 - tilt, the total unchanged.
    w = base.map((b, i) => b * Math.max(ALGO_RULES.tiltFloor, 1 + tilt * (1 - 2 * mids[i])));
  }
  const total = sum(w);
  return total > 0 ? w.map((x) => x / total) : mids.map(() => 1 / n);
}

/**
 * Of what is left, the share slice `i` takes: its weight over the weights still to come. A slice that fell short
 * (skipped, capped, unfilled) spreads its shortfall over the rest in the same proportions. The last slice takes all.
 */
export function sliceShare(weights: number[], i: number): number {
  const rest = sum(weights.slice(i));
  return rest > 0 ? weights[i] / rest : 1;
}

/** The planned share filled by the end of each slice, starting at 0: n + 1 points from 0 to 1. */
export const plannedCurve = (weights: number[]): number[] => weights.reduce((acc, w) => [...acc, acc[acc.length - 1] + w], [0]);

/**
 * The market's usual volume by hour of the day (UTC), from hourly bars carrying volume: each hour's average as a
 * multiple of the average hour. Null when the bars carry no volume (the simulator's never do).
 */
export function hourlyProfile(bars: Bar[]): number[] | null {
  const by = Array.from({ length: 24 }, () => ({ v: 0, n: 0 }));
  for (const b of bars) {
    if (!(b.v! > 0)) continue;
    const h = by[new Date(b.t).getUTCHours()];
    h.v += b.v!;
    h.n++;
  }
  const avg = by.map((h) => (h.n ? h.v / h.n : null));
  const known = avg.filter((x): x is number => x != null);
  if (!known.length) return null;
  const mean = sum(known) / known.length;
  return avg.map((x) => (x ?? mean) / mean);
}

/** `volumeAt` for a schedule that starts at `startMs` and runs `durationMs`, from an hourly profile. */
export const volumeAtFor = (profile: number[], startMs: number, durationMs: number) => (f: number) => profile[new Date(startMs + f * durationMs).getUTCHours()];

export interface MarketStats {
  /** Traded notional over the last 24 hours; null when the bars carry no volume. */
  volume24hUsd: number | null;
  /** The last day's hourly price moves: one standard deviation, in percent. */
  hourlyVolPct: number | null;
}

/** The last day of hourly bars, summed up for the numbers shown before a TWAP starts. */
export function marketStats(hourly: Bar[]): MarketStats {
  const day = hourly.slice(-24);
  const vols = day.map((b) => b.v ?? 0);
  const volume24hUsd = vols.some((v) => v > 0) ? sum(vols) : null;
  const rets = day.slice(1).map((b, i) => Math.log(b.c / day[i].c)).filter(Number.isFinite);
  let hourlyVolPct: number | null = null;
  if (rets.length >= 2) {
    const m = sum(rets) / rets.length;
    hourlyVolPct = Math.sqrt(sum(rets.map((r) => (r - m) ** 2)) / (rets.length - 1)) * 100;
  }
  return { volume24hUsd, hourlyVolPct };
}

export interface PreTrade {
  /** The order against the volume the market usually trades over its duration, in percent. */
  participationPct: number | null;
  /** How far the price usually moves over the order's duration: one standard deviation, in percent. */
  moveOverDurationPct: number | null;
}

export function preTrade(stats: MarketStats, notionalUsd: number, durationMin: number): PreTrade {
  const hours = durationMin / 60;
  return {
    participationPct: stats.volume24hUsd ? (notionalUsd / ((stats.volume24hUsd / 24) * hours)) * 100 : null,
    moveOverDurationPct: stats.hourlyVolPct != null ? stats.hourlyVolPct * Math.sqrt(hours) : null,
  };
}

/**
 * What a fill price cost against a benchmark, in bps of log return, side-adjusted: positive is worse (paid more on a
 * buy, got less on a sell), negative beat it.
 */
export const costBps = (bias: Bias, exec: number, bench: number): number => (bias === 'long' ? 1 : -1) * Math.log(exec / bench) * 1e4;

/**
 * The market's volume-weighted average price over some bars (each bar's typical price, weighted by its volume) and
 * the volume traded. Bars without volume give the plain average of their typical prices and no volume.
 */
export function vwapOf(bars: Bar[]): { price: number; volumeUsd: number | null } | null {
  if (!bars.length) return null;
  const typical = (b: Bar) => (b.h + b.l + b.c) / 3;
  const vol = sum(bars.map((b) => b.v ?? 0));
  if (vol > 0) return { price: sum(bars.map((b) => typical(b) * (b.v ?? 0))) / vol, volumeUsd: vol };
  return { price: sum(bars.map(typical)) / bars.length, volumeUsd: null };
}

// ---- scale orders ----

export const SCALE_RULES = { minCount: 2, maxCount: 20, maxSkew: 1 } as const;

export interface ScaleShape {
  count: number;
  /** The first and last price of the ladder; either may be the higher. */
  from: number;
  to: number;
  /** -1..1. 0 spaces the prices evenly; +1 bunches them towards `to`, -1 towards `from`. */
  priceSkew: number;
  /** -1..1. 0 gives every order the same size; +1 makes the ends bigger, -1 the middle. */
  sizeSkew: number;
  /** The whole ladder's size, base units. */
  size: number;
}

const floorTo = (x: number, step: number) => Math.floor(x / step + 1e-9) * step;
const clean = (x: number) => Number(x.toPrecision(12));

/**
 * The orders of a scale order, first price to last: prices on the market's tick, sizes on its size step, adding up to
 * at most `size` (what rounding leaves goes to the biggest order). An order may come out at zero size, or two at one
 * price, when the ladder is too small or too narrow for its count: the caller refuses those.
 */
export function scaleLadder(s: ScaleShape, spec: { priceTick: number; sizeStep: number }): { price: number; size: number }[] {
  const n = Math.round(s.count);
  if (n < 1) return [];
  const u = Array.from({ length: n }, (_, i) => (n === 1 ? 0 : i / (n - 1)));
  const k = 3 ** clamp(s.priceSkew, -1, 1);
  const prices = u.map((x) => clean(Math.round((s.from + (s.to - s.from) * (1 - (1 - x) ** k)) / spec.priceTick) * spec.priceTick));
  const z = clamp(s.sizeSkew, -1, 1);
  // 1 in the middle and at the ends with no skew; the ends get 1 + 0.8z and the middle 1 - 0.8z, never below a fifth.
  const w = u.map((x) => (n === 1 ? 1 : 1 + 0.8 * z * (2 * Math.abs(2 * x - 1) - 1)));
  const total = sum(w);
  const sizes = w.map((x) => floorTo((s.size * x) / total, spec.sizeStep));
  const left = floorTo(s.size - sum(sizes), spec.sizeStep);
  if (left > 0) {
    const big = w.indexOf(Math.max(...w));
    sizes[big] += left;
  }
  return prices.map((price, i) => ({ price, size: clean(sizes[i]) }));
}
