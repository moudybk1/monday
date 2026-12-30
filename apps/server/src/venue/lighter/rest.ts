// Lighter REST: the market context (decimals, minimums, margin fractions, fee tiers), the JSON helpers and the map
// from Lighter's error codes to VenueError. Lighter answers most refusals with a {code, message} body on HTTP 400 or
// 401, so the body is read whatever the status. Reference: https://docs.lighter.xyz/api

import { isMarketSym, type MarketSpec, type MarketSym } from '@monday/core';
import { z } from 'zod';
import { VenueError, type VenueErrorCode } from '../types';

export interface LighterConfig {
  network: 'mainnet' | 'testnet';
  apiUrl: string; // https://mainnet.zklighter.elliot.ai
  wsUrl: string; // wss://mainnet.zklighter.elliot.ai/stream
  chainId: number; // L2 chain id the signer signs for: 304 mainnet, 300 testnet
}

export interface LighterMarket {
  spec: MarketSpec;
  id: number;
  px: number; // 10^price_decimals: human price * px = wire price
  sz: number; // 10^size_decimals: base units * sz = wire size
  minBase: number; // smallest resting order, base units
  minQuote: number; // smallest resting order, USD
}

/** One account tier's fees (ticks: 100 = 1 bp) and its sendTx budget per minute. */
export interface LighterTier {
  makerTicks: number;
  takerTicks: number;
  txPerMin: number;
}

export interface LighterContext {
  markets: Partial<Record<MarketSym, LighterMarket>>;
  byId: Map<number, LighterMarket>;
  /** By full tier name as accountLimits reports it: standard, plus, advanced, advanced_3... */
  tiers: Map<string, LighterTier>;
}

// The published schedule (account-types, 2026-12-17), for when feeTiers cannot be read.
const FALLBACK_TIERS: Record<string, LighterTier> = {
  standard: { makerTicks: 0, takerTicks: 0, txPerMin: 40 },
  plus: { makerTicks: 40, takerTicks: 100, txPerMin: 4000 },
  advanced: { makerTicks: 40, takerTicks: 280, txPerMin: 4000 },
};

/**
 * The fee the specs quote. Flume's market maker needs at least Plus: Standard allows 40 orders a minute and delays
 * cancels by 300 ms. Plus is the cheapest tier that fits, so paper results and cost estimates use its fee; a live
 * account's fills carry the fee its own tier actually charged.
 */
const SPEC_TIER = 'plus';

// Each market is read strictly on its own: one odd market (a new listing with zero margin fractions, seen 2026-12-17)
// is skipped and must not take the feed down.
const Details = z.object({
  order_book_details: z.array(z.object({ symbol: z.string(), status: z.string().optional(), market_type: z.string().optional() }).passthrough()),
});
const Detail = z.object({
  symbol: z.string(),
  market_id: z.number().int().min(0),
  market_type: z.string().optional(),
  status: z.string(),
  size_decimals: z.number().int().min(0),
  price_decimals: z.number().int().min(0),
  min_base_amount: z.coerce.number().min(0),
  min_quote_amount: z.coerce.number().min(0),
  min_initial_margin_fraction: z.number().positive(), // basis points of 10,000: 200 -> 50x
  maintenance_margin_fraction: z.number().positive(),
});

const FeeTiers = z.object({
  user_tiers: z.array(z.object({
    name: z.string(),
    maker_fee_ticks: z.number(),
    taker_fee_ticks: z.number(),
    send_tx_rate_limit: z.number().optional(), // live responses carry it; the reference does not list it yet
  })),
});

/** Lighter refused the request: `code` is Lighter's own (21104, 71002...) or the HTTP status when the body had none. */
export class LighterApiError extends Error {
  constructor(public code: number, message: string) {
    super(message);
  }
}

/** Nothing came back, or not from Lighter (a gateway error): whether the request took effect is unknown. */
export class LighterTransportError extends Error {}

// What a code means for the session. The rest are order-level refusals ('rejected').
const KEY_CODES = new Set([20013, 21108, 21109, 21110, 21120, 21136]); // bad auth, key not registered / replaced, bad signature
const KEY_DEAD_CODES = new Set([71001, 71006]); // key expired, or used from an IP outside its whitelist
const RATE_CODES = new Set([429, 405, 21506, 23000, 23001, 23002, 23003]);
const ACCOUNT_CODES = new Set([21100, 21102, 21107]);
const FATAL_CODES = new Set([52001]); // the account is blocked from the API

const HINTS: Record<number, string> = {
  20013: 'the auth token was refused: wrong private key, key index or account index',
  21108: 'this API key index has no matching key registered on the account',
  21120: 'the signature was refused: wrong private key for this key index',
  71001: 'the API key has expired (valid_until passed)',
  71002: "the market is not in this API key's market whitelist",
  71003: 'an API key with a market whitelist cannot send this transaction',
  71006: "this server's IP address is not in the API key's IP whitelist",
  52002: 'the Standard account reached its trading limit and may only reduce positions; Lighter suggests upgrading the tier',
  64004: 'an RFQ on a perp needs collateral on the account',
  64013: 'Lighter allows 3 open RFQs per market on an account',
};

/** `live`: the key worked earlier in this session, so an auth refusal means it was revoked rather than mistyped. */
export function venueErrorOf(code: number, message: string, live = false): VenueError {
  const what = `Lighter refused (${code}): ${HINTS[code] ?? message}`;
  const kind: VenueErrorCode = KEY_CODES.has(code) ? (live ? 'revoked' : 'bad_signature')
    : KEY_DEAD_CODES.has(code) ? 'revoked'
    : RATE_CODES.has(code) ? 'rate_limited'
    : ACCOUNT_CODES.has(code) ? 'no_account'
    : FATAL_CODES.has(code) ? 'fatal'
    : 'rejected';
  return new VenueError(kind, what);
}

export function toVenueError(e: unknown, live = false): VenueError {
  if (e instanceof VenueError) return e;
  if (e instanceof LighterApiError) return venueErrorOf(e.code, e.message, live);
  return new VenueError('disconnected', `Lighter unreachable: ${e instanceof Error ? e.message : e}`);
}

/** Lighter's JSON, or null when the body is not JSON (a CDN error page). */
async function bodyOf(res: Response): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function check(res: Response, body: any, what: string): any {
  // Some endpoints (feeTiers) answer without the {code} envelope; a body without a code is a plain success.
  if (body && (body.code === undefined || body.code === 200) && res.ok) return body;
  if (body && typeof body.code === 'number' && body.code !== 200) throw new LighterApiError(body.code, String(body.message ?? `${what} failed`));
  if (res.status === 429 || res.status === 405) throw new LighterApiError(res.status, 'rate limited');
  throw new LighterTransportError(`${what} -> HTTP ${res.status}`);
}

/**
 * GET with the documented backoff: 429 and 503 wait and retry, up to three times. Lighter's own refusals ({code} on a
 * 400) are final and thrown as LighterApiError. `auth` is an auth token for private endpoints.
 */
export async function getJson(url: string, auth?: string, onRequest?: () => void): Promise<any> {
  const what = `Lighter GET ${new URL(url).pathname}`;
  for (let attempt = 0; ; attempt++) {
    onRequest?.();
    let res: Response;
    try {
      res = await fetch(url, { headers: auth ? { Authorization: auth } : {}, signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      if (attempt === 2) throw new LighterTransportError(`${what}: ${e instanceof Error ? e.message : e}`);
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    const body = await bodyOf(res);
    if ((res.status === 429 || res.status === 503) && attempt < 3) {
      await sleep(1000 * 2 ** attempt);
      continue;
    }
    return check(res, body, what);
  }
}

/**
 * POST a form once, never retried: a transaction's nonce makes a blind resend unsafe. A transport failure is thrown as
 * LighterTransportError, which the sender treats as "may have landed". `auth`: an auth token, for the RFQ endpoints.
 */
export async function postForm(url: string, form: Record<string, string>, onRequest?: () => void, auth?: string): Promise<any> {
  const what = `Lighter POST ${new URL(url).pathname}`;
  onRequest?.();
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(auth ? { Authorization: auth } : {}) },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    throw new LighterTransportError(`${what}: ${e instanceof Error ? e.message : e}`);
  }
  return check(res, await bodyOf(res), what);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Leverage from a margin fraction in basis points of 10,000, rounded down to the hundredth: 666 -> 15.01x. */
const leverageOf = (fraction: number) => Math.floor((10_000 / fraction) * 100) / 100;

/**
 * Every market Lighter lists as an active perpetual (spot and inactive ones are skipped), keyed by its symbol, with its
 * scaling, minimums and leverage caps.
 */
export function parseMarkets(raw: unknown, tiers: Map<string, LighterTier>): Pick<LighterContext, 'markets' | 'byId'> {
  const fee = tiers.get(SPEC_TIER) ?? FALLBACK_TIERS[SPEC_TIER];
  const out: Pick<LighterContext, 'markets' | 'byId'> = { markets: {}, byId: new Map() };
  for (const entry of Details.parse(raw).order_book_details) {
    if (entry.status !== 'active' || (entry.market_type && entry.market_type !== 'perp')) continue;
    const r = Detail.safeParse(entry);
    if (!r.success) {
      console.warn(`[lighter] ${entry.symbol} skipped: unexpected market details (${r.error.issues[0]?.path.join('.')}: ${r.error.issues[0]?.message})`);
      continue;
    }
    const m = r.data;
    if (!isMarketSym(m.symbol) || out.markets[m.symbol] || out.byId.has(m.market_id)) {
      console.warn(`[lighter] ${m.symbol} (${m.market_id}) skipped: not a usable market name, or listed twice`);
      continue;
    }
    const sym: MarketSym = m.symbol;
    const px = 10 ** m.price_decimals;
    const sz = 10 ** m.size_decimals;
    const market: LighterMarket = {
      id: m.market_id,
      px,
      sz,
      minBase: m.min_base_amount,
      minQuote: m.min_quote_amount,
      spec: {
        sym,
        marketId: m.market_id,
        priceTick: 1 / px,
        sizeStep: 1 / sz,
        makerFeeBps: fee.makerTicks / 100,
        takerFeeBps: fee.takerTicks / 100,
        // The lowest initial margin fraction is the highest leverage the market allows (BTC: 200 -> 50x).
        maxLeverage: leverageOf(m.min_initial_margin_fraction),
        maintLeverage: leverageOf(m.maintenance_margin_fraction),
        fundingIntervalSec: 3600, // funding is paid every hour (docs: trading/funding)
        minNotionalUsd: m.min_quote_amount || undefined,
      },
    };
    out.markets[sym] = market;
    out.byId.set(m.market_id, market);
  }
  return out;
}

export function parseTiers(raw: unknown): Map<string, LighterTier> {
  const tiers = new Map(Object.entries(FALLBACK_TIERS));
  for (const t of FeeTiers.parse(raw).user_tiers) {
    const family = FALLBACK_TIERS[t.name.replace(/_\d+$/, '')] ?? FALLBACK_TIERS.advanced;
    tiers.set(t.name, { makerTicks: t.maker_fee_ticks, takerTicks: t.taker_fee_ticks, txPerMin: t.send_tx_rate_limit ?? family.txPerMin });
  }
  return tiers;
}

/** A tier by the name accountLimits reports (advanced_3), else its family (advanced), else Standard's limits. */
export function tierOf(ctx: LighterContext, name: string | undefined): LighterTier {
  const n = (name ?? 'standard').toLowerCase().replace(/^premium/, 'advanced');
  return ctx.tiers.get(n) ?? ctx.tiers.get(n.replace(/_\d+$/, '')) ?? FALLBACK_TIERS.standard;
}

export async function loadContext(cfg: LighterConfig): Promise<LighterContext> {
  // The fee schedule is a nicety: without it the published one stands in. The markets are not optional.
  const tiers = await getJson(`${cfg.apiUrl}/api/v1/feeTiers?filter=perps`).then(parseTiers, (e) => {
    console.warn(`[lighter] fee tiers unavailable, using the published schedule: ${e instanceof Error ? e.message : e}`);
    return new Map(Object.entries(FALLBACK_TIERS));
  });
  const ctx = { ...parseMarkets(await getJson(`${cfg.apiUrl}/api/v1/orderBookDetails?filter=perp`), tiers), tiers };
  if (!ctx.byId.size) throw new Error(`Lighter ${cfg.network} lists no active perpetual market`);
  return ctx;
}
