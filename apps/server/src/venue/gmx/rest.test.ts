// Offline: GMX's fixed-point units, the symbol -> market mapping and spec parsing from real API responses
// (fixtures.json, Arbitrum One 2026-12-17), and the HTTP client's retry rules.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { HttpError } from './sdk';
import fx from './fixtures.json';
import { GMX_NETWORKS } from './index';
import { contractPrice, fromE30, GmxHttp, parseContext, rawUp, toE30, tokens } from './rest';

afterEach(() => vi.unstubAllGlobals());

const context = () => parseContext(GMX_NETWORKS.mainnet, { markets: fx.markets, tokens: fx.tokens, info: fx.info, tickers: fx.tickers });

it('reads 30-decimal USD and both price formats', () => {
  assert.equal(fromE30('45062796234463542750000000000000000'), 45062.79623446354275); // tickers: USD per whole BTC
  assert.equal(fromE30('-3744438653321120529324000'), -0.000003744438653321120529324); // a per-hour rate
  assert.equal(toE30(1), 10n ** 30n);
  assert.equal(toE30(45062.5), 450625n * 10n ** 29n);
  assert.equal(toE30(0.0024620421), 24620421n * 10n ** 20n);
  for (const x of [45062.79623446354, 0.0072, 1397.279408227223, 654.55526, 1e-7, 2.5e21]) assert.equal(fromE30(toE30(x)), x);
  // Orders and trades write USD per smallest unit: a BTC (8 decimals) execution at $44,957.73.
  assert.equal(contractPrice('449577324909667114727483181', 8), 44957.7324909667114727483181);
  assert.equal(tokens('17655580', 8), 0.1765558);
  assert.equal(rawUp(10.0000001, 6), 10_000_001n); // collateral rounds up, never short
  assert.equal(rawUp(25, 6), 25_000_000n);
});

it('maps Flume symbols to the chosen GMX markets and parses their specs', () => {
  const ctx = context();
  assert.deepEqual(Object.keys(ctx.markets).sort(), ['BTC', 'ETH', 'ZEC']); // only these three are in the fixture
  const btc = ctx.markets.BTC!;
  assert.equal(btc.name, 'BTC/USD [BTC-USDC]');
  assert.equal(btc.address, '0x47c031236e19d024b42f8AE6780E44A573170703');
  assert.deepEqual(btc.index, { address: '0x47904963fc8b2340414262125aF798B9655E58Cd', symbol: 'BTC', decimals: 8 }); // the synthetic index, not WBTC
  assert.equal(btc.collateral.symbol, 'USDC');
  assert.equal(btc.minCollateralUsd, 1);
  assert.deepEqual(btc.spec, {
    sym: 'BTC', marketId: 0x47c03123, priceTick: 0.1, sizeStep: 1e-7, makerFeeBps: 6, takerFeeBps: 6,
    maxLeverage: 200, maintLeverage: 200, fundingIntervalSec: 3600,
  });
  const eth = ctx.markets.ETH!.spec;
  assert.equal(eth.priceTick, 0.01);
  assert.equal(eth.sizeStep, 1e-6);
  // ZEC trades in the USDG pool: collateral USDG, 100x.
  assert.equal(ctx.markets.ZEC!.collateral.symbol, 'USDG');
  assert.equal(ctx.markets.ZEC!.spec.maxLeverage, 100);
  assert.equal(ctx.cash.symbol, 'USDC');
  assert.equal(ctx.byAddress.get('0x2ceeafca180b07c9d1d2f1086f8f59aafd282832')?.sym, 'ZEC');
});

it('leaves out a symbol whose market is missing or disabled, and needs its cash token', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const info = fx.info.map((i) => (i.name.startsWith('ETH') ? { ...i, isDisabled: true } : i));
  const ctx = parseContext(GMX_NETWORKS.mainnet, { markets: fx.markets, tokens: fx.tokens, info, tickers: fx.tickers });
  assert.deepEqual(Object.keys(ctx.markets).sort(), ['BTC', 'ZEC']);
  assert.ok(warn.mock.calls.some(([m]) => String(m).includes('"sym":"ETH"')));
  assert.ok(warn.mock.calls.some(([m]) => String(m).includes('"sym":"SOL"'))); // not in the fixture at all
  assert.throws(() => parseContext({ ...GMX_NETWORKS.mainnet, cash: 'USDT' }, { markets: fx.markets, tokens: fx.tokens, info: fx.info, tickers: fx.tickers }), /no USDT token/);
  warn.mockRestore();
});

it('the network table names a real market for every symbol it lists, and testnet only BTC and ETH', () => {
  assert.equal(Object.keys(GMX_NETWORKS.mainnet.markets).length, 11);
  for (const name of Object.values(GMX_NETWORKS.mainnet.markets)) assert.match(name!, /^[A-Z]+\/USD \[[A-Z]+-(USDC|USDG)\]$/);
  assert.deepEqual(GMX_NETWORKS.testnet.markets, { BTC: 'BTC/USD [BTC-USDC.SG]', ETH: 'ETH/USD [WETH-USDC.SG]' });
});

it('HTTP: repeats array query params, retries reads on 5xx, never retries a submit or a 4xx', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const replies: Response[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return replies.shift()!;
  });
  const http = new GmxHttp('https://arbitrum.gmxapi.io', 2);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  replies.push(json(503, { message: 'CHAIN_READ_UNAVAILABLE' }), json(200, [{ ok: 1 }]));
  vi.useFakeTimers();
  const got = http.fetchJson('/v1/markets/tickers', { query: { addresses: ['0xa', '0xb'], skip: undefined } });
  await vi.advanceTimersByTimeAsync(1_000);
  assert.deepEqual(await got, [{ ok: 1 }]);
  vi.useRealTimers();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://arbitrum.gmxapi.io/v1/markets/tickers?addresses=0xa&addresses=0xb');

  replies.push(json(400, { code: 'INSUFFICIENT_LIQUIDITY', message: 'Insufficient liquidity' }));
  const e = await http.postJson('/v2/orders/txns/prepare', { size: 10n ** 30n }).catch((x) => x);
  assert.ok(e instanceof HttpError && e.statusCode === 400 && e.code === 'INSUFFICIENT_LIQUIDITY');
  assert.equal(calls.at(-1)!.init.body, '{"size":"1000000000000000000000000000000"}'); // bigints go out as decimal strings

  replies.push(json(502, { message: 'bad gateway' }));
  const before = calls.length;
  await assert.rejects(http.postJson('/v2/orders/txns/submit', {}), (x) => x instanceof HttpError && x.statusCode === 502);
  assert.equal(calls.length, before + 1); // a submit that may have landed is never sent twice
});
