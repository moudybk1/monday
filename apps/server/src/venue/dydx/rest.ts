// dYdX's indexer over REST: market parameters (the single source of tick, step and margin), candles, and a GET helper
// with retries. The indexer speaks decimal strings; orders on chain speak integers (subticks and quantums), and the
// conversions below are the only place that scaling is defined.

import { isMarketSym, type MarketSym } from '@monday/core';
import { z } from 'zod';
import type { Candle } from '../types';
import type { ChainParams } from './chain';

export interface DydxMarket {
  sym: MarketSym; // the base asset
  ticker: string; // `${sym}-USD`
  clobPairId: number;
  /** A position here must be its subaccount's only one (DydxVenue.checkIsolation). */
  isolated: boolean;
  atomicResolution: number;
  quantumConversionExponent: number;
  stepBaseQuantums: number;
  subticksPerTick: number;
  tick: number; // human price step
  step: number; // human size step: the smallest order
  imf: number; // initial margin fraction: 1 / max leverage
  mmf: number; // maintenance margin fraction
}

/** Everything the feed and every venue share: loaded once per driver, like Perpl's context. */
export interface DydxContext {
  markets: Partial<Record<MarketSym, DydxMarket>>;
  byTicker: Map<string, DydxMarket>;
  byClob: Map<number, DydxMarket>;
  params: ChainParams;
}

const Market = z.object({
  ticker: z.string(),
  status: z.string(),
  marketType: z.string().optional(),
  clobPairId: z.coerce.number().int().min(0),
  atomicResolution: z.number().int(),
  quantumConversionExponent: z.number().int(),
  stepBaseQuantums: z.number().int().positive(),
  subticksPerTick: z.number().int().positive(),
  tickSize: z.coerce.number().positive(),
  stepSize: z.coerce.number().positive(),
  initialMarginFraction: z.coerce.number().positive(),
  maintenanceMarginFraction: z.coerce.number().positive(),
});

/**
 * Every perpetual dYdX trades now, named by its base asset. A market in final settlement, initialization, cancel-only
 * or post-only mode takes no new orders of Flume's and is left out. Isolated markets are in (DydxMarket.isolated).
 */
export function parseMarkets(json: unknown): DydxMarket[] {
  const all = z.object({ markets: z.record(z.string(), z.unknown()) }).parse(json).markets;
  const out: DydxMarket[] = [];
  for (const [ticker, raw] of Object.entries(all)) {
    if ((raw as { status?: unknown } | null)?.status !== 'ACTIVE') continue;
    // One odd market must not take the other few hundred down with it: it is skipped, and said so.
    const skip = (why: string) => console.warn(`[dydx] ${ticker} left out: ${why}`);
    const r = Market.safeParse(raw);
    if (!r.success) {
      skip(`${r.error.issues[0]?.path.join('.')}: ${r.error.issues[0]?.message}`);
      continue;
    }
    const m = r.data;
    const sym = m.ticker.endsWith('-USD') ? m.ticker.slice(0, -4) : '';
    if (!isMarketSym(sym)) {
      skip('not a <base>-USD ticker');
      continue;
    }
    const market: DydxMarket = {
      sym, ticker: m.ticker, clobPairId: m.clobPairId, isolated: m.marketType === 'ISOLATED', atomicResolution: m.atomicResolution,
      quantumConversionExponent: m.quantumConversionExponent, stepBaseQuantums: m.stepBaseQuantums, subticksPerTick: m.subticksPerTick,
      tick: m.tickSize, step: m.stepSize, imf: m.initialMarginFraction, mmf: m.maintenanceMarginFraction,
    };
    // The indexer's tickSize and stepSize are derived from the chain's integers; if they ever disagree, an order would
    // be priced off the grid, so refuse to trade the market rather than guess which one is right.
    const tick = m.subticksPerTick / 10 ** priceExp(market);
    const step = m.stepBaseQuantums * 10 ** m.atomicResolution;
    if (Math.abs(tick / m.tickSize - 1) > 1e-9 || Math.abs(step / m.stepSize - 1) > 1e-9) {
      skip(`tickSize ${m.tickSize} / stepSize ${m.stepSize} do not match subticksPerTick and stepBaseQuantums`);
      continue;
    }
    out.push(market);
  }
  return out;
}

/** Subticks per human price unit is 10^priceExp: price * 10^(atomicResolution - quantumConversionExponent + 6). */
const priceExp = (m: Pick<DydxMarket, 'atomicResolution' | 'quantumConversionExponent'>) => m.atomicResolution - m.quantumConversionExponent + 6;

type Rounding = 'round' | 'floor' | 'ceil';
// Prices and sizes reach here already on the grid (or off it by float noise), so rounding to the nearest step is exact;
// floor and ceil are for limits computed from a slippage cap, which must not move past the cap. The noise grows with the
// count (a 0.5 price on a 1e-9 tick is 5e8 ticks), so the tolerance does too.
const steps = (x: number, unit: number, mode: Rounding) => {
  const n = x / unit;
  const near = Math.round(n);
  if (Math.abs(n - near) < Math.max(1e-9, Math.abs(n) * 1e-12)) return near;
  return mode === 'floor' ? Math.floor(n) : mode === 'ceil' ? Math.ceil(n) : near;
};

export const toSubticks = (m: DydxMarket, price: number, mode: Rounding = 'round') => BigInt(steps(price, m.tick, mode)) * BigInt(m.subticksPerTick);
export const toQuantums = (m: DydxMarket, size: number, mode: Rounding = 'round') => BigInt(steps(size, m.step, mode)) * BigInt(m.stepBaseQuantums);

/** GET with retries: the network here drops connections, and the indexer answers 429 and 5xx under load. 404 is null. */
export async function getJson(url: string, tries = 4): Promise<unknown | null> {
  const path = new URL(url).pathname;
  for (let attempt = 1; ; attempt++) {
    let why: string;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
      if (res.ok) return await res.json();
      if (res.status === 404) return null;
      if (res.status !== 429 && res.status < 500) throw new Error(`dYdX GET ${path} -> ${res.status}`);
      why = String(res.status);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('dYdX GET')) throw e; // a 4xx: asking again changes nothing
      // Node's fetch says only "fetch failed"; the cause names it (a timeout, a refused or intercepted TLS handshake).
      const cause = (e as { cause?: { code?: string; message?: string } }).cause;
      why = `${e instanceof Error ? e.message : String(e)}${cause ? ` (${cause.code ?? cause.message})` : ''}`;
    }
    if (attempt >= tries) throw new Error(`dYdX GET ${path} failed: ${why}`);
    await new Promise((r) => setTimeout(r, 500 * 2 ** (attempt - 1)));
  }
}

// The indexer's candle resolutions, widest first. A width it does not serve gets the widest one that divides it.
const RESOLUTIONS: [number, string][] = [[86_400, '1DAY'], [14_400, '4HOURS'], [3_600, '1HOUR'], [1_800, '30MINS'], [900, '15MINS'], [300, '5MINS'], [60, '1MIN']];
export const resolutionFor = (resSec: number) => (RESOLUTIONS.find(([s]) => s <= resSec && resSec % s === 0) ?? RESOLUTIONS.at(-1)!)[1];
const MAX_CANDLES = 1_000; // the documented per-request maximum

const WireCandle = z.object({
  startedAt: z.string(),
  open: z.coerce.number(), high: z.coerce.number(), low: z.coerce.number(), close: z.coerce.number(),
  usdVolume: z.coerce.number(),
  trades: z.number(),
  orderbookMidPriceOpen: z.coerce.number().nullish(),
  orderbookMidPriceClose: z.coerce.number().nullish(),
});

/**
 * A minute with no trade repeats the last trade's price, which on a thin market can sit far from the book for hours
 * (HYPE: last trade 61.67 with the book at 65.86, 2026-12-17). Such candles take the order book's mid instead, which
 * the indexer records for exactly this, so volatility and the chart follow the market rather than a stale print.
 */
export function toCandle(raw: unknown): Candle {
  const k = WireCandle.parse(raw);
  const t = Date.parse(k.startedAt);
  if (k.trades === 0 && k.orderbookMidPriceOpen && k.orderbookMidPriceClose) {
    const o = k.orderbookMidPriceOpen, c = k.orderbookMidPriceClose;
    return { t, o, h: Math.max(o, c), l: Math.min(o, c), c, v: 0 };
  }
  return { t, o: k.open, h: k.high, l: k.low, c: k.close, v: k.usdVolume };
}

/** Candles in [fromMs, toMs), oldest first. The indexer pages newest first, so each page ends where the next starts. */
export async function fetchCandles(indexerUrl: string, ticker: string, fromMs: number, toMs: number, resSec: number): Promise<Candle[]> {
  const resolution = resolutionFor(resSec);
  const byT = new Map<number, Candle>();
  let to = toMs - 1;
  while (to >= fromMs) {
    const q = new URLSearchParams({ resolution, fromISO: new Date(fromMs).toISOString(), toISO: new Date(to).toISOString(), limit: String(MAX_CANDLES) });
    const res = (await getJson(`${indexerUrl}/candles/perpetualMarkets/${ticker}?${q}`)) as { candles?: unknown[] } | null;
    const page = (res?.candles ?? []).map(toCandle);
    for (const c of page) if (c.t >= fromMs && c.t < toMs) byT.set(c.t, c);
    if (page.length < MAX_CANDLES) break;
    to = Math.min(...page.map((c) => c.t)) - 1;
  }
  return [...byT.values()].sort((a, b) => a.t - b.t);
}
