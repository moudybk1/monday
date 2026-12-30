// Live Aster adapter (Futures V3): the VenueDriver for venue 'aster'. Docs: https://asterdex.github.io/aster-api-website/
//
// The key is an agent (API wallet) the user's main wallet approved with perps trading on and withdrawals off. It maps
// onto VenueCredentials as: wallet = the main wallet (Aster's `user`), accountId = 0 (Aster has no account index),
// token = the agent's address (`signer`), secret = the agent's private key.

import { CORE_MARKETS, type KeyField } from '@monday/core';
import { getAddress, isAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';
import type { AdapterFactory } from '../../venues';
import { VenueError, type OwnOrders, type VenueCredentials, type VenueDriver } from '../types';
import { AsterFeed } from './feed';
import { ASTER, loadContext, normalizeKey, type AsterConfig, type AsterContext } from './rest';
import { AsterVenue } from './trading';

const keyFields = (cfg: AsterConfig): KeyField[] => [
  {
    name: 'user', label: 'Aster wallet address', placeholder: '0x…', optional: true,
    hint: 'The main wallet you deposited to Aster with. Leave it empty if it is the wallet you signed in with.',
  },
  {
    name: 'agentKey', label: 'API wallet private key', placeholder: '0x…', secret: true,
    hint: `Create an API wallet at ${cfg.apiWalletUrl} with perps trading on and withdrawals off, then paste its private key.`,
  },
];

const Body = z.object({ user: z.string().trim().optional(), agentKey: z.string().trim().min(1, 'is required') });

/** The key form as credentials. Throws VenueError 'rejected' naming the field that is wrong. */
export function credentialsFrom(body: unknown, wallet: string): VenueCredentials {
  const r = Body.safeParse(body);
  if (!r.success) {
    const issue = r.error.issues[0];
    throw new VenueError('rejected', `${String(issue?.path[0] ?? 'agentKey')}: ${issue?.message ?? 'invalid'}`);
  }
  const user = r.data.user || wallet;
  if (!isAddress(user, { strict: false })) throw new VenueError('rejected', 'user: not a wallet address (0x followed by 40 hex characters).');
  const key = normalizeKey(r.data.agentKey);
  if (!key) throw new VenueError('rejected', 'agentKey: not a private key (expected 64 hex characters).');
  const agent = privateKeyToAccount(key).address;
  // The main wallet's own key can withdraw. Flume never holds one.
  if (agent.toLowerCase() === user.toLowerCase()) {
    throw new VenueError('rejected', 'agentKey: this is the main wallet\'s own key, which can withdraw. Create an API wallet and paste its key instead.');
  }
  return { wallet: getAddress(user), accountId: 0, token: agent, secret: key };
}

const Balance = z.object({
  result: z.object({ perpAssets: z.array(z.object({ asset: z.string(), walletBalance: z.coerce.number() })).optional() }).optional(),
  error: z.object({ code: z.number().optional(), message: z.string() }).optional(),
});

export const createAsterDriver: AdapterFactory = ({ network }) => {
  const cfg = ASTER[network];
  let ctx: AsterContext | null = null;
  let loading: Promise<AsterContext> | null = null;
  // Loaded once and shared by the feed and every session. Restart the server if Aster changes a tick or a step.
  const context = () =>
    (loading ??= loadContext(cfg).then(
      (c) => (ctx = c),
      (e) => {
        loading = null;
        throw e;
      },
    ));
  const feed = new AsterFeed(cfg, context);
  const sessions = new Set<AsterVenue>();

  return {
    kind: 'live',
    venue: 'aster',
    feed,
    keyFields: keyFields(cfg),
    credentialsFrom,

    /**
     * A wallet with collateral on Aster. A connected session of the wallet knows best (it also sees through Aster's
     * privacy mode); otherwise the public JSON-RPC (mainnet only) reads its perp balances. Nothing visible: null.
     */
    async detectAccount(wallet: string) {
      for (const v of sessions) {
        if (v.connected() && v.wallet.toLowerCase() === wallet.toLowerCase()) return { accountId: 0, balanceUsd: v.account().balanceUsd };
      }
      if (!cfg.rpcUrl) return null;
      const res = await fetch(cfg.rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'aster_getBalance', params: [wallet, 'latest'] }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`Aster aster_getBalance -> ${res.status}`);
      const r = Balance.parse(await res.json());
      // A wallet that never deposited is an error here (seen live: -32603 "The account does not exist, please open a
      // futures account."); any other error is the RPC's, not an answer.
      if (r.error) {
        if (/not exist/i.test(r.error.message)) return null;
        throw new Error(`Aster aster_getBalance: ${r.error.message}`);
      }
      const assets = r.result?.perpAssets ?? [];
      if (!assets.length) return null;
      const stable = (await context()).stable;
      return { accountId: 0, balanceUsd: assets.reduce((s, a) => s + (stable.has(a.asset) ? a.walletBalance : 0), 0) };
    },

    /**
     * Aster has no account minimum: any deposit opens the API, and the smallest order is a market's min notional. The
     * core markets' largest (one odd listing among hundreds must not raise it), or every market's smallest without them.
     */
    minDepositUsd() {
      const c = ctx;
      if (!c) throw new Error('Aster context is not loaded yet: await feed.start() first');
      const core = CORE_MARKETS.flatMap((sym) => c.markets[sym]?.minNotional ?? []);
      return core.length ? Math.max(...core) : Math.min(...[...c.bySymbol.values()].map((m) => m.minNotional));
    },

    open(creds: VenueCredentials, own?: OwnOrders) {
      const v = new AsterVenue(cfg, context, feed, creds, own, () => sessions.delete(v));
      sessions.add(v);
      return v;
    },
  } satisfies VenueDriver;
};
