// REST API and the dashboard WebSocket (PRD 15).

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import cookie from '@fastify/cookie';
import websocket from '@fastify/websocket';
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify';
import { getAddress, keccak256, toHex, verifyMessage } from 'viem';
import { parseSiweMessage, validateSiweMessage } from 'viem/siwe';
import { z } from 'zod';
import {
  CORE_MARKETS, D1_SEC, DEFAULT_VENUE, H1_SEC, H4_SEC, SLOT_HEADER, MARKET_BIT, MODE_HEADER, PLAN_RULES, PRESETS, TRADE_MODES, VENUES, VENUE_HEADER, VENUE_IDS, isAppMode, isMarketSym, walkBook, analyticsOf, byModeOf, balanceNeededUsd, canonicalJson, fitLimits, groupLevels, isVenueId, marketStats, planNumbers, policyForHash, rollUp, usd, venueOr, venueSupports,
  botSummaries, rankBots, type Analytics, type AppConfig, type DashboardState, type DecisionRecord, type FillRow, type MarketSym, type Me, type PlanInput, type Policy, type TwapExecRow, type TwapInput, type VenueAccountView, type VenueBook, type VenueId, type VenueMode, type AppMode, type PortfolioPosition, type PortfolioView,
} from '@monday/core';
import { MAX_SLOTS, freeSlot, isPrimary, keyEventsOf, ledgerOf, legsOn, removeVenueKey, renameVenueAccount, saveVenueKey, unfinishedOn, venueAccount, venueAccountsOf } from './accounts';
import { alertFeed, alertsSeen, telegramLink, unlinkTelegram } from './alerts';
import { agentAddress, anchorOf, chainEnabled, onchainPolicyHash } from './chain';
import { config, redact } from './config';
import { db, seal, upsertUser } from './db';
import { llmEnabled } from './governor';
import { marketInsight } from './insight';
import { ManualError, type ManualInput } from './manual';
import { PlanError, barsKnown, barsOf, neutralRates, readMarket, twapExecOf } from './plans';
import type { Runner } from './runner';
import type { SimWorld } from './venue/sim';
import { VenueError, WATCH_TTL_MS, refused, type Candle, type MarketFeed, type MarketSnapshot, type VenueCredentials, type VenueDriver } from './venue/types';
import { venueViews, type Desks } from './venues';

export interface ApiDeps {
  /** The default venue's driver (sim, paper or live): the house account's, the landing preview's. */
  driver: VenueDriver;
  /** Every venue this server opens, per mode (paper, and testnet beside it with TESTNET_MODE). */
  desks: Desks;
  world: SimWorld | null;
  house: () => Runner | null;
  /** The runner of a venue account's ledger (accounts.ts). */
  runnerFor: (ledger: number) => Runner | null;
  dropRunner: (ledger: number) => void;
  health: () => Record<string, unknown>;
}

/** What the cookie carries. The user id is resolved from the wallet on every request, never trusted from the cookie. */
interface Cookie {
  w: string;
  demo: boolean;
  exp: number;
  /** When it was issued: signing out voids every cookie of that wallet issued up to then. Absent on cookies from before 2026-10-13. */
  iat?: number;
}
interface Session extends Cookie {
  uid: number;
}

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string, public field?: string) {
    super(message);
  }
}

// ---- sessions: signed, httpOnly, SameSite=Strict cookie (PRD 17.4) ----
const COOKIE = 'monday_session';
/** The account a browser tab is showing, sent with every change it asks for. */
export const ACCOUNT_HEADER = 'x-monday-account';
// A cookie belongs to one mode: a server that moves between paper and real funds ends every session, and a demo account or a
// cookie signed out in the one means nothing to the other.
const sign = (body: string) => createHmac('sha256', `${config.sessionSecret}:${config.baseMode}`).update(body).digest('base64url');
function encodeSession(s: Cookie): string {
  const body = Buffer.from(JSON.stringify(s)).toString('base64url');
  return `${body}.${sign(body)}`;
}
function decodeSession(raw: string | undefined): Cookie | null {
  if (!raw) return null;
  const [body, mac] = raw.split('.');
  if (!body || !mac) return null;
  const want = Buffer.from(sign(body));
  const got = Buffer.from(mac);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, 'base64url').toString()) as Cookie;
    return s.exp > Date.now() ? s : null;
  } catch {
    return null;
  }
}

/** A market name; whether the venue lists it is checked where it is used (listed). */
const Sym = z.string().refine(isMarketSym, 'Not a market name');

const PolicyBody = z.object({
  preset: z.enum(['conservative', 'balanced', 'active', 'high', 'custom']),
  markets: z.array(Sym).min(1).max(30),
  limits: z.object({
    // $1 floors: any deposit can start. A quote below a market's size step simply does not post.
    quoteSizeUsd: z.number().min(1).max(5_000),
    maxInventoryUsd: z.number().min(1).max(50_000),
    minHalfSpreadBps: z.number().min(1).max(100),
    maxDailyLossUsd: z.number().min(1).max(10_000),
    maxLeverage: z.number().int({ error: 'must be a whole number, like 3x' }).min(1).max(50),
  }).optional(),
  refMode: z.enum(['mid', 'grid', 'blend', 'anchor', 'rgrid', 'dgrid', 'signal']).optional(),
  blendWeight: z.number().min(0).max(1).optional(),
  participation: z.enum(['aggressive', 'normal', 'passive']).optional(),
  biasBps: z.number().min(-20).max(20).optional(),
  targetUsd: z.number().min(-1e7).max(1e7).optional(),
  resetBps: z.number().min(1).max(500).optional(),
  schedule: z.object({ from: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), to: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/), days: z.array(z.number().int().min(0).max(6)).max(7).optional() }).nullable().optional(),
});
const usdLimit = z.number().positive().max(1_000_000).nullable().optional();
/** How the forms name the fields a schema can reject, so a rejection points at the right box. */
const FIELD_LABELS: Record<string, string> = {
  'limits.quoteSizeUsd': 'Quote size', 'limits.maxInventoryUsd': 'Max inventory', 'limits.minHalfSpreadBps': 'Min half-spread', 'limits.maxDailyLossUsd': 'Stop loss', 'limits.maxLeverage': 'Max leverage',
  stopLossUsd: 'Session stop loss', takeProfitUsd: 'Take profit', sharePct: 'Share', durationMin: 'Duration', startAt: 'Start time', startPrice: 'Start price',
};
const StartBody = z.object({
  stopLossUsd: usdLimit, takeProfitUsd: usdLimit,
  runMin: z.number().int().min(5).max(7 * 1440).nullable().optional(), volumeTargetUsd: z.number().positive().max(1e9).nullable().optional(), repeat: z.number().int().min(0).max(20).optional(),
  cleanup: z.enum(['market', 'passive']).optional(), cleanupMin: z.number().int().min(1).max(120).optional(),
});
// The shape only; what makes a plan sound (sides, liquidation, balance) is planProblems, the same check the page runs.
const planCommon = {
  sym: Sym, bias: z.enum(['long', 'short']), marginUsd: z.number().positive().max(1e7), leverage: z.number().int().min(1).max(100),
  startAt: z.number().int().positive().nullable().optional(), repeatDaily: z.boolean().optional(),
};
const PlanBody = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('trade'), ...planCommon, frame: z.enum(['1m', '5m', '15m']),
    lossLimitPct: z.number().positive().max(100), profitTargetPct: z.number().positive().max(1000).nullable(), expiryHours: z.number().int().min(1).max(168),
  }),
  z.object({
    kind: z.literal('twap'), ...planCommon, durationMin: z.number().int().min(1).max(1440), slices: z.number().int().min(1).max(500), style: z.enum(['passive', 'balanced', 'aggressive']),
    limitPrice: z.number().positive().nullable(), stopLossPct: z.number().positive().max(100), takeProfitPct: z.number().positive().max(1000).nullable(),
    trajectory: z.enum(['even', 'volume', 'target', 'impact', 'pov']).optional(), tilt: z.number().min(-1).max(1).optional(), targetPct: z.number().min(0).max(100).optional(),
    clipUsd: z.number().positive().finite().nullable().optional(), povLimitPct: z.number().positive().max(100).nullable().optional(), oolPause: z.boolean().optional(),
    preset: z.string().max(32).optional(), urgency: z.number().min(0).max(1).optional(), povTargetPct: z.number().positive().max(50).optional(),
    passivenessBps: z.number().min(0).max(100).optional(), discretionBps: z.number().min(0).max(500).optional(), strictDuration: z.boolean().optional(),
    limitBps: z.number().positive().max(2000).nullable().optional(),
    startWhen: z.array(z.object({ field: z.enum(['mark', 'fundingPct', 'spreadBps']), op: z.enum(['<', '>']), value: z.number().finite() })).max(4).optional(),
    trailingPct: z.number().min(0.1).max(50).nullable().optional(),
    takeProfitSteps: z.array(z.object({ pct: z.number().positive().max(1000), sharePct: z.number().positive().max(100) })).max(5).optional(),
    otcAboveUsd: z.number().positive().max(1e8).nullable().optional(),
    startPrice: z.number().positive().finite().optional(),
  }),
  z.object({
    kind: z.literal('neutral'), ...planCommon, minAprPct: z.number().min(-1000).max(1000), exitAprPct: z.number().min(-1000).max(1000),
    lossLimitPct: z.number().positive().max(100), expiryHours: z.number().int().min(1).max(720), hedgeVenue: z.enum(VENUE_IDS),
    entryMode: z.enum(['funding', 'now']).optional(), entryMinutes: z.number().min(0).max(1440).optional(),
  }),
  z.object({
    kind: z.literal('liquidity'), ...planCommon, mode: z.enum(['levels', 'grid']), sizeUsd: z.number().positive().max(1e7),
    depthsPct: z.array(z.number().positive().max(10)).max(10).optional(), refills: z.number().int().min(0).max(50).optional(),
    stepBps: z.number().min(1).max(500).optional(), perSide: z.number().int().min(1).max(10).optional(), lean: z.number().min(0).max(4).optional(),
    jitterPct: z.number().min(0).max(10).optional(), maxExposureUsd: z.number().positive().max(1e7), shedAtPct: z.number().min(0).max(100).optional(),
    shedToPct: z.number().min(0).max(100).optional(), cycleHours: z.number().min(1).max(24), runs: z.number().int().min(1).max(20),
    lossLimitPct: z.number().positive().max(100),
  }),
]);

/** Close a position in slices (TwapInput.exit). */
const ExitBody = z.object({
  sym: Sym, sharePct: z.number().min(1).max(100), durationMin: z.number().int().min(PLAN_RULES.minDurationMin).max(PLAN_RULES.maxDurationMin),
  style: z.enum(['passive', 'balanced', 'aggressive']), limitPrice: z.number().positive().finite().nullable(),
});

/** What a running TWAP may change: the same bounds as when it is made. At least one field. */
const AmendBody = z.object({
  limitPrice: z.number().positive().finite().nullable(), stopLossPct: z.number().positive().max(100), takeProfitPct: z.number().positive().max(1000).nullable(),
  clipUsd: z.number().positive().finite().nullable(), povLimitPct: z.number().positive().max(100).nullable(),
  durationMin: z.number().int().min(PLAN_RULES.minDurationMin).max(PLAN_RULES.maxDurationMin), marginUsd: z.number().positive().max(1e7),
}).partial().strict().refine((b) => Object.keys(b).length > 0, { message: 'Nothing to change.' });

const RES_SEC = [60, 300, 900, 3600, 14_400, 86_400];
const MAX_BARS = 1_000;
const MAX_SOCKETS = 1_000; // live dashboards at once; beyond this a viewer waits and reconnects
const CLIENT_SOCKETS = 50; // of those for one client: an office or a mobile network shares an address
const BEAT_MS = 15_000; // a live stream must have said whose it is, and still answer, each time this passes
const MAX_BUFFERED = 512_000; // bytes waiting for a viewer who is slower than the stream: a few frames
/** Requests a minute from one client, whichever wallets it signs in with. A wallet's own limit is 60. */
const CLIENT_REQUESTS = 600;
/** Cancels, closes and protective orders a wallet may send per minute, apart from its other requests. */
const WAY_OUT_REQUESTS = 240;
/**
 * What the public may ask of one venue in a minute. Hyperliquid counts requests per server (rest.ts), orders and cancels
 * among them, and an account's polling stands back at 900 of the 1,200: 12 charts and 3 keys spend 612.
 * ponytail: one visitor can use up a venue's charts for the minute; give each client a share if that ever happens.
 */
const VENUE_CHARTS = 12, VENUE_KEYS = 3, CLIENT_KEYS = 2;
/**
 * A venue lists hundreds of markets beside the core ones, and each costs it something the first time a page asks: a book
 * kept live for WATCH_TTL_MS, or up to three requests for bars. So many markets for one client, and so many requests a
 * minute to one venue.
 */
const CLIENT_MARKETS = 40, VENUE_READS = 18;
/** New simulated or testnet accounts one client may open in an hour: a visitor uses one per venue, and an office shares an address. */
const NEW_ACCOUNTS_PER_HOUR = 30;
/** One client: an IPv4 address, or the /64 network an IPv6 client owns (it can use any address in it). */
export const clientOf = (ip = ''): string => { // a socket already gone has none
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head, tail] = ip.split('::').map((x) => x.split(':').filter(Boolean));
  return (tail ? [...head!, ...Array<string>(8 - head!.length - tail.length).fill('0'), ...tail] : head!).slice(0, 4).join(':');
};
export async function buildApi(deps: ApiDeps) {
  // Behind Caddy or the web app's proxy every visitor arrives from a private address; trust the forwarded client address
  // from those only, so per-address rate limits count visitors and not the proxy. A direct public caller cannot spoof it.
  const app = Fastify({
    trustProxy: ['loopback', 'uniquelocal'],
    logger: {
      level: config.prod ? 'info' : 'warn', redact: ['req.headers.cookie', 'req.headers.authorization', '*.secret', '*.token', '*.signature', '*.apikey', '*.apiKeySecret', '*.apiKeyToken', '*.agentKey'],
      // A failed RPC read (Setup, the policy check) throws an error that quotes the keyed RPC URL: scrubbed before it is logged.
      serializers: { err: (e: Error & { code?: string; statusCode?: number }) => ({ type: e.name, message: redact(e.message), stack: redact(e.stack ?? ''), code: e.code, statusCode: e.statusCode }) },
    },
  });
  await app.register(cookie);
  // Clients only ever send a one-line hello; anything bigger is not ours.
  // Compressed frames: the terminal's state for 11 markets is ~100 KB of JSON a second and deflates about 5x. Uncompressed it
  // outran slower connections and the terminal lagged (2026-10-12).
  // Fastest zlib level: each socket compresses on its own, and level 1 still shrinks this JSON about 4x for a fraction of the CPU.
  await app.register(websocket, { options: { maxPayload: 4_096, perMessageDeflate: { zlibDeflateOptions: { level: 1 } } } });

  /**
   * A sign-in nonce proves itself: random, when it was issued, and a MAC over both. Handing one out stores nothing, so
   * nobody can use them up for everyone else. Only those a wallet signed in with are remembered, until they expire. The
   * key is new on every boot, as that memory is.
   */
  const nonceKey = randomBytes(32);
  const nonceMac = (body: string) => createHmac('sha256', nonceKey).update(body).digest('hex').slice(0, 32);
  const newNonce = () => {
    const body = randomBytes(10).toString('hex') + Date.now().toString(16).padStart(12, '0');
    return body + nonceMac(body);
  };
  /** When a nonce of ours expires; 0 for anything else. */
  const nonceExpiry = (nonce: string) => {
    const got = Buffer.from(nonce.slice(32)), want = Buffer.from(nonceMac(nonce.slice(0, 32)));
    return got.length === want.length && timingSafeEqual(got, want) ? parseInt(nonce.slice(20, 32), 16) + 10 * 60_000 : 0;
  };
  const usedNonces = new Map<string, number>();
  /** Signed-in live streams by user, so signing out can end them. */
  const streams = new Map<number, Set<{ close(code?: number, reason?: string): void }>>();
  /** One-time socket tickets: the user (for sign-out) and the ledger whose state the socket streams. */
  const tickets = new Map<string, { uid: number; ledger: number; exp: number }>();
  const uses = new Map<string, { n: number; until: number }>();
  /** Count one use of `key`: false once there were `max` within `ms`. */
  const allow = (key: string, max: number, ms = 60_000) => {
    const now = Date.now();
    let u = uses.get(key);
    if (!u || now > u.until) uses.set(key, (u = { n: 0, until: now + ms }));
    return ++u.n <= max;
  };
  const isCore = (sym: MarketSym) => (CORE_MARKETS as readonly string[]).includes(sym);
  /** Whether this client may keep `sym` live: a core market, one it looks at already, or another within CLIENT_MARKETS. */
  const mayWatch = (req: FastifyRequest, sym: MarketSym) => {
    const client = clientOf(req.ip);
    const key = `market:${client}:${sym}`;
    if (isCore(sym) || (uses.get(key)?.until ?? 0) >= Date.now()) return true;
    return allow(`markets:${client}`, CLIENT_MARKETS, WATCH_TTL_MS) && allow(key, 1, WATCH_TTL_MS);
  };
  setInterval(() => {
    const now = Date.now();
    for (const [k, exp] of usedNonces) if (exp < now) usedNonces.delete(k);
    for (const [k, t] of tickets) if (t.exp < now) tickets.delete(k);
    for (const [k, u] of uses) if (u.until < now) uses.delete(k);
  }, 30_000).unref();

  const need = (req: FastifyRequest): Session => {
    const s = decodeSession(req.cookies[COOKIE]);
    if (!s) throw new HttpError(401, 'unauthorized', 'Sign in with your wallet first.');
    const uid = upsertUser(s.w);
    // The cookie is stateless, so clearing it in one browser leaves any copy valid: the server remembers the sign-out.
    const out = (db.prepare('select signed_out_at from users where id = ?').get(uid) as { signed_out_at: number | null }).signed_out_at;
    if (out != null && (s.iat ?? 0) <= out) throw new HttpError(401, 'unauthorized', 'Sign in with your wallet first.');
    return { ...s, uid };
  };
  // ---- venues: which account a request acts on ----
  /** What a request names: the tab's venue and mode headers, else `venue` and `mode` in the query. */
  const named = (req: FastifyRequest) => {
    const q = req.query as { venue?: unknown; mode?: unknown } | undefined;
    return { venue: req.headers[VENUE_HEADER] ?? q?.venue, mode: req.headers[MODE_HEADER] ?? q?.mode };
  };
  const served = (m: unknown): m is AppMode => isAppMode(m) && config.modes.includes(m);
  /** The venue a request means: the one it names, else the default venue. */
  const venueOfReq = (req: FastifyRequest): VenueId => venueOr(named(req).venue);
  /** The mode a request means: the one it names, else the server's own. */
  const modeOfReq = (req: FastifyRequest): AppMode => {
    const m = named(req).mode;
    return served(m) ? m : config.baseMode;
  };
  /** Which of the user's accounts on the venue a request means: the tab's slot header, else `slot` in the query, else 0. */
  const slotOfReq = (req: FastifyRequest): number => {
    const n = Number(req.headers[SLOT_HEADER] ?? (req.query as { slot?: unknown } | undefined)?.slot ?? 0);
    return Number.isInteger(n) && n >= 0 && n < MAX_SLOTS ? n : 0;
  };
  const desk = (mode: AppMode) => deps.desks.get(mode) ?? new Map<VenueId, VenueDriver>();
  const opened = (venue: VenueId, mode: AppMode) => desk(mode).has(venue);
  const driverFor = (venue: VenueId, mode: AppMode = config.baseMode): VenueDriver => {
    const d = desk(mode).get(venue);
    if (!d) throw new HttpError(409, 'venue_off', `${VENUES[venue].name}${mode === config.baseMode ? '' : ` ${mode}`} is not open on this server${mode === 'testnet' ? ' right now' : ' yet'}.`);
    return d;
  };
  /**
   * The signed-in user's account on the request's venue: its ledger (null on a venue the user has no key for yet),
   * the venue's driver, and the address that account trades for.
   */
  const acct = (req: FastifyRequest) => {
    const s = need(req);
    const venue = venueOfReq(req);
    const mode = modeOfReq(req);
    const driver = driverFor(venue, mode);
    const slot = slotOfReq(req);
    const ledger = ledgerOf(s.uid, venue, mode, slot);
    const wallet = ledger == null ? null : venueAccount(ledger)?.wallet ?? null;
    // Only the first account of the default venue speaks for the wallet's on-chain policy.
    return { s, venue, mode, slot, primary: isPrimary(venue, mode) && slot === 0, driver, ledger, wallet };
  };
  /** As acct, for a request that needs the account to exist. */
  const owned = (req: FastifyRequest) => {
    const a = acct(req);
    if (a.ledger == null) throw new HttpError(409, 'not_onboarded', `Connect a ${VENUES[a.venue].name} key first.`);
    return { ...a, ledger: a.ledger };
  };
  /**
   * An account's runner. Null means its key is gone; with an active key it means the server holds all the simulated
   * accounts it can (index.ts), which is a "try again", not a reason to send the user back to connecting a venue.
   */
  const runnerOf = (ledger: number) => {
    const r = deps.runnerFor(ledger);
    if (!r && venueAccount(ledger)?.status === 'active') throw new HttpError(503, 'busy', 'Flume is full right now. Try again in a few minutes.');
    return r;
  };
  /** A mode the venue cannot carry (GMX has no order book to make markets on) is refused before anything else. */
  const mustSupport = (venue: VenueId, mode: VenueMode, what: string) => {
    if (!venueSupports(venue, mode)) throw new HttpError(409, 'venue_mode', `${what} is not available on ${VENUES[venue].name}.`);
  };

  /** A market the venue lists, or a 404 that says so. */
  const listed = (feed: MarketFeed, sym: MarketSym): MarketSym => {
    if (!feed.specs()[sym]) throw new HttpError(404, 'no_market', `${sym} is not listed on this venue.`, 'sym');
    return sym;
  };

  const setSession = (reply: FastifyReply, s: Omit<Cookie, 'exp' | 'iat'>) =>
    reply.setCookie(COOKIE, encodeSession({ ...s, iat: Date.now(), exp: Date.now() + 7 * 86_400_000 }), { httpOnly: true, sameSite: 'strict', secure: config.webOrigin.startsWith('https:'), path: '/', maxAge: 7 * 86_400 });

  // 60 requests per minute per signed-in wallet, else per address (PRD 15.3), and a ceiling per address over all its
  // wallets. Signing in and out counts per address either way, in a budget of its own: a session is free to make, so one
  // must not buy the next. Public reads served from a shared cache are exempt: their cost does not grow with viewers, and
  // behind the web app's proxy every anonymous viewer has the proxy's address, so counting them would let a handful of
  // dashboard tabs lock everyone out.
  const CACHED_READS = /^\/api\/(public\/preview|config|health|evidence|candles|books?)(\?|$)/;
  // Emergency controls are never rate limited: a dashboard's polling must not stand between a user and Stop or Kill.
  // Both are authenticated and idempotent (a second one does nothing while nothing is open).
  const EMERGENCY = /^\/api\/agent\/(kill|pause)(\?|$)/;
  // Nor may it stand between them and getting out of an order or a position, or guarding one: these have a budget of their
  // own, far above what a person clicks. Each reaches the venue, so unlike Stop and Kill they do have one.
  const WAY_OUT = /^\/api\/(manual\/(orders\/cancel(-all)?|close(-all)?|protect)|plans\/:id\/cancel)$/;
  app.addHook('onRequest', async (req) => {
    // The matched route, not the raw URL: `/%61pi/auth/demo` reaches the same handler.
    const path = req.routeOptions.url ?? req.url;
    if (!path.startsWith('/api/')) return;
    const session = decodeSession(req.cookies[COOKIE]);
    // A tab still showing another account must not act on whoever is signed in now (another tab may have switched).
    // The web app names the account it shows on every change; the session still decides what the request may do.
    const shown = req.headers[ACCOUNT_HEADER];
    if (req.method !== 'GET' && !path.startsWith('/api/auth/') && typeof shown === 'string' && session && shown.toLowerCase() !== session.w.toLowerCase()) {
      throw new HttpError(409, 'account_changed', 'This tab shows a different account from the one now signed in. Reload the page to continue.');
    }
    // Nor may a page drawn for paper act on real funds because the server has moved since: what it names is what it gets, Kill
    // included. On real funds a page that names no mode is one from before the move.
    if (req.method !== 'GET' && !path.startsWith('/api/auth/')) {
      const { venue, mode } = named(req);
      if ((mode === undefined ? config.realFunds : !served(mode)) || (venue !== undefined && !isVenueId(venue))) {
        throw new HttpError(409, 'mode_changed', 'This page is out of date: Flume now trades in another mode. Nothing was sent. Check what the page shows, then try again.');
      }
    }
    if ((req.method === 'GET' && CACHED_READS.test(path)) || (req.method === 'POST' && EMERGENCY.test(path))) return;
    const client = clientOf(req.ip);
    const ok = req.method === 'POST' && WAY_OUT.test(path) ? allow(`out:${session?.w ?? client}`, WAY_OUT_REQUESTS)
      : path.startsWith('/api/auth/') ? allow(`auth:${client}`, 60) : allow(`requests:${session?.w ?? client}`, 60) && allow(`client:${client}`, CLIENT_REQUESTS);
    if (!ok) throw new HttpError(429, 'rate_limited', 'Too many requests. Try again in a minute.');
  });

  app.setErrorHandler((err: Error & { statusCode?: number; code?: string }, _req, reply) => {
    if (err instanceof HttpError) return reply.status(err.status).send({ error: err.code, message: err.message, field: err.field });
    if (err instanceof z.ZodError) {
      const i = err.issues[0];
      const field = i?.path.join('.');
      const label = field && FIELD_LABELS[field];
      const message = !i ? 'Invalid request.'
        : label && i.code === 'too_small' ? `${label} must be ${i.inclusive === false ? 'more than' : 'at least'} ${i.minimum}.`
        : label && i.code === 'too_big' ? `${label} can be at most ${i.maximum}.`
        : label ? `${label}: ${i.message}` : i.message;
      return reply.status(400).send({ error: 'invalid_request', message, field });
    }
    if (err instanceof VenueError) return reply.status(400).send({ error: err.code, message: err.message });
    // Fastify's own client errors (malformed JSON, too large, wrong content type) are the client's, not ours.
    if (err.statusCode && err.statusCode < 500) return reply.status(err.statusCode).send({ error: err.code ?? 'bad_request', message: err.message });
    app.log.error(err);
    return reply.status(500).send({ error: 'internal', message: 'Something went wrong on our side.' });
  });

  interface PolicyRow { json: string | null; policy_hash: string | null; onchain_tx: string | null; pending_json: string | null; pending_hash: string | null; version: number }
  const policyRow = (uid: number) => db.prepare('select * from policies where user_id = ?').get(uid) as PolicyRow | undefined;
  // Arguments for MondayRegistry.setPolicy, signed by the user's own wallet in the browser.
  const onchainArgs = (policy: Policy, policyHash: string) => (config.chain.registry ? {
    registry: config.chain.registry, agent: agentAddress,
    policy: {
      policyHash, marketsBitmap: policy.markets.reduce((b, m) => (MARKET_BIT[m] == null ? b : b | (1 << MARKET_BIT[m])), 0), maxInventoryUsd: Math.round(policy.maxInventoryUsd),
      maxDailyLossUsd: Math.round(policy.maxDailyLossUsd), maxLeverageX100: Math.round(policy.maxLeverage * 100), mode: 1, updatedAt: 0,
    },
  } : null);
  const policyView = (uid: number) => {
    const p = policyRow(uid);
    const pending = p?.pending_json ? (JSON.parse(p.pending_json) as Policy) : null;
    return {
      policy: p?.json ? (JSON.parse(p.json) as Policy) : null, policyHash: p?.policy_hash ?? null, onchainTx: p?.onchain_tx ?? null,
      pending: pending ? { policy: pending, policyHash: p!.pending_hash!, onchain: onchainArgs(pending, p!.pending_hash!) } : null,
    };
  };

  // ---- public ----
  app.get('/api/config', async (req): Promise<AppConfig> => {
    // The venue's markets when this server opens it; the default venue's otherwise, and `venue` says which they are.
    const mode = modeOfReq(req);
    const asked = venueOfReq(req);
    // On a testnet desk still opening, even the default venue may not be there yet: the server's own desk's then.
    const venue = opened(asked, mode) ? asked : DEFAULT_VENUE;
    const d = desk(mode).get(venue) ?? deps.driver;
    const base = mode === config.baseMode;
    return {
      sim: base && deps.driver.kind === 'sim', paper: base && deps.driver.kind === 'paper', network: base ? config.network : 'testnet',
      networkName: base ? config.networkName : 'Testnet', realFunds: base && config.realFunds,
      plansLive: base ? config.plansLive : true, neutralLive: base ? config.neutralLive : true, caps: base ? config.caps : null,
      smartMoney: config.smartMoney, chainId: config.chain.chainId, registry: config.chain.registry || null,
      agentAddress: chainEnabled ? agentAddress : null, explorerUrl: config.chain.explorerUrl,
      minDepositUsd: d.minDepositUsd(), llm: llmEnabled, specs: d.feed.specs(), venue, venues: venueViews(desk(mode), mode),
      mode, modes: config.modes, baseMode: config.baseMode,
    };
  });
  app.get('/api/health', async () => deps.health());
  app.get('/api/public/preview', async () => deps.house()?.state() ?? null);
  // Every market the venue lists, with what its bulk data says now: the terminal's market picker. Public, like the
  // candles. A market's book is live only while something watches it (POST /api/view, the runner's own markets).
  app.get('/api/markets', async (req) => {
    const feed = driverFor(venueOfReq(req), modeOfReq(req)).feed;
    return Object.values(feed.specs()).flatMap((spec) => {
      if (!spec) return [];
      const snap = feed.snapshot(spec.sym, 0);
      return [{
        sym: spec.sym, mark: snap?.mark ?? null, fundingRate: snap?.fundingRate ?? null, fundingIntervalSec: spec.fundingIntervalSec ?? null,
        openInterestUsd: snap ? snap.openInterest * snap.mark : null, maxLeverage: spec.maxLeverage, core: (CORE_MARKETS as readonly string[]).includes(spec.sym),
      }];
    });
  });
  // A screen shows a market: keep its book live and, for a signed-in account, carry it in the dashboard state.
  app.post('/api/view', async (req) => {
    const { sym } = z.object({ sym: Sym }).parse(req.body);
    const feed = driverFor(venueOfReq(req), modeOfReq(req)).feed;
    listed(feed, sym);
    if (!mayWatch(req, sym)) return { ok: true }; // shown without a live book
    feed.watch?.(sym);
    // Signed in or not: without a session there is only the feed to tell.
    let s: Session | null = null;
    try {
      s = decodeSession(req.cookies[COOKIE]) ? need(req) : null;
    } catch {
      s = null;
    }
    const ledger = s ? ledgerOf(s.uid, venueOfReq(req), modeOfReq(req), slotOfReq(req)) : null;
    if (ledger != null) deps.runnerFor(ledger)?.view(sym);
    return { ok: true };
  });

  // Candles for the price chart, 1m to 1D. Cached for 30 s per market and resolution at the most bars anyone may ask for,
  // so any number of viewers costs the venue one request per window. A venue answers only so many a minute (VENUE_CHARTS);
  // past that a chart may be up to five minutes behind (the page draws the live bar itself), or has to wait.
  const candleCache = new Map<string, { at: number; data: Promise<Candle[]> }>();
  app.get('/api/candles', async (req) => {
    const q = z.object({
      market: Sym,
      res: z.coerce.number().int().refine((r) => RES_SEC.includes(r), 'res must be 60, 300, 900, 3600, 14400 or 86400').default(60),
      bars: z.coerce.number().int().min(30).max(MAX_BARS).default(500),
    }).parse(req.query);
    const venue = venueOfReq(req);
    const mode = modeOfReq(req);
    const feed = driverFor(venue, mode).feed;
    listed(feed, q.market);
    const key = `${mode}:${venue}:${q.market}:${q.res}`;
    const now = Date.now();
    let hit = candleCache.get(key);
    const age = hit ? now - hit.at : Infinity;
    if (age >= 30_000 && !allow(`charts:${venue}`, VENUE_CHARTS)) {
      if (age > 5 * 60_000) throw new HttpError(503, 'busy', 'Charts are busy. Try again in a minute.');
    } else if (age >= 30_000) {
      // The simulator only keeps minutes, so roll them up; a venue's own candles are already aligned and pass through.
      const data = feed.candles(q.market, now - MAX_BARS * q.res * 1000, now, q.res).then((cs) => rollUp(cs, q.res * 1000));
      // Every market of every venue at six widths would stay in memory for good: what is too old to be shown goes.
      for (const [k, c] of candleCache) if (now - c.at > 5 * 60_000) candleCache.delete(k);
      candleCache.set(key, (hit = { at: now, data }));
      data.catch(() => candleCache.delete(key));
    }
    return hit!.data.then((cs) => cs.slice(-q.bars));
  });

  // The order book grouped into wider price steps, from every level the feed holds. The live stream carries only the
  // top 12, which a step of 10 or 100 ticks folds into a row or two. Public market data, like the candles.
  // The sorted book is kept for half a second per market: any number of viewers, at any step, sorts it twice a second.
  const wholeBooks = new Map<string, { at: number; snap: MarketSnapshot | null }>();
  app.get('/api/book', async (req) => {
    const q = z.object({
      market: Sym,
      step: z.coerce.number().positive().finite(),
      rows: z.coerce.number().int().min(1).max(50).default(12),
    }).parse(req.query);
    const venue = venueOfReq(req), mode = modeOfReq(req);
    const feed = driverFor(venue, mode).feed;
    if (mayWatch(req, listed(feed, q.market))) feed.watch?.(q.market); // the grouped book needs the market's live book
    const tick = feed.specs()[q.market]?.priceTick;
    if (!tick) return { bids: [], asks: [] }; // no such market: nothing kept for a made-up name
    const key = `${mode}:${venue}:${q.market}`, now = Date.now();
    let whole = wholeBooks.get(key);
    if (!whole || now - whole.at > 500) wholeBooks.set(key, (whole = { at: now, snap: feed.snapshot(q.market, Infinity) }));
    const snap = whole.snap;
    if (!snap) return { bids: [], asks: [] };
    const step = Math.max(q.step, tick);
    return { bids: groupLevels(snap.bids, step, 'bid').slice(0, q.rows), asks: groupLevels(snap.asks, step, 'ask').slice(0, q.rows) };
  });
  // One market's book on every venue open in the tab's mode: what a market order of any size costs on each, worked out in
  // the browser. Cached for 2 s, so any number of viewers sorts each book once.
  // ponytail: the best 100 levels a side, enough for $100k on every market but the thinnest; past them there is no estimate.
  const booksCache = new Map<string, { at: number; books: VenueBook[] }>();
  app.get('/api/books', async (req): Promise<VenueBook[]> => {
    const { market } = z.object({ market: Sym }).parse(req.query);
    const mode = modeOfReq(req);
    const key = `${mode}:${market}`;
    const now = Date.now();
    let hit = booksCache.get(key);
    if (!hit || now - hit.at >= 2_000) {
      // The venues list hundreds of markets between them: only the books still fresh are kept.
      for (const [k, b] of booksCache) if (now - b.at >= 2_000) booksCache.delete(k);
      // A book is live only while watched.
      const on = [...desk(mode).values()].filter((d) => d.feed.specs()[market]);
      if (on.length && mayWatch(req, market)) for (const d of on) d.feed.watch?.(market);
      const books = [...desk(mode)].flatMap(([venue, d]) => {
        const fee = d.feed.specs()[market]?.takerFeeBps;
        const s = fee == null ? null : d.feed.snapshot(market, 100);
        const mid = s?.mid ?? s?.mark;
        return fee != null && s && mid && now - s.updatedAt < 120_000 ? [{ venue, mid, takerFeeBps: fee, bids: s.bids, asks: s.asks }] : [];
      });
      booksCache.set(key, (hit = { at: now, books }));
    }
    return hit.books;
  });
  app.get('/api/decisions/:id', async (req): Promise<DecisionRecord> => {
    const id = Number((req.params as { id: string }).id);
    // A decision's ledger is a venue account's own row (or, before 2026-12-17, a user's Perpl account): the user's wallet.
    const r = db.prepare(`select d.*, coalesce(vu.wallet, u.wallet) as wallet from decisions d left join users u on u.id = d.user_id
      left join venue_accounts va on va.ledger = d.user_id left join users vu on vu.id = va.user_id where d.id = ?`).get(id) as Record<string, never> | undefined;
    if (!r) throw new HttpError(404, 'not_found', 'No decision with that id.');
    return {
      id: r.id, at: r.at, market: r.market, source: r.source, regime: r.regime, params: JSON.parse(r.params), evidence: JSON.parse(r.evidence), reason: r.reason ?? '',
      paramsHash: r.params_hash, evidenceHash: r.evidence_hash, llmModel: r.llm_model, txHash: r.tx_hash, onchainId: r.onchain_id, wallet: r.wallet,
      anchor: anchorOf(id)?.status ?? (r.tx_hash ? 'confirmed' : chainEnabled ? 'pending' : 'off'),
    };
  });

  // ---- auth: Sign-In with Ethereum ----
  // Not viem's generateSiweNonce: it slides a window over one Math.random buffer, so consecutive nonces overlap.
  app.post('/api/auth/nonce', async () => ({ nonce: newNonce() }));
  app.post('/api/auth/verify', async (req, reply) => {
    const { message, signature } = z.object({ message: z.string().max(2_000), signature: z.string().regex(/^0x[0-9a-fA-F]+$/) }).parse(req.body);
    const m = parseSiweMessage(message);
    const expired = () => new HttpError(400, 'bad_nonce', 'Sign-in expired. Try again.');
    if (!m.address || !m.nonce || nonceExpiry(m.nonce) < Date.now()) throw expired();
    if (m.domain !== new URL(config.webOrigin).host) throw new HttpError(400, 'bad_domain', 'This sign-in message was issued for another site.');
    if (m.chainId !== config.chain.chainId) throw new HttpError(400, 'bad_chain', `Switch your wallet to ${config.networkName} and sign in again.`);
    // EIP-4361: honour the message's Expiration Time and Not Before. Issued At a day off is not a fresh sign-in either;
    // a day, not minutes, so a device clock set to the wrong time zone can still sign in (the nonce already expires in 10 min).
    if (!validateSiweMessage({ message: m }) || !m.issuedAt || Math.abs(Date.now() - m.issuedAt.getTime()) > 86_400_000) {
      throw new HttpError(400, 'bad_time', 'This sign-in message is out of date. Check your device clock and try again.');
    }
    // EOA signatures only. Use publicClient.verifySiweMessage (ERC-1271/6492) when smart wallets matter.
    const ok = await verifyMessage({ address: m.address, message, signature: signature as `0x${string}` }).catch(() => false);
    if (!ok) throw new HttpError(401, 'bad_signature', 'Signature does not match the wallet.');
    // Once per nonce, and only a real sign-in uses it up. Nothing is awaited between the two lines.
    if (usedNonces.has(m.nonce)) throw expired();
    usedNonces.set(m.nonce, nonceExpiry(m.nonce));
    const w = getAddress(m.address);
    setSession(reply, { w, demo: false });
    return { wallet: w };
  });
  app.post('/api/auth/demo', async (_req, reply) => {
    if (config.venue === 'live') throw new HttpError(403, 'demo_disabled', 'Demo accounts exist only when orders are simulated.');
    const w = getAddress(`0x${randomBytes(20).toString('hex')}`);
    setSession(reply, { w, demo: true });
    return { wallet: w };
  });
  app.post('/api/auth/logout', async (req, reply) => {
    reply.clearCookie(COOKIE, { path: '/' });
    // Signed out means signed out everywhere: every cookie of this wallet issued until now stops working, a copied one
    // too, and its live streams end.
    const s = decodeSession(req.cookies[COOKIE]);
    if (s) {
      const uid = upsertUser(s.w);
      db.prepare('update users set signed_out_at = ? where id = ?').run(Date.now(), uid);
      for (const [k, t] of tickets) if (t.uid === uid) tickets.delete(k);
      for (const socket of streams.get(uid) ?? []) socket.close(4401, 'signed out');
    }
    return { ok: true };
  });

  // ---- session ----
  app.get('/api/me', async (req): Promise<Me> => {
    const s = need(req);
    // The account on the venue the tab shows. A venue this server does not open reads as not connected, never an error:
    // the picker must still be able to switch back.
    const venue = venueOfReq(req);
    const mode = modeOfReq(req);
    const ledger = ledgerOf(s.uid, venue, mode, slotOfReq(req));
    const va = ledger == null ? undefined : venueAccount(ledger);
    const c = va ? { account_id: va.account_id, status: va.status } : undefined;
    const p = ledger == null ? undefined : policyRow(ledger);
    const r = ledger == null || !opened(venue, mode) ? null : deps.runnerFor(ledger);
    if (r) r.lastSeenAt = Date.now();
    const policy = p?.json ? (JSON.parse(p.json) as Policy) : null;
    return {
      wallet: s.w, demo: s.demo, accountId: c?.account_id ?? null, hasKey: c?.status === 'active', keyStatus: c?.status ?? null,
      policy, policyHash: p?.policy_hash ?? null, policyTx: p?.onchain_tx ?? null,
      policyPending: Boolean(p?.pending_json), status: r?.status ?? 'idle', makerMarkets: r?.makerMarkets() ?? policy?.markets ?? [], venue, mode, slot: slotOfReq(req), label: va?.label ?? null,
    };
  });

  // ---- venues: the picker, the venues page, and every account's key ----
  const accountView = (uid: number, venue: VenueId, mode: AppMode, slot = 0): VenueAccountView => {
    const ledger = ledgerOf(uid, venue, mode, slot);
    const row = ledger != null ? venueAccount(ledger) : undefined;
    const connected = row?.status === 'active';
    const r = connected && ledger != null && opened(venue, mode) ? deps.runnerFor(ledger) : null;
    const st = r?.state();
    return {
      venue, mode, slot, label: row?.label ?? null, connected, revoked: row?.status === 'revoked', account: !connected ? null : row?.wallet ?? null,
      equityUsd: st?.account.equityUsd ?? null, todayUsd: st?.pnl.todayUsd ?? null, status: r?.status ?? 'idle',
    };
  };
  // Public without a session (the list of venues); with one, the user's account on each venue that has one.
  app.get('/api/venues', async (req) => {
    // A cookie signed out elsewhere reads as anonymous here: the list itself is public.
    let s: Session | null = null;
    try {
      s = decodeSession(req.cookies[COOKIE]) ? need(req) : null;
    } catch (e) {
      if (!(e instanceof HttpError && e.status === 401)) throw e;
    }
    const mode = modeOfReq(req);
    const venues = venueViews(desk(mode), mode);
    // The default venue's first account first, then every account the user has opened in this mode, by venue and slot.
    const uid = s?.uid;
    if (uid == null) return { venues, accounts: [] };
    const rows = venueAccountsOf(uid, mode).filter((a) => isVenueId(a.venue));
    const keys = [{ venue: DEFAULT_VENUE, slot: 0 }, ...rows.map((a) => ({ venue: a.venue, slot: a.slot }))]
      .filter((k, i, all) => all.findIndex((o) => o.venue === k.venue && o.slot === k.slot) === i)
      .sort((a, b) => Number(a.venue !== DEFAULT_VENUE) - Number(b.venue !== DEFAULT_VENUE) || a.venue.localeCompare(b.venue) || a.slot - b.slot);
    return { venues, accounts: keys.map((k) => accountView(uid, k.venue, mode, k.slot)) };
  });
  const plansOn = (ledger: number, r: Runner | null) => Boolean(r?.plans.running().length) || unfinishedOn(ledger).plans;
  const owesOn = (ledger: number, r: Runner | null) => Boolean(r?.owes) || unfinishedOn(ledger).owed;
  app.post('/api/venues/:venue/credentials', async (req) => {
    const s = need(req);
    const venue = (req.params as { venue: string }).venue;
    const mode = modeOfReq(req);
    if (!isVenueId(venue)) throw new HttpError(404, 'not_found', 'No such venue.');
    const d = driverFor(venue, mode);
    if (!d.credentialsFrom) throw new HttpError(409, 'venue_off', `${VENUES[venue].name} keys cannot be added yet.`);
    // Which account: an existing slot (replacing its key), `new` for one more account on this venue, or the first.
    const b = z.object({ slot: z.union([z.literal('new'), z.number().int().min(0).max(MAX_SLOTS - 1)]).optional(), label: z.string().trim().max(32).optional() }).parse(req.body ?? {});
    const slot = b.slot === 'new' ? freeSlot(s.uid, venue, mode) : b.slot ?? slotOfReq(req);
    if (slot == null) throw new HttpError(409, 'too_many_accounts', `You already have ${MAX_SLOTS} accounts on ${VENUES[venue].name} here.`);
    const creds: VenueCredentials = d.credentialsFrom(req.body, s.w);
    // A real venue is asked about the key before anyone knows it is one. In the route, not in the session: a stored
    // account checks its key on every reconnect, and must not wait for somebody else's attempts.
    if (d.kind === 'live' && (!allow(`keys:${clientOf(req.ip)}`, CLIENT_KEYS) || !allow(`keys:${venue}`, VENUE_KEYS))) {
      throw new HttpError(429, 'rate_limited', 'Too many keys are being checked right now. Try again in a minute.');
    }
    // Validate by actually opening a trading session with the key.
    const probe = d.open(creds);
    try {
      const a = await probe.connect();
      if (!a.canTrade) throw new HttpError(400, 'read_only_key', `This ${VENUES[venue].name} key cannot trade. Give it trading permission, then add it again.`);
    } finally {
      probe.close();
    }
    // The same exchange account twice would be two runners trading one position.
    const twin = venueAccountsOf(s.uid, mode).find((a) => a.venue === venue && a.slot !== slot && a.status === 'active' && a.wallet.toLowerCase() === creds.wallet.toLowerCase() && a.account_id === creds.accountId);
    if (twin && d.kind === 'live') throw new HttpError(409, 'duplicate_account', `This ${VENUES[venue].name} account is already connected${twin.label ? ` as ${twin.label}` : ''}. Use a subaccount or another account.`);
    const before = ledgerOf(s.uid, venue, mode, slot);
    // A new key while the old one quotes: pull the old session's orders first.
    if (before != null) {
      const was = venueAccount(before)!;
      if (was.status === 'removed') removeVenueKey(s.uid, venue, mode, slot); // an earlier version could leave work behind it
      const r = deps.runnerFor(before);
      const other = was.wallet.toLowerCase() !== creds.wallet.toLowerCase() || was.account_id !== creds.accountId;
      // A key that stopped working can finish nothing: its account can be let go of, once the user says so by removing it.
      const way = was.status === 'active' ? '' : ' If you no longer use that account, remove its key on the Venues page first.';
      // Another account's key: a plan's position, or a pair's leg, would stay on the old one with nobody watching it, and an
      // iceberg would go on in the new one.
      // (After a restart a key that stopped working has no runner to ask: what is stored answers for it.)
      if (other && (plansOn(before, r) || r?.manual.active() || unfinishedOn(before).orders || legsOn(s.uid, venue, mode, slot).length)) {
        throw new HttpError(409, 'plans_running', `This key is for another ${VENUES[venue].name} account, and a plan, a working order or a Delta Neutral pair is still on the one you use now. Close or cancel it first, or add a new key for the same account.${way}`);
      }
      await r?.pause();
      // And a Kill made there would close every position on this one.
      if (other && owesOn(before, r)) {
        throw new HttpError(409, 'cleanup_pending', `This key is for another ${VENUES[venue].name} account, and Flume is not done closing or cancelling on the one you use now. Try again in a few seconds, or add a new key for the same account.${way}`);
      }
      deps.dropRunner(before);
    } else if (mode !== 'mainnet') {
      // Simulated accounts cost nothing to open and each one runs every second: one client gets a share, not all of them.
      if (!allow(`accounts:${clientOf(req.ip)}`, NEW_ACCOUNTS_PER_HOUR, 3_600_000)) throw new HttpError(429, 'rate_limited', 'Too many new accounts from your network. Try again in an hour.');
    }
    const ledger = saveVenueKey(s.uid, venue, mode, creds, slot, b.label || null);
    void runnerOf(ledger)?.resumeCleanup();
    return accountView(s.uid, venue, mode, slot);
  });
  app.delete('/api/venues/:venue/credentials', async (req) => {
    const s = need(req);
    const venue = (req.params as { venue: string }).venue;
    const mode = modeOfReq(req);
    if (!isVenueId(venue)) throw new HttpError(404, 'not_found', 'No such venue.');
    const slot = slotOfReq(req);
    const ledger = ledgerOf(s.uid, venue, mode, slot);
    if (ledger == null) return { ok: true };
    const r = opened(venue, mode) ? deps.runnerFor(ledger) : null;
    // With a key that stopped working nothing there can be closed any more, so what is left ends with it (removeVenueKey).
    const works = venueAccount(ledger)?.status === 'active';
    if (works && plansOn(ledger, r)) throw new HttpError(409, 'plans_running', 'A trade or TWAP plan is still running on this venue. Cancel or close it in the terminal first.');
    if (works && (r?.manual.tended() || unfinishedOn(ledger).orders)) throw new HttpError(409, 'orders_working', 'An iceberg, a trailing stop or an order with its own take profit or stop loss still works on this venue, and ends without the key. Cancel it in the terminal first.');
    const legs = legsOn(s.uid, venue, mode, slot);
    if (legs.length) throw new HttpError(409, 'hedge_market', `A Delta Neutral pair on another venue has its other ${legs.join(', ')} leg on this account. Close the pair there first. If this key stopped working, add a new one instead.`);
    await r?.pause();
    if (works && owesOn(ledger, r)) throw new HttpError(409, 'cleanup_pending', `Flume is still cancelling your orders on ${VENUES[venue].name}. Try again in a few seconds.`);
    deps.dropRunner(ledger);
    removeVenueKey(s.uid, venue, mode, slot);
    return { ok: true };
  });
  app.patch('/api/venues/:venue/account', async (req) => {
    const s = need(req);
    const venue = (req.params as { venue: string }).venue;
    if (!isVenueId(venue)) throw new HttpError(404, 'not_found', 'No such venue.');
    const { label } = z.object({ label: z.string().trim().max(32) }).parse(req.body);
    renameVenueAccount(s.uid, venue, modeOfReq(req), slotOfReq(req), label || null);
    return accountView(s.uid, venue, modeOfReq(req), slotOfReq(req));
  });
  // Every account in the tab's mode summed: equity, positions, gross and net exposure, by account and by market.
  app.get('/api/portfolio', async (req): Promise<PortfolioView> => {
    const s = need(req);
    const mode = modeOfReq(req);
    const accounts: PortfolioView['accounts'] = [];
    const positions: PortfolioPosition[] = [];
    for (const row of venueAccountsOf(s.uid, mode)) {
      if (!isVenueId(row.venue) || row.status !== 'active') continue;
      const view = accountView(s.uid, row.venue, mode, row.slot);
      const r = opened(row.venue, mode) ? deps.runnerFor(row.ledger) : null;
      const st = r?.state();
      let upnl = 0, n = 0;
      for (const m of Object.values(st?.markets ?? {})) {
        if (!m || !m.position.size) continue;
        n++;
        upnl += m.position.unrealizedUsd;
        positions.push({
          venue: row.venue, slot: row.slot, sym: m.sym, size: m.position.size, entryPrice: m.position.entryPrice, mark: m.mark,
          notionalUsd: m.position.notionalUsd, unrealizedUsd: m.position.unrealizedUsd, marginUsd: m.position.marginUsd,
        });
      }
      accounts.push({ ...view, positions: n, unrealizedUsd: upnl });
    }
    const bySym = new Map<string, { netUsd: number; grossUsd: number; venues: Set<string> }>();
    for (const p of positions) {
      const b = bySym.get(p.sym) ?? { netUsd: 0, grossUsd: 0, venues: new Set<string>() };
      b.netUsd += p.notionalUsd;
      b.grossUsd += Math.abs(p.notionalUsd);
      b.venues.add(p.venue);
      bySym.set(p.sym, b);
    }
    const sum = (f: (p: PortfolioPosition) => number) => positions.reduce((a, p) => a + f(p), 0);
    return {
      mode, accounts, positions,
      byMarket: [...bySym].map(([sym, b]) => ({ sym, netUsd: b.netUsd, grossUsd: b.grossUsd, venues: b.venues.size })).sort((a, b) => b.grossUsd - a.grossUsd),
      totals: {
        equityUsd: accounts.reduce((a, x) => a + (x.equityUsd ?? 0), 0), todayUsd: accounts.reduce((a, x) => a + (x.todayUsd ?? 0), 0),
        unrealizedUsd: sum((p) => p.unrealizedUsd), grossUsd: sum((p) => Math.abs(p.notionalUsd)), netUsd: sum((p) => p.notionalUsd),
        longUsd: sum((p) => Math.max(0, p.notionalUsd)), shortUsd: sum((p) => Math.max(0, -p.notionalUsd)), marginUsd: sum((p) => p.marginUsd ?? 0),
      },
    };
  });
  // Every key added, replaced, removed or revoked, newest first: the user's own audit of what Flume holds.
  app.get('/api/venues/events', async (req) => keyEventsOf(need(req).uid));

  /**
   * The exchange account behind a request: the venue's public lookup, or, where the balance needs the key (Paradex),
   * the account's own trading session. A read only uses a session already open (the Trade tab polls this every 30 s);
   * `open` is for a request about to trade (saving a policy), which may open one.
   */
  const venueBalance = async (x: { venue: VenueId; ledger: number | null; driver: VenueDriver; wallet: string | null }, open = false) => {
    const row = x.ledger != null ? venueAccount(x.ledger) : undefined;
    const a = x.wallet ? await x.driver.detectAccount(x.wallet, row?.account_id, row?.slot) : null;
    if (a || x.ledger == null) return a;
    const r = deps.runnerFor(x.ledger);
    if (!r) return null;
    if (open) await r.connect().catch(() => {});
    const st = r.state();
    return st.health.venueConnected ? { accountId: st.account.id, balanceUsd: st.account.balanceUsd } : null;
  };
  // The exchange account on the tab's venue and mode: its balance, and what Flume's runs already hold of it.
  app.get('/api/account', async (req: FastifyRequest) => {
    const s = need(req);
    const venue = venueOfReq(req);
    const mode = modeOfReq(req);
    const ledger = ledgerOf(s.uid, venue, mode, slotOfReq(req));
    const x = { venue, ledger, driver: driverFor(venue, mode), wallet: ledger == null ? null : venueAccount(ledger)?.wallet ?? null };
    const a = await venueBalance(x);
    const balance = a?.balanceUsd ?? null;
    // What is still free: for a new plan (less the market maker's hold and the plans'), for the market maker (less the plans').
    const c = (x.ledger != null ? deps.runnerFor(x.ledger)?.committed() : null) ?? { makerUsd: 0, plansUsd: 0 };
    const free = (less: number) => (balance == null ? null : Math.max(0, balance - less));
    return {
      exists: !!a, accountId: a?.accountId ?? null, balanceUsd: balance, committedUsd: c, availableUsd: free(c.makerUsd + c.plansUsd), makerAvailableUsd: free(c.plansUsd),
      minDepositUsd: x.driver.minDepositUsd(), depositUrl: mode === 'testnet' ? VENUES[x.venue].testnetAppUrl ?? VENUES[x.venue].docsUrl : VENUES[x.venue].appUrl, venue: x.venue,
    };
  });

  // Both venues' funding for every market, and what each side of a pair earns: the first step of the Delta Neutral setup.
  // The tab's venue holds one leg; `hedge` (another venue open in the same mode) the other.
  app.get('/api/neutral/rates', async (req) => {
    const x = acct(req);
    // `sym`, the market on screen: its 24-hour averages are read too, and its books kept live on both venues.
    const { hedge, sym } = z.object({ hedge: z.enum(VENUE_IDS), sym: Sym.optional() }).parse(req.query);
    if (hedge === x.venue) throw new HttpError(400, 'invalid_request', 'The hedge leg needs another venue.', 'hedge');
    const feeds = [x.driver.feed, driverFor(hedge, x.mode).feed] as const;
    if (sym) for (const f of feeds) if (f.specs()[sym]) f.watch?.(sym);
    return neutralRates(...feeds, sym);
  });

  app.get('/api/policy', async (req) => {
    const x = acct(req);
    return x.ledger == null ? { policy: null, policyHash: null, onchainTx: null, pending: null } : policyView(x.ledger);
  });
  app.put('/api/policy', async (req) => {
    const x = owned(req);
    const s = x.s;
    mustSupport(x.venue, 'maker', 'The market maker');
    const body = PolicyBody.parse(req.body);
    const markets = [...new Set(body.markets)].map((m) => listed(x.driver.feed, m));
    const planned = deps.runnerFor(x.ledger)?.plans.markets() ?? [];
    const clash = markets.filter((m) => planned.includes(m));
    if (clash.length) throw new HttpError(409, 'plan_market', `${clash.join(', ')}: a running Agentic Trade or TWAP plan trades ${clash.length > 1 ? 'these markets' : 'this market'}, and the market maker would share its position. Let the plan finish first.`, 'markets');
    const legs = markets.filter((m) => (deps.runnerFor(x.ledger)?.hedgedMarkets() ?? []).includes(m));
    if (legs.length) throw new HttpError(409, 'hedge_market', `${legs.join(', ')}: a Delta Neutral pair on another venue holds its other leg here, and the market maker would trade it. Close the pair first, or pick other markets.`, 'markets');
    const account = await venueBalance(x, true);
    // What the running plans hold is not the market maker's to plan with.
    const held = deps.runnerFor(x.ledger)?.committed().plansUsd ?? 0;
    const balance = Math.max(0, (account?.balanceUsd ?? 0) - held);
    // A preset shrinks to what the account and the operator caps allow; custom limits are taken as typed.
    const limits = body.preset === 'custom' ? body.limits : fitLimits(PRESETS[body.preset], balance, markets.length, config.caps);
    if (!limits) throw new HttpError(400, 'invalid_request', 'Custom policies need limits.', 'limits');
    if (limits.quoteSizeUsd > limits.maxInventoryUsd) throw new HttpError(400, 'invalid_request', 'Quote size cannot exceed max inventory.', 'limits.quoteSizeUsd');
    // On real funds the operator's ceilings win over anything a user asks for.
    const caps = config.caps;
    if (caps) {
      const over = ([['quoteSizeUsd', 'Quote size'], ['maxInventoryUsd', 'Max inventory'], ['maxDailyLossUsd', 'Daily loss limit']] as const).find(([k]) => limits[k] > caps[k]);
      if (over) throw new HttpError(400, 'over_cap', `${over[1]} is capped at ${usd(caps[over[0]])} on this server while it trades real funds.`, `limits.${over[0]}`);
    }
    const specs = x.driver.feed.specs();
    // FR-POL-2: validate against each market's leverage cap and the account balance.
    for (const m of markets) {
      const sp = specs[m];
      if (!sp) throw new HttpError(400, 'invalid_request', `${m} is not available on this venue.`, 'markets');
      if (limits.maxLeverage > sp.maxLeverage) throw new HttpError(400, 'invalid_request', `${m} allows at most ${sp.maxLeverage}x leverage.`, 'limits.maxLeverage');
    }
    // Custom limits beyond the balance would trip the margin kill the moment Flume starts.
    if (balanceNeededUsd(limits, markets.length) > balance) {
      throw new HttpError(400, 'insufficient_balance', `${held > 0 ? `After ${usd(held)} held by running plans, the ${usd(balance)} left` : `Balance ${usd(balance)}`} is too small for ${usd(limits.maxInventoryUsd)} of inventory in ${markets.length} market${markets.length > 1 ? 's' : ''} at ${limits.maxLeverage}x. Pick a preset (they shrink to fit your balance) or use Fit to my balance.`, 'preset');
    }
    const refMode = body.refMode ?? 'grid';
    const policy: Policy = {
      mode: 'maker', markets, preset: body.preset, ...limits, refMode, participation: body.participation ?? 'normal',
      ...(refMode === 'blend' ? { blendWeight: body.blendWeight ?? 0.5 } : {}),
      ...(body.biasBps ? { biasBps: body.biasBps } : {}), ...(body.targetUsd ? { targetUsd: body.targetUsd } : {}),
      ...(body.resetBps != null && (refMode === 'anchor' || refMode === 'rgrid') ? { resetBps: body.resetBps } : {}),
      ...(body.schedule ? { schedule: body.schedule } : {}),
    };
    const policyHash = keccak256(toHex(canonicalJson(policyForHash(policy))));
    const prev = policyRow(x.ledger);
    const version = (prev?.version ?? 0) + 1;
    // PRD 17.4: with a registry configured, a policy only takes effect once the user's own wallet has
    // published it on Monad. A stolen session cookie alone cannot loosen the limits.
    // The registry holds one policy per wallet, so only the primary account's (the default venue, the server's own mode)
    // goes through it.
    const mustSign = x.primary && Boolean(config.chain.registry) && !s.demo && prev?.policy_hash !== policyHash;
    if (mustSign) {
      db.prepare('insert into policies (user_id, version, pending_json, pending_hash, updated_at) values (?,?,?,?,?) on conflict(user_id) do update set version = excluded.version, pending_json = excluded.pending_json, pending_hash = excluded.pending_hash, updated_at = excluded.updated_at')
        .run(x.ledger, version, JSON.stringify(policy), policyHash, Date.now());
    } else {
      db.prepare('insert into policies (user_id, version, json, policy_hash, updated_at) values (?,?,?,?,?) on conflict(user_id) do update set version = excluded.version, json = excluded.json, policy_hash = excluded.policy_hash, pending_json = null, pending_hash = null, updated_at = excluded.updated_at')
        .run(x.ledger, version, JSON.stringify(policy), policyHash, Date.now());
      deps.runnerFor(x.ledger)?.setPolicy(policy);
    }
    return policyView(x.ledger);
  });
  app.post('/api/policy/confirm', async (req) => {
    const { s, ledger, primary } = owned(req);
    if (!primary) throw new HttpError(409, 'nothing_pending', 'There is no policy waiting for confirmation.');
    const { txHash } = z.object({ txHash: z.string().regex(/^0x[0-9a-fA-F]{64}$/) }).parse(req.body);
    const p = policyRow(ledger);
    if (!p?.pending_json || !p.pending_hash) throw new HttpError(409, 'nothing_pending', 'There is no policy waiting for confirmation.');
    // Trust the chain, not the browser: read the registry and compare hashes.
    if ((await onchainPolicyHash(s.w as `0x${string}`)) !== p.pending_hash.toLowerCase()) {
      throw new HttpError(409, 'not_confirmed', 'Monad does not show this policy yet. Wait for the transaction to confirm, then try again.');
    }
    // Promote exactly the policy that was checked on chain: another save during the read above must not ride along.
    const done = db.prepare('update policies set json = ?, policy_hash = ?, onchain_tx = ?, pending_json = null, pending_hash = null, updated_at = ? where user_id = ? and pending_hash = ?')
      .run(p.pending_json, p.pending_hash, txHash, Date.now(), ledger, p.pending_hash);
    if (!done.changes) throw new HttpError(409, 'pending_changed', 'The pending policy changed while it was being confirmed. Sign the new one, then confirm again.');
    deps.runnerFor(ledger)?.setPolicy(JSON.parse(p.pending_json) as Policy);
    return policyView(ledger);
  });

  /** The runner of the account on the request's venue. */
  const runner = (req: FastifyRequest): Runner => {
    const r = runnerOf(owned(req).ledger);
    if (!r) throw new HttpError(409, 'not_onboarded', 'Add a trade key and a policy before starting the agent.');
    r.lastSeenAt = Date.now();
    return r;
  };
  app.post('/api/agent/start', async (req) => {
    const x = owned(req);
    mustSupport(x.venue, 'maker', 'The market maker');
    if (!policyRow(x.ledger)?.json) throw new HttpError(409, 'no_policy', 'Set up the market maker first: Setup, then Agentic Market Maker.');
    const r = runner(req);
    const b = StartBody.parse(req.body ?? {});
    await r.start({ stopLossUsd: b.stopLossUsd ?? null, takeProfitUsd: b.takeProfitUsd ?? null, runMin: b.runMin ?? null, volumeTargetUsd: b.volumeTargetUsd ?? null, repeat: b.repeat ?? 0, cleanup: b.cleanup, cleanupMin: b.cleanupMin });
    return { status: r.status };
  });
  app.post('/api/agent/pause', async (req) => {
    const r = runner(req);
    await r.pause();
    return { status: r.status };
  });
  app.post('/api/agent/kill', async (req) => {
    const r = runner(req);
    await r.kill('manual');
    return { status: r.status };
  });
  app.get('/api/state', async (req): Promise<DashboardState> => runner(req).state());

  // ---- alerts: what Flume told the user about any of their accounts, and their own Telegram (alerts.ts) ----
  app.get('/api/alerts', async (req) => alertFeed(need(req).uid));
  app.post('/api/alerts/seen', async (req) => {
    alertsSeen(need(req).uid, z.object({ id: z.number().int().nonnegative() }).parse(req.body).id);
    return { ok: true };
  });
  app.post('/api/alerts/telegram', async (req) => {
    const { uid } = need(req);
    if (!config.telegram.token) throw new HttpError(409, 'telegram_off', 'Telegram is not set up on this server yet.');
    return { url: await telegramLink(uid).catch(() => { throw new HttpError(502, 'telegram_down', 'Telegram did not answer. Try again in a minute.'); }) };
  });
  app.delete('/api/alerts/telegram', async (req) => {
    unlinkTelegram(need(req).uid);
    return { ok: true };
  });

  // ---- Agentic Trade and TWAP ----
  const planError = (e: unknown): never => {
    if (e instanceof PlanError) throw new HttpError(e.status, e.status === 404 ? 'not_found' : e.status === 409 ? 'not_ready' : 'invalid_plan', e.message, e.field);
    throw e;
  };
  app.get('/api/plans', async (req) => runner(req).plans.views());
  // Bot analytics: every plan this account ran, ranked by execution score, and each kind's totals.
  app.get('/api/bots', async (req) => {
    const rows = rankBots(runner(req).plans.botRows());
    return { rows, summary: botSummaries(rows) };
  });
  /** Bars for a market's setup, unless the venue was asked for too many markets' this minute. The core ones are always kept. */
  const READ_TTL_MS = 10 * 60_000;
  const readable = (x: ReturnType<typeof acct>, sym: MarketSym, ...widths: number[]): MarketSym => {
    const { feed } = x.driver;
    listed(feed, sym);
    const asks = isCore(sym) ? [] : widths.filter((w) => !barsKnown(feed, sym, w, READ_TTL_MS));
    if (!asks.every(() => allow(`reads:${x.venue}`, VENUE_READS))) throw new HttpError(503, 'busy', 'Too many markets are being read right now. Try again in a minute.');
    return sym;
  };
  // What the scalper would read for a market right now: D1, H4 and whether they agree. For the setup page.
  app.get('/api/plans/read', async (req) => {
    const x = acct(req);
    const { sym } = z.object({ sym: Sym }).parse(req.query);
    return readMarket(x.driver.feed, readable(x, sym, D1_SEC, H4_SEC));
  });
  // D1, H4 and H1 with a few sentences from the model: the first step of the Agentic Trade and TWAP setup.
  app.get('/api/plans/insight', async (req) => {
    const x = acct(req);
    const { sym } = z.object({ sym: Sym }).parse(req.query);
    return marketInsight(x.driver.feed, readable(x, sym, D1_SEC, H4_SEC, H1_SEC));
  });
  // The last day of hourly bars, summed up for the numbers a TWAP's setup shows before it starts: volume and usual move.
  app.get('/api/plans/pretrade', async (req) => {
    const x = acct(req);
    const { sym } = z.object({ sym: Sym }).parse(req.query);
    return marketStats(await barsOf(x.driver.feed, readable(x, sym, H1_SEC), H1_SEC, 25, READ_TTL_MS));
  });
  // Every TWAP of the last `days`, each entry against the market: the execution report on the Performance page.
  app.get('/api/plans/execution', async (req) => {
    const x = acct(req);
    const { days } = z.object({ days: z.coerce.number().int().min(1).max(90).default(30) }).parse(req.query);
    if (x.ledger == null) return [];
    const rows = db.prepare("select id, sym, input, state, created_at, ended_at from plans where user_id = ? and kind = 'twap' and coalesce(json_extract(state, '$.startedAt'), created_at) >= ? order by id desc limit 200")
      .all(x.ledger, Date.now() - days * 86_400_000) as { id: number; sym: MarketSym; input: string; state: string; created_at: number; ended_at: number | null }[];
    return rows.flatMap((r): TwapExecRow[] => {
      const input = JSON.parse(r.input) as TwapInput, st = JSON.parse(r.state);
      const exec = twapExecOf(input, st);
      return exec ? [{
        id: r.id, sym: r.sym, bias: input.bias, exit: input.exit != null, startedAt: st.startedAt ?? r.created_at, endedAt: r.ended_at, notionalUsd: st.cost, trajectory: input.trajectory ?? 'even', style: input.style,
        makerPct: st.filled ? (st.makerSize / st.filled) * 100 : null, exec,
      }] : [];
    });
  });
  // A TWAP's fills over time, for the chart of its entry against its schedule.
  app.get('/api/plans/:id/fills', async (req) => {
    const x = acct(req);
    const id = Number((req.params as { id: string }).id);
    const owner = db.prepare('select user_id from plans where id = ?').get(id) as { user_id: number } | undefined;
    if (!owner || x.ledger == null || owner.user_id !== x.ledger) throw new HttpError(404, 'not_found', 'No such plan.');
    return db.prepare('select ts, side, price, size, is_maker as maker from fills where plan_id = ? order by ts').all(id);
  });
  app.post('/api/plans', async (req) => startPlan(req, PlanBody.parse(req.body) as PlanInput));
  /** Every check a new plan passes, whether it is typed in or started again from a finished one. */
  const startPlan = async (req: FastifyRequest, input: PlanInput) => {
    const r = runner(req);
    const venue = venueOfReq(req);
    const mode = modeOfReq(req);
    // A Liquidity Bot rests orders on a book, as the market maker does: the venues without one (GMX) cannot carry it.
    mustSupport(venue, input.kind === 'liquidity' ? 'maker' : input.kind, input.kind === 'twap' ? 'TWAP' : input.kind === 'neutral' ? 'Delta Neutral' : input.kind === 'liquidity' ? 'The Liquidity Bot' : 'Agentic Trade');
    const feed = driverFor(venue, mode).feed;
    listed(feed, input.sym);
    feed.watch?.(input.sym);
    // Each switched on by its own flag on real funds: Delta Neutral by NEUTRAL_LIVE, the others by PLANS_LIVE.
    if (input.kind === 'neutral' ? !config.neutralLive : !config.plansLive) throw new HttpError(409, 'plans_off', `${input.kind === 'neutral' ? 'Delta Neutral is' : 'Agentic Trade and TWAP are'} not live on real funds yet.`);
    await r.connect(); // a plan needs the trading connection even while the market maker is stopped
    if (input.kind === 'neutral') {
      // The other leg: the user's account on the hedge venue, in the same mode, connected and able to carry the pair.
      const B = VENUES[input.hedgeVenue].name;
      if (input.hedgeVenue === venue) throw new HttpError(400, 'invalid_plan', `The hedge leg needs another venue than ${B}.`, 'hedge');
      mustSupport(input.hedgeVenue, 'neutral', 'A Delta Neutral hedge leg');
      driverFor(input.hedgeVenue, mode);
      const h = r.hedgeLeg(input.hedgeVenue);
      if (!h) throw new HttpError(409, 'no_hedge', `Connect your ${B} account first, on the Venues page: it holds the other leg.`, 'hedge');
      await h.connect().catch((e) => {
        throw new HttpError(502, 'hedge_down', `Could not reach ${B}: ${e instanceof Error ? e.message : e}`, 'hedge');
      });
    }
    // On real funds the operator's ceilings hold for plans as they do for the market maker.
    const caps = config.caps;
    const spec = feed.specs()[input.sym];
    const mark = feed.snapshot(input.sym)?.mark;
    if (caps && spec && mark) {
      const n = planNumbers(input, spec, mark);
      if (n.notionalUsd > caps.maxInventoryUsd) throw new HttpError(400, 'over_cap', `Position size is capped at ${usd(caps.maxInventoryUsd)} on this server while it trades real funds.`, 'marginUsd');
      if (n.lossUsd > caps.maxDailyLossUsd) throw new HttpError(400, 'over_cap', `A stop loss may risk at most ${usd(caps.maxDailyLossUsd)} on this server while it trades real funds.`, input.kind === 'twap' ? 'stopLossPct' : 'lossLimitPct');
    }
    if (r.hedgedMarkets().includes(input.sym)) throw new HttpError(409, 'hedge_market', `A Delta Neutral pair on another venue holds its other ${input.sym} leg on this account. Pick another market, or close the pair first.`, 'sym');
    try {
      return r.plans.create(input, r.makerMarkets(), r.committed().makerUsd);
    } catch (e) {
      return planError(e);
    }
  };
  const planId = (req: FastifyRequest) => Number((req.params as { id: string }).id);
  // Start a finished plan again: the same, or (a TWAP) only what it had not filled. Every check runs as for a new plan.
  app.post('/api/plans/:id/again', async (req) => {
    const { remaining } = z.object({ remaining: z.boolean().default(false) }).parse(req.body ?? {});
    let input: PlanInput;
    try {
      input = runner(req).plans.againOf(planId(req), remaining);
    } catch (e) {
      return planError(e);
    }
    return startPlan(req, input);
  });
  // Close a position in slices instead of at once: a TWAP's, one opened by hand, or one the market maker left.
  app.post('/api/plans/exit', async (req) => {
    const r = runner(req);
    const input = ExitBody.parse(req.body);
    mustSupport(venueOfReq(req), 'twap', 'TWAP');
    if (!config.plansLive) throw new HttpError(409, 'plans_off', 'Agentic Trade and TWAP are not live on real funds yet.');
    listed(r.feed, input.sym);
    await r.connect();
    return r.twapExit(input).catch(planError);
  });
  app.post('/api/plans/:id/pause', async (req) => {
    try {
      return runner(req).plans.pause(planId(req));
    } catch (e) {
      return planError(e);
    }
  });
  app.post('/api/plans/:id/resume', async (req) => {
    try {
      return runner(req).plans.resume(planId(req));
    } catch (e) {
      return planError(e);
    }
  });
  app.post('/api/plans/:id/amend', async (req) => {
    const patch = AmendBody.parse(req.body);
    // On real funds the operator's ceilings hold for a changed TWAP as they do for a new plan.
    const r = runner(req);
    return r.plans.amend(planId(req), patch, config.caps?.maxDailyLossUsd ?? null, config.caps?.maxInventoryUsd ?? null, r.committed().makerUsd).catch(planError);
  });
  app.post('/api/plans/:id/cancel', async (req) => {
    const r = runner(req);
    const id = Number((req.params as { id: string }).id);
    const { close } = z.object({ close: z.boolean().default(false) }).parse(req.body ?? {});
    return r.plans.cancel(id, close).catch(planError);
  });
  // ---- the Trade tab: orders placed by hand ----
  const manualError = (e: unknown): never => {
    if (e instanceof ManualError) throw new HttpError(e.status, e.status === 404 ? 'not_found' : e.status === 409 ? 'not_ready' : 'invalid_order', e.message, e.field);
    throw e;
  };
  const price = z.number().positive().finite();
  const ManualBody = z.object({
    sym: Sym, side: z.enum(['bid', 'ask']), kind: z.enum(['market', 'limit', 'stop', 'trailing', 'iceberg']),
    size: z.number().positive().finite(), leverage: z.number().min(1).max(100),
    price: price.optional(), tif: z.enum(['post', 'gtc', 'ioc', 'fok', 'gtd']).optional(), triggerPrice: price.optional(), reduceOnly: z.boolean().optional(),
    tpPrice: price.optional(), slPrice: price.optional(), slippageBps: z.number().min(1).max(500).optional(),
    expiresAt: z.number().int().positive().optional(), callbackPct: z.number().positive().max(100).optional(), activationPrice: price.optional(),
    visibleSize: z.number().positive().finite().optional(),
  });
  const SymBody = z.object({ sym: Sym });
  // The Trade tab opens the trading connection at once, so the balance and positions show before the first order.
  const connect = async (req: FastifyRequest) => {
    await runner(req).connect();
    return { ok: true };
  };
  app.post('/api/connect', connect);
  app.post('/api/manual/connect', connect);
  app.post('/api/manual/orders', async (req) => {
    const r = runner(req);
    const input = ManualBody.parse(req.body) as ManualInput;
    r.view(listed(r.feed, input.sym));
    await r.connect();
    return r.manual.place(input, { freeUsd: r.freeUsd(), taken: r.takenMarkets(), capNotionalUsd: config.caps?.maxInventoryUsd ?? null }).catch(manualError);
  });
  // RFQ: quotes from the venue's makers for a block, off the book; one of them taken while it lives.
  app.post('/api/manual/rfq', async (req) => {
    const r = runner(req);
    const b = z.object({ sym: Sym, side: z.enum(['bid', 'ask']), size: z.number().positive().finite() }).parse(req.body);
    listed(r.feed, b.sym);
    await r.connect();
    return r.manual.requestQuotes(b.sym, b.side, b.size, { taken: r.takenMarkets(), capNotionalUsd: config.caps?.maxInventoryUsd ?? null }).catch(manualError);
  });
  app.post('/api/manual/rfq/accept', async (req) => {
    const r = runner(req);
    const { id } = z.object({ id: z.string().min(1).max(200) }).parse(req.body);
    return r.manual.acceptQuote(id, { capNotionalUsd: config.caps?.maxInventoryUsd ?? null }).catch(manualError);
  });

  // ---- smart order routing and multi-leg orders, across the user's own accounts in the tab's mode ----
  /** Every connected account of the user in this mode that lists `sym`, with its runner and the venue's book. */
  const routable = (req: FastifyRequest, sym: MarketSym) => {
    const s = need(req);
    const mode = modeOfReq(req);
    return venueAccountsOf(s.uid, mode).flatMap((a) => {
      if (!isVenueId(a.venue) || a.status !== 'active' || !opened(a.venue, mode)) return [];
      const d = driverFor(a.venue, mode);
      const spec = d.feed.specs()[sym];
      const r = deps.runnerFor(a.ledger);
      if (!spec || !r) return [];
      d.feed.watch?.(sym);
      return [{ venue: a.venue, slot: a.slot, label: a.label, r, feed: d.feed, spec }];
    });
  };
  const levelsOf = (feed: MarketFeed, sym: MarketSym, side: 'bid' | 'ask') => {
    const snap = feed.snapshot(sym, Infinity);
    return (side === 'bid' ? snap?.asks : snap?.bids) ?? [];
  };
  type Routable = ReturnType<typeof routable>[number];
  interface RouteAsk { sym: MarketSym; side: 'bid' | 'ask'; size: number; maxSlippageBps: number; reduceOnly?: boolean }
  /** What an account may take of the order: with reduce-only no more than the position it holds the other way. */
  const roomOn = (x: Routable, o: Pick<RouteAsk, 'sym' | 'side' | 'reduceOnly'>) =>
    (o.reduceOnly ? Math.max(0, (o.side === 'bid' ? -1 : 1) * (x.r.sessionNow()?.position(o.sym).size ?? 0)) : Infinity);
  /** The accounts an order can use. Reduce-only: those that hold a position it closes, which takes a session to know. */
  const routeWhere = async (req: FastifyRequest, o: Pick<RouteAsk, 'sym' | 'side' | 'reduceOnly'>) => {
    const all = routable(req, o.sym);
    if (!o.reduceOnly) return all;
    await Promise.all(all.map((x) => x.r.connect().catch(() => {}))); // one that cannot connect holds nothing we know of
    return all.filter((x) => roomOn(x, o) > 0);
  };
  /**
   * The order split over the accounts: the merged books walked best first (fees included), within the slippage allowed from
   * the best price anywhere, each account taking what its book gives and no more than its room. Null without any book.
   */
  const splitOver = (where: Routable[], o: RouteAsk): { take: Map<number, number>; left: number } | null => {
    const levels = where.flatMap((x, i) => levelsOf(x.feed, o.sym, o.side).map((l) => ({ i, price: l.price, size: l.size, cost: l.price * (o.side === 'bid' ? 1 + x.spec.takerFeeBps / 1e4 : 1 - x.spec.takerFeeBps / 1e4) })))
      .sort((a, c) => (o.side === 'bid' ? a.cost - c.cost : c.cost - a.cost));
    if (!levels.length) return null;
    const worst = levels[0].cost * (1 + ((o.side === 'bid' ? 1 : -1) * o.maxSlippageBps) / 1e4);
    const room = where.map((x) => roomOn(x, o));
    const take = new Map<number, number>();
    let left = o.size;
    for (const l of levels) {
      if (left <= 0 || (o.side === 'bid' ? l.cost > worst : l.cost < worst)) break;
      const n = Math.min(left, l.size, room[l.i]);
      if (!(n > 0)) continue;
      room[l.i] -= n;
      take.set(l.i, (take.get(l.i) ?? 0) + n);
      left -= n;
    }
    return { take, left };
  };
  // What buying or selling `size` would cost on each account's venue now: the book walked, its taker fee added. `take`:
  // what Route Across Venues would send there. With reduceOnly=1 only the accounts it can use, each for what it can close.
  app.get('/api/route', async (req) => {
    const q = z.object({
      sym: Sym, side: z.enum(['bid', 'ask']), size: z.coerce.number().positive().finite(),
      maxSlippageBps: z.coerce.number().min(1).max(500).default(30), reduceOnly: z.enum(['0', '1']).default('0').transform((v) => v === '1'),
    }).parse(req.query);
    const where = await routeWhere(req, q);
    const free = where.filter((x) => !x.r.takenMarkets().includes(q.sym));
    const split = splitOver(free, q)?.take;
    return where.map((x) => {
      const plan = walkBook(levelsOf(x.feed, q.sym, q.side), Math.min(q.size, roomOn(x, q)));
      const fee = x.spec.takerFeeBps / 1e4;
      return {
        venue: x.venue, slot: x.slot, label: x.label, best: plan.best, vwap: plan.vwap, fillable: plan.filled, take: split?.get(free.indexOf(x)) ?? 0,
        feeBps: x.spec.takerFeeBps, cost: plan.vwap == null ? null : plan.vwap * (q.side === 'bid' ? 1 + fee : 1 - fee), taken: !free.includes(x),
      };
    }).sort((a, b) => (a.cost == null ? 1 : b.cost == null ? -1 : q.side === 'bid' ? a.cost - b.cost : b.cost - a.cost));
  });
  // Route one market order across the accounts, split as above: one IOC per account used. Reduce-only closes what they hold;
  // a take profit and stop loss go in on every account that opens part of it.
  app.post('/api/route/order', async (req) => {
    const b = z.object({
      sym: Sym, side: z.enum(['bid', 'ask']), size: z.number().positive().finite(), leverage: z.number().min(1).max(100), maxSlippageBps: z.number().min(1).max(500).default(30),
      reduceOnly: z.boolean().optional(), tpPrice: price.optional(), slPrice: price.optional(),
    }).parse(req.body);
    if (b.reduceOnly && (b.tpPrice != null || b.slPrice != null)) throw new HttpError(400, 'invalid_order', 'Take profit and stop loss come with an entry: a market, limit or stop order that opens a position.', 'tpPrice');
    const where = (await routeWhere(req, b)).filter((x) => !x.r.takenMarkets().includes(b.sym));
    if (!where.length) {
      throw new HttpError(409, 'no_route', b.reduceOnly ? `None of your connected accounts here holds a ${b.sym} ${b.side === 'bid' ? 'short' : 'long'} by hand for a reduce-only ${b.side === 'bid' ? 'buy' : 'sell'} to close.`
        : `None of your connected accounts here can trade ${b.sym} by hand now.`, 'sym');
    }
    const split = splitOver(where, b);
    if (!split) throw new HttpError(409, 'no_book', `No book for ${b.sym} on your venues yet. Try again in a few seconds.`, 'sym');
    const legs = await Promise.all([...split.take].map(async ([i, size]) => {
      const x = where[i];
      const step = x.spec.sizeStep;
      const sz = Math.floor(size / step + 1e-9) * step;
      if (sz < step) return { venue: x.venue, slot: x.slot, size: 0, ok: false, error: 'under one size step' };
      try {
        await x.r.connect();
        const ctx = { freeUsd: x.r.freeUsd(), taken: x.r.takenMarkets(), capNotionalUsd: config.caps?.maxInventoryUsd ?? null };
        await x.r.manual.place({ sym: b.sym, side: b.side, kind: 'market', size: sz, leverage: b.leverage, slippageBps: b.maxSlippageBps, reduceOnly: b.reduceOnly, tpPrice: b.tpPrice, slPrice: b.slPrice }, ctx);
        return { venue: x.venue, slot: x.slot, size: sz, ok: true, error: null };
      } catch (e) {
        return { venue: x.venue, slot: x.slot, size: sz, ok: false, error: e instanceof Error ? e.message.split('\n')[0] : String(e) };
      }
    }));
    return { legs, unrouted: Math.max(0, split.left) };
  });
  // Several legs at once (a spread, a basis, a pair across venues): every leg sent together at the market; legs that end
  // more filled than the least-filled one by more than the tolerance are cut back, so the exposure stays as asked.
  app.post('/api/multileg', async (req) => {
    const b = z.object({
      legs: z.array(z.object({ venue: z.enum(VENUE_IDS), slot: z.number().int().min(0).max(MAX_SLOTS - 1).default(0), sym: Sym, side: z.enum(['bid', 'ask']), size: z.number().positive().finite(), leverage: z.number().min(1).max(100) })).min(2).max(4),
      maxSlippageBps: z.number().min(1).max(500).default(50), tolerancePct: z.number().min(0).max(50).default(5),
      // A spread or basis trade: sent only while selling the sell leg pays at least this many bps over buying the buy leg.
      minEdgeBps: z.number().min(-1000).max(1000).optional(),
    }).parse(req.body);
    const s = need(req);
    const mode = modeOfReq(req);
    const legs = b.legs.map((l) => {
      const ledger = ledgerOf(s.uid, l.venue, mode, l.slot);
      const r = ledger != null && opened(l.venue, mode) ? runnerOf(ledger) : null;
      if (!r) throw new HttpError(409, 'no_account', `No connected ${VENUES[l.venue].name} account${l.slot ? ` ${l.slot + 1}` : ''} here.`, 'legs');
      listed(r.feed, l.sym);
      return { ...l, r };
    });
    await Promise.all(legs.map((l) => l.r.connect()));
    if (b.minEdgeBps != null) {
      // The edge now, from each leg's own book: what the first buy leg pays against what the first sell leg gets.
      const buy = legs.find((l) => l.side === 'bid'), sell = legs.find((l) => l.side === 'ask');
      if (!buy || !sell) throw new HttpError(400, 'invalid_request', 'A minimum edge needs a buy leg and a sell leg.', 'minEdgeBps');
      if (buy.sym !== sell.sym) throw new HttpError(400, 'invalid_request', 'A minimum edge compares one market on two venues (a basis trade): both legs the same market.', 'minEdgeBps');
      const pay = walkBook(levelsOf(buy.r.feed, buy.sym, 'bid'), buy.size).vwap;
      const get = walkBook(levelsOf(sell.r.feed, sell.sym, 'ask'), sell.size).vwap;
      if (pay == null || get == null) throw new HttpError(409, 'no_book', 'No book deep enough on a leg yet.', 'legs');
      const edge = ((get - pay) / pay) * 1e4;
      if (edge < b.minEdgeBps) throw new HttpError(409, 'edge_short', `The spread is ${edge.toFixed(1)} bps now, under your ${b.minEdgeBps}. Nothing was sent.`, 'minEdgeBps');
    }
    const before = legs.map((l) => l.r.sessionNow()?.position(l.sym).size ?? 0);
    const moved = (i: number) => Math.abs((legs[i].r.sessionNow()?.position(legs[i].sym).size ?? 0) - before[i]);
    const sent = await Promise.all(legs.map(async (l, i) => {
      try {
        const ctx = { freeUsd: l.r.freeUsd(), taken: l.r.takenMarkets(), capNotionalUsd: config.caps?.maxInventoryUsd ?? null };
        await l.r.manual.place({ sym: l.sym, side: l.side, kind: 'market', size: l.size, leverage: l.leverage, slippageBps: b.maxSlippageBps }, ctx);
        return null;
      } catch (e) {
        // No answer is not a refusal: it may have filled. Its position gets a while to say so before the others are cut back.
        if (e instanceof VenueError && !refused(e)) for (let n = 0; n < 60 && !moved(i); n++) await new Promise((ok) => setTimeout(ok, 200));
        return e instanceof Error ? e.message.split('\n')[0] : String(e);
      }
    }));
    // Fills show in the position a moment after the acknowledgement, on GMX only once two readings agree: a leg judged before
    // that would have the other cut back and be left alone. So a leg not all there yet is waited for: while its venue says a
    // fill is settling, a few seconds when nothing of it shows, a moment when part does (an IOC on a thin book is done).
    const lateMs = (i: number) => (legs[i].r.sessionNow()?.settling?.() ? 15_000 : moved(i) ? 1_500 : 5_000);
    const awaited = (ms: number) => legs.some((l, i) => !(sent[i] && !moved(i)) && moved(i) < l.size * (1 - b.tolerancePct / 100) && ms < lateMs(i));
    for (const from = Date.now(); awaited(Date.now() - from); ) await new Promise((ok) => setTimeout(ok, 100));
    const filled = legs.map((_l, i) => moved(i));
    const ratio = filled.map((f, i) => f / legs[i].size);
    const least = Math.min(...ratio);
    const cuts = await Promise.all(legs.map(async (l, i) => {
      const extra = (ratio[i] - least) * l.size;
      const step = l.r.feed.specs()[l.sym]?.sizeStep ?? 0;
      if (ratio[i] - least <= b.tolerancePct / 100 || extra < step) return { size: 0, error: null };
      const sz = Math.floor(extra / step + 1e-9) * step;
      // A leg that made an earlier position smaller is cut back by opening that much of it again: reduce-only has nothing to close there.
      const opened = (l.side === 'bid' ? 1 : -1) * before[i] >= 0;
      const at = l.r.sessionNow()?.position(l.sym).size ?? 0;
      const back = () => Math.abs((l.r.sessionNow()?.position(l.sym).size ?? 0) - at);
      try {
        await l.r.manual.place({ sym: l.sym, side: l.side === 'bid' ? 'ask' : 'bid', kind: 'market', size: sz, leverage: l.leverage, reduceOnly: opened, slippageBps: b.maxSlippageBps * 2 }, { freeUsd: l.r.freeUsd(), taken: [], capNotionalUsd: null });
        for (const from = Date.now(); back() < sz - step / 2 && Date.now() - from < (l.r.sessionNow()?.settling?.() ? 15_000 : 3_000); ) await new Promise((ok) => setTimeout(ok, 100));
        const size = Math.min(sz, back());
        return { size, error: size < sz - step / 2 ? `Only ${+size.toPrecision(12)} of the ${+sz.toPrecision(12)} to cut back was taken: this leg is larger than the others` : null };
      } catch (e) {
        return { size: 0, error: `The ${+sz.toPrecision(12)} to cut back was refused (${e instanceof Error ? e.message.split('\n')[0] : e}): this leg is larger than the others` };
      }
    }));
    return { legs: legs.map((l, i) => ({ venue: l.venue, slot: l.slot, sym: l.sym, side: l.side, size: l.size, filled: filled[i], unwound: cuts[i].size, error: [sent[i], cuts[i].error].filter(Boolean).join('. ') || null })) };
  });

  app.post('/api/manual/scale', async (req) => {
    const r = runner(req);
    const input = z.object({
      sym: Sym, side: z.enum(['bid', 'ask']), size: z.number().positive().finite(), leverage: z.number().min(1).max(100),
      from: price, to: price, count: z.number().int().min(1).max(100), priceSkew: z.number().min(-1).max(1), sizeSkew: z.number().min(-1).max(1), reduceOnly: z.boolean().optional(),
    }).parse(req.body);
    r.view(listed(r.feed, input.sym));
    await r.connect();
    return r.manual.placeScale(input, { freeUsd: r.freeUsd(), taken: r.takenMarkets(), capNotionalUsd: config.caps?.maxInventoryUsd ?? null }).catch(manualError);
  });
  app.post('/api/manual/orders/cancel', async (req) => {
    const r = runner(req);
    // One order, or several at once (the open-orders list's selection).
    const b = z.object({ key: z.string().min(1).max(120).optional(), keys: z.array(z.string().min(1).max(120)).max(200).optional() }).parse(req.body);
    if (b.keys) {
      const cancelled = await r.manual.cancelMany(b.keys).catch(manualError);
      return { cancelled, left: r.manual.views().orders.filter((o) => b.keys!.includes(o.key)).length };
    }
    if (!b.key) throw new HttpError(400, 'invalid_request', 'Name the order to cancel.', 'key');
    await r.manual.cancel(b.key).catch(manualError);
    return { ok: true };
  });
  // Change a working order: price, size, trigger, a trailing stop's distance, an iceberg's price or total.
  app.post('/api/manual/orders/amend', async (req) => {
    const r = runner(req);
    const b = z.object({
      key: z.string().min(1).max(120), price: price.optional(), size: z.number().positive().finite().optional(), triggerPrice: price.optional(),
      callbackPct: z.number().positive().max(100).optional(),
    }).parse(req.body);
    const { key, ...change } = b;
    if (!Object.keys(change).length) throw new HttpError(400, 'invalid_request', 'Nothing to change.', 'price');
    return r.manual.amend(key, change, { freeUsd: r.freeUsd(), capNotionalUsd: config.caps?.maxInventoryUsd ?? null }).catch(manualError);
  });
  app.post('/api/manual/orders/cancel-all', async (req) => {
    const { manual } = runner(req);
    const cancelled = await manual.cancelAll().catch(manualError);
    return { cancelled, left: manual.views().orders.length };
  });
  app.post('/api/manual/close', async (req) => {
    const r = runner(req);
    const { sym } = SymBody.parse(req.body);
    await r.connect();
    // `left`: what is still open (signed), 0 when flat. An accepted order is not a closed position.
    return { ok: true, left: await r.manual.close(sym, r.takenMarkets()).catch(manualError) };
  });
  app.post('/api/manual/close-all', async (req) => {
    const r = runner(req);
    await r.connect();
    const sent = await r.closeAllByHand().catch(planError).catch(manualError);
    const left = await r.manual.stillOpen(sent, r.takenMarkets());
    return { closed: sent.filter((s) => !left.some((l) => l.sym === s)), left };
  });
  app.post('/api/manual/protect', async (req) => {
    const r = runner(req);
    const b = SymBody.extend({ tpPrice: price.optional(), slPrice: price.optional() }).parse(req.body);
    await r.connect();
    return r.manual.protect(b.sym, b.tpPrice, b.slPrice, r.takenMarkets()).catch(manualError);
  });
  /** What Flume traded on the account in a window, oldest first: the Performance page's figures and its CSV read the same rows. */
  const fillsOf = (req: FastifyRequest) => {
    // The account on the tab's venue. Before its first key a venue has no ledger, and nothing to show.
    const x = acct(req);
    const ledger = x.ledger ?? -1;
    // A window (from/to, ms) is one run's summary; otherwise the last `days` days.
    const q = z.object({
      days: z.coerce.number().int().min(1).max(90).default(30), from: z.coerce.number().int().positive().optional(), to: z.coerce.number().int().positive().optional(),
      // Whose fills: the market maker's (the default, and what a run's card asks for), one plan kind's, the Trade tab's, or all of them.
      mode: z.enum(['all', ...TRADE_MODES] as [string, ...string[]]).default('maker'),
    }).parse(req.query);
    const to = q.to ?? Date.now();
    const from = q.from ?? to - q.days * 86_400_000;
    // Everything Flume traded on the account, each fill with the mode that made it. Trades placed on the venue itself
    // (external, not from the Trade tab) are not Flume's results and stay out.
    const rows = (db.prepare(`
      select f.*, json_extract(f.ctx, '$.reduces') as reduces,
        case when f.plan_id is not null then coalesce(p.kind, 'trade') when json_extract(f.ctx, '$.manual') = 1 then 'manual' when coalesce(f.external, 0) = 0 then 'maker' else null end as mode
      from fills f left join plans p on p.id = f.plan_id
      where f.user_id = ? and f.ts >= ? and f.ts <= ? order by f.ts`).all(ledger, from, to) as Record<string, never>[])
      .filter((r) => r.mode != null)
      .map((r): FillRow => ({
        sym: r.sym, side: r.side, price: r.price, size: r.size, fee: r.fee, isMaker: !!r.is_maker, ts: r.ts, regime: r.regime, realized: r.realized, halfBps: r.half_bps,
        closes: r.reduces == null ? null : Boolean(r.reduces), mode: r.mode, venue: x.venue, plan: r.plan_id,
        markouts: [r.markout_1s, r.markout_5s, r.markout_10s, r.markout_1m, r.markout_5m],
      }));
    // Delta Neutral's other leg, on Hyperliquid, and the funding each pair earned (booked when it ended): without them a
    // pair would show only its leg on this venue, half of a result that is only meant to add up across both.
    const hedgeFills = db.prepare(`select at, sym, detail from journal where user_id = ? and kind = 'hedge_fill' and at >= ? and at <= ?`).all(ledger, from, to) as { at: number; sym: MarketSym; detail: string }[];
    for (const j of hedgeFills) {
      const d = JSON.parse(j.detail) as { plan: number; venue: VenueId; buy: boolean; size: number; price: number; fee: number; reduces?: boolean; realized?: number };
      rows.push({
        sym: j.sym, side: d.buy ? 'bid' : 'ask', price: d.price, size: d.size, fee: d.fee, isMaker: false, ts: j.at, regime: null, realized: d.realized ?? null,
        closes: d.reduces ?? null, halfBps: null, markouts: [null, null, null, null, null], mode: 'neutral', venue: d.venue, plan: d.plan,
      });
    }
    const pairs = db.prepare(`select id, sym, state, ended_at from plans where user_id = ? and kind = 'neutral' and ended_at >= ? and ended_at <= ?`).all(ledger, from, to) as { id: number; sym: MarketSym; state: string; ended_at: number }[];
    for (const pr of pairs) {
      const funding = Number((JSON.parse(pr.state) as { fundingUsd?: number }).fundingUsd) || 0;
      if (funding) rows.push({ sym: pr.sym, side: 'bid', price: 0, size: 0, fee: 0, isMaker: false, ts: pr.ended_at, regime: null, realized: funding, closes: false, halfBps: null, markouts: [null, null, null, null, null], mode: 'neutral', plan: pr.id, funding: true });
    }
    rows.sort((a, b) => a.ts - b.ts);
    return { rows, picked: q.mode === 'all' ? rows : rows.filter((r) => r.mode === q.mode), from, to };
  };
  app.get('/api/analytics', async (req): Promise<Analytics> => {
    const { rows, picked, from, to } = fillsOf(req);
    return { ...analyticsOf(picked, from, to), byMode: byModeOf(rows) };
  });
  app.get('/api/fills', async (req): Promise<FillRow[]> => fillsOf(req).picked);

  app.post('/api/sim/burst', async (req) => {
    need(req);
    if (!deps.world) throw new HttpError(403, 'sim_only', 'Bursts can only be triggered on the simulated market.');
    const b = z.object({ market: z.enum(CORE_MARKETS), direction: z.enum(['buy', 'sell']) }).parse(req.body);
    deps.world.triggerBurst(b.market, b.direction === 'buy' ? 1 : -1);
    return { ok: true };
  });

  // ---- realtime ----
  // The session cookie never leaves the web origin, so the socket authenticates with a one-time ticket.
  app.get('/api/ws-ticket', async (req) => {
    const x = owned(req);
    runnerOf(x.ledger); // full: say so here, where the page waits and retries
    const ticket = randomBytes(24).toString('base64url');
    tickets.set(ticket, { uid: x.s.uid, ledger: x.ledger, exp: Date.now() + 30_000 });
    return { ticket };
  });
  // One serialisation per state and channel, however many sockets watch it: the state is rebuilt every second, so
  // stringifying it once per subscriber would let a crowd of viewers stall the event loop and the trading socket with it.
  const frames = new WeakMap<DashboardState, Map<string, string>>();
  const frame = (type: string, data: DashboardState) => {
    let f = frames.get(data);
    if (!f) frames.set(data, (f = new Map()));
    let s = f.get(type);
    if (s == null) f.set(type, (s = JSON.stringify({ type, data })));
    return s;
  };
  let sockets = 0;
  const socketsOf = new Map<string, number>();
  app.get('/ws', { websocket: true }, (socket, req) => {
    const client = clientOf(req.ip);
    const theirs = socketsOf.get(client) ?? 0;
    if (sockets >= MAX_SOCKETS || theirs >= CLIENT_SOCKETS) return void socket.close(1013, 'busy');
    sockets++;
    socketsOf.set(client, theirs + 1);
    let off: (() => void) | null = null;
    // A socket that watches nothing, or no longer answers, gives its place back. Browsers answer pings by themselves.
    let alive = true;
    socket.on('pong', () => (alive = true));
    const beat = setInterval(() => {
      if (!off || !alive) return socket.terminate();
      alive = false;
      socket.ping();
    }, BEAT_MS);
    let uid: number | null = null;
    const unlist = () => {
      if (uid != null) streams.get(uid)?.delete(socket);
      uid = null;
    };
    const send = (type: string) => (data: DashboardState) => {
      if (socket.readyState !== 1) return;
      // What a viewer does not read waits in this process's memory. It reconnects once it can read again.
      if (socket.bufferedAmount > MAX_BUFFERED) return socket.terminate();
      socket.send(frame(type, data));
    };
    // A throw in here would be an uncaught exception, which stops the server for everyone: whatever a client sends, only
    // its own socket may pay for it. (`null` is valid JSON.)
    socket.on('message', (raw: Buffer) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type?: string; ticket?: string } | null;
        if (typeof msg !== 'object' || msg === null) return;
        off?.();
        off = null;
        unlist();
        if (msg.type === 'public') {
          const h = deps.house();
          if (h) off = h.subscribe(send('public'));
        } else if (msg.type === 'auth' && msg.ticket) {
          const t = tickets.get(msg.ticket);
          tickets.delete(msg.ticket);
          const r = t && t.exp > Date.now() ? deps.runnerFor(t.ledger) : null;
          if (!r) return void socket.send(JSON.stringify({ type: 'error', error: 'unauthorized' }));
          uid = t!.uid;
          (streams.get(uid) ?? streams.set(uid, new Set()).get(uid)!).add(socket);
          off = r.subscribe((s) => {
            r.lastSeenAt = Date.now();
            send('state')(s);
          });
          send('state')(r.state());
        }
      } catch (e) {
        if (!(e instanceof SyntaxError)) app.log.error(e); // not JSON is the client's mistake, the rest is ours
        socket.close(1008, 'bad frame');
      }
    });
    socket.on('close', () => {
      sockets--;
      const left = socketsOf.get(client)! - 1;
      if (left) socketsOf.set(client, left);
      else socketsOf.delete(client);
      clearInterval(beat);
      off?.();
      unlist();
    });
  });

  return app;
}
