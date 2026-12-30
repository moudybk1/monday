// dYdX v4 (the dYdX Chain, a Cosmos appchain): the VenueDriver the server opens for venue 'dydx'. Market data and paper
// trading need only the public indexer. Live trading signs with a permissioned key (an authenticator the owner adds,
// which may only place and cancel orders) and sends to a validator node. Docs: https://docs.dydx.xyz

import type { KeyField } from '@monday/core';
import { z } from 'zod';
import type { AdapterFactory } from '../../venues';
import { VenueError, type OwnOrders, type VenueCredentials, type VenueDriver } from '../types';
import { connectNode, type ChainParams, type Node } from './chain';
import { DydxFeed } from './feed';
import { getJson, parseMarkets, type DydxContext } from './rest';
import { DydxVenue } from './trading';

export interface DydxConfig {
  network: 'mainnet' | 'testnet';
  indexerUrl: string; // REST base, ending in /v4
  wsUrl: string;
  /** CometBFT RPC endpoints of validator nodes, tried in turn (docs.dydx.xyz/interaction/endpoints). */
  rpcUrls: string[];
  chainId: string;
}

export const NETWORKS: Record<'mainnet' | 'testnet', DydxConfig> = {
  mainnet: {
    network: 'mainnet', indexerUrl: 'https://indexer.dydx.trade/v4', wsUrl: 'wss://indexer.dydx.trade/v4/ws', chainId: 'dydx-mainnet-1',
    rpcUrls: ['https://oegs.dydx.trade:443', 'https://dydx-ops-rpc.kingnodes.com:443', 'https://dydx-dao-rpc.polkachu.com:443', 'https://dydx-rpc.publicnode.com:443'],
  },
  testnet: {
    network: 'testnet', indexerUrl: 'https://indexer.v4testnet.dydx.exchange/v4', wsUrl: 'wss://indexer.v4testnet.dydx.exchange/v4/ws', chainId: 'dydx-testnet-4',
    rpcUrls: ['https://oegs-testnet.dydx.exchange:443', 'https://test-dydx-rpc.kingnodes.com', 'https://dydx-testnet-rpc.polkachu.com', 'https://dydx-rpc-testnet.enigma-validator.com'],
  },
};

/** The network's endpoints, each overridable: DYDX_INDEXER_URL, DYDX_WS_URL, DYDX_RPC_URLS (comma-separated). */
export function configFor(network: 'mainnet' | 'testnet', env: Record<string, string | undefined> = process.env): DydxConfig {
  const base = NETWORKS[network];
  const rpc = env.DYDX_RPC_URLS?.split(',').map((u) => u.trim()).filter(Boolean);
  return { ...base, indexerUrl: env.DYDX_INDEXER_URL?.trim() || base.indexerUrl, wsUrl: env.DYDX_WS_URL?.trim() || base.wsUrl, rpcUrls: rpc?.length ? rpc : base.rpcUrls };
}

// The chain's values on 2026-12-17, used only while no validator node answers at start: the base fee tier (1 / 5 bps),
// the equity a subaccount needs for its first order ($20), and 50 stateful orders per 100 blocks.
const FALLBACK_PARAMS: ChainParams = { makerFeeBps: 1, takerFeeBps: 5, minDepositUsd: 20, statefulLimits: [[100, 50]] };

// 0-127 are the subaccounts the dYdX app treats as accounts; it keeps isolated positions in 128 and up, under each one.
// Flume trades an isolated market from whichever of 0-127 the key names, as that subaccount's only position.
const SUBACCOUNTS = 128;

export const KEY_FIELDS: KeyField[] = [
  { name: 'address', label: 'dYdX address', hint: 'The dydx1… address of the account the key trades for, shown under your wallet in the dYdX app.', placeholder: 'dydx1…' },
  { name: 'authenticatorId', label: 'Authenticator ID', hint: 'The ID dYdX shows for the key under More → API Trading Keys (or that add_authenticator returned).', placeholder: '5' },
  {
    name: 'key', label: 'API key private key', secret: true, placeholder: '0x…',
    hint: 'Shown once when you generate the API trading key. It may only place and cancel orders; Flume refuses a key that can do more.',
  },
  { name: 'subaccount', label: 'Subaccount', hint: 'Leave empty for subaccount 0, the one the dYdX app trades.', placeholder: '0', optional: true },
];

const whole = (min: number, max: number) =>
  z.preprocess((v) => (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v), z.number().int().min(min).max(max));

const KeyBody = z.object({
  address: z.string().trim().regex(/^dydx1[02-9ac-hj-np-z]{38}$/),
  authenticatorId: whole(0, Number.MAX_SAFE_INTEGER),
  key: z.string().trim().regex(/^(0x)?[0-9a-fA-F]{64}$/),
  subaccount: z.preprocess((v) => (v === '' || v == null ? 0 : v), whole(0, SUBACCOUNTS - 1)),
});

const PROBLEMS: Record<string, string> = {
  address: 'dYdX address must be a dydx1… account address (43 characters).',
  authenticatorId: 'Authenticator ID must be a whole number (the ID dYdX shows for the API trading key).',
  key: 'API key private key must be the 64-digit hex private key dYdX showed when the key was generated.',
  subaccount: 'Subaccount must be a whole number from 0 to 127.',
};

/**
 * The onboarding form as credentials: `wallet` the dYdX address the key trades for (not the signed-in wallet: a dYdX
 * address cannot be derived from it publicly), `accountId` the subaccount, `token` the authenticator id, `secret` the
 * permissioned key's private key, lower-case hex without 0x.
 */
export function credentialsFrom(body: unknown): VenueCredentials {
  const r = KeyBody.safeParse(body);
  if (!r.success) {
    const field = String(r.error.issues[0]?.path[0] ?? '');
    throw new VenueError('rejected', PROBLEMS[field] ?? `dYdX key: ${r.error.issues[0]?.message ?? 'invalid'}`);
  }
  return { wallet: r.data.address, accountId: r.data.subaccount, token: String(r.data.authenticatorId), secret: r.data.key.replace(/^0x/i, '').toLowerCase() };
}

export const createDydxDriver: AdapterFactory = ({ network }) => dydxDriver(configFor(network));

/** `node` connects to the configured validator nodes by default; tests pass their own. */
export function dydxDriver(cfg: DydxConfig, node: () => Node = lazyNode(cfg)): VenueDriver {
  let ctx: DydxContext | null = null;
  let loading: Promise<DydxContext> | null = null;
  // Loaded once and shared by the feed and every venue. Not refreshed: a restart picks up new markets or parameters.
  const context = () =>
    (loading ??= loadContext(cfg, node).then(
      (c) => (ctx = c),
      (e) => {
        loading = null;
        throw e;
      },
    ));
  const feed = new DydxFeed(cfg, context);

  return {
    kind: 'live',
    venue: 'dydx',
    feed,
    keyFields: KEY_FIELDS,
    credentialsFrom,
    // Quotes are short-term orders that must be placed again about 4 times a minute to stay alive, and those renewals
    // count (requests()). Perpl's 40 a minute would starve a market maker quoting a few markets. The chain's own limit
    // scales with collateral (about 1 placement a block per $500), so a small account should quote fewer markets.
    budgetPerMin: 120,

    /** `wallet` is the stored dYdX address. The balance is subaccount 0's (the address's lowest, when 0 has none). */
    async detectAccount(wallet: string) {
      if (!/^dydx1/.test(wallet)) return null;
      const res = (await getJson(`${cfg.indexerUrl}/addresses/${wallet}`)) as { subaccounts?: any[] } | null;
      const sub = [...(res?.subaccounts ?? [])].sort((a, b) => a.subaccountNumber - b.subaccountNumber)[0];
      if (!sub) return null;
      // As the venue counts it: USDC plus what the open positions cost, so unrealised PnL is not counted twice.
      const usdc = sub.assetPositions?.USDC;
      let balanceUsd = usdc ? Number(usdc.size) * (usdc.side === 'SHORT' ? -1 : 1) : 0;
      for (const p of Object.values<any>(sub.openPerpetualPositions ?? {})) balanceUsd += Math.abs(Number(p.size)) * (p.side === 'SHORT' ? -1 : 1) * Number(p.entryPrice);
      return { accountId: Number(sub.subaccountNumber), balanceUsd };
    },

    minDepositUsd() {
      if (!ctx) throw new Error('dYdX context is not loaded yet: await feed.start() first');
      return ctx.params.minDepositUsd;
    },

    open: (creds: VenueCredentials, own?: OwnOrders) =>
      new DydxVenue({ cfg, context, node, snapshot: (sym) => feed.snapshot(sym) }, creds, own),
  };
}

/** One node client per driver, connected on first use (paper trading never needs it beyond the parameters). */
function lazyNode(cfg: DydxConfig): () => Node {
  let node: Node | null = null;
  return () => (node ??= connectNode(cfg.rpcUrls, cfg.chainId));
}

/** Every active market from the indexer (required), chain parameters from a node (best effort: the fallback is logged). */
export async function loadContext(cfg: DydxConfig, node: () => Node): Promise<DydxContext> {
  const [json, params] = await Promise.all([
    getJson(`${cfg.indexerUrl}/perpetualMarkets`),
    node().params().catch((e) => {
      console.warn(`[dydx] chain parameters unavailable (${e instanceof Error ? e.message : e}); using those of 2026-12-17`);
      return FALLBACK_PARAMS;
    }),
  ]);
  if (!json) throw new Error(`dYdX indexer has no perpetualMarkets at ${cfg.indexerUrl}`);
  const markets = parseMarkets(json);
  return {
    markets: Object.fromEntries(markets.map((m) => [m.sym, m])),
    byTicker: new Map(markets.map((m) => [m.ticker, m])),
    byClob: new Map(markets.map((m) => [m.clobPairId, m])),
    params,
  };
}
