// The exchanges Flume trades on, or is being built to. One list for the server (which venues it can open) and the web
// app (the venue picker, onboarding, the venues page), so a venue's name, status and modes are written once.

import type { TradeMode } from './analytics';

export const VENUE_IDS = ['hyperliquid', 'paradex', 'aster', 'dydx', 'lighter', 'gmx', 'edgex'] as const;
export type VenueId = (typeof VENUE_IDS)[number];

/**
 * live: Flume trades there. building: the venue passed the crosscheck (2026-12-17) and its adapter is being written.
 * pending: blocked on an answer from the venue itself before Flume may hold a key there.
 */
export type VenueStatus = 'live' | 'building' | 'pending';

/** What a venue can or cannot carry. A Liquidity Bot goes wherever a market maker does. */
export type VenueMode = Exclude<TradeMode, 'liquidity'>;

export interface VenueInfo {
  id: VenueId;
  name: string;
  /** Where its book and accounts live. */
  chain: string;
  status: VenueStatus;
  /** The modes the venue's order types can carry. The server may switch one off for a venue on top of this. */
  modes: VenueMode[];
  /** Makers can be asked to price a size at once (request for quote): the Trade tab's RFQ and a TWAP's max OTC. */
  rfq?: boolean;
  /** The key Flume asks for: one that trades and can never withdraw. */
  key: string;
  appUrl: string;
  /** The venue's testnet app, where testnet keys and test money come from; absent where the docs name none. */
  testnetAppUrl?: string;
  docsUrl: string;
  /** What a user (or the operator) has to know before trading there. */
  notes: string[];
}

const ALL: VenueMode[] = ['maker', 'trade', 'twap', 'neutral', 'manual'];

// Facts from the venue crosscheck of 2026-12-17 (official docs and live public endpoints). Drift is not here: Velocity,
// its successor, went reduce-only on 2026-12-16 and closes on 2026-12-31. Nor is Perpl, where Flume began: it is winding
// down, and Flume left it on 2026-12-17.
export const VENUES: Record<VenueId, VenueInfo> = {
  hyperliquid: {
    id: 'hyperliquid', name: 'Hyperliquid', chain: 'Hyperliquid L1', status: 'building', modes: ALL,
    key: 'An API (agent) wallet approved by your main wallet. Withdrawals need the main wallet, so the agent cannot move funds.',
    appUrl: 'https://app.hyperliquid.xyz', testnetAppUrl: 'https://app.hyperliquid-testnet.xyz', docsUrl: 'https://hyperliquid.gitbook.io/hyperliquid-docs',
    notes: [
      'Each address may send 1 action per 1 USDC it has traded (plus a 10,000 starting buffer): a market maker on a small account runs out.',
      'Agent approvals last at most 180 days.',
    ],
  },
  paradex: {
    rfq: true, id: 'paradex', name: 'Paradex', chain: 'Paradex (Starknet appchain)', status: 'building', modes: ALL,
    key: 'A subkey (Key Management → Subkeys). Never the main Stark key: that one can withdraw.',
    appUrl: 'https://app.paradex.trade', testnetAppUrl: 'https://app.testnet.paradex.trade', docsUrl: 'https://docs.paradex.trade',
    notes: ['Orders sent through the API pay the API fee schedule.', 'Leverage is set per market in your Paradex account; a subkey cannot change it.', 'Not available to US or Canadian persons.'],
  },
  aster: {
    id: 'aster', name: 'Aster', chain: 'Aster Chain', status: 'building', modes: ALL,
    key: 'An agent approved by your main wallet with trading on and withdrawals off (canWithdraw=false).',
    appUrl: 'https://www.asterdex.com', testnetAppUrl: 'https://www.asterdex-testnet.com', docsUrl: 'https://asterdex.github.io/aster-api-website/',
    notes: ['Signed requests work only once the main wallet has deposited.', 'Changing an order loses its place in the queue.'],
  },
  dydx: {
    id: 'dydx', name: 'dYdX', chain: 'dYdX Chain (Cosmos)', status: 'building', modes: ALL,
    key: 'A permissioned key (authenticator) that may only place and cancel orders. It carries no size or leverage limit of its own.',
    appUrl: 'https://dydx.trade', docsUrl: 'https://docs.dydx.xyz',
    notes: ['Market making quotes with short-term orders that live about 30 seconds.', 'Not available to US or Canadian persons.'],
  },
  lighter: {
    rfq: true, id: 'lighter', name: 'Lighter', chain: 'Lighter (Ethereum ZK rollup)', status: 'building', modes: ALL,
    key: 'An API key restricted to a market whitelist. A Lighter key without one can withdraw, so Flume refuses it.',
    appUrl: 'https://app.lighter.xyz', testnetAppUrl: 'https://testnet.app.lighter.xyz', docsUrl: 'https://docs.lighter.xyz',
    notes: ['A whitelist holds at most 16 markets.', 'Market making needs a Plus or Advanced account: Standard allows 60 requests a minute.'],
  },
  gmx: {
    id: 'gmx', name: 'GMX', chain: 'Arbitrum', status: 'building', modes: ['trade', 'twap', 'neutral', 'manual'],
    key: 'A GMX subaccount approved by your main wallet, with an expiry and an action allowance. It can never withdraw.',
    appUrl: 'https://app.gmx.io', docsUrl: 'https://docs.gmx.io',
    notes: ['No order book: orders fill at the oracle price through keepers, so there is no market maker here.', 'The subaccount needs a fresh approval once its actions run out.'],
  },
  edgex: {
    id: 'edgex', name: 'edgeX', chain: 'Edge Chain', status: 'pending', modes: ALL,
    key: 'An API key and signer key. Waiting on edgeX to confirm in writing that the signer key cannot transfer to another account.',
    appUrl: 'https://pro.edgex.exchange', docsUrl: 'https://edgex-1.gitbook.io/edgeX-documentation',
    notes: ['Its docs disagree on whether the signer key can sign a transfer out.', 'No public testnet and no published rate limits.'],
  },
};

export const VENUE_LIST: VenueInfo[] = VENUE_IDS.map((id) => VENUES[id]);

export const isVenueId = (v: unknown): v is VenueId => typeof v === 'string' && (VENUE_IDS as readonly string[]).includes(v);

/** Where a page opens, the house account quotes, and the landing's live preview comes from: the deepest book. */
export const DEFAULT_VENUE: VenueId = 'hyperliquid';

/** The venue a request or a page means: anything unknown or missing is the default venue. */
export const venueOr = (v: unknown, fallback: VenueId = DEFAULT_VENUE): VenueId => (isVenueId(v) ? v : fallback);

export const venueSupports = (v: VenueId, mode: VenueMode) => VENUES[v].modes.includes(mode);

/** The header the web app sends with every request: which venue's account the tab is showing. */
export const VENUE_HEADER = 'x-flume-venue';

/**
 * Where a page's orders go. paper: the venues' real mainnet prices and books, orders simulated. testnet: real orders on
 * each venue's testnet, with testnet keys and test money. mainnet: real orders with real funds, on a server of its own
 * (never beside the other two). Each mode is its own account per venue: a key added on testnet never trades on paper.
 */
export const APP_MODES = ['paper', 'testnet', 'mainnet'] as const;
export type AppMode = (typeof APP_MODES)[number];
export const isAppMode = (v: unknown): v is AppMode => typeof v === 'string' && (APP_MODES as readonly string[]).includes(v);
/** The header that names the mode a tab is showing, beside VENUE_HEADER. */
export const MODE_HEADER = 'x-flume-mode';
/** Which of the user's accounts on the venue a request acts on: its slot, 0 (the first) when absent. */
export const SLOT_HEADER = 'x-flume-slot';

/** One box of a venue's key form. The adapter that reads the key names its fields; the web app draws them. */
export interface KeyField {
  /** The body field the server reads. */
  name: string;
  label: string;
  /** Where to find it, in a line. */
  hint?: string;
  placeholder?: string;
  /** A private part: a password box, never echoed back. */
  secret?: boolean;
  optional?: boolean;
}

/** What the server tells the web app about each venue on this deployment. */
export interface VenueView extends VenueInfo {
  /** This server can open the venue (its adapter is built and switched on). */
  enabled: boolean;
  /** Orders on this venue are simulated here (paper): no key needed, one click connects. */
  paper: boolean;
  /** The key form, when the venue is enabled and takes a real key. Empty on paper. */
  keyFields: KeyField[];
}

/** One venue account of the signed-in user, for the venue picker and the portfolio. */
export interface VenueAccountView {
  venue: VenueId;
  mode: AppMode;
  /** Which of the user's accounts on this venue: 0 is the first. */
  slot: number;
  /** The user's name for it, or null. */
  label: string | null;
  connected: boolean;
  /** The venue stopped accepting its key: a new one goes on, or the user removes it. */
  revoked: boolean;
  /** The address or account the key trades for, when connected. */
  account: string | null;
  equityUsd: number | null;
  todayUsd: number | null;
  status: string;
}

/** One position in the portfolio, on one account. */
export interface PortfolioPosition {
  venue: VenueId;
  slot: number;
  sym: string;
  size: number;
  entryPrice: number;
  mark: number;
  notionalUsd: number;
  unrealizedUsd: number;
  marginUsd: number | null;
}

/** Every account the user has in one mode, summed: what Account → Portfolio shows. */
export interface PortfolioView {
  mode: AppMode;
  accounts: (VenueAccountView & { positions: number; unrealizedUsd: number })[];
  positions: PortfolioPosition[];
  /** Net exposure per market across every venue (long positive): a pair's two legs cancel out here. */
  byMarket: { sym: string; netUsd: number; grossUsd: number; venues: number }[];
  totals: { equityUsd: number; todayUsd: number; unrealizedUsd: number; grossUsd: number; netUsd: number; longUsd: number; shortUsd: number; marginUsd: number };
}
