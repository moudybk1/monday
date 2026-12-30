// Paradex REST: the network endpoints, one fetch helper with the retry rules, the public context (the chain id the
// typed data is signed for, and every perpetual Paradex lists) and exact decimal formatting. Paradex speaks decimal
// strings on the wire and signs 8-decimal integers ("quantums"); every conversion between numbers and those strings is
// here. Reference: https://docs.paradex.trade (REST: /api/prod, markets: /api/prod/markets/get-markets).

import { isMarketSym, symId, type MarketSpec, type MarketSym } from '@monday/core';
import { z } from 'zod';

export interface ParadexConfig {
  network: 'mainnet' | 'testnet';
  apiUrl: string;
  wsUrl: string;
}

export const NETWORKS: Record<ParadexConfig['network'], ParadexConfig> = {
  mainnet: { network: 'mainnet', apiUrl: 'https://api.prod.paradex.trade/v1', wsUrl: 'wss://ws.api.prod.paradex.trade/v1' },
  testnet: { network: 'testnet', apiUrl: 'https://api.testnet.paradex.trade/v1', wsUrl: 'wss://ws.api.testnet.paradex.trade/v1' },
};

export interface ParadexMarket {
  spec: MarketSpec;
  /** Paradex's name for it: BTC-USD-PERP (`spec.sym` is BTC). */
  symbol: string;
  priceDp: number; // decimals of the price tick
  sizeDp: number; // decimals of the size step
  /** Smallest order Paradex takes, size times the mark, in USD (a reduce-only order closing a whole position is exempt). */
  minNotional: number;
}

export interface ParadexContext {
  /** `starknet_chain_id` from /system/config: the typed-data domain's chainId, e.g. PRIVATE_SN_PARACLEAR_MAINNET. */
  chainId: string;
  /** Every perpetual listed, by Flume's name (its base asset). */
  markets: Partial<Record<MarketSym, ParadexMarket>>;
  /** The same, by Paradex's name (BTC-USD-PERP). */
  bySymbol: Map<string, ParadexMarket>;
}

/** An answer from Paradex other than 2xx. `code` is the API's error identifier (NOT_ONBOARDED, ORDER_IS_CLOSED, ...). */
export class ParadexHttpError extends Error {
  constructor(public status: number, public code: string, message: string, public retryAfterMs?: number) {
    super(message);
  }
}

const TIMEOUT_MS = 10_000;

/**
 * One request. 429 and 503 (and, for GETs, a dropped connection) back off and retry up to 3 times: the documented
 * answer to a busy edge. A POST, PUT or DELETE is never repeated here, since it may have landed; its caller decides.
 */
export async function call(url: string, init: { method?: string; headers?: Record<string, string>; body?: unknown } = {}): Promise<any> {
  const method = init.method ?? 'GET';
  for (let attempt = 0; ; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: { Accept: 'application/json', ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...init.headers },
        body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      if (method !== 'GET' || attempt === 3) throw e;
      await sleep(500 * 2 ** attempt);
      continue;
    }
    if (res.ok) return res.status === 204 ? null : res.json().catch(() => null);
    const body = (await res.json().catch(() => null)) as { error?: string; message?: string } | null;
    const retryAfter = Number(res.headers.get('retry-after')) * 1000 || undefined;
    if ((res.status === 429 || res.status === 503) && attempt < 3 && method === 'GET') {
      await sleep(retryAfter ?? 1000 * 2 ** attempt);
      continue;
    }
    throw new ParadexHttpError(res.status, body?.error ?? `HTTP_${res.status}`, `Paradex ${method} ${new URL(url).pathname} -> ${res.status} ${body?.error ?? ''} ${body?.message ?? ''}`.trim(), retryAfter);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- exact decimals ----

/** Decimal places of a decimal string: "0.0001" -> 4, "1" -> 0, "1e-7" -> 7 (in case a tick ever comes in exponent form). */
export function decimalsOf(s: string): number {
  const [mantissa, exp] = s.toLowerCase().split('e');
  const frac = (mantissa.split('.')[1] ?? '').replace(/0+$/, '');
  return Math.max(0, frac.length - Number(exp ?? 0));
}

/**
 * `x` as a multiple of `step` (which has `dp` decimals), in the exact decimal string Paradex wants. `floor` and `ceil`
 * keep a price cap on the right side of its bound; the 1e-9 absorbs float noise such as 0.3 / 0.1 = 2.9999999999999996.
 */
export function toStep(x: number, step: number, dp: number, mode: 'round' | 'floor' | 'ceil' = 'round'): string {
  const q = x / step;
  const units = mode === 'floor' ? Math.floor(q + 1e-9) : mode === 'ceil' ? Math.ceil(q - 1e-9) : Math.round(q); // whole steps
  const scaled = BigInt(units) * BigInt(Math.round(step * 10 ** dp)); // in 10^-dp
  const neg = scaled < 0n;
  const digits = (neg ? -scaled : scaled).toString().padStart(dp + 1, '0');
  // Trailing zeros dropped, as Paradex writes its own numbers: 45000.0 -> 45000.
  const out = dp ? `${digits.slice(0, -dp)}.${digits.slice(-dp)}`.replace(/\.?0+$/, '') : digits;
  return `${neg ? '-' : ''}${out}`;
}

// ---- context ----

const Fee = z.object({ fee: z.coerce.number() });
const Market = z.object({
  symbol: z.string(),
  base_currency: z.string(),
  asset_kind: z.string(),
  price_tick_size: z.string(),
  order_size_increment: z.string(),
  min_notional: z.coerce.number(),
  open_at: z.number().optional(),
  funding_period_hours: z.number().positive().optional(),
  trading_mode: z.string().optional(),
  delta1_cross_margin_params: z.object({ imf_base: z.coerce.number().positive(), mmf_factor: z.coerce.number().positive() }),
  fee_config: z.object({ api_fee: z.object({ maker_fee: Fee, taker_fee: Fee }) }),
});
const Markets = z.object({ results: z.array(z.unknown()) });
const SystemConfig = z.object({ starknet_chain_id: z.string().min(1) });
// Orders are signed in 8-decimal quantums (signing.ts): a market whose tick or step is finer cannot be traded.
const MAX_DP = 8;

/**
 * Every perpetual Paradex lists and trades now, from GET /markets (one market per row), keyed by its base asset:
 * BTC-USD-PERP is BTC, kPEPE-USD-PERP is kPEPE. Options, other quotes and markets not open yet are left out.
 */
export function parseMarkets(body: unknown, now = Date.now()): ParadexContext['markets'] {
  const out: ParadexContext['markets'] = {};
  for (const row of Markets.parse(body).results) {
    const r = Market.safeParse(row);
    // Rows Flume cannot read are someone else's markets (options, spot) or a shape change: never a reason to fail the rest.
    if (!r.success) continue;
    const m = r.data;
    const sym = m.base_currency;
    if (m.asset_kind !== 'PERP' || m.symbol !== `${sym}-USD-PERP` || !isMarketSym(sym) || out[sym]) continue;
    if ((m.trading_mode && m.trading_mode !== 'STANDARD') || (m.open_at && m.open_at > now)) continue;
    const priceTick = Number(m.price_tick_size), sizeStep = Number(m.order_size_increment);
    const priceDp = decimalsOf(m.price_tick_size), sizeDp = decimalsOf(m.order_size_increment);
    if (!(priceTick > 0 && sizeStep > 0) || priceDp > MAX_DP || sizeDp > MAX_DP) continue;
    const imf = m.delta1_cross_margin_params.imf_base;
    out[sym] = {
      symbol: m.symbol,
      priceDp,
      sizeDp,
      minNotional: m.min_notional,
      spec: {
        sym,
        // Paradex names its markets and has no numeric id: a stable hash of the name stands in.
        marketId: symId(sym),
        priceTick,
        sizeStep,
        // The API (Pro) schedule: orders signed with an API JWT pay it, never the zero-fee retail one, which comes with a
        // 300 ms speed bump. A fraction of notional: 0.0002 -> 2 bps. Volume tiers can lower an account's own rates.
        makerFeeBps: m.fee_config.api_fee.maker_fee.fee * 1e4,
        takerFeeBps: m.fee_config.api_fee.taker_fee.fee * 1e4,
        // Initial margin fraction 0.02 -> 50x. Maintenance is that times mmf_factor (0.5 on every perpetual): 100x.
        maxLeverage: Math.round(1 / imf),
        maintLeverage: Math.round(1 / (imf * m.delta1_cross_margin_params.mmf_factor)),
        fundingIntervalSec: m.funding_period_hours ? m.funding_period_hours * 3600 : undefined,
        minNotionalUsd: m.min_notional,
      },
    };
  }
  return out;
}

/** The context for these markets, with the reverse index the socket and the account channels need. */
export function contextOf(chainId: string, markets: ParadexContext['markets']): ParadexContext {
  const bySymbol = new Map<string, ParadexMarket>();
  for (const m of Object.values(markets)) if (m) bySymbol.set(m.symbol, m);
  return { chainId, markets, bySymbol };
}

export async function loadContext(cfg: ParadexConfig): Promise<ParadexContext> {
  // Filtered to perpetuals: the unfiltered list is mostly options, megabytes of them, and draws on a per-client budget.
  const [sys, mk] = await Promise.all([call(`${cfg.apiUrl}/system/config`), call(`${cfg.apiUrl}/markets?asset_kind=PERP`)]);
  const markets = parseMarkets(mk);
  if (!Object.keys(markets).length) throw new Error(`Paradex ${cfg.network} lists no perpetual Flume can trade`);
  return contextOf(SystemConfig.parse(sys).starknet_chain_id, markets);
}
