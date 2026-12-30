// Lighter (Lighter Core, the ZK rollup on Ethereum): the VenueDriver the server opens for venue 'lighter'. Market data
// and paper trading need nothing but the public API. Live trading also needs Lighter's official transaction signer
// (README.md here) and an API key restricted to a market whitelist. Docs: https://docs.lighter.xyz

import type { KeyField } from '@monday/core';
import { z } from 'zod';
import type { AdapterFactory } from '../../venues';
import { VenueError, type OwnOrders, type VenueCredentials, type VenueDriver } from '../types';
import { LighterFeed } from './feed';
import { getJson, LighterApiError, loadContext, type LighterConfig, type LighterContext } from './rest';
import { signerFromEnv, type LighterSigner } from './signer';
import { LighterVenue, type VenueDeps } from './trading';

export const NETWORKS: Record<'mainnet' | 'testnet', LighterConfig> = {
  mainnet: { network: 'mainnet', apiUrl: 'https://mainnet.zklighter.elliot.ai', wsUrl: 'wss://mainnet.zklighter.elliot.ai/stream', chainId: 304 },
  testnet: { network: 'testnet', apiUrl: 'https://api.testnet.lighter.xyz', wsUrl: 'wss://api.testnet.lighter.xyz/stream', chainId: 300 },
};

// The smallest deposit Lighter's app takes from Ethereum mainnet (docs: deposits, transfers and withdrawals).
const MIN_DEPOSIT_USD = 5;
const MAX_ACCOUNT_INDEX = 2 ** 48 - 2; // sub-accounts count down from 2^48 - 2

export const KEY_FIELDS: KeyField[] = [
  { name: 'accountIndex', label: 'Account index', hint: "Your Lighter account's number, shown on app.lighter.xyz. A sub-account has its own.", placeholder: '123456' },
  { name: 'apiKeyIndex', label: 'API key index', hint: 'The slot (4 to 254) the API key is registered at on that account.', placeholder: '4' },
  {
    name: 'apiKeyPrivateKey', label: 'API key private key', secret: true, placeholder: '0x…',
    hint: 'Restrict the key to the markets Flume should trade first (setApiKeyRestrictions, up to 16): Flume refuses a key that can withdraw, and trades only those markets.',
  },
];

const whole = (min: number, max: number) =>
  z.preprocess((v) => (typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : v), z.number().int().min(min).max(max));

const KeyBody = z.object({
  accountIndex: whole(0, MAX_ACCOUNT_INDEX),
  // 0-3 belong to Lighter's own apps.
  apiKeyIndex: whole(4, 254),
  // ECDSA keys are 32 bytes, ECgFp5 Schnorr keys 40.
  apiKeyPrivateKey: z.string().trim().regex(/^(0x)?([0-9a-fA-F]{64}|[0-9a-fA-F]{80})$/, 'must be the hex private key Lighter generated (64 or 80 hex digits)'),
});

const PROBLEMS: Record<string, string> = {
  accountIndex: 'Account index must be a whole number (your Lighter account index).',
  apiKeyIndex: 'API key index must be a whole number from 4 to 254.',
  apiKeyPrivateKey: 'API key private key must be the hex private key Lighter generated (64 or 80 hex digits).',
};

/**
 * The onboarding form as credentials: `wallet` the signed-in wallet (connect() checks it owns the account),
 * `accountId` the account index, `token` the API key index, `secret` the API key's private key.
 */
export function credentialsFrom(body: unknown, wallet: string): VenueCredentials {
  const r = KeyBody.safeParse(body);
  if (!r.success) {
    const field = String(r.error.issues[0]?.path[0] ?? '');
    throw new VenueError('rejected', PROBLEMS[field] ?? `Lighter key: ${r.error.issues[0]?.message ?? 'invalid'}`);
  }
  return { wallet, accountId: r.data.accountIndex, token: String(r.data.apiKeyIndex), secret: r.data.apiKeyPrivateKey };
}

export const createLighterDriver: AdapterFactory = ({ network }) => lighterDriver(NETWORKS[network]);

/** `signer` is LIGHTER_SIGNER_WASM's by default; tests and the smoke run pass their own. */
export function lighterDriver(cfg: LighterConfig, signer: () => Promise<LighterSigner> = signerFromEnv, connect?: VenueDeps['connect']): VenueDriver {
  let loading: Promise<LighterContext> | null = null;
  // Loaded once and shared by the feed and every venue. Not refreshed: a restart picks up new markets or decimals.
  const context = () =>
    (loading ??= loadContext(cfg).catch((e) => {
      loading = null;
      throw e;
    }));
  const feed = new LighterFeed(cfg, context, connect);

  return {
    kind: 'live',
    venue: 'lighter',
    feed,
    keyFields: KEY_FIELDS,
    credentialsFrom,

    /**
     * The wallet's Lighter account: the one at `accountId` when it is the wallet's, else its master account (the first
     * one accountsByL1Address lists). Public: no key needed.
     */
    async detectAccount(wallet: string, accountId?: number) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(wallet)) return null;
      const r = await getJson(`${cfg.apiUrl}/api/v1/accountsByL1Address?l1_address=${wallet}`).catch((e) => {
        if (e instanceof LighterApiError && e.code === 21100) return null; // no account
        throw e;
      });
      const accounts = (r?.sub_accounts ?? []) as { index: number; account_type?: number; collateral?: string }[];
      const a = accounts.find((x) => x.index === accountId) ?? accounts.find((x) => x.account_type === 0) ?? accounts[0];
      return a ? { accountId: a.index, balanceUsd: Number(a.collateral ?? 0) } : null;
    },

    minDepositUsd: () => MIN_DEPOSIT_USD,

    open: (creds: VenueCredentials, own?: OwnOrders) => new LighterVenue(cfg, context, feed, creds, own, { signer, connect }),
  };
}
