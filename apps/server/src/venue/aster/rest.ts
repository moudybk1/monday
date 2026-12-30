// Aster Futures V3 over REST: per-network endpoints, the public context (exchangeInfo + fundingInfo, the only source
// of ticks, steps and funding intervals), and signed requests. Docs: https://asterdex.github.io/aster-api-website/
//
// Signing (futures-v3/general-info, asterCode/authentication): every signed request carries `user` (main wallet),
// `signer` (the agent / API wallet) and `nonce` (microseconds), and an EIP-712 signature by the agent over
// `Message { string msg }` in the domain AsterSignTransaction / 1 / chainId / zero address, where `msg` is the exact
// URL-encoded query string that is sent, minus the trailing `&signature=`.

import { isMarketSym, symId, type MarketSpec, type MarketSym } from '@monday/core';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { z } from 'zod';
import { VenueError, type VenueErrorCode } from '../types';

export interface AsterConfig {
  network: 'mainnet' | 'testnet';
  restUrl: string;
  wsUrl: string;
  chainId: number; // EIP-712 domain chain id: 1666 mainnet, 714 testnet
  /** Public JSON-RPC that reads any wallet's balances (mainnet only; testnet has none). */
  rpcUrl: string | null;
  /** Where a user creates an API wallet (agent). */
  apiWalletUrl: string;
}

export const ASTER: Record<'mainnet' | 'testnet', AsterConfig> = {
  mainnet: {
    network: 'mainnet', restUrl: 'https://fapi.asterdex.com', wsUrl: 'wss://fstream.asterdex.com', chainId: 1666,
    rpcUrl: 'https://tapi.asterdex.com/info', apiWalletUrl: 'https://www.asterdex.com/en/api-wallet',
  },
  testnet: {
    network: 'testnet', restUrl: 'https://fapi.asterdex-testnet.com', wsUrl: 'wss://fstream.asterdex-testnet.com', chainId: 714,
    rpcUrl: null, apiWalletUrl: 'https://www.asterdex-testnet.com/en/api-wallet',
  },
};

// ---- public context ----

export interface AsterMarket {
  spec: MarketSpec;
  symbol: string; // BTCUSDT
  tick: number;
  step: number;
  priceDp: number; // decimals of the tick, for the wire format
  qtyDp: number;
  minQty: number;
  /** MARKET_LOT_SIZE.maxQty: the largest market order; a bigger close goes out in pieces. */
  marketMaxQty: number;
  minNotional: number;
  /** PERCENT_PRICE: a limit buy may not be above mark x up, a limit sell not below mark x down. */
  pctUp: number;
  pctDown: number;
}

export interface AsterContext {
  markets: Partial<Record<MarketSym, AsterMarket>>;
  bySymbol: Map<string, AsterMarket>;
  /** Margin assets worth a dollar each (exchangeInfo assetType stable_coin): what the balance counts. */
  stable: Set<string>;
}

// Before an account is connected the fee is Aster's published base rate for USDT perps (maker fees went to zero on
// 2026-02-02; taker 4 bps); connect() replaces it with the account's own rate from /fapi/v3/commissionRate.
const BASE_MAKER_BPS = 0;
const BASE_TAKER_BPS = 4;
const DEFAULT_FUNDING_HOURS = 8;

// Parsed one row at a time: a symbol or funding row Aster fills oddly (testnet lists some intervals as 0) is skipped,
// never the whole list.
const Filter = z.object({ filterType: z.string() }).passthrough();
const ExchangeInfo = z.object({ assets: z.array(z.unknown()).default([]), symbols: z.array(z.unknown()) });
const Asset = z.object({ asset: z.string(), assetType: z.string().optional() });
const SymbolRow = z.object({
  symbol: z.string(),
  baseAsset: z.string(),
  quoteAsset: z.string(),
  contractType: z.string(),
  status: z.string(),
  maintMarginPercent: z.coerce.number().optional(),
  requiredMarginPercent: z.coerce.number().optional(),
  filters: z.array(Filter),
});
const Funding = z.object({ symbol: z.string(), fundingIntervalHours: z.coerce.number().positive() });

const rows = <T>(schema: z.ZodType<T>, list: unknown[]): T[] => list.flatMap((x) => {
  const r = schema.safeParse(x);
  return r.success ? [r.data] : [];
});

/** Decimals of a tick or step as Aster writes it ("0.0000010" -> 6, "1" -> 0). */
function decimalsOf(s: string): number {
  const frac = s.includes('.') ? s.split('.')[1].replace(/0+$/, '') : '';
  return frac.length;
}

export function parseContext(info: unknown, funding: unknown): AsterContext {
  const ei = ExchangeInfo.parse(info);
  const hours = new Map(rows(Funding, z.array(z.unknown()).parse(funding)).map((f) => [f.symbol, f.fundingIntervalHours]));
  const ctx: AsterContext = { markets: {}, bySymbol: new Map(), stable: new Set(rows(Asset, ei.assets).filter((a) => a.assetType === 'stable_coin').map((a) => a.asset)) };
  if (!ctx.stable.size) ctx.stable.add('USDT'); // an exchangeInfo without asset types still margins USDT perps in USDT
  for (const s of rows(SymbolRow, ei.symbols)) {
    // Flume's markets are every trading USDT perpetual, named by base asset; Aster also lists USD1, USDC and U pairs of
    // a few of them, which would name the same market twice.
    if (s.quoteAsset !== 'USDT' || s.contractType !== 'PERPETUAL' || s.status !== 'TRADING') continue;
    if (s.symbol !== `${s.baseAsset}USDT` || !isMarketSym(s.baseAsset)) continue;
    const sym: MarketSym = s.baseAsset;
    const f = (type: string) => s.filters.find((x) => x.filterType === type) as Record<string, string> | undefined;
    const price = f('PRICE_FILTER'), lot = f('LOT_SIZE');
    if (!price?.tickSize || !lot?.stepSize) continue;
    const pct = f('PERCENT_PRICE');
    const market: AsterMarket = {
      symbol: s.symbol,
      tick: Number(price.tickSize),
      step: Number(lot.stepSize),
      priceDp: decimalsOf(price.tickSize),
      qtyDp: decimalsOf(lot.stepSize),
      minQty: Number(lot.minQty ?? lot.stepSize),
      marketMaxQty: Number(f('MARKET_LOT_SIZE')?.maxQty ?? lot.maxQty ?? Infinity),
      minNotional: Number(f('MIN_NOTIONAL')?.notional ?? 5),
      pctUp: Number(pct?.multiplierUp ?? 0) || Infinity,
      pctDown: Number(pct?.multiplierDown ?? 0),
      spec: {
        sym,
        marketId: symId(sym), // Aster has no numeric market id: a stable hash of the name
        priceTick: Number(price.tickSize),
        sizeStep: Number(lot.stepSize),
        makerFeeBps: BASE_MAKER_BPS,
        takerFeeBps: BASE_TAKER_BPS,
        // The docs mark these two percentages "ignore": they are the floor every account gets (5% -> 20x), not the
        // bracket table. connect() replaces both from /fapi/v3/leverageBrackets, which needs a signature.
        maxLeverage: s.requiredMarginPercent ? Math.floor(100 / s.requiredMarginPercent) : 1,
        maintLeverage: s.maintMarginPercent ? 100 / s.maintMarginPercent : undefined,
        fundingIntervalSec: (hours.get(s.symbol) ?? DEFAULT_FUNDING_HOURS) * 3600,
        minNotionalUsd: Number(f('MIN_NOTIONAL')?.notional ?? 5),
      },
    };
    ctx.markets[sym] = market;
    ctx.bySymbol.set(s.symbol, market);
  }
  return ctx;
}

export async function loadContext(cfg: AsterConfig): Promise<AsterContext> {
  const [info, funding] = await Promise.all([getPublic(cfg, '/fapi/v3/exchangeInfo'), getPublic(cfg, '/fapi/v3/fundingInfo')]);
  const ctx = parseContext(info, funding);
  if (!ctx.bySymbol.size) throw new Error('Aster exchangeInfo lists no trading USDT perpetual');
  return ctx;
}

/** Price on the tick, as the wire wants it. `dir` rounds toward a side instead of to nearest. */
export function priceStr(m: AsterMarket, price: number, dir: 'down' | 'up' | 'near' = 'near'): string {
  const n = price / m.tick;
  const k = dir === 'down' ? Math.floor(n + 1e-9) : dir === 'up' ? Math.ceil(n - 1e-9) : Math.round(n);
  return (k * m.tick).toFixed(m.priceDp);
}

export function qtyStr(m: AsterMarket, qty: number, dir: 'down' | 'near' = 'near'): string {
  const n = qty / m.step;
  return ((dir === 'down' ? Math.floor(n + 1e-9) : Math.round(n)) * m.step).toFixed(m.qtyDp);
}

// ---- HTTP ----

const PUBLIC_TIMEOUT_MS = 20_000; // exchangeInfo is 900 KB before compression
const TIMEOUT_MS = 10_000;

/** Public GET. 429 and 5xx back off and retry, as do network errors (this host's link drops connections). */
export async function getPublic(cfg: AsterConfig, path: string, query: Record<string, string | number> = {}): Promise<unknown> {
  const qs = new URLSearchParams(Object.entries(query).map(([k, v]): [string, string] => [k, String(v)])).toString();
  const url = `${cfg.restUrl}${path}${qs ? `?${qs}` : ''}`;
  for (let attempt = 0; ; attempt++) {
    let why: string;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(PUBLIC_TIMEOUT_MS) });
      if (res.ok) return await res.json();
      why = `HTTP ${res.status}`;
      // Any other 4xx is a bad request; 418 is an IP ban, and retrying only lengthens it.
      if (res.status !== 429 && res.status < 500) throw new Error(`Aster GET ${path} -> ${res.status}: ${(await res.text()).slice(0, 200)}`);
    } catch (e) {
      if (e instanceof Error && e.message.startsWith('Aster GET')) throw e;
      why = e instanceof Error ? e.message : String(e);
    }
    if (attempt === 3) throw new Error(`Aster GET ${path} failed: ${why}`);
    await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
  }
}

// ---- signing ----

export type Params = Record<string, string | number | boolean | undefined>;

/**
 * The query string Aster verifies: keys in insertion order, values encoded like Python's quote_plus (the official
 * JS demo's buildQueryString: encodeURIComponent plus ! ' ( ) *). Undefined values are left out.
 */
export function encodeQuery(params: Params): string {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v)).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`)
    .join('&');
}

// One nonce sequence per process: nonces are tracked per agent, and two sessions of one key (a key check while the
// runner trades) must never send the same one. Microseconds, strictly increasing, shifted by the server clock offset
// because Aster refuses a nonce more than 60 s off its own time.
let lastNonce = 0;
let clockOffsetMs = 0;
let clockAt = 0;

export function nextNonce(now = Date.now()): number {
  lastNonce = Math.max(Math.floor((now + clockOffsetMs) * 1000), lastNonce + 1);
  return lastNonce;
}

/** Measures the server clock once every 10 minutes. A failure keeps the last offset: the nonce window is 60 s wide. */
export async function syncClock(cfg: AsterConfig): Promise<void> {
  if (Date.now() - clockAt < 10 * 60_000) return;
  try {
    const t0 = Date.now();
    const r = (await getPublic(cfg, '/fapi/v3/time')) as { serverTime?: number };
    const t1 = Date.now();
    if (typeof r.serverTime === 'number') clockOffsetMs = r.serverTime - (t0 + t1) / 2;
    clockAt = t1;
  } catch {
    // keep the last offset
  }
}

const KEY_RE = /^(0x)?[0-9a-fA-F]{64}$/;

/** The agent's private key as viem takes it, or null when it is not a 32-byte hex key. */
export function normalizeKey(secret: string): `0x${string}` | null {
  const s = secret.trim();
  return KEY_RE.test(s) ? (`0x${s.replace(/^0x/i, '').toLowerCase()}` as `0x${string}`) : null;
}

export class AsterSigner {
  readonly account: PrivateKeyAccount;

  constructor(private cfg: AsterConfig, readonly user: string, key: `0x${string}`) {
    this.account = privateKeyToAccount(key);
  }

  get address(): string {
    return this.account.address;
  }

  /** The full signed query string: business params, then nonce, user and signer, then the signature. */
  async sign(params: Params, nonce = nextNonce()): Promise<string> {
    const msg = encodeQuery({ ...params, nonce, user: this.user, signer: this.account.address });
    const signature = await this.account.signTypedData({
      domain: { name: 'AsterSignTransaction', version: '1', chainId: this.cfg.chainId, verifyingContract: '0x0000000000000000000000000000000000000000' },
      types: { Message: [{ name: 'msg', type: 'string' }] },
      primaryType: 'Message',
      message: { msg },
    });
    return `${msg}&signature=${signature}`;
  }
}

// ---- errors ----

/** A refusal from Aster, with its code so callers can tell "order already gone" from a real failure. */
export class AsterError extends VenueError {
  constructor(code: VenueErrorCode, message: string, readonly apiCode: number | null, readonly status: number) {
    super(code, message);
  }
}

// -2011 CANCEL_REJECTED "Unknown order sent." and -2013 NO_SUCH_ORDER: the order is already filled or cancelled.
export const UNKNOWN_ORDER = [-2011, -2013];
const AUTH = [-1002 /* UNAUTHORIZED */, -1022 /* INVALID_SIGNATURE */, -2014 /* BAD_API_KEY_FMT */, -2015 /* REJECTED_MBX_KEY */];
const UNKNOWN_OUTCOME = [-1001, -1006, -1007]; // "execution status unknown": the order may or may not exist
const POST_ONLY_RE = /post.?only|gtx|as maker|immediately match/i;

/** Maps an HTTP status and Aster's {code, msg} body to Flume's error codes. */
export function errorOf(status: number, body: { code?: unknown; msg?: unknown } | null, what: string): AsterError {
  const code = body?.code != null && Number.isFinite(Number(body.code)) ? Number(body.code) : null;
  const msg = typeof body?.msg === 'string' ? body.msg : '';
  const text = `Aster ${what}: ${msg || `HTTP ${status}`}${code != null ? ` (${code})` : ''}`;
  const as = (c: VenueErrorCode, m = text) => new AsterError(c, m, code, status);
  if (code === -5050) return as('no_account', 'Aster lets an API wallet trade only after the main wallet has made a deposit. Deposit on Aster, then connect again.');
  if (code === -1011) return as('bad_signature', `${text}. The API wallet's IP whitelist does not include this server.`);
  // What a signer the account never approved (or deleted, or let expire) gets, seen live: HTTP 400 -1000 "No agent found".
  if (code === -1000 && /agent/i.test(msg)) return as('bad_signature', `${text}. The API wallet is not approved for this Aster account, or its approval was revoked or expired.`);
  if (code !== null && AUTH.includes(code)) return as('bad_signature');
  // 403 is Aster's WAF limit, 418 an IP ban for ignoring 429s.
  if (status === 429 || status === 418 || status === 403 || code === -1003 || code === -1015) return as('rate_limited');
  if (code === -5022 || POST_ONLY_RE.test(msg)) return as('crosses_book');
  if (status >= 500 || (code !== null && UNKNOWN_OUTCOME.includes(code))) return as('disconnected');
  // -1000 UNKNOWN at a 4xx is Aster's catch-all refusal.
  return as('rejected');
}

/** Nonce refusals ("Nonce Expired" -4225, "Nonce used") never reach the engine, so the request is safe to sign again. */
const isNonceError = (e: AsterError) => e.apiCode === -4225 || /nonce/i.test(e.message);

/** Signed requests for one key. Counts what it sends, since every request spends the same rate limit. */
export class AsterClient {
  sent = 0;

  constructor(private cfg: AsterConfig, readonly signer: AsterSigner) {}

  async call(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, params: Params = {}): Promise<any> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.once(method, path, params);
      } catch (e) {
        if (attempt === 0 && e instanceof AsterError && isNonceError(e)) continue;
        throw e;
      }
    }
  }

  private async once(method: 'GET' | 'POST' | 'PUT' | 'DELETE', path: string, params: Params): Promise<any> {
    const signed = await this.signer.sign(params);
    // GET and DELETE carry the query in the URL (as the official demos do); POST and PUT send it as a form body.
    const inUrl = method === 'GET' || method === 'DELETE';
    this.sent++;
    let res: Response;
    try {
      res = await fetch(inUrl ? `${this.cfg.restUrl}${path}?${signed}` : `${this.cfg.restUrl}${path}`, {
        method,
        headers: inUrl ? undefined : { 'content-type': 'application/x-www-form-urlencoded' },
        body: inUrl ? undefined : signed,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      // A timeout leaves the outcome unknown; the user stream (or the next reconcile) says what happened.
      throw new AsterError('disconnected', `Aster ${method} ${path}: ${e instanceof Error ? e.message : e}`, null, 0);
    }
    const text = await res.text();
    let body: any = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      // an HTML error page from the WAF or a proxy
    }
    // Errors come back as {code: <negative>, msg}; some successes as {code: 200, msg: "success"}.
    if (!res.ok || (body && typeof body.code === 'number' && body.code < 0)) throw errorOf(res.status, body, `${method} ${path}`);
    return body;
  }
}
