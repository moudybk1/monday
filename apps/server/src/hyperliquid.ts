// Hyperliquid over one public WebSocket, no key. Two things come from it:
// - Mid prices for the blended reference (the Blend mode): Perpl's book is thin, Hyperliquid is where these perps are
//   priced.
// - The trade tape. Every print names its buyer and seller, so the collector sees a wallet Nansen labels as smart money
//   trade within a second (Nansen's own feed arrives one to four minutes later).
// Never started on the simulator, whose prices are made up.

import { MARKETS, type HedgeMarket, type MarketSym } from '@monday/core';
import { openLink } from './venue/perpl/socket';

const WS_URL = 'wss://api.hyperliquid.xyz/ws';
const STALE_MS = 5_000;
const HISTORY_MS = 60_000;
const mids: Partial<Record<MarketSym, { px: number; at: number }>> = {};
/** Recent mids per market, oldest first, for the reference-move guard (hlMoveBps). */
const history: Partial<Record<MarketSym, { px: number; at: number }[]>> = {};
let lastFrameAt = 0;

export interface HlTrade {
  sym: MarketSym;
  px: number;
  sz: number; // base units
  time: number; // ms
  hash: string; // one order's fills share it
  /** Trade id. Hyperliquid's docs name (time, coin, tid) as a trade's identity; the hash alone repeats across fills. */
  tid: number;
  buyer: string; // lowercase address
  seller: string;
}

export function startHyperliquid(onTrade: (t: HlTrade) => void = () => {}) {
  let ping: ReturnType<typeof setInterval> | undefined;
  const link = openLink(WS_URL, {
    open: () => {
      link.send({ method: 'subscribe', subscription: { type: 'allMids' } });
      for (const coin of MARKETS) link.send({ method: 'subscribe', subscription: { type: 'trades', coin } });
      // The server drops a connection that has sent nothing for a minute.
      clearInterval(ping);
      ping = setInterval(() => link.send({ method: 'ping' }), 30_000);
      ping.unref();
    },
    frame: (m) => {
      link.ok();
      lastFrameAt = Date.now();
      if (m.channel === 'allMids') {
        const now = Date.now();
        for (const s of MARKETS) {
          const px = Number(m.data?.mids?.[s]);
          if (!(px > 0)) continue;
          mids[s] = { px, at: now };
          const h = (history[s] ??= []);
          h.push({ px, at: now });
          while (h.length && h[0].at < now - HISTORY_MS) h.shift();
        }
      } else if (m.channel === 'trades') {
        for (const t of m.data ?? []) {
          if (!(MARKETS as readonly string[]).includes(t.coin)) continue;
          // One malformed print would turn the flow baseline into NaN and switch the reflex off until a restart.
          if (!(Number(t.px) > 0 && Number(t.sz) > 0 && Number.isFinite(t.time))) continue;
          onTrade({ sym: t.coin, px: Number(t.px), sz: Number(t.sz), time: t.time, hash: String(t.hash), tid: Number(t.tid), buyer: String(t.users?.[0] ?? '').toLowerCase(), seller: String(t.users?.[1] ?? '').toLowerCase() });
        }
      }
    },
    closed: () => true, // always reconnect; past STALE_MS the engine quotes off Perpl alone
  });
}

/** The latest Hyperliquid mid, or null when it is older than five seconds. */
export function hlMid(sym: MarketSym): number | null {
  const m = mids[sym];
  return m && Date.now() - m.at < STALE_MS ? m.px : null;
}

/**
 * How far Hyperliquid's mid moved over the last `windowMs`, in bps (positive is up), against the newest sample at
 * least that old. Null while the feed is stale or the history is shorter than the window.
 */
export function hlMoveBps(sym: MarketSym, windowMs: number): number | null {
  const h = history[sym];
  const cur = hlMid(sym);
  if (!h || cur == null) return null;
  const since = Date.now() - windowMs;
  let base: { px: number; at: number } | null = null;
  for (const p of h) {
    if (p.at > since) break;
    base = p;
  }
  return base ? (cur / base.px - 1) * 1e4 : null;
}

/** Milliseconds since the last frame from Hyperliquid, -1 before the first. */
export const hlAgeMs = () => (lastFrameAt ? Date.now() - lastFrameAt : -1);

// ---- Delta Neutral: Hyperliquid's perps as the hedge venue sees them (size grid, leverage, funding, mark) ----

/** Hyperliquid's base-tier taker fee. Volume discounts only make it lower, so fees here are a ceiling. */
export const HL_TAKER_BPS = 4.5;
const MARKETS_EVERY_MS = 20_000;
const MARKETS_STALE_MS = 120_000;

export interface HlMarket extends HedgeMarket {
  /** The asset index orders name the market by: its place in the universe. */
  asset: number;
  mid: number | null;
  at: number;
}
const hlMarkets: Partial<Record<MarketSym, HlMarket>> = {};
let marketsTimer: ReturnType<typeof setInterval> | undefined;
/** The socket's mids are mainnet's: a testnet hedge prices from its own polled mids. */
let socketMids = true;

/** POST to Hyperliquid's /info. */
export async function hlInfo<T>(apiUrl: string, body: object): Promise<T> {
  const res = await fetch(`${apiUrl}/info`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Hyperliquid /info ${(body as { type?: string }).type} -> ${res.status}`);
  return res.json() as Promise<T>;
}

/** Poll meta and the asset contexts: one request every 20 s, whatever the number of pairs running. */
export function startHlMarkets(apiUrl: string) {
  if (marketsTimer) return;
  socketMids = apiUrl === 'https://api.hyperliquid.xyz';
  const poll = async () => {
    try {
      const [meta, ctxs] = await hlInfo<[{ universe: { name: string; szDecimals: number; maxLeverage: number; isDelisted?: boolean }[] }, { funding: string; markPx: string; midPx: string | null }[]]>(apiUrl, { type: 'metaAndAssetCtxs' });
      const now = Date.now();
      meta.universe.forEach((u, asset) => {
        if (u.isDelisted || !(MARKETS as readonly string[]).includes(u.name)) return;
        const c = ctxs[asset];
        const mark = Number(c?.markPx);
        if (!(mark > 0)) return;
        hlMarkets[u.name as MarketSym] = {
          sym: u.name as MarketSym, asset, szDecimals: u.szDecimals, maxLeverage: u.maxLeverage, takerFeeBps: HL_TAKER_BPS,
          fundingHourly: Number(c.funding) || 0, mark, mid: Number(c.midPx) > 0 ? Number(c.midPx) : null, at: now,
        };
      });
    } catch (e) {
      console.warn(`[hyperliquid] markets: ${e instanceof Error ? e.message : e}`);
    }
  };
  void poll();
  marketsTimer = setInterval(poll, MARKETS_EVERY_MS);
  marketsTimer.unref();
}

/**
 * A market's Hyperliquid numbers, its mid as fresh as the socket has it. Null when unlisted or older than `maxAgeMs`
 * (two minutes): a pair that has to close passes Infinity, since the asset index and size grid never change.
 */
export function hlMarket(sym: MarketSym, maxAgeMs = MARKETS_STALE_MS): HlMarket | null {
  const m = hlMarkets[sym];
  if (!m || Date.now() - m.at > maxAgeMs) return null;
  const mid = socketMids ? hlMid(sym) : null;
  return mid ? { ...m, mid } : m;
}
