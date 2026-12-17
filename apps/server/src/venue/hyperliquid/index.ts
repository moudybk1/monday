// Live Hyperliquid adapter: the VenueDriver for VENUES=hyperliquid. One feed and one account socket per driver, shared
// by every account it opens. Protocol reference: https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/api
//
// Credentials map onto VenueCredentials as: `wallet` the account traded (the address that authorized the API wallet, or
// one of its sub-accounts), `accountId` 0 (Hyperliquid has no account numbers), `token` the API wallet's address,
// `secret` its private key.

import type { KeyField } from '@monday/core';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';
import type { AdapterFactory } from '../../venues';
import { VenueError, type OwnOrders, type VenueCredentials, type VenueDriver } from '../types';
import { HyperliquidFeed } from './feed';
import { HL_NETWORKS, info, type HlNet } from './rest';
import { accountMode, cashOf, HyperliquidVenue, type AccountMode, type WireSpot, type WireState } from './trading';
import { UserHub } from './user';

/** Deposits below 5 USDC (Arbitrum) are never credited (support/faq: deposited USDC). */
const MIN_DEPOSIT_USD = 5;
const MODE_CACHE_MS = 5 * 60_000;

export const KEY_FIELDS: KeyField[] = [
  {
    name: 'master', label: 'Account address', placeholder: '0x…',
    hint: 'The Hyperliquid address that holds the funds: your wallet, or one of its sub-accounts.',
  },
  {
    name: 'agentKey', label: 'API wallet private key', placeholder: '0x…', secret: true,
    hint: 'On Hyperliquid, More > API: generate an API wallet, authorize it, and copy its private key. It can trade but never withdraw.',
  },
];

const Body = z.object({
  master: z.string().trim().regex(/^0x[0-9a-fA-F]{40}$/, 'expected a 0x address (40 hex characters)'),
  agentKey: z.string().trim().regex(/^(0x)?[0-9a-fA-F]{64}$/, 'expected a private key (64 hex characters)'),
});

/** The key form's body as credentials. Throws VenueError 'rejected' naming the field that is wrong. */
export function credentialsFrom(body: unknown): VenueCredentials {
  const r = Body.safeParse(body);
  if (!r.success) {
    const issue = r.error.issues[0];
    const field = KEY_FIELDS.find((f) => f.name === issue.path[0]);
    throw new VenueError('rejected', `${field?.label ?? 'Hyperliquid key'}: ${field ? issue.message : 'expected an account address and an API wallet key'}`);
  }
  const wallet = r.data.master.toLowerCase();
  const secret = (r.data.agentKey.startsWith('0x') ? r.data.agentKey : `0x${r.data.agentKey}`).toLowerCase() as Hex;
  let token: string;
  try {
    token = privateKeyToAccount(secret).address.toLowerCase();
  } catch {
    throw new VenueError('rejected', 'API wallet private key: not a valid private key');
  }
  // The account's own key would sign withdrawals: never stored, whatever Hyperliquid would say about it.
  if (token === wallet) {
    throw new VenueError('rejected', 'API wallet private key: this is the account\'s own key, which can withdraw. Paste an API wallet\'s key (Hyperliquid, More > API).');
  }
  return { wallet, accountId: 0, token, secret };
}

const modes = new Map<string, { mode: AccountMode; at: number }>();

/** Does this address hold anything on Hyperliquid? Its cash (as the venue reports it) if so. Public reads only. */
export async function detectAccount(net: HlNet, wallet: string): Promise<{ accountId: number; balanceUsd: number } | null> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return null;
  const user = wallet.toLowerCase();
  const hit = modes.get(user);
  const [mode, st, spot] = await Promise.all([
    hit && Date.now() - hit.at < MODE_CACHE_MS ? hit.mode : accountMode(net, user),
    info<WireState>(net, { type: 'clearinghouseState', user }),
    info<WireSpot>(net, { type: 'spotClearinghouseState', user }),
  ]);
  modes.set(user, { mode, at: Date.now() });
  // An address that never deposited reads as an empty account. One whose funds sit in spot (standard mode) exists, with
  // nothing yet on the perp side to trade with.
  if (!st.assetPositions?.length && !(Number(st.marginSummary?.accountValue) > 0) && !spot.balances?.some((b) => Number(b.total) > 0)) return null;
  return { accountId: 0, balanceUsd: cashOf(mode, st, mode === 'unified' ? spot : null) };
}

export const createHyperliquidDriver: AdapterFactory = ({ network }) => {
  const net = HL_NETWORKS[network];
  const feed = new HyperliquidFeed(net);
  const hub = new UserHub(net.wsUrl);
  const driver: VenueDriver = {
    kind: 'live',
    venue: 'hyperliquid',
    feed,
    keyFields: KEY_FIELDS,
    credentialsFrom: (body) => credentialsFrom(body),
    detectAccount: (wallet) => detectAccount(net, wallet),
    minDepositUsd: () => MIN_DEPOSIT_USD,
    open: (creds: VenueCredentials, own?: OwnOrders) => new HyperliquidVenue(net, feed, hub, creds, own),
  };
  return driver;
};
