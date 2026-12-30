// Hyperliquid over HTTP: /info reads (and the IP weight each costs), signed /exchange actions, and what an answer
// means for Flume. Protocol reference: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api
// Signing reuses the hedge's msgpack/phantom-agent code (hedge/hl-sign.ts); this file adds the sub-account (vault)
// variant and a nonce counter shared by every session that signs with the same API wallet.

import { randomBytes } from 'node:crypto';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { actionHash, floatToWire, hlPrice } from '../../hedge/hl-sign';
import { VenueError, type VenueErrorCode } from '../types';

export interface HlNet {
  apiUrl: string;
  wsUrl: string;
  mainnet: boolean;
}

export const HL_NETWORKS: Record<'mainnet' | 'testnet', HlNet> = {
  mainnet: { apiUrl: 'https://api.hyperliquid.xyz', wsUrl: 'wss://api.hyperliquid.xyz/ws', mainnet: true },
  testnet: { apiUrl: 'https://api.hyperliquid-testnet.xyz', wsUrl: 'wss://api.hyperliquid-testnet.xyz/ws', mainnet: false },
};

// ---- IP weight ----
// 1200 weight a minute per IP, shared by every account this server trades and by the feed. Polling is the only
// optional spender, so it reads this and stands back when orders may need the room.

const WINDOW_MS = 60_000;
const spent: { at: number; w: number }[] = [];

function charge(w: number) {
  spent.push({ at: Date.now(), w });
}

/** Weight this process spent over the last minute. */
export function ipWeight(now = Date.now()): number {
  while (spent.length && spent[0].at <= now - WINDOW_MS) spent.shift();
  return spent.reduce((a, s) => a + s.w, 0);
}

const LIGHT = new Set(['l2Book', 'allMids', 'clearinghouseState', 'orderStatus', 'spotClearinghouseState', 'exchangeStatus']);
// These cost extra per 20 items returned; candleSnapshot per 60.
const PER_20 = new Set(['userFills', 'userFillsByTime', 'recentTrades', 'historicalOrders']);

const infoWeight = (type: string) => (LIGHT.has(type) ? 2 : type === 'userRole' ? 60 : 20);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A request /info will never accept as sent: not worth a retry. */
class InfoRefused extends Error {}

/**
 * POST /info. 429 and 5xx (Hyperliquid's gateway answers 502 while it restarts) and timeouts are retried with backoff;
 * anything else is the caller's mistake and thrown at once.
 */
export async function info<T>(net: HlNet, body: { type: string; [k: string]: unknown }, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    charge(infoWeight(body.type));
    let retry: string;
    try {
      const res = await fetch(`${net.apiUrl}/info`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000),
      });
      if (res.ok) {
        const data = (await res.json()) as T;
        if (Array.isArray(data) && (PER_20.has(body.type) || body.type === 'candleSnapshot')) {
          charge(Math.floor(data.length / (body.type === 'candleSnapshot' ? 60 : 20)));
        }
        return data;
      }
      if (res.status !== 429 && res.status < 500) throw new InfoRefused(`Hyperliquid /info ${body.type} -> ${res.status} ${(await res.text()).slice(0, 200)}`);
      retry = `HTTP ${res.status}`;
    } catch (e) {
      if (e instanceof InfoRefused) throw e;
      retry = e instanceof Error ? e.message : String(e); // network error or timeout
    }
    if (attempt >= attempts) throw new Error(`Hyperliquid /info ${body.type} failed: ${retry}`);
    await sleep(500 * 2 ** attempt);
  }
}

// ---- signing ----

export type Action = Record<string, unknown>;

export interface HlSignature {
  r: Hex;
  s: Hex;
  v: number;
}

/**
 * An L1 action signed by an API wallet: the hedge's phantom-agent scheme, with the vault flag set when the wallet trades
 * a sub-account (the SDK's sign_l1_action with vault_address).
 */
export async function signAction(key: Hex, action: Action, nonce: number, mainnet: boolean, vault: Hex | null): Promise<HlSignature> {
  const sig = await privateKeyToAccount(key).signTypedData({
    domain: { chainId: 1337, name: 'Exchange', verifyingContract: '0x0000000000000000000000000000000000000000', version: '1' },
    types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] },
    primaryType: 'Agent',
    message: { source: mainnet ? 'a' : 'b', connectionId: actionHash(action as never, nonce, vault) },
  });
  // As the SDK sends them: hex of the integer, no leading zeros.
  const bare = (h: string) => `0x${BigInt(`0x${h}`).toString(16)}` as Hex;
  return { r: bare(sig.slice(2, 66)), s: bare(sig.slice(66, 130)), v: parseInt(sig.slice(130, 132), 16) };
}

// Nonces are kept per signer (the API wallet) and must never repeat. Every session that signs with one wallet in this
// process (the runner's, a key check, a smoke test) draws from one counter, so two of them never pick the same
// millisecond. A second process using the same wallet can still collide; that answer is retried once.
const lastNonce = new Map<string, number>();

export function nextNonce(signer: string, now = Date.now()): number {
  const n = Math.max(now, (lastNonce.get(signer) ?? 0) + 1);
  lastNonce.set(signer, n);
  return n;
}

export interface Signer {
  key: Hex;
  /** The API wallet's address: nonces are counted per signer. */
  address: string;
  /** The sub-account traded through `vaultAddress`, or null for the account that approved the wallet. */
  vault: Hex | null;
}

export type HlStatus = { resting?: { oid: number; cloid?: string }; filled?: { totalSz: string; avgPx: string; oid: number; cloid?: string }; error?: string } | string;

/**
 * Send one signed action. Resolves with the per-item statuses of an order, modify or cancel (empty for actions that
 * answer `default`). Throws VenueError: `disconnected` when no answer came back, so the action may or may not have landed.
 */
export async function exchange(net: HlNet, signer: Signer, action: Action, items = 1): Promise<HlStatus[]> {
  for (let attempt = 1; ; attempt++) {
    const nonce = nextNonce(signer.address);
    const signature = await signAction(signer.key, action, nonce, net.mainnet, signer.vault);
    charge(1 + Math.floor(items / 40));
    let res: Response;
    try {
      res = await fetch(`${net.apiUrl}/exchange`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, nonce, signature, vaultAddress: signer.vault, expiresAfter: null }), signal: AbortSignal.timeout(10_000),
      });
    } catch (e) {
      throw new VenueError('disconnected', `No answer from Hyperliquid (${e instanceof Error ? e.message : e})`);
    }
    if (res.status === 429) throw new VenueError('rate_limited', 'Hyperliquid rate limit (HTTP 429): too many requests from this server');
    if (res.status >= 500) throw new VenueError('disconnected', `Hyperliquid is unavailable (HTTP ${res.status})`);
    const text = await res.text();
    let body: { status?: string; response?: unknown } | null = null;
    try {
      body = JSON.parse(text);
    } catch {
      // A 4xx with a plain-text reason (a malformed request): reported as the venue wrote it.
    }
    if (!res.ok || !body) throw new VenueError('rejected', `Hyperliquid refused the request (HTTP ${res.status}): ${text.slice(0, 200)}`);
    if (body.status !== 'ok') {
      const why = typeof body.response === 'string' ? body.response : JSON.stringify(body.response);
      if (attempt === 1 && /nonce/i.test(why)) continue; // another signer process took this millisecond
      throw new VenueError(errorCode(why), `Hyperliquid refused it: ${why}`);
    }
    const r = body.response as { data?: { statuses?: HlStatus[] } } | undefined;
    return r?.data?.statuses ?? [];
  }
}

/**
 * What an error string means. Hyperliquid answers in prose (error-responses in the docs), so this matches on it.
 * `revoked` covers an API wallet the exchange no longer knows (expired, replaced, or its account emptied); the venue
 * turns it into `bad_signature` before the key ever worked.
 */
export function errorCode(msg: string): VenueErrorCode {
  if (/post only order would have immediately matched/i.test(msg)) return 'crosses_book';
  if (/(user|api wallet).*does not exist/i.test(msg)) return 'revoked';
  if (/must deposit/i.test(msg)) return 'no_account';
  if (/too many|rate limit/i.test(msg)) return 'rate_limited';
  return 'rejected';
}

/** The order the request named is not on the book any more: cancelled, filled, or never placed. */
export const orderGone = (msg: string) => /never placed|already canceled|canceled or filled|cannot modify/i.test(msg);

// ---- order wire ----

export type OrderType =
  | { limit: { tif: 'Alo' | 'Ioc' | 'Gtc' } }
  | { trigger: { isMarket: boolean; triggerPx: string; tpsl: 'tp' | 'sl' } };

/**
 * An order as the SDK's order_request_to_order_wire builds it: the key order is part of the signed hash. Without a
 * cloid there is no `c` at all (an order the user placed by hand, changed through Flume).
 */
export function orderWire(asset: number, buy: boolean, px: number, sz: number, reduceOnly: boolean, t: OrderType, cloid: string | null): Action {
  const wire: Action = { a: asset, b: buy, p: floatToWire(px), s: floatToWire(sz), r: reduceOnly, t };
  if (cloid) wire.c = cloid;
  return wire;
}

// Every order Flume places carries a cloid: 2 bytes of tag, a kind byte, 13 random bytes. Orders found on the account
// after a restart are recognised by it: Flume's quotes are taken back, the user's own orders are never touched.
const TAG = '0xf10e';
const KIND = { quote: '01', plan: '02' } as const;

export const newCloid = (kind: keyof typeof KIND) => `${TAG}${KIND[kind]}${randomBytes(13).toString('hex')}`;

export function cloidKind(cloid: string | null | undefined): keyof typeof KIND | null {
  if (!cloid || cloid.slice(0, 6).toLowerCase() !== TAG) return null;
  return cloid.slice(6, 8) === KIND.quote ? 'quote' : cloid.slice(6, 8) === KIND.plan ? 'plan' : null;
}

// ---- prices ----

/**
 * The price grid at `px`: five significant figures and at most `6 - szDecimals` decimals; integers are always valid.
 * It moves with the price, so a spec's tick is the one at the current mark.
 */
export function tickAt(px: number, szDecimals: number): number {
  const maxDec = Math.max(0, 6 - szDecimals);
  const dec = px > 0 ? Math.min(maxDec, Math.max(0, 4 - Math.floor(Math.log10(px)))) : maxDec;
  return 1 / 10 ** dec; // not 10 ** -dec, which leaves 0.00009999999999999999 for 4
}

/** A resting order's price: rounded away from the touch (a bid down, an ask up), so rounding never makes it cross. */
export const passivePx = (px: number, szDecimals: number, buy: boolean) => hlPrice(px, szDecimals, !buy);

/** A taking order's limit: rounded towards the other side, so the slippage room is never cut. */
export const aggressivePx = (px: number, szDecimals: number, buy: boolean) => hlPrice(px, szDecimals, buy);
