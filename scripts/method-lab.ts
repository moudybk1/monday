// Looks for entry and exit rules that win often AND make money after Hyperliquid's fees. Entries at market on the bar after
// the signal, targets as maker limits, everything else as taker; a bar that touches stop and target counts as the stop.
// scan:   npx tsx scripts/method-lab.ts scan candles.json           every rule, [trades, wins, sum of bps] per year from 2017
// detail: npx tsx scripts/method-lab.ts detail candles.json id,id   every trade of those rules, and of a random entry
// Candles: [[openMs, o, h, l, c, v], ...], 15m, oldest first. Results are bps of notional per trade.
import { readFileSync } from 'node:fs';
import { D1_SEC, H4_SEC, READ_BARS, marketRead, rollUp, trendOf, type Bar, type Trend } from '../packages/core/src/index';

const TAKER = 4.5, MAKER = 1.5, SLIP = 0.5;
/** Longs pay funding: the average over 48 samples of Hyperliquid's history, bps an hour. Shorts are paid nothing here. */
const FUND = 0.19;
/** No stop further than this: past it a 3x position is close to liquidation. */
const MAX_STOP = 0.2;

const TFS = { '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 } as const;
const ENTRIES = ['rsi2:5', 'rsi2:10', 'rsi2:20', 'boll:2', 'boll:2.5', 'boll:3', 'run:3', 'run:4', 'run:5', 'kelt:2', 'kelt:3', 'spike:3'];
/** none; d1h4: Agentic Trade's own read; ma200: the side of the timeframe's 200-bar average. */
const FILTERS = process.env.FILTERS?.split(',') ?? ['none', 'd1h4', 'ma200'];
const SIDES = process.env.SIDES?.split(',') ?? ['both', 'long'];
/** Set EXITS=tp:4:4,... to scan others. tp: target and stop in ranges. mean / ma5: a close back over the 20 / 5-bar average, stop in ranges. green: the first close in profit. */
const EXITS = process.env.EXITS?.split(',') ?? ['tp:0.5:2', 'tp:0.5:4', 'tp:1:3', 'tp:1:5', 'tp:1.5:4', 'tp:2:4', 'mean:3', 'mean:5', 'ma5:5', 'green:3', 'green:5'];
const MAX_BARS = 48;
/**
 * Smart-money setups, `smc:<setup>:<swing length>:<smallest gap in ranges>`: SMC=1 scans these instead of ENTRIES.
 * m1 / m2: price was past the MRC's inner / outer band within SMC_WINDOW bars before the first step.
 */
const SETUPS = ['choch', 'ob', 'ifvgInv', 'ifvgTest', 'choch+ifvgInv', 'choch+ifvgTest', 'ob+ifvg'];
const SMC = ['m1', 'm2', ...['', 'm1+', 'm2+'].flatMap((m) => SETUPS.map((x) => m + x))].flatMap((x) => [5, 10].flatMap((l) => [0, 0.5].map((g) => `smc:${x}:${l}:${g}`)));
const SMC_WINDOW = 24;
/** An order block or a gap nobody came back to is forgotten after this many bars. */
const ZONE_LIFE = 100;
const IDS = (process.env.TF?.split(',') ?? Object.keys(TFS)).flatMap((t) => (process.env.SMC ? SMC : ENTRIES).flatMap((e) => FILTERS.flatMap((f) => SIDES.flatMap((s) => EXITS.map((x) => [t, e, f, s, x].join('|'))))));

const [mode, file, want] = process.argv.slice(2);
const m15: Bar[] = (JSON.parse(readFileSync(file, 'utf8')) as number[][]).map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v }));

function trends(sec: number): Map<number, Trend> {
  const up = rollUp(m15, sec * 1000);
  return new Map(up.map((b, i) => [b.t + sec * 1000, trendOf(up.slice(Math.max(0, i + 1 - READ_BARS), i + 1))]));
}
const d1 = trends(D1_SEC), h4 = trends(H4_SEC);
const under = (t: number, sec: number) => Math.floor(t / (sec * 1000)) * sec * 1000;

/** Every indicator the rules read, at each bar's close. Nothing looks ahead. */
function series(sec: number) {
  const b = sec === 900 ? m15 : rollUp(m15, sec * 1000);
  const n = b.length;
  const f = () => new Float64Array(n).fill(NaN);
  const sma5 = f(), sma20 = f(), sd20 = f(), sma200 = f(), atr = f(), rsi2 = f(), ema20 = f(), vol = f(), run = new Int32Array(n), read = new Int8Array(n);
  let s5 = 0, s20 = 0, q20 = 0, s200 = 0, tr14 = 0, v20 = 0, up = 0, dn = 0;
  const trs = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const c = b[i].c, p = i ? b[i - 1].c : b[i].o;
    s5 += c; s20 += c; q20 += c * c; s200 += c; v20 += b[i].v ?? 0;
    trs[i] = Math.max(b[i].h, p) - Math.min(b[i].l, p); tr14 += trs[i];
    if (i >= 5) s5 -= b[i - 5].c;
    if (i >= 20) { s20 -= b[i - 20].c; q20 -= b[i - 20].c ** 2; v20 -= b[i - 20].v ?? 0; }
    if (i >= 200) s200 -= b[i - 200].c;
    if (i >= 14) tr14 -= trs[i - 14];
    if (i >= 4) sma5[i] = s5 / 5;
    if (i >= 19) { sma20[i] = s20 / 20; sd20[i] = Math.sqrt(Math.max(0, q20 / 20 - (s20 / 20) ** 2)); vol[i] = v20 / 20; }
    if (i >= 199) sma200[i] = s200 / 200;
    if (i >= 14) atr[i] = tr14 / 14;
    ema20[i] = i ? ema20[i - 1] + (2 / 21) * (c - ema20[i - 1]) : c;
    up = (up + Math.max(c - p, 0)) / 2; dn = (dn + Math.max(p - c, 0)) / 2; // Wilder over 2
    if (i >= 10) rsi2[i] = up + dn > 0 ? (100 * up) / (up + dn) : 50;
    run[i] = c > p ? Math.max(1, (run[i - 1] ?? 0) + 1) : c < p ? Math.min(-1, (run[i - 1] ?? 0) - 1) : 0;
    const end = b[i].t + sec * 1000, a = d1.get(under(end, D1_SEC)), h = h4.get(under(end, H4_SEC));
    const r = a && h ? marketRead(a, h) : 'mixed';
    read[i] = r === 'bullish' ? 1 : r === 'bearish' ? -1 : 0;
  }
  return { b, n, sec, sma5, sma20, sd20, sma200, atr, rsi2, ema20, vol, run, read };
}
type S = ReturnType<typeof series>;

/** Mean Reversion Channel (fareidzulkifli, MPL 2.0), its defaults: SuperSmoother 200 on hlc3 and on the true range, bands at pi x 1 and pi x 2.415. */
function mrc(b: Bar[], len = 200) {
  const a1 = Math.exp((-Math.SQRT2 * Math.PI) / len), c2 = 2 * a1 * Math.cos((Math.SQRT2 * Math.PI) / len), c3 = -a1 * a1, c1 = 1 - c2 - c3;
  const smooth = (x: number[]) => {
    const y: number[] = [];
    for (let i = 0; i < x.length; i++) y.push(c1 * x[i] + c2 * (y[i - 1] ?? x[Math.max(0, i - 1)]) + c3 * (y[i - 2] ?? x[Math.max(0, i - 2)]));
    return y;
  };
  const mean = smooth(b.map((k) => (k.h + k.l + k.c) / 3));
  const range = smooth(b.map((k, i) => (i ? Math.max(k.h, b[i - 1].c) - Math.min(k.l, b[i - 1].c) : k.h - k.l)));
  return { mean, range };
}

interface Zone { up: number; lo: number; hi: number; born: number; was?: boolean[] }
/**
 * Swing structure, order blocks and inverse gaps on closed bars only: a swing counts `len` bars after it, an event at its close.
 * CHoCH: a close through the last swing against the running structure (with it, a BOS). Order block: the extreme candle of the
 * leg that made the CHoCH; it signals on the first bar that comes back to it and does not close through it. IFVG: a
 * three-candle gap that a close goes right through, now a zone the other way; `Inv` signals at that close, `Test` on the first return.
 * Each setup gets +1 / -1 per bar and the price its stop belongs behind.
 */
function smc(s: S, len: number, gap: number) {
  const { b, n, atr } = s, m = mrc(b);
  const sig = new Map<string, Int8Array>(), stop = new Map<string, Float64Array>();
  const put = (k: string, i: number, up: number, at: number) => {
    if (!sig.has(k)) { sig.set(k, new Int8Array(n)); stop.set(k, new Float64Array(n)); }
    if (sig.get(k)![i]) return;
    sig.get(k)![i] = up; stop.get(k)![i] = at;
  };
  /** Behind the furthest price of the last `k` bars. */
  const behind = (i: number, k: number, up: number) => {
    let x = up > 0 ? Infinity : -Infinity;
    for (let j = Math.max(0, i - k + 1); j <= i; j++) x = up > 0 ? Math.min(x, b[j].l) : Math.max(x, b[j].h);
    return x;
  };
  type Swing = { p: number; at: number; broken: boolean };
  let high: Swing | null = null, low: Swing | null = null, trend = 0;
  let blocks: Zone[] = [], gaps: Zone[] = [], inv: Zone[] = [];
  const past = { 1: [-1e9, -1e9], [-1]: [-1e9, -1e9] } as Record<number, number[]>; // last bar past the inner / outer band, per side
  const choch = { 1: -1e9, [-1]: -1e9 } as Record<number, number>;
  const chochMrc = { 1: [false, false], [-1]: [false, false] } as Record<number, boolean[]>;
  for (let i = 2; i < n; i++) {
    const k = b[i], r = atr[i];
    if (!(r > 0)) continue;
    const near = (up: number) => past[up].map((t) => i - t <= SMC_WINDOW);
    /** A setup on its own, and behind the MRC's bands when price had been past them. */
    const all = (name: string, up: number, at: number, was: boolean[]) => {
      put(name, i, up, at);
      if (was[0]) put(`m1+${name}`, i, up, at);
      if (was[1]) put(`m2+${name}`, i, up, at);
    };
    [1, 2.415].forEach((x, z) => {
      const w = Math.PI * x * m.range[i];
      const wasLow = past[1][z] === i - 1, wasHigh = past[-1][z] === i - 1;
      if (k.l < m.mean[i] - w) past[1][z] = i;
      if (k.h > m.mean[i] + w) past[-1][z] = i;
      if (i < 400) return;
      if ((wasLow || past[1][z] === i) && k.c > m.mean[i] - w) put(`m${z + 1}`, i, 1, behind(i, 10, 1));
      else if ((wasHigh || past[-1][z] === i) && k.c < m.mean[i] + w) put(`m${z + 1}`, i, -1, behind(i, 10, -1));
    });

    const q = i - len;
    if (q >= len) {
      let top = true, bot = true;
      for (let j = q - len; j <= i; j++) if (j !== q) { if (b[j].h >= b[q].h) top = false; if (b[j].l <= b[q].l) bot = false; }
      if (top) high = { p: b[q].h, at: q, broken: false };
      if (bot) low = { p: b[q].l, at: q, broken: false };
    }
    for (const up of [1, -1]) {
      const w: Swing | null = up > 0 ? high : low;
      if (!w || w.broken || up * (k.c - w.p) <= 0) continue;
      w.broken = true;
      const turned = trend === -up;
      trend = up;
      if (!turned) continue;
      let e = w.at;
      for (let j = w.at; j <= i; j++) if (up > 0 ? b[j].l <= b[e].l : b[j].h >= b[e].h) e = j;
      choch[up] = i; chochMrc[up] = near(up);
      all('choch', up, up > 0 ? b[e].l : b[e].h, near(up));
      blocks.push({ up, lo: b[e].l, hi: b[e].h, born: i, was: near(up) });
    }

    const live = (z: Zone) => i - z.born <= ZONE_LIFE;
    const far = (z: Zone) => (z.up > 0 ? z.lo : z.hi);
    const lost = (z: Zone) => z.up * (k.c - far(z)) < 0;
    const back = (z: Zone) => z.born < i && (z.up > 0 ? k.l <= z.hi : k.h >= z.lo);
    // Order blocks before this bar's gaps, so nothing a signal needs is newer than its close.
    blocks = blocks.filter((z) => {
      if (!live(z) || (z.born < i && lost(z))) return false;
      if (!back(z)) return true;
      all('ob', z.up, far(z), z.was!);
      if (inv.some((v) => v.up === z.up && live(v) && !lost(v) && v.lo <= z.hi + r && v.hi >= z.lo - r)) all('ob+ifvg', z.up, far(z), z.was!);
      return false;
    });
    inv = inv.filter((z) => {
      if (!live(z) || lost(z)) return false;
      if (!back(z)) return true;
      all('ifvgTest', z.up, far(z), near(z.up));
      if (trend === z.up && i - choch[z.up] <= SMC_WINDOW) all('choch+ifvgTest', z.up, far(z), chochMrc[z.up]);
      return false;
    });
    gaps = gaps.filter((z) => {
      if (!live(z)) return false;
      if (!lost(z)) return true;
      const up = -z.up;
      inv.push({ ...z, up, born: i });
      const at = behind(i, 5, up);
      all('ifvgInv', up, at, near(up));
      if (trend === up && i - choch[up] <= SMC_WINDOW) all('choch+ifvgInv', up, at, chochMrc[up]);
      return false;
    });
    const a = b[i - 2];
    if (k.l - a.h > gap * r && k.l > a.h) gaps.push({ up: 1, lo: a.h, hi: k.l, born: i });
    if (a.l - k.h > gap * r && k.h < a.l) gaps.push({ up: -1, lo: k.h, hi: a.l, born: i });
  }
  return { sig, stop };
}
const smcCache = new Map<string, ReturnType<typeof smc>>();

/** 1: buy, -1: sell, 0: nothing, at bar i's close. */
function fires(s: S, entry: string, i: number): number {
  const [name, p] = entry.split(':'), k = Number(p), c = s.b[i].c;
  if (name === 'any') return 2;
  if (name === 'rsi2') return s.rsi2[i] < k ? 1 : s.rsi2[i] > 100 - k ? -1 : 0;
  if (name === 'boll') return c < s.sma20[i] - k * s.sd20[i] ? 1 : c > s.sma20[i] + k * s.sd20[i] ? -1 : 0;
  if (name === 'run') return s.run[i] <= -k ? 1 : s.run[i] >= k ? -1 : 0;
  if (name === 'kelt') return s.ema20[i] - c > k * s.atr[i] ? 1 : c - s.ema20[i] > k * s.atr[i] ? -1 : 0;
  // A capitulation bar: k usual ranges wide, on three times the usual volume.
  const wide = i > 0 && s.b[i].h - s.b[i].l > k * s.atr[i - 1] && (s.b[i].v ?? 0) > 3 * s.vol[i - 1];
  return wide ? (c < s.b[i].o ? 1 : -1) : 0;
}
const allowed = (s: S, f: string, i: number, up: number) =>
  f === 'none' || (f === 'd1h4' ? s.read[i] === up : up > 0 ? s.b[i].c > s.sma200[i] : s.b[i].c < s.sma200[i]);

/** Enters at the open of bar i + 1. Returns the exit bar and the result in bps, or null when the data ends first. */
function trade(s: S, i: number, up: number, exit: string[], behind = NaN): [number, number] | null {
  const b = s.b, range = s.atr[i], px = b[i + 1].o * (1 + (up * SLIP) / 1e4);
  // struct:R puts the stop a tenth of a range behind the setup's own level, half a range away at least, and the target R times as far.
  const own = exit[0] === 'struct' ? Math.min(Math.max(up * (px - behind) + 0.1 * range, 0.5 * range), MAX_STOP * px) : NaN;
  const isTp = exit[0] === 'tp' || exit[0] === 'struct';
  const sl = px - up * (own || Math.min(Number(exit[isTp ? 2 : 1]) * range, MAX_STOP * px)), tp = isTp ? px + up * (own ? own * Number(exit[1]) : Number(exit[1]) * range) : NaN;
  const net = (j: number, out: number, fee: number): [number, number] =>
    [j, ((up * (out - px)) / px) * 1e4 - TAKER - fee - (up > 0 ? (FUND * (j - i) * s.sec) / 3600 : 0)];
  for (let j = i + 1; j < s.n - 1; j++) {
    const x = b[j];
    if (up > 0 ? x.l <= sl : x.h >= sl) return net(j, up > 0 ? Math.min(sl, x.o) : Math.max(sl, x.o), TAKER + SLIP);
    if (isTp && (up > 0 ? x.h > tp : x.l < tp)) return net(j, tp, MAKER);
    const done = j - i >= MAX_BARS
      || (exit[0] === 'mean' && up * (x.c - s.sma20[j]) > 0)
      || (exit[0] === 'ma5' && up * (x.c - s.sma5[j]) > 0)
      || (exit[0] === 'green' && ((up * (x.c - px)) / px) * 1e4 > 2 * (TAKER + SLIP));
    if (done) return net(j, b[j + 1].o, TAKER + SLIP);
  }
  return null;
}

/** Behind the last ten bars: where a random entry's structural stop goes. */
function recent(s: S, i: number, up: number): number {
  const w = s.b.slice(i - 9, i + 1);
  return up > 0 ? Math.min(...w.map((k) => k.l)) : Math.max(...w.map((k) => k.h));
}

const cache = new Map<string, S>();
const of = (tf: string) => cache.get(tf) ?? cache.set(tf, series(TFS[tf as keyof typeof TFS])).get(tf)!;
const signals = new Map<string, Int8Array>();
function run(id: string, each: (t: number, bps: number, bars: number, up: number) => void, overlap = false) {
  const [tf, entry, filter, side, exit] = id.split('|');
  const s = of(tf), x = exit.split(':'), key = `${tf}|${entry}`;
  let stops: Float64Array | undefined;
  if (entry.startsWith('smc:')) {
    const [, setup, len, gap] = entry.split(':'), k = `${tf}|${len}|${gap}`;
    if (!smcCache.has(k)) smcCache.set(k, smc(s, Number(len), Number(gap)));
    stops = smcCache.get(k)!.stop.get(setup);
    if (!signals.has(key)) signals.set(key, smcCache.get(k)!.sig.get(setup) ?? new Int8Array(s.n));
  }
  if (!signals.has(key)) signals.set(key, Int8Array.from({ length: s.n }, (_, i) => fires(s, entry, i)));
  const sig = signals.get(key)!;
  for (let i = 210; i < s.n - 1; i++) {
    if (!sig[i]) continue;
    let next = i;
    for (const up of sig[i] === 2 ? [1, -1] : [sig[i]]) {
      if ((side === 'long' && up < 0) || !allowed(s, filter, i, up)) continue;
      const r = trade(s, i, up, x, stops ? stops[i] : x[0] === 'struct' ? recent(s, i, up) : NaN);
      if (!r) continue;
      each(s.b[i + 1].t, r[1], r[0] - i, up);
      next = r[0] - 1; // one position at a time; the bar it closed in may signal again
    }
    if (!overlap) i = Math.max(i, next);
  }
}

if (mode === 'mrc') {
  const t = Date.parse(want), s = of('15m'), i = s.b.findIndex((k) => k.t === t), m = mrc(s.b);
  console.log(new Date(t).toISOString(), ...[0, 1, -1, 2.415, -2.415].map((x) => (m.mean[i] + Math.PI * x * m.range[i]).toFixed(2)));
} else if (mode === 'scan') {
  const out: Record<string, number[][]> = {};
  for (const id of IDS) {
    const y = Array.from({ length: 10 }, () => [0, 0, 0]);
    run(id, (t, bps) => {
      const a = y[new Date(t).getUTCFullYear() - 2017];
      if (a) { a[0]++; if (bps > 0) a[1]++; a[2] += bps; }
    });
    out[id] = y.map((a) => [a[0], a[1], Math.round(a[2] * 10) / 10]);
  }
  process.stdout.write(JSON.stringify(out));
} else {
  const take = (id: string, overlap = false) => {
    const o: number[][] = [];
    run(id, (t, bps, bars, up) => void o.push([t, Math.round(bps * 100) / 100, bars, up]), overlap);
    return o;
  };
  process.stdout.write(JSON.stringify(Object.fromEntries(want.split(',').map((id) => {
    const [tf, , f, s, x] = id.split('|');
    return [id, { trades: take(id), random: take([tf, 'any', f, s, x].join('|'), true) }];
  }))));
}
