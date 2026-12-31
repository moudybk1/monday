// GMX v2 adapter: the VenueDriver for venue 'gmx'. GMX is oracle-priced and pool-based: no order book, no maker
// orders, so Flume never runs its market maker here; Agentic Trade, TWAP, manual orders and a Delta Neutral leg trade
// through market, limit and trigger orders that keepers execute at the oracle price.
// Docs: https://docs.gmx.io (API v2, WebSocket stream) and @gmx-io/sdk v2 (GmxApiSdk).
//
// Markets: every perp GMX lists, enabled, keyed by its index token (BTC, ETH, DOGE, PEPE): 145 markets over 110 tokens
// on Arbitrum One (2026-12-18), 6 on Arbitrum Sepolia. Where a token has several pools Flume opens positions in one,
// the stablecoin-collateral pool with the most open interest (rest.ts, pickPool), and still sees and closes positions
// the account holds in the others. USDG pools take USDG as collateral: Flume pays in USDG when the wallet holds enough,
// else in USDC that GMX swaps, and closes into USDC. Prices are per whole token: GMX's own app shows kPEPE, kSHIB,
// kBONK and kFLOKI per thousand, Flume per one (PEPE, SHIB, BONK, FLOKI).

import type { KeyField } from '@monday/core';
import { isAddress } from 'viem';
import { z } from 'zod';
import type { AdapterFactory } from '../../venues';
import { VenueError, type VenueCredentials, type VenueDriver } from '../types';
import { viemChain, type ChainReader } from './chain';
import { GmxFeed } from './feed';
import { GmxHttp, loadContext, type GmxContext } from './rest';
import { balanceUsd, GmxVenue, parseKey, parseOrder, parsePosition, stableTokens } from './trading';

export interface GmxConfig {
  network: 'mainnet' | 'testnet';
  chainId: number;
  apiUrl: string;
  /** The live stream; GMX serves it for Arbitrum One only. Without it the feed polls REST. */
  wsUrl: string | null;
  rpcUrl: string;
  /** The token Flume pays and is paid in. */
  cash: string;
}

export const GMX_NETWORKS: Record<'mainnet' | 'testnet', GmxConfig> = {
  mainnet: {
    network: 'mainnet', chainId: 42161, apiUrl: 'https://arbitrum.gmxapi.io', wsUrl: 'wss://arbitrum.gmxapi.io/v1/stream', rpcUrl: 'https://arb1.arbitrum.io/rpc', cash: 'USDC',
  },
  testnet: {
    network: 'testnet', chainId: 421614, apiUrl: 'https://arbitrum-sepolia-test.gmxapi.ai', wsUrl: null, rpcUrl: 'https://sepolia-rollup.arbitrum.io/rpc', cash: 'USDC.SG',
  },
};

export const KEY_FIELDS: KeyField[] = [
  {
    name: 'account', label: 'Main wallet', optional: true, placeholder: '0x…',
    hint: 'The Arbitrum wallet that holds your GMX positions and USDC. Leave empty to use the wallet you signed in with.',
  },
  {
    name: 'subaccountKey', label: 'Subaccount private key', secret: true, placeholder: '0x… (64 hex characters)',
    hint: 'The key of a GMX subaccount (One-Click Trading) your main wallet approved with an expiry and an action limit. It can trade, never withdraw.',
  },
];

const KeyBody = z.object({ account: z.string().optional(), subaccountKey: z.string() });

/** The key form as credentials: wallet = the main account, token = the subaccount's address, secret = its key. */
export function credentialsFrom(body: unknown, wallet: string): VenueCredentials {
  const parsed = KeyBody.safeParse(body);
  if (!parsed.success) {
    const field = String(parsed.error.issues[0]?.path[0] ?? 'subaccountKey');
    throw new VenueError('rejected', `${field === 'account' ? 'Main wallet' : 'Subaccount private key'}: missing or not text.`);
  }
  return parseKey(parsed.data.account?.trim() || wallet, parsed.data.subaccountKey);
}

export const createGmxDriver: AdapterFactory = ({ network }) => {
  const cfg = { ...GMX_NETWORKS[network], rpcUrl: process.env.GMX_RPC_URL ?? GMX_NETWORKS[network].rpcUrl };
  const http = new GmxHttp(cfg.apiUrl);
  const chain: ChainReader = viemChain(cfg.chainId, cfg.rpcUrl);
  let loading: Promise<GmxContext> | null = null;
  // Loaded once, shared by the feed and every account. Restart to pick up a change in GMX's fees or leverage.
  const context = () => (loading ??= loadContext(cfg, http).catch((e) => {
    loading = null;
    throw e;
  }));
  const feed = new GmxFeed(cfg, http, context);
  const driver: VenueDriver = {
    kind: 'live',
    venue: 'gmx',
    feed,
    keyFields: KEY_FIELDS,
    credentialsFrom,

    /** Every wallet is a GMX account: what it holds for trading here (stablecoins in the wallet, positions, orders). */
    async detectAccount(wallet: string) {
      if (!isAddress(wallet)) return null;
      const ctx = await context();
      const [w, positions, orders] = await Promise.all([
        chain.wallet(wallet, stableTokens(ctx).map((t) => t.address)),
        http.fetchJson<any[]>('/v1/positions', { query: { address: wallet } }),
        http.fetchJson<any[]>('/v1/orders', { query: { address: wallet } }),
      ]);
      const ps = positions.map((p) => parsePosition(ctx, p)).filter((p) => p !== null);
      const os = orders.map((o) => parseOrder(ctx, o)).filter((o) => o !== null);
      return { accountId: 0, balanceUsd: balanceUsd(ctx, w.balances, ps, os) };
    },

    // GMX's own floor is $1 of collateral per position; $10 also covers the relay fee of a few orders and their closes.
    minDepositUsd: () => 10,

    open: (creds: VenueCredentials) => new GmxVenue(cfg, { http, chain, context, snapshot: (s) => feed.snapshot(s) }, creds),
  };
  return driver;
};
