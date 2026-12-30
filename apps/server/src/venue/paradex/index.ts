// Paradex (a Starknet appchain perp DEX): the VenueDriver the server opens when VENUES switches Paradex on. Market data
// is public; trading takes the account's address and one of its subkeys, which can place, change and cancel orders
// but cannot withdraw, transfer or manage keys. The account's main key can withdraw, so connect() refuses it.
// Docs: https://docs.paradex.trade (llms.txt indexes per section). SDK pieces used: @paradex/sdk's SBE reader.

import { CORE_MARKETS, type KeyField } from '@monday/core';
import { z } from 'zod';
import type { AdapterFactory } from '../../venues';
import { VenueError, type OwnOrders, type VenueCredentials, type VenueDriver } from '../types';
import { ParadexFeed } from './feed';
import { loadContext, NETWORKS, type ParadexContext } from './rest';
import { parseStarkKey, publicKeyOf } from './signing';
import { ParadexVenue } from './trading';

export const KEY_FIELDS: KeyField[] = [
  {
    name: 'account',
    label: 'Paradex account address',
    hint: 'In the Paradex app, open your account menu (top right) and copy your Paradex address (0x…).',
    placeholder: '0x…',
  },
  {
    name: 'subkey',
    label: 'Subkey private key',
    hint: 'Settings → Key Management → Subkeys → Add New Key, then copy the private key it shows once. Never your main private key.',
    placeholder: '0x…',
    secret: true,
  },
];

const Body = z.object({ account: z.string().trim(), subkey: z.string().trim() });

/** One spelling per address (lower-case, no leading zeros), so the same account always maps to the same ledger. */
export const normalizeAddress = (a: string) => `0x${BigInt(a).toString(16)}`;

/**
 * The key form as credentials: `wallet` the Paradex account (a Starknet address, not the signed-in EVM wallet),
 * `token` the subkey's public key (derived here, so it can never disagree with the secret), `secret` the subkey.
 */
export function credentialsFrom(body: unknown): VenueCredentials {
  const b = Body.safeParse(body);
  if (!b.success) throw new VenueError('rejected', `account and subkey are required (${b.error.issues.map((i) => i.path.join('.') || 'body').join(', ')})`);
  if (!/^0x[0-9a-f]{1,64}$/i.test(b.data.account) || BigInt(b.data.account) === 0n) {
    throw new VenueError('rejected', 'account: not a Paradex address (expected 0x followed by up to 64 hex digits)');
  }
  const secret = parseStarkKey(b.data.subkey, 'subkey');
  return { wallet: normalizeAddress(b.data.account), accountId: 0, token: publicKeyOf(secret), secret };
}

export const createParadexDriver: AdapterFactory = ({ network }) => {
  const cfg = NETWORKS[network];
  let ctx: ParadexContext | null = null;
  let loading: Promise<ParadexContext> | null = null;
  // Loaded once and shared by the feed and every venue. Restart to pick up new tick sizes or fees.
  const context = () =>
    (loading ??= loadContext(cfg).then(
      (c) => (ctx = c),
      (e) => {
        loading = null;
        throw e;
      },
    ));
  const feed = new ParadexFeed(cfg, context);
  // Balances by account, as the venues of this server last saw them. Paradex shows a balance only to a signed-in key,
  // so detectAccount answers from here: the account exists once a key for it has signed in.
  const balances = new Map<string, number>();

  return {
    kind: 'live',
    venue: 'paradex',
    feed,
    keyFields: KEY_FIELDS,
    credentialsFrom: (body: unknown) => credentialsFrom(body),

    async detectAccount(wallet: string) {
      let key: string;
      try {
        key = normalizeAddress(wallet);
      } catch {
        return null;
      }
      const usd = balances.get(key);
      return usd === undefined ? null : { accountId: 0, balanceUsd: usd };
    },

    /**
     * No minimum deposit; the smallest order Paradex takes on the core markets (min_notional, $10 on each) is the floor.
     * Not the largest over every listing, so one odd market cannot raise it for all.
     */
    minDepositUsd() {
      if (!ctx) throw new Error('Paradex context is not loaded yet: await feed.start() first');
      const core = CORE_MARKETS.flatMap((s) => ctx!.markets[s] ?? []);
      return Math.max(...(core.length ? core : [...ctx.bySymbol.values()]).map((m) => m.minNotional));
    },

    open: (creds: VenueCredentials, own?: OwnOrders) =>
      new ParadexVenue({ cfg, context, feed, creds, own, report: (usd) => balances.set(normalizeAddress(creds.wallet), usd) }),
  } satisfies VenueDriver;
};
