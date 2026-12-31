// Offline checks of the driver: the key form, the account lookup over Aster's public JSON-RPC, and the driver's shape.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { VenueError } from '../types';
import { EXCHANGE_INFO, FUNDING_INFO } from './fixtures';
import { createAsterDriver, credentialsFrom } from './index';

const KEY = `0x${'22'.repeat(32)}`;
const AGENT = privateKeyToAccount(KEY as `0x${string}`).address;
const WALLET = '0xabcdefabcdefabcdefabcdefabcdefabcdefabcd';

afterEach(() => vi.unstubAllGlobals());

const refused = (body: unknown, field: RegExp) => assert.throws(() => credentialsFrom(body, WALLET), (e) => e instanceof VenueError && e.code === 'rejected' && field.test(e.message));

it('reads the key form: the main wallet (default: the signed-in one) and the API wallet\'s key', () => {
  assert.deepEqual(credentialsFrom({ agentKey: KEY.slice(2) }, WALLET), { wallet: '0xABcdEFABcdEFabcdEfAbCdefabcdeFABcDEFabCD', accountId: 0, token: AGENT, secret: KEY });
  const other = '0x63DD5aCC6b1aa0f563956C0e534DD30B6dcF7C4e';
  assert.equal(credentialsFrom({ user: ` ${other.toLowerCase()} `, agentKey: ` ${KEY} `, extra: 1 }, WALLET).wallet, other);
  assert.equal(credentialsFrom({ user: '', agentKey: KEY }, WALLET).wallet.toLowerCase(), WALLET);
  refused({}, /^agentKey: /);
  refused({ agentKey: '' }, /^agentKey: is required/);
  refused({ agentKey: 42 }, /^agentKey: /);
  refused({ agentKey: '0x1234' }, /^agentKey: not a private key/);
  refused({ user: 'alice', agentKey: KEY }, /^user: not a wallet address/);
  refused(null, /^agentKey: /);
  // The main wallet's own key can withdraw: never taken.
  refused({ user: AGENT, agentKey: KEY }, /^agentKey: this is the main wallet's own key/);
});

it('driver: a live Aster driver with a two-box key form; detectAccount reads perp balances over the public RPC', async () => {
  // DOGE (no core market) with a $100 minimum order: it does not set the minimum deposit.
  const bigDoge = { ...EXCHANGE_INFO, symbols: EXCHANGE_INFO.symbols.map((s) => s.symbol !== 'DOGEUSDT' ? s : { ...s, filters: s.filters.map((f) => f.filterType === 'MIN_NOTIONAL' ? { ...f, notional: '100' } : f) }) };
  const rpc: unknown[] = [];
  let reply: unknown = null;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.host === 'tapi.asterdex.com') {
      rpc.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(reply), { status: 200 });
    }
    const body = u.pathname.endsWith('/exchangeInfo') ? bigDoge : u.pathname.endsWith('/fundingInfo') ? FUNDING_INFO : null;
    return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
  }));
  const d = await createAsterDriver({ network: 'mainnet' });
  assert.deepEqual([d.kind, d.venue], ['live', 'aster']);
  assert.deepEqual(d.keyFields!.map((f) => [f.name, !!f.secret, !!f.optional]), [['user', false, true], ['agentKey', true, false]]);
  assert.match(d.keyFields![1].hint!, /www\.asterdex\.com\/en\/api-wallet/);
  assert.throws(() => d.minDepositUsd(), /not loaded/);

  // Shapes seen live on 2026-12-17 (aster_getBalance on the docs' demo wallet, and on the zero address).
  reply = { result: { address: WALLET, accountPrivacy: 'disabled', perpAssets: [{ asset: 'USDT', walletBalance: 120.5 }, { asset: 'USDC', walletBalance: 4.5 }, { asset: 'ETH', walletBalance: 0.0008 }], spotAssets: [] }, id: 1, jsonrpc: '2.0' };
  assert.deepEqual(await d.detectAccount(WALLET), { accountId: 0, balanceUsd: 125 });
  assert.deepEqual(rpc[0], { jsonrpc: '2.0', id: 1, method: 'aster_getBalance', params: [WALLET, 'latest'] });
  reply = { result: { address: WALLET, accountPrivacy: 'disabled', perpAssets: [{ asset: 'ETH', walletBalance: 0.0008 }] }, id: 1, jsonrpc: '2.0' };
  assert.deepEqual(await d.detectAccount(WALLET), { accountId: 0, balanceUsd: 0 }); // an account, with no dollar collateral
  reply = { result: { address: WALLET, accountPrivacy: 'enabled' }, id: 1, jsonrpc: '2.0' };
  assert.equal(await d.detectAccount(WALLET), null); // hidden by privacy mode
  reply = { id: 1, jsonrpc: '2.0', error: { code: -32603, message: 'The account does not exist, please open a futures account.' } };
  assert.equal(await d.detectAccount(WALLET), null); // never deposited
  reply = { id: 1, jsonrpc: '2.0', error: { code: -32000, message: 'upstream timeout' } };
  await assert.rejects(d.detectAccount(WALLET), /upstream timeout/);
  assert.equal(d.minDepositUsd(), 5); // the core markets' min notional, once loaded

  const testnet = await createAsterDriver({ network: 'testnet' });
  assert.equal(await testnet.detectAccount(WALLET), null); // no public RPC on testnet, and no session
  assert.match(testnet.keyFields![1].hint!, /asterdex-testnet\.com/);
});
