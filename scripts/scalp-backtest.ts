// Replays Agentic Trade on stored 15m candles with the shipped read, trigger and exits (packages/core/src/scalp.ts) and
// the executor's rules (plans.ts): one scalp at a time, in at market, target as a maker limit, stop and time stop as
// taker, one bar of cooldown, the fee gate. A bar that touches both exits counts as the stop. Prints one JSON object.
// With one-minute candles for the 75 minutes after each signal it also replays entries that rest as a maker limit first
// (`maker`, on Hyperliquid's costs): filled only when a minute trades through the limit, a stop in that minute counts.
// Usage: npx tsx scripts/scalp-backtest.ts candles.json [minutes.json]   ([[openMs, o, h, l, c, v], ...], oldest first)
import { readFileSync } from 'node:fs';
import {
  D1_SEC, H4_SEC, READ_BARS, SCALP_MAX_BARS, SCALP_MIN_TARGET_FEES, SCALP_TARGET_ATR,
  marketRead, rollUp, scalpExits, scalpSignal, trendOf, type Bar, type Bias, type Trend,
} from '../packages/core/src/index';

/** Fees and slippage in bps, read from each venue's public API on 2026-12-23. `slip` is the half-spread a taker pays. */
const COSTS = {
  gross: { taker: 0, maker: 0, slip: 0, fund: 0, gate: 4.5 },
  hyperliquid: { taker: 4.5, maker: 1.5, slip: 0.5, fund: 0.125, gate: 4.5 },
  aster: { taker: 4, maker: 0, slip: 1.5, fund: 0.125, gate: 4 },
  lighter: { taker: 0, maker: 0, slip: 1, fund: 0.125, gate: 0 },
};
type Cost = (typeof COSTS)[keyof typeof COSTS];

const M15 = 900_000;
const bars: Bar[] = (JSON.parse(readFileSync(process.argv[2], 'utf8')) as number[][]).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));

/** The trend at the close of each `sec` bar, keyed by that close: what a read made from then on sees. */
function trends(sec: number): Map<number, Trend> {
  const up = rollUp(bars, sec * 1000);
  return new Map(up.map((b, i) => [b.t + sec * 1000, trendOf(up.slice(Math.max(0, i + 1 - READ_BARS), i + 1))]));
}
const d1 = trends(D1_SEC), h4 = trends(H4_SEC);
const floor = (t: number, sec: number) => Math.floor(t / (sec * 1000)) * sec * 1000;
/** D1 and H4 as read at `t`, or null before there is enough history. */
const readAt = (t: number) => {
  const a = d1.get(floor(t, D1_SEC)), b = h4.get(floor(t, H4_SEC));
  return a && b ? marketRead(a, b) : null;
};

interface Trade { t: number; i: number; j: number; bias: Bias; bps: number; by: 'tp' | 'sl' | 'time'; hold: number; atrBps: number; both: boolean; maker?: boolean }
/** One scalp entered at the open of bar `i`, in bps of notional after costs. Null: the fee gate skips it, or the data ends. */
function scalp(i: number, bias: Bias, range: number, k: Cost, maxBars = SCALP_MAX_BARS): Trade | null {
  const up = bias === 'long' ? 1 : -1;
  const px = bars[i].o * (1 + (up * k.slip) / 1e4);
  if (SCALP_TARGET_ATR * range < (SCALP_MIN_TARGET_FEES * px * 2 * k.gate) / 1e4) return null;
  const { tp, sl } = scalpExits(bias, px, range);
  return exits(i, i, bias, px, range, tp, sl, k, false, maxBars);
}

/** Walks the 15m bars from `from` to the scalp's exit and books it; `i` is the bar it filled in. */
function exits(i: number, from: number, bias: Bias, px: number, range: number, tp: number, sl: number, k: Cost, makerIn: boolean, maxBars = SCALP_MAX_BARS): Trade | null {
  const up = bias === 'long' ? 1 : -1;
  const done = (j: number, exit: number, by: Trade['by'], both = false) => book(i, j, bias, px, exit, by, range, k, makerIn, both);
  for (let j = from; j < bars.length; j++) {
    const b = bars[j];
    if (j - i >= maxBars) return done(j, b.o, 'time');
    const stop = up > 0 ? b.l <= sl : b.h >= sl;
    const take = up > 0 ? b.h > tp : b.l < tp; // through the target, not just at it: the limit was last in its queue
    if (stop) return done(j, up > 0 ? Math.min(sl, b.o) : Math.max(sl, b.o), 'sl', take);
    if (take) return done(j, tp, 'tp');
  }
  return null;
}
function book(i: number, j: number, bias: Bias, px: number, exit: number, by: Trade['by'], range: number, k: Cost, makerIn: boolean, both = false): Trade {
  const up = bias === 'long' ? 1 : -1, hold = j - i;
  const bps = ((up * (exit - px)) / px) * 1e4 - (makerIn ? k.maker : k.taker) - (by === 'tp' ? k.maker : k.taker + k.slip) - (bias === 'long' ? k.fund * hold * 0.25 : 0);
  return { t: bars[i].t, i, j, bias, bps, by, hold, atrBps: (range / px) * 1e4, both, ...(makerIn && { maker: true }) };
}

/** What a scalp entered on bar i's close would be, for each side: the range, and whether the shipped trigger fires. */
const START = 60 * 96; // two months for D1 to settle
const sig = { long: new Map<number, number>(), short: new Map<number, number>() };
for (let i = START; i < bars.length - 1; i++) {
  const win = bars.slice(i - 79, i + 1);
  for (const side of ['long', 'short'] as const) {
    const s = scalpSignal(win, side, 'follow');
    if (s) sig[side].set(i, s.atr);
  }
}
const sideAt = (i: number): Bias | null => {
  const r = readAt(bars[i].t + M15);
  return r === 'bullish' ? 'long' : r === 'bearish' ? 'short' : null;
};

/** The live rule set, one scalp at a time. `lag` enters that many bars late, to see how much rides on the first minutes. */
function live(k: Cost, lag = 0): Trade[] {
  const out: Trade[] = [];
  for (let i = START; i < bars.length - 1 - lag; i++) {
    const side = sideAt(i), range = side && sig[side].get(i);
    const tr = side && range ? scalp(i + 1 + lag, side, range, k) : null;
    if (!tr) continue;
    out.push(tr);
    i = Math.max(i, tr.j - 1); // cooldown: the next bar looked at is the one it closed in
  }
  return out;
}

/** Controls on Hyperliquid's costs, every eligible bar taken on its own (they overlap): the average is what luck would give. */
function control(pick: (i: number, side: Bias) => boolean, sides: (i: number) => (Bias | null)[]) {
  const out: [number, number][] = [];
  for (let i = START; i < bars.length - 1; i += 1) for (const side of sides(i)) {
    if (!side || !pick(i, side)) continue;
    const win = bars.slice(i - 14, i + 1);
    let r = 0;
    for (let j = 1; j < 15; j++) r += Math.max(win[j].h - win[j].l, Math.abs(win[j].h - win[j - 1].c), Math.abs(win[j].l - win[j - 1].c));
    const tr = scalp(i + 1, side, r / 14, COSTS.hyperliquid);
    if (tr) out.push([tr.t, Math.round(tr.bps * 100) / 100]);
  }
  return out;
}
// ---- maker entries ----
const MIN = 60_000;
const minutes = new Map<number, number[]>(process.argv[3] ? (JSON.parse(readFileSync(process.argv[3], 'utf8')) as number[][]).map((m) => [m[0], m]) : []);
interface Entry {
  /** How far under the bid (over the ask) the limit rests, in bar ranges; 'peg' re-posts it at the touch every minute. */
  at: number | 'peg';
  /** Minutes it rests, in whole 15m bars. */
  wait: number;
  /** Still unfilled then: drop the scalp, or take it at market. */
  then: 'skip' | 'take';
  /** The price must trade this many bps past the limit to fill it. */
  through: number;
}
/** The limit entry on bar i's signal. Null: it never filled. */
function rest(i: number, bias: Bias, range: number, k: Cost, e: Entry): Trade | null {
  const up = bias === 'long' ? 1 : -1, first = i + 1, t0 = bars[first].t;
  for (let n = 0; n < e.wait; n++) {
    const b = first + Math.floor(n / 15), m = minutes.get(t0 + n * MIN);
    if (!m) continue;
    const px = (e.at === 'peg' ? m[1] : bars[first].o) * (1 - (up * k.slip) / 1e4) - up * (e.at === 'peg' ? 0 : e.at) * range;
    if (up * (px * (1 - (up * e.through) / 1e4) - (up > 0 ? m[3] : m[2])) <= 0) continue;
    const { tp, sl } = scalpExits(bias, px, range);
    for (let q = n; q < (b - first + 1) * 15; q++) { // the rest of the bar it filled in, minute by minute
      const y = minutes.get(t0 + q * MIN);
      if (!y) continue;
      if (up > 0 ? y[3] <= sl : y[2] >= sl) return book(b, b, bias, px, sl, 'sl', range, k, true);
      if (q > n && (up > 0 ? y[2] > tp : y[3] < tp)) return book(b, b, bias, px, tp, 'tp', range, k, true);
    }
    return exits(b, b + 1, bias, px, range, tp, sl, k, true);
  }
  return null;
}
function liveMaker(e: Entry, k: Cost = COSTS.hyperliquid) {
  const out: Trade[] = [];
  let signals = 0;
  for (let i = START; i < bars.length - 6; i++) {
    const side = sideAt(i), range = side && sig[side].get(i);
    if (!side || !range || SCALP_TARGET_ATR * range < (SCALP_MIN_TARGET_FEES * bars[i + 1].o * 2 * k.gate) / 1e4) continue; // the fee gate
    const late = i + 1 + e.wait / 15;
    const tr = rest(i, side, range, k, e) ?? (e.then === 'take' ? scalp(late, side, range, k) : null);
    signals++;
    if (tr) out.push(tr);
    i = tr ? Math.max(i, tr.j - 1) : i + e.wait / 15 - 1;
  }
  return { signals, trades: out };
}
const ENTRIES: Entry[] = ([['peg', 15], ['peg', 60], ...[0, 0.25, 0.5, 1].flatMap((o) => [15, 30, 60].map((w) => [o, w]))] as [Entry['at'], number][])
  .flatMap(([at, wait]) => (['skip', 'take'] as const).flatMap((then) => [0, 1].map((through) => ({ at, wait, then, through }))));

const other = (s: Bias | null): Bias | null => (s === 'long' ? 'short' : s === 'short' ? 'long' : null);

process.stdout.write(JSON.stringify({
  from: bars[START]?.t, to: bars[bars.length - 1]?.t,
  reads: Array.from({ length: Math.max(0, Math.ceil((bars.length - START) / 24)) }, (_, n) => [bars[START + n * 24].t, sideAt(START + n * 24)]),
  live: Object.fromEntries(Object.entries(COSTS).map(([n, k]) => [n, live(k)])),
  late: live(COSTS.hyperliquid, 1),
  ...(minutes.size && {
    maker: Object.fromEntries(ENTRIES.map((e) => [`${e.at}|${e.wait}|${e.then}|${e.through}`, liveMaker(e)])),
    // The market entries, split by whether a limit at the touch would have filled within a bar.
    filled: live(COSTS.hyperliquid).map((t) => [t.t, t.bps, Boolean(rest(t.i - 1, t.bias, sig[t.bias].get(t.i - 1)!, COSTS.hyperliquid, { at: 0, wait: 15, then: 'skip', through: 0 }))]),
  }),
  anyBar: control(() => true, (i) => [sideAt(i)]),
  dipWith: control((i, s) => sig[s].has(i), (i) => [sideAt(i)]),
  dipAgainst: control((i, s) => sig[s].has(i), (i) => [other(sideAt(i))]),
  dipMixed: control((i, s) => sig[s].has(i), (i) => (sideAt(i) ? [] : ['long', 'short'])),
}));
