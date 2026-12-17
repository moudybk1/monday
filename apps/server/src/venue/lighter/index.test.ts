// Offline: market specs from real orderBookDetails / feeTiers responses (fixtures/, mainnet 2026-12-17), the error
// map, the key form and the public account lookup.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { VenueError } from '../types';
import details from './fixtures/orderBookDetails.json';
import feeTiers from './fixtures/feeTiers.json';
import byL1 from './fixtures/accountsByL1Address.json';
import { credentialsFrom, KEY_FIELDS, lighterDriver, NETWORKS } from './index';
import { parseMarkets, parseTiers, tierOf, venueErrorOf, type LighterContext } from './rest';

afterEach(() => vi.unstubAllGlobals());

const tiers = parseTiers(feeTiers);
const ctx: LighterContext = { ...parseMarkets(details, tiers), tiers };

it("maps Lighter's markets onto Flume's symbols, in human units", () => {
  // The fixture holds BTC, ETH, PUMP, NEAR, LITE (not a Flume market) and RESOLV (inactive).
  assert.deepEqual(Object.keys(ctx.markets).sort(), ['BTC', 'ETH', 'NEAR', 'PUMP']);
  assert.deepEqual(ctx.markets.BTC!.spec, {
    sym: 'BTC', marketId: 1, priceTick: 0.1, sizeStep: 0.00001,
    makerFeeBps: 0.4, takerFeeBps: 1, // Plus: 40 / 100 ticks
    maxLeverage: 50, maintLeverage: 83.33, // min IMF 200, maintenance 120 (of 10,000)
    fundingIntervalSec: 3600,
    minNotionalUsd: 10,
  });
  assert.equal(ctx.markets.BTC!.px, 10);
  assert.equal(ctx.markets.BTC!.sz, 1e5);
  assert.deepEqual([ctx.markets.BTC!.minBase, ctx.markets.BTC!.minQuote], [0.00007, 10]);
  assert.deepEqual([ctx.markets.ETH!.id, ctx.markets.ETH!.spec.priceTick, ctx.markets.ETH!.spec.sizeStep], [0, 0.01, 0.0001]);
  assert.deepEqual([ctx.markets.PUMP!.spec.sizeStep, ctx.markets.PUMP!.spec.priceTick, ctx.markets.PUMP!.minBase], [1, 0.000001, 1500]);
  assert.equal(ctx.markets.NEAR!.spec.maxLeverage, 15.01); // IMF 666
  assert.equal(ctx.byId.get(45)?.spec.sym, 'PUMP');
});

it('reads the account tier by its full name, then its family, then falls back to Standard', () => {
  assert.deepEqual(tierOf(ctx, 'advanced_3'), { makerTicks: 36, takerTicks: 252, txPerMin: 7000 });
  assert.deepEqual(tierOf(ctx, 'plus'), { makerTicks: 40, takerTicks: 100, txPerMin: 4000 });
  assert.deepEqual(tierOf(ctx, 'premium'), tierOf(ctx, 'advanced')); // the tier's former name
  assert.deepEqual(tierOf(ctx, 'standard'), { makerTicks: 0, takerTicks: 0, txPerMin: 40 });
  assert.equal(tierOf(ctx, undefined).txPerMin, 40);
});

it("maps Lighter's error codes onto VenueError codes", () => {
  const code = (c: number, live = false) => venueErrorOf(c, 'x', live).code;
  assert.equal(code(21120), 'bad_signature'); // invalid signature on a fresh key
  assert.equal(code(21120, true), 'revoked'); // ... on a key that worked this session
  assert.equal(code(20013), 'bad_signature');
  assert.equal(code(71001), 'revoked'); // key expired
  assert.equal(code(71006), 'revoked'); // IP not in the key's whitelist
  assert.equal(code(23000), 'rate_limited');
  assert.equal(code(429), 'rate_limited');
  assert.equal(code(21100), 'no_account');
  assert.equal(code(52001), 'fatal');
  for (const c of [21739, 21734, 21728, 71002, 71003, 52002]) assert.equal(code(c), 'rejected');
  assert.match(venueErrorOf(71002, 'api key is not allowed to trade this market').message, /market whitelist/);
});

it('reads the key form strictly and names the field that is wrong', () => {
  const key = 'ab'.repeat(40);
  assert.deepEqual(credentialsFrom({ accountIndex: '281474976699106', apiKeyIndex: 4, apiKeyPrivateKey: ` 0x${key} ` }, '0xW'), {
    wallet: '0xW', accountId: 281474976699106, token: '4', secret: `0x${key}`,
  });
  assert.equal(credentialsFrom({ accountIndex: 7, apiKeyIndex: '254', apiKeyPrivateKey: 'cd'.repeat(32) }, '0xW').token, '254'); // 32-byte ECDSA key
  const bad = (body: unknown, field: RegExp) =>
    assert.throws(() => credentialsFrom(body, '0xW'), (e) => e instanceof VenueError && e.code === 'rejected' && field.test(e.message));
  bad({ accountIndex: 7, apiKeyIndex: 3, apiKeyPrivateKey: key }, /API key index/); // 0-3 are Lighter's own
  bad({ accountIndex: 7, apiKeyIndex: 255, apiKeyPrivateKey: key }, /API key index/);
  bad({ accountIndex: '', apiKeyIndex: 4, apiKeyPrivateKey: key }, /Account index/);
  bad({ accountIndex: -1, apiKeyIndex: 4, apiKeyPrivateKey: key }, /Account index/);
  bad({ accountIndex: 7, apiKeyIndex: 4, apiKeyPrivateKey: 'ro:7:single:1799999999:abcd' }, /private key/); // a read-only token
  bad({ accountIndex: 7, apiKeyIndex: 4 }, /private key/);
  // The form's boxes are exactly what credentialsFrom reads; only the private key is secret.
  assert.deepEqual(KEY_FIELDS.map((f) => [f.name, !!f.secret]), [['accountIndex', false], ['apiKeyIndex', false], ['apiKeyPrivateKey', true]]);
});

it("detects a wallet's account from the public lookup: the one asked for, else the master", async () => {
  const urls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    urls.push(url);
    return url.includes('0x00000000000000000000000000000000000000ab')
      ? new Response(JSON.stringify({ code: 21100, message: 'account not found' }), { status: 400 })
      : new Response(JSON.stringify(byL1));
  });
  const d = lighterDriver(NETWORKS.mainnet, async () => { throw new Error('unused'); });
  const owner = '0x478686468057D9873E8718083D40d2927b12F91A';
  assert.deepEqual(await d.detectAccount(owner), { accountId: 10, balanceUsd: 1945.003244 });
  assert.deepEqual(await (d.detectAccount as (w: string, a?: number) => Promise<unknown>)(owner, 281474976699106), { accountId: 281474976699106, balanceUsd: 0.001997 });
  assert.equal(await d.detectAccount('0x00000000000000000000000000000000000000ab'), null);
  assert.equal(await d.detectAccount('not-an-address'), null);
  assert.equal(urls.length, 3);
  assert.ok(urls[0].startsWith('https://mainnet.zklighter.elliot.ai/api/v1/accountsByL1Address?l1_address='));
  assert.equal(d.minDepositUsd(), 5);
  assert.deepEqual([d.kind, d.venue], ['live', 'lighter']);
});

it("one malformed market elsewhere on Lighter does not stop Flume's markets from loading", () => {
  const odd = { ...details.order_book_details.find((m) => m.symbol === 'LITE')!, min_initial_margin_fraction: 0, maintenance_margin_fraction: 0 };
  const broken = { ...details.order_book_details.find((m) => m.symbol === 'NEAR')!, min_initial_margin_fraction: 0 };
  const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const r = parseMarkets({ code: 200, order_book_details: [...details.order_book_details.filter((m) => m.symbol !== 'NEAR'), odd, broken] }, tiers);
  assert.deepEqual(Object.keys(r.markets).sort(), ['BTC', 'ETH', 'PUMP']); // NEAR's own details are unusable: skipped, and said so
  assert.equal(spy.mock.calls.length, 1);
  spy.mockRestore();
});
