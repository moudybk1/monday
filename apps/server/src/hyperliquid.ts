// Hyperliquid over one public WebSocket, no key. Two things come from it:
// - Mid prices for the blended reference (the Blend mode): Perpl's book is thin, Hyperliquid is where these perps are
//   priced.
// - The trade tape. Every print names its buyer and seller, so the collector sees a wallet Nansen labels as smart money
//   trade within a second (Nansen's own feed arrives one to four minutes later).
// Never started on the simulator, whose prices are made up.

import { CORE_MARKETS, isMarketSym, type MarketSym } from '@monday/core';
import { openLink } from './link';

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
      // Mids for every coin come in one stream; the trade tape (the Smart Trader flow) only for the core markets.
      for (const coin of CORE_MARKETS) link.send({ method: 'subscribe', subscription: { type: 'trades', coin } });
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
        for (const s of Object.keys(m.data?.mids ?? {})) {
          if (s.startsWith('@')) continue; // spot pairs, by index
          const px = Number(m.data?.mids?.[s]);
          if (!(px > 0)) continue;
          mids[s] = { px, at: now };
          const h = (history[s] ??= []);
          h.push({ px, at: now });
          while (h.length && h[0].at < now - HISTORY_MS) h.shift();
        }
      } else if (m.channel === 'trades') {
        for (const t of m.data ?? []) {
          if (!isMarketSym(t.coin)) continue;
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
