// Offline: the key form, endpoint overrides, account lookup over the public API, and the shared context.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { VenueError } from '../types';
import type { Node } from './chain';
import address from './fixtures/address.json';
import marketsJson from './fixtures/markets.json';
import { configFor, credentialsFrom, dydxDriver, KEY_FIELDS, loadContext, NETWORKS } from './index';

afterEach(() => vi.unstubAllGlobals());

const KEY = 'e92a6595c934c991d3b3e987ea9b3125bf61a076deab3a9cb519787b7b3e8d77';
const ADDRESS = 'dydx1fxu2ndxwju2evh28js0cflkxn5wxzvlhw4gec5';

it('reads exactly the key fields, and names the field that is wrong', () => {
  assert.deepEqual(KEY_FIELDS.map((f) => f.name), ['address', 'authenticatorId', 'key', 'subaccount']);
  assert.ok(KEY_FIELDS.every((f) => f.label && f.hint));
  assert.deepEqual(KEY_FIELDS.filter((f) => f.secret).map((f) => f.name), ['key']);
  assert.deepEqual(credentialsFrom({ address: ` ${ADDRESS} `, authenticatorId: '12', key: `0x${KEY.toUpperCase()}` }), { wallet: ADDRESS, accountId: 0, token: '12', secret: KEY });
  assert.deepEqual(credentialsFrom({ address: ADDRESS, authenticatorId: 3, key: KEY, subaccount: '2' }).accountId, 2);
  const bad: [object, RegExp][] = [
    [{ authenticatorId: '1', key: KEY }, /dYdX address/],
    [{ address: '0xabc', authenticatorId: '1', key: KEY }, /dYdX address/],
    [{ address: ADDRESS, authenticatorId: 'one', key: KEY }, /Authenticator ID/],
    [{ address: ADDRESS, authenticatorId: '1', key: 'abc' }, /private key/],
    [{ address: ADDRESS, authenticatorId: '1', key: KEY, subaccount: 128 }, /Subaccount/], // isolated subaccounts start at 128
    [null as never, /dYdX/],
  ];
  for (const [body, why] of bad) assert.throws(() => credentialsFrom(body), (e) => e instanceof VenueError && e.code === 'rejected' && why.test(e.message));
});

it('takes endpoint overrides from the environment', () => {
  assert.deepEqual(configFor('testnet', {}), NETWORKS.testnet);
  const c = configFor('mainnet', { DYDX_INDEXER_URL: 'https://idx/v4', DYDX_WS_URL: 'wss://idx/v4/ws', DYDX_RPC_URLS: 'https://a, https://b' });
  assert.deepEqual([c.indexerUrl, c.wsUrl, c.rpcUrls, c.chainId], ['https://idx/v4', 'wss://idx/v4/ws', ['https://a', 'https://b'], 'dydx-mainnet-1']);
});

const deadNode = { params: async () => { throw new Error('connect ETIMEDOUT'); } } as unknown as Node;

it('looks the address up on the indexer: lowest subaccount, cash balance; anything else is no account', async () => {
  const urls: string[] = [];
  const withLong = structuredClone(address) as any;
  withLong.subaccounts[0].assetPositions = { USDC: { size: '550', symbol: 'USDC', side: 'LONG', assetId: '0', subaccountNumber: 0 } };
  withLong.subaccounts[0].openPerpetualPositions = { 'BTC-USD': { market: 'BTC-USD', status: 'OPEN', side: 'LONG', size: '0.01', entryPrice: '45000' } };
  vi.stubGlobal('fetch', async (u: string) => {
    urls.push(u);
    return u.includes(ADDRESS) ? new Response(JSON.stringify(withLong)) : new Response('{"errors":[{"msg":"No subaccounts found"}]}', { status: 404 });
  });
  const d = dydxDriver(NETWORKS.mainnet, () => deadNode);
  assert.deepEqual(await d.detectAccount(ADDRESS), { accountId: 0, balanceUsd: 1_000 });
  assert.equal(await d.detectAccount('dydx10d07y265gmmuvt4z0w9aw880jnsr700jnmapky'), null);
  assert.equal(await d.detectAccount('0x0000000000000000000000000000000000000000'), null); // an EVM wallet is not a dYdX account
  assert.deepEqual(urls, [`https://indexer.dydx.trade/v4/addresses/${ADDRESS}`, 'https://indexer.dydx.trade/v4/addresses/dydx10d07y265gmmuvt4z0w9aw880jnsr700jnmapky']);
  assert.equal(d.kind, 'live');
  assert.equal(d.venue, 'dydx');
  assert.throws(() => d.minDepositUsd(), /not loaded/);
});

it("loads markets from the indexer and the chain's parameters from a node, falling back when no node answers", async () => {
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(marketsJson)));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const c = await loadContext(NETWORKS.mainnet, () => deadNode);
  assert.deepEqual(Object.keys(c.markets), ['BTC', 'ETH', 'SOL', 'HYPE', 'NEAR', 'DOGE', 'WIF']);
  assert.equal(c.byClob.get(1)?.sym, 'ETH');
  assert.deepEqual(c.params, { makerFeeBps: 1, takerFeeBps: 5, minDepositUsd: 20, statefulLimits: [[100, 50]] });
  assert.match(String(warn.mock.calls[0][0]), /ETIMEDOUT/);
  const live = await loadContext(NETWORKS.mainnet, () => ({ params: async () => ({ makerFeeBps: 0.5, takerFeeBps: 4, minDepositUsd: 25, statefulLimits: [] }) }) as unknown as Node);
  assert.equal(live.params.minDepositUsd, 25);
  warn.mockRestore();
});
