// GMX REST: an HTTP client the SDK and this adapter share, the public market context (every market GMX lists, the pool
// Flume trades each in, its tokens, fees and leverage), and the fixed-point units. GMX writes USD amounts and per-token
// prices as 30-decimal integers; the helpers below are the only place that scaling is undone.

import { isMarketSym, symId, type MarketSpec, type MarketSym } from '@monday/core';
import { HttpError, type IHttp } from './sdk';
import type { GmxConfig } from './index';

// ---- units ----

/** A 30-decimal fixed-point value (USD, or USD per whole token on the public endpoints) as a number, correctly rounded. */
export function fromE30(v: string | bigint): number {
  const b = BigInt(v);
  const digits = (b < 0n ? -b : b).toString().padStart(31, '0');
  const n = Number(`${digits.slice(0, -30)}.${digits.slice(-30)}`);
  return b < 0n ? -n : n;
}

/** The other way: a number as a 30-decimal integer, from its shortest decimal form, so fromE30 gives the number back. */
export function toE30(x: number): bigint {
  if (!Number.isFinite(x)) throw new Error(`not a finite number: ${x}`);
  const [mantissa, e = '0'] = String(Math.abs(x)).split('e');
  const [whole, frac = ''] = mantissa.split('.');
  const digits = BigInt(whole + frac);
  const exp = Number(e) - frac.length + 30;
  const v = exp >= 0 ? digits * 10n ** BigInt(exp) : digits / 10n ** BigInt(-exp);
  return x < 0 ? -v : v;
}

/**
 * Orders and trades carry contract-format prices: USD per smallest token unit, 30 decimals. Per whole token that is
 * the raw value times 10^decimals.
 */
export const contractPrice = (raw: string | bigint, decimals: number) => fromE30(BigInt(raw) * 10n ** BigInt(decimals));

/** A raw token amount in whole tokens. */
export const tokens = (raw: string | bigint, decimals: number) => Number(BigInt(raw)) / 10 ** decimals;

/** 10^e written exactly (10 ** -4 is 0.00009999999999999999 in a double; 1e-4 is not). */
const pow10 = (e: number) => Number(`1e${e}`);

/** Whole tokens as a raw amount, rounded up (collateral is never sent short). */
export const rawUp = (amount: number, decimals: number) => BigInt(Math.ceil(amount * 10 ** decimals - 1e-9));

// ---- HTTP ----

const TIMEOUT_MS = 30_000;
// The order path is never retried here: a submit that timed out may still have landed, and its status says so.
const NO_RETRY = new Set(['/v2/orders/txns/submit']);

function replacer(_key: string, value: unknown) {
  return typeof value === 'bigint' ? value.toString() : value;
}

/**
 * The SDK's IHttp over Node's fetch, with retries for reads. Errors are the SDK's HttpError, so its own parsers
 * (parsePrepareOrderError) read them. The SDK's default client would work too; this one is what the tests replace.
 */
export class GmxHttp implements IHttp {
  constructor(public url: string, private retries = 2) {}

  fetchJson<T>(path: string, opts?: { query?: Record<string, unknown>; transform?: (r: any) => T; signal?: AbortSignal }): Promise<T> {
    const u = new URL(this.url.replace(/\/$/, '') + path);
    for (const [k, v] of Object.entries(opts?.query ?? {})) {
      if (v == null) continue;
      for (const item of Array.isArray(v) ? v : [v]) u.searchParams.append(k, String(item));
    }
    return this.send(path, u.toString(), { headers: { Accept: 'application/json' } }, opts?.transform);
  }

  postJson<T>(path: string, body: unknown, opts?: { transform?: (r: any) => T }): Promise<T> {
    const init = { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body, replacer) };
    return this.send(path, this.url.replace(/\/$/, '') + path, init, opts?.transform);
  }

  private async send<T>(path: string, url: string, init: RequestInit, transform?: (r: any) => T): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
        const text = await res.text();
        let json: any;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = { message: text.slice(0, 200) };
        }
        if (!res.ok) {
          const msg = typeof json?.message === 'string' ? json.message : JSON.stringify(json?.message ?? res.statusText);
          throw new HttpError(res.status, `HTTP ${res.status}: ${msg}`, json);
        }
        return transform ? transform(json) : json;
      } catch (e) {
        // Retry what a moment can fix (network, timeouts, 429, 5xx); a 4xx is the answer.
        const transient = !(e instanceof HttpError) || e.statusCode === 429 || e.statusCode >= 500;
        if (!transient || attempt >= this.retries || NO_RETRY.has(path)) throw e;
        await new Promise((r) => setTimeout(r, 750 * 3 ** attempt));
      }
    }
  }
}

// ---- context ----

export interface GmxToken {
  address: string; // checksummed, as the API writes it
  symbol: string;
  decimals: number;
}

export interface GmxMarket {
  sym: MarketSym;
  /** GMX's own name for it, which the order API takes as `symbol`: "BTC/USD [BTC-USDC]". */
  name: string;
  address: string; // the market token
  index: GmxToken; // what the position is sized in
  collateral: GmxToken; // the market's short token, the collateral Flume posts: a stablecoin in the pool it opens in
  minCollateralUsd: number;
  spec: MarketSpec;
}

export interface GmxContext {
  /** The pool Flume opens positions in, per index token (pickPool). */
  markets: Partial<Record<MarketSym, GmxMarket>>;
  /**
   * Lower-cased market token -> market, for every listed pool of those index tokens: a position or order the account
   * holds in another pool of the same token is still that symbol's (seen, netted, closed in its own pool by a kill), so
   * one is never lost when a restart picks another pool.
   */
  byAddress: Map<string, GmxMarket>;
  tokens: Map<string, GmxToken>; // lower-cased address -> token
  /** The token Flume pays collateral and fees in and takes profits out in: USDC (USDC.SG on Arbitrum Sepolia). */
  cash: GmxToken;
}

interface RawToken extends GmxToken { isStable?: boolean; baseSymbol?: string | null }
interface RawMarket { symbol: string; marketTokenAddress: string; indexTokenAddress: string; shortTokenAddress: string; isListed: boolean; isSpotOnly: boolean; leverageTiers?: { maxLeverage: string; minCollateralFactor: string }[]; minCollateralUsd: string }
interface RawInfo { marketTokenAddress: string; isDisabled: boolean; minCollateralFactor: string; minCollateralFactorForLiquidation: string; positionFeeFactorForBalanceWasNotImproved: string }
export interface RawTicker { marketTokenAddress: string; minPrice: string; maxPrice: string; longInterestInTokens: string; shortInterestInTokens: string; netRateLong: string; netRateShort: string; poolAmountLongUsd?: string; poolAmountShortUsd?: string }

/** A pool as the pick sees it. */
interface Pool { market: GmxMarket; stable: boolean; openInterest: bigint; poolUsd: bigint }

/**
 * Which pool Flume opens positions in when GMX lists several for one index token (ETH/USD [WETH-USDC], [WETH-WETH],
 * [USDG-USDG], [WSTETH-USDE]): among those whose short token, the collateral Flume posts, is a stablecoin (USDC, USDG),
 * the one with the most open interest, long plus short. Every pool of a token shares its index, so interest in tokens
 * compares directly; it is where traders are, which the deepest pool often is not (many USDG pools hold about $250k
 * that little is traded against). Ties: the larger pool, then the lower market token address. A stable collateral keeps
 * positions and the balance in dollars. Null when no pool of the token takes a stablecoin.
 */
function pickPool(pools: Pool[]): GmxMarket | null {
  const ranked = pools.filter((p) => p.stable).sort((a, b) =>
    a.openInterest !== b.openInterest ? (a.openInterest > b.openInterest ? -1 : 1)
      : a.poolUsd !== b.poolUsd ? (a.poolUsd > b.poolUsd ? -1 : 1)
        : a.market.address.toLowerCase() < b.market.address.toLowerCase() ? -1 : 1);
  return ranked[0]?.market ?? null;
}

/**
 * Builds the context from four public endpoints: every listed, enabled perp market, keyed by its index token's symbol
 * (the asset a wrapped token stands for: WETH is ETH), one pool per token (pickPool). Swap-only and disabled markets
 * are left out; so is a market whose data is incomplete (logged).
 */
export function parseContext(cfg: Pick<GmxConfig, 'cash'>, raw: { markets: RawMarket[]; tokens: RawToken[]; info: RawInfo[]; tickers: RawTicker[] }): GmxContext {
  const tokensBy = new Map(raw.tokens.filter((t) => t.address).map((t) => [t.address.toLowerCase(), { address: t.address, symbol: t.symbol, decimals: t.decimals }]));
  const cash = [...tokensBy.values()].find((t) => t.symbol === cfg.cash);
  if (!cash) throw new Error(`GMX lists no ${cfg.cash} token`);
  const stables = new Set([cash.address.toLowerCase(), ...raw.tokens.filter((t) => t.isStable && t.address).map((t) => t.address.toLowerCase())]);
  const names = new Map(raw.tokens.filter((t) => t.address).map((t) => [t.address.toLowerCase(), t.baseSymbol || t.symbol]));
  const infoBy = new Map(raw.info.map((x) => [x.marketTokenAddress.toLowerCase(), x]));
  const tickerBy = new Map(raw.tickers.map((x) => [x.marketTokenAddress.toLowerCase(), x]));
  const ctx: GmxContext = { markets: {}, byAddress: new Map(), tokens: tokensBy, cash };

  const pools = new Map<MarketSym, Pool[]>();
  for (const m of raw.markets) {
    if (!m.isListed || m.isSpotOnly) continue; // swap-only pools: nothing to hold a position in
    const key = m.marketTokenAddress.toLowerCase();
    const info = infoBy.get(key);
    if (info?.isDisabled) continue;
    const ticker = tickerBy.get(key);
    const index = tokensBy.get(m.indexTokenAddress.toLowerCase());
    const collateral = tokensBy.get(m.shortTokenAddress.toLowerCase());
    const sym = names.get(m.indexTokenAddress.toLowerCase());
    if (!info || !ticker || !index || !collateral || !sym || !isMarketSym(sym)) {
      console.warn(JSON.stringify({ service: 'gmx', event: 'market_skipped', market: m.symbol }));
      continue;
    }
    const market = toMarket(sym, m, info, ticker, index, collateral);
    const list = pools.get(sym) ?? [];
    list.push({
      market, stable: stables.has(collateral.address.toLowerCase()),
      openInterest: BigInt(ticker.longInterestInTokens) + BigInt(ticker.shortInterestInTokens),
      poolUsd: BigInt(ticker.poolAmountLongUsd ?? 0) + BigInt(ticker.poolAmountShortUsd ?? 0),
    });
    pools.set(sym, list);
  }
  for (const [sym, list] of pools) {
    const chosen = pickPool(list);
    if (!chosen) {
      console.warn(JSON.stringify({ service: 'gmx', event: 'no_stable_pool', sym, markets: list.map((p) => p.market.name) }));
      continue;
    }
    ctx.markets[sym] = chosen;
    // The other pools of the same index token, for the positions and orders the account may hold in them.
    for (const p of list) if (p.market.index.address === chosen.index.address) ctx.byAddress.set(p.market.address.toLowerCase(), p.market);
  }
  return ctx;
}

function toMarket(sym: MarketSym, m: RawMarket, info: RawInfo, ticker: RawTicker, index: GmxToken, collateral: GmxToken): GmxMarket {
  const mark = (fromE30(ticker.minPrice) + fromE30(ticker.maxPrice)) / 2;
  const feeBps = Number(BigInt(info.positionFeeFactorForBalanceWasNotImproved) / 10n ** 20n) / 1e6; // a 30-decimal factor, in bps
  return {
    sym, name: m.symbol, address: m.marketTokenAddress, index, collateral, minCollateralUsd: fromE30(m.minCollateralUsd),
    spec: {
      sym,
      // The registry logs a market as a uint32: one per symbol, whichever pool it trades in.
      marketId: symId(sym),
      // GMX has no tick: oracle prices are continuous. This is a rounding grid of six significant digits at start.
      priceTick: pow10(Math.floor(Math.log10(mark)) - 5),
      // Positions are sized in USD and held in token units; a step worth about a cent, never finer than the token.
      sizeStep: pow10(Math.max(Math.floor(Math.log10(0.01 / mark)), -index.decimals)),
      // No order rests as a maker on GMX: every fill pays the position fee, 4 or 6 bps by whether it improves the
      // long/short balance (often 4/6, per market). Both are the worse rate, since Flume cannot know which it gets.
      makerFeeBps: feeBps,
      takerFeeBps: feeBps,
      maxLeverage: m.leverageTiers?.length ? Number(m.leverageTiers[0].maxLeverage) / 1e4 : 1 / fromE30(info.minCollateralFactor),
      maintLeverage: 1 / fromE30(info.minCollateralFactorForLiquidation),
      // Borrowing and funding accrue every second; the feed quotes them per hour (see GmxFeed.snapshot).
      fundingIntervalSec: 3600,
    },
  };
}

/** Every market GMX lists, with all tickers (one call: the pick needs every pool's open interest). */
export async function loadContext(cfg: Pick<GmxConfig, 'cash'>, http: IHttp): Promise<GmxContext> {
  const [markets, tokenList, info, tickers] = await Promise.all([
    http.fetchJson<RawMarket[]>('/v1/markets'),
    http.fetchJson<RawToken[]>('/v1/tokens/info'),
    http.fetchJson<RawInfo[]>('/v1/markets/info'),
    http.fetchJson<RawTicker[]>('/v1/markets/tickers'),
  ]);
  return parseContext(cfg, { markets, tokens: tokenList, info, tickers });
}
