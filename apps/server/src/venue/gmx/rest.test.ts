// Offline: GMX's fixed-point units, the market list (one pool per index token) and spec parsing from real API responses
// (fixtures.json, Arbitrum One 2026-12-17 and -18), and the HTTP client's retry rules.

import assert from 'node:assert/strict';
import { symId } from '@monday/core';
import { afterEach, it, vi } from 'vitest';
import { HttpError, type IHttp } from './sdk';
import fx from './fixtures.json';
import { GMX_NETWORKS } from './index';
import { contractPrice, fromE30, GmxHttp, loadContext, parseContext, rawUp, toE30, tokens } from './rest';

afterEach(() => vi.unstubAllGlobals());

const context = (o: { info?: typeof fx.info; tickers?: typeof fx.tickers } = {}) =>
  parseContext(GMX_NETWORKS.mainnet, { markets: fx.markets, tokens: fx.tokens, info: o.info ?? fx.info, tickers: o.tickers ?? fx.tickers });
const address = (name: string) => fx.markets.find((m) => m.symbol === name)!.marketTokenAddress;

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

it('lists every listed perp by its index token, and parses their specs', () => {
  const ctx = context();
  // BTC, ETH and ZEC (core), kPEPE and GMX (not): the fixture's markets. The swap-only pool is no market.
  assert.deepEqual(Object.keys(ctx.markets).sort(), ['BTC', 'ETH', 'GMX', 'PEPE', 'ZEC']);
  assert.equal(ctx.byAddress.has(address('SWAP-ONLY [USDC-USDG]').toLowerCase()), false);
  const btc = ctx.markets.BTC!;
  assert.equal(btc.name, 'BTC/USD [BTC-USDC]');
  assert.equal(btc.address, '0x47c031236e19d024b42f8AE6780E44A573170703');
  assert.deepEqual(btc.index, { address: '0x47904963fc8b2340414262125aF798B9655E58Cd', symbol: 'BTC', decimals: 8 }); // the synthetic index, not WBTC
  assert.equal(btc.collateral.symbol, 'USDC');
  assert.equal(btc.minCollateralUsd, 1);
  assert.deepEqual(btc.spec, {
    sym: 'BTC', marketId: symId('BTC'), priceTick: 0.1, sizeStep: 1e-7, makerFeeBps: 6, takerFeeBps: 6,
    maxLeverage: 200, maintLeverage: 200, fundingIntervalSec: 3600,
  });
  // ETH's index token is WETH, named for the asset it wraps.
  const eth = ctx.markets.ETH!;
  assert.deepEqual([eth.index.symbol, eth.spec.sym, eth.spec.priceTick, eth.spec.sizeStep], ['WETH', 'ETH', 0.01, 1e-6]);
  // ZEC trades in the USDG pool: collateral USDG, 100x.
  assert.equal(ctx.markets.ZEC!.collateral.symbol, 'USDG');
  assert.equal(ctx.markets.ZEC!.spec.maxLeverage, 100);
  // GMX's kPEPE is PEPE's index token, priced per PEPE: a fraction of a cent, sized in thousands.
  const pepe = ctx.markets.PEPE!;
  assert.deepEqual([pepe.index.symbol, pepe.index.decimals, pepe.spec.marketId, pepe.spec.priceTick, pepe.spec.sizeStep, pepe.spec.maxLeverage], ['PEPE', 18, symId('PEPE'), 1e-11, 1000, 100]);
  assert.equal(ctx.cash.symbol, 'USDC');
  assert.equal(ctx.byAddress.get('0x2ceeafca180b07c9d1d2f1086f8f59aafd282832')?.sym, 'ZEC');
});

it('picks one pool per index token: the stablecoin pool with the most open interest; the others still map to it', () => {
  const ctx = context();
  // kPEPE: [WETH-USDC] holds 5.4e26 PEPE of open interest, [USDG-USDG] 4.5e26 in a pool 17 times deeper, [PEPE-USDC] 1.1e26.
  assert.equal(ctx.markets.PEPE!.name, 'kPEPE/USD [WETH-USDC]');
  assert.equal(ctx.markets.PEPE!.collateral.symbol, 'USDC');
  // GMX: [GMX-GMX] has eight times the interest, but its collateral is GMX itself.
  assert.equal(ctx.markets.GMX!.name, 'GMX/USD [GMX-USDC]');
  // Every pool of those tokens maps to the symbol, for positions held in them.
  for (const name of ['kPEPE/USD [USDG-USDG]', 'kPEPE/USD [PEPE-USDC]', 'GMX/USD [GMX-GMX]']) {
    const m = ctx.byAddress.get(address(name).toLowerCase())!;
    assert.deepEqual([m.name, m.sym], [name, name.startsWith('k') ? 'PEPE' : 'GMX']);
  }
  assert.equal(ctx.byAddress.get(address('GMX/USD [GMX-GMX]').toLowerCase())!.collateral.symbol, 'GMX');
  assert.equal(ctx.byAddress.size, 8);

  // Ties: the larger pool, then the lower market token address.
  const usdg = address('kPEPE/USD [USDG-USDG]');
  const level = (t: (typeof fx.tickers)[number]) => (t.symbol.startsWith('kPEPE') ? { ...t, longInterestInTokens: '1', shortInterestInTokens: '1' } : t);
  assert.equal(context({ tickers: fx.tickers.map(level) }).markets.PEPE!.address, usdg); // $282k against $55k and $16k
  const flat = fx.tickers.map((t) => ({ ...level(t), poolAmountLongUsd: '0', poolAmountShortUsd: '0' }));
  const lowest = ['kPEPE/USD [USDG-USDG]', 'kPEPE/USD [WETH-USDC]', 'kPEPE/USD [PEPE-USDC]'].map(address).sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1))[0];
  assert.equal(context({ tickers: flat }).markets.PEPE!.address, lowest);
  assert.equal(context({ tickers: [...flat].reverse() }).markets.PEPE!.address, lowest); // whatever order the API lists them in
});

it('leaves out disabled markets and a token with no stablecoin pool, and needs its cash token', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const disable = (...names: string[]) => fx.info.map((i) => (names.includes(i.name) ? { ...i, isDisabled: true } : i));
  assert.deepEqual(Object.keys(context({ info: disable('ETH/USD [WETH-USDC]') }).markets).sort(), ['BTC', 'GMX', 'PEPE', 'ZEC']);
  // The picked pool disabled: the next one by interest; a disabled pool is not mapped at all.
  const ctx = context({ info: disable('kPEPE/USD [WETH-USDC]') });
  assert.equal(ctx.markets.PEPE!.name, 'kPEPE/USD [USDG-USDG]');
  assert.equal(ctx.byAddress.has(address('kPEPE/USD [WETH-USDC]').toLowerCase()), false);
  // GMX with only its GMX-collateral pool left: not offered.
  assert.equal(context({ info: disable('GMX/USD [GMX-USDC]') }).markets.GMX, undefined);
  assert.ok(warn.mock.calls.some(([m]) => String(m).includes('"event":"no_stable_pool","sym":"GMX"')));
  // A market whose ticker is missing is skipped, and said so.
  assert.equal(context({ tickers: fx.tickers.filter((t) => !t.symbol.startsWith('ZEC')) }).markets.ZEC, undefined);
  assert.ok(warn.mock.calls.some(([m]) => String(m).includes('"market":"ZEC/USD [USDG-USDG]"')));
  assert.throws(() => parseContext({ ...GMX_NETWORKS.mainnet, cash: 'USDT' }, { markets: fx.markets, tokens: fx.tokens, info: fx.info, tickers: fx.tickers }), /no USDT token/);
  warn.mockRestore();
});

it('loads the context from four public calls, every market\'s tickers in one', async () => {
  const calls: { path: string; query: unknown }[] = [];
  const replies: Record<string, unknown> = { '/v1/markets': fx.markets, '/v1/tokens/info': fx.tokens, '/v1/markets/info': fx.info, '/v1/markets/tickers': fx.tickers };
  const http: IHttp = {
    url: 'https://arbitrum.gmxapi.io',
    fetchJson: async (path: string, opts?: { query?: unknown }) => (calls.push({ path, query: opts?.query }), replies[path] as never),
    postJson: () => Promise.reject(new Error('no posts')),
  };
  const ctx = await loadContext(GMX_NETWORKS.mainnet, http);
  assert.deepEqual(calls.map((c) => c.path).sort(), Object.keys(replies).sort());
  assert.ok(calls.every((c) => c.query === undefined));
  assert.equal(Object.keys(ctx.markets).length, 5);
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
