// Offline: a GMX account replayed from real API responses (fixtures.json: a BTC short with its take profit, and real
// executed trades) through a scripted GMX API and chain. The SDK runs for real: it fetches the subaccount status,
// prepares, validates and signs the typed data with the subaccount key, and submits.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { encodeAbiParameters, keccak256, recoverTypedDataAddress, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { VenueError, type MarketSnapshot, type VenueFill } from '../types';
import type { SubaccountState, WalletState } from './chain';
import fx from './fixtures.json';
import { credentialsFrom, GMX_NETWORKS, KEY_FIELDS } from './index';
import { parseContext, rawUp, toE30 } from './rest';
import { getContract, HttpError, PrivateKeySigner, subaccountListKey, type IHttp } from './sdk';
import { GmxVenue, RESERVED_ACTIONS, type RawTrade } from './trading';

// Hardhat's first well-known test key and its published address: a fixed vector for derivation and signing.
const SUB_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const SUB = '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266';
const ACCOUNT = fx.account; // a live BTC short with a take profit, read 2026-12-17
const USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831';
const USDG = '0x004b506865409877c9fa29bfb1eba929984b9bbc';
const TP_KEY = fx.orders[0].key;
const POSITION = fx.positions[0];

const vens: GmxVenue[] = [];
afterEach(() => {
  for (const v of vens.splice(0)) v.close();
  vi.restoreAllMocks();
});

const TYPED_DATA = {
  domain: { name: 'GmxBaseGelatoRelayRouter', version: '1', chainId: 42161, verifyingContract: getContract(42161, 'SubaccountGelatoRelayRouter') },
  types: { Batch: [{ name: 'account', type: 'address' }, { name: 'nonce', type: 'uint256' }] },
  primaryType: 'Batch',
  message: { account: ACCOUNT, nonce: 7, createOrderParamsList: [{ addresses: { receiver: ACCOUNT, cancellationReceiver: '0x0000000000000000000000000000000000000000' } }] },
};

/** GMX's API as the SDK and the venue call it, answering from fixtures and recording every POST. */
class Api implements IHttp {
  url = 'https://arbitrum.gmxapi.io';
  orders: any[] = fx.orders;
  positions: any[] = fx.positions;
  trades: RawTrade[] = [];
  posts: { path: string; body: any }[] = [];
  typedData: any = TYPED_DATA;
  prepareError: unknown = null;
  prepared: any = {}; // what else the prepare answer carries
  submit: any = { status: 'relay_accepted' };
  statuses: any[] = [];
  subStatus = { active: true, maxAllowedCount: '100', currentActionsCount: '10', remainingActions: '90', expiresAt: String(Math.floor(Date.now() / 1000) + 86_400), approvalNonce: '1', multichainApprovalNonce: '0', integrationId: null };
  private n = 0;
  async fetchJson(path: string): Promise<any> {
    if (path === '/v1/orders') return this.orders;
    if (path === '/v1/positions') return this.positions;
    if (path === '/v1/trades') return { trades: [...this.trades].reverse(), nextCursor: null, hasMore: false };
    throw new Error(`unexpected GET ${path}`);
  }
  async postJson(path: string, body: any, opts?: { transform?: (r: any) => any }): Promise<any> {
    this.posts.push({ path, body });
    if (path === '/v2/subaccounts/status') return this.subStatus;
    if (path.endsWith('/prepare')) {
      if (this.prepareError) throw this.prepareError;
      const r = { requestId: `req-${++this.n}`, mode: 'express', payloadType: 'typed-data', payload: { typedData: this.typedData, batchParams: { b: 1 }, relayParams: { r: 1 } }, ...this.prepared };
      return opts?.transform ? opts.transform(r) : r;
    }
    if (path === '/v2/orders/txns/submit') return { requestId: body.requestId, ...this.submit };
    if (path === '/v2/orders/txns/status') return { requestId: body.requestId, ...(this.statuses.length > 1 ? this.statuses.shift() : this.statuses[0]) };
    throw new Error(`unexpected POST ${path}`);
  }
  bodies(path: string) {
    return this.posts.filter((p) => p.path === path).map((p) => p.body);
  }
}

const snap = (bid: number, ask: number): MarketSnapshot => ({ sym: 'BTC', mark: (bid + ask) / 2, oracle: (bid + ask) / 2, mid: (bid + ask) / 2, bestBid: bid, bestAsk: ask, bids: [], asks: [], fundingRate: 0, openInterest: 0, updatedAt: Date.now() });
const SNAPS: Record<string, MarketSnapshot> = { BTC: snap(45050.561, 45053.551), ETH: snap(1397.2, 1397.4), ZEC: snap(655.6, 655.8), PEPE: snap(0.0000039, 0.00000391), GMX: snap(7.01, 7.02) };
const market = (name: string) => fx.markets.find((m) => m.symbol === name)!;

function setup(o: { sub?: Partial<SubaccountState>; wallet?: Partial<Record<'usdc' | 'usdg', bigint>>; allowance?: bigint; chainDown?: boolean } = {}) {
  const api = new Api();
  const ctx = parseContext(GMX_NETWORKS.mainnet, { markets: fx.markets, tokens: fx.tokens, info: fx.info, tickers: fx.tickers });
  const sub: SubaccountState = { listed: true, expiresAt: Math.floor(Date.now() / 1000) + 86_400, maxAllowed: 100n, used: 10n, ...o.sub };
  const wallet = (): WalletState => ({
    balances: new Map([[USDC, o.wallet?.usdc ?? 1_000_000_000n], [USDG, o.wallet?.usdg ?? 0n]]),
    allowances: new Map([[USDC, o.allowance ?? 2n ** 255n], [USDG, o.allowance ?? 2n ** 255n]]),
  });
  const chain = {
    subaccount: async () => {
      if (o.chainDown) throw new Error('rpc down');
      return { ...sub };
    },
    wallet: async () => wallet(),
  };
  const v = new GmxVenue({ chainId: 42161 }, {
    http: api, chain, context: async () => ctx, snapshot: (s) => SNAPS[s] ?? null,
    pace: { statusMs: 0, pollFastMs: 1e9, pollSlowMs: 1e9, confirmMs: 0, chainMs: 1e9, marketWaitMs: 200, restingWaitMs: 200 },
  }, credentialsFrom({ subaccountKey: SUB_KEY }, ACCOUNT));
  vens.push(v);
  const fills: VenueFill[] = [];
  const errors: VenueError[] = [];
  v.on('fill', (f) => fills.push(f));
  v.on('error', (e) => errors.push(e));
  return { v, api, fills, errors, ctx, sync: () => (v as any).sync() as Promise<void> };
}

const code = (c: string, re?: RegExp) => (e: unknown) => e instanceof VenueError && e.code === c && (!re || re.test(e.message));

// ---- the key ----

it('key form: the subaccount key and the main wallet, checked; the main wallet\'s own key refused', () => {
  assert.deepEqual(KEY_FIELDS.map((f) => [f.name, !!f.secret, !!f.optional]), [['account', false, true], ['subaccountKey', true, false]]);
  assert.deepEqual(credentialsFrom({ subaccountKey: SUB_KEY }, ACCOUNT.toLowerCase()), { wallet: ACCOUNT, accountId: 0, token: SUB, secret: SUB_KEY });
  // Another main wallet than the signed-in one; the key without 0x, in capitals.
  const c = credentialsFrom({ account: ` ${ACCOUNT.toLowerCase()} `, subaccountKey: SUB_KEY.slice(2).toUpperCase() }, SUB);
  assert.deepEqual([c.wallet, c.token, c.secret], [ACCOUNT, SUB, SUB_KEY]);
  assert.throws(() => credentialsFrom({ subaccountKey: SUB_KEY }, SUB), code('rejected', /main wallet's own key/));
  assert.throws(() => credentialsFrom({ account: '0x1234', subaccountKey: SUB_KEY }, ACCOUNT), code('rejected', /^Main wallet:/));
  assert.throws(() => credentialsFrom({ subaccountKey: '0xabc' }, ACCOUNT), code('rejected', /^Subaccount private key:/));
  assert.throws(() => credentialsFrom({ subaccountKey: `0x${'0'.repeat(64)}` }, ACCOUNT), code('rejected', /^Subaccount private key: not a valid/));
  assert.throws(() => credentialsFrom({}, ACCOUNT), code('rejected', /^Subaccount private key:/));
  assert.throws(() => credentialsFrom({ account: 7, subaccountKey: SUB_KEY }, ACCOUNT), code('rejected', /^Main wallet:/));
  assert.throws(() => credentialsFrom('nope', ACCOUNT), code('rejected'));
});

it('reads the approval from the same DataStore keys the contracts check', () => {
  // GMX's Keys.subaccountListKey(account) = keccak256(abi.encode(keccak256(abi.encode("SUBACCOUNT_LIST")), account)).
  const listKey = keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'address' }], [keccak256(encodeAbiParameters([{ type: 'string' }], ['SUBACCOUNT_LIST'])), ACCOUNT as Hex]));
  assert.equal(subaccountListKey(ACCOUNT), listKey);
});

// ---- connecting ----

it('connect: refuses a subaccount the chain does not approve, has expired or has used up', async () => {
  await assert.rejects(setup({ sub: { listed: false } }).v.connect(), code('read_only_key', /not approved/));
  await assert.rejects(setup({ sub: { expiresAt: Math.floor(Date.now() / 1000) - 60 } }).v.connect(), code('revoked', /expired/));
  await assert.rejects(setup({ sub: { used: 100n } }).v.connect(), code('revoked', /used all 100 actions/));
  await assert.rejects(setup({ allowance: 0n }).v.connect(), code('rejected', /not approved USDC/));
  // The RPC down: the API's reading of the same DataStore stands in.
  const { v, api } = setup({ chainDown: true });
  await v.connect();
  assert.deepEqual(api.bodies('/v2/subaccounts/status')[0], { account: ACCOUNT, subaccountAddress: SUB });
  assert.equal(v.actionsLeft(), 90n);
});

it('connect: balance, the short, its take profit, no quotes', async () => {
  const { v } = setup();
  const a = await v.connect();
  // 1,000 USDC in the wallet + the short's 396.825652 USDC collateral, stablecoins one for one.
  assert.deepEqual(a, { accountId: 0, balanceUsd: 1396.825652, canTrade: true });
  const p = v.position('BTC');
  assert.equal(p.size, -0.1765558);
  assert.equal(p.entryPrice, 44941.591018057849912605533208198201);
  assert.equal(p.marginUsd, 396.7667761942272127089594);
  assert.deepEqual(v.position('ETH'), { size: 0, entryPrice: 0 });
  assert.equal(v.working(TP_KEY), true);
  assert.equal(v.actionsLeft(), 90n);
  assert.equal(v.quote(), null);
  await assert.rejects(v.setQuote(), code('rejected', /GMX has no order book: there is nothing to quote on\./));
  assert.equal(v.settling(), false);
});

// ---- orders: translation ----

it('translates orders: entries, IOC limits, post-only, stop entries, and the checks on collateral', async () => {
  const { v, ctx } = setup({ wallet: { usdc: 100_000_000n } });
  await v.connect();
  const eth = ctx.markets.ETH!;
  const t = (o: any, m = eth) => v.translate({ sym: m.sym, leverage: 5, ...o }, m);
  const base = { symbol: 'ETH/USD [WETH-USDC]', mode: 'express', from: ACCOUNT, collateralToken: 'USDC' };

  // Market: sized at the ask, collateral = notional / leverage, rounded up to the cent's last unit.
  assert.deepEqual(t({ side: 'bid', size: 0.1 }), { resting: false, increase: true, req: {
    ...base, kind: 'increase', direction: 'long', size: toE30(0.1 * 1397.4), collateralToPay: { amount: 27_948_000n, token: 'USDC' }, orderType: 'market', slippage: 100,
  } });
  assert.equal(t({ side: 'ask', size: 0.1, slippageBps: 30 })!.req.slippage, 30);
  // Post-only limits wait for the oracle; one already through it is refused as PostOnly would be.
  const limit = t({ side: 'bid', size: 0.1, price: 1300, postOnly: true })!;
  assert.deepEqual([limit.resting, limit.req.orderType, limit.req.triggerPrice, limit.req.size], [true, 'limit', toE30(1300), toE30(130)]);
  assert.throws(() => t({ side: 'bid', size: 0.1, price: 1397.4, postOnly: true }), code('crosses_book'));
  assert.throws(() => t({ side: 'ask', size: 0.1, price: 1397.2, postOnly: true }), code('crosses_book'));
  // The oracle decides, not the impact curve: inside the curve's spread but at the oracle is still a taker.
  assert.throws(() => t({ side: 'bid', size: 0.1, price: 1397.35, postOnly: true }), code('crosses_book', /oracle price is 1397\.3/));
  // IOC limits: a market order no worse than the limit (and no wider than the slippage cap); nothing to do if past it.
  assert.equal(t({ side: 'bid', size: 0.1, price: 1397 }), null);
  assert.equal(t({ side: 'bid', size: 0.1, price: 1398.1 })!.req.slippage, 5); // (1398.1 - 1397.4) / 1397.4 = 5.009 bps
  assert.equal(t({ side: 'bid', size: 0.1, price: 1500 })!.req.slippage, 100);
  // Triggers: a stop buys strength and sells weakness; the other side of the market is a limit.
  assert.equal(t({ side: 'bid', size: 0.1, trigger: { price: 1500, when: 'gte' } })!.req.orderType, 'stop-market');
  assert.equal(t({ side: 'ask', size: 0.1, trigger: { price: 1300, when: 'lte' } })!.req.orderType, 'stop-market');
  const lim = t({ side: 'bid', size: 0.1, trigger: { price: 1300, when: 'lte' }, slippageBps: 40 })!;
  assert.deepEqual([lim.req.orderType, lim.req.triggerPrice, lim.req.acceptablePriceImpactBps], ['limit', toE30(1300), 40n]);

  assert.throws(() => t({ side: 'bid', size: 0.1, leverage: 250 }), code('rejected', /at most 200x/));
  assert.throws(() => t({ side: 'bid', size: 0.001 }), code('rejected', /at least \$/)); // $1.40 at 5x: under GMX's $1 floor plus fee
  assert.throws(() => t({ side: 'bid', size: 1 }), code('rejected', /Not enough USDC.*needs 279\.48, the wallet holds 100\.00/));
  assert.throws(() => t({ side: 'bid', size: 0 }), code('rejected', /invalid size/));
  assert.throws(() => t({ sym: 'SOL', side: 'bid', size: 1 }), code('rejected', /No GMX price for SOL/));
  assert.throws(() => t({ side: 'ask', size: 0.1, close: true }), code('rejected', /No ETH position for this order to close/));

  // ZEC's market takes USDG collateral: paid in USDC (GMX swaps it) when the wallet has no USDG...
  const zec = t({ side: 'bid', size: 0.1, leverage: 2 }, ctx.markets.ZEC!)!;
  assert.deepEqual([zec.req.collateralToken, zec.req.collateralToPay], ['USDG', { amount: 32_790_000n, token: 'USDC' }]);
});

it('...and in USDG itself when the wallet holds enough of it', async () => {
  const { v, ctx } = setup({ wallet: { usdg: 50_000_000n } });
  await v.connect();
  const zec = v.translate({ sym: 'ZEC', side: 'ask', size: 0.1, leverage: 2 }, ctx.markets.ZEC!)!;
  assert.deepEqual([zec.req.direction, zec.req.collateralToken, zec.req.collateralToPay], ['short', 'USDG', { amount: 32_780_000n, token: 'USDG' }]);
});

it('any listed market: opens in its chosen pool; a position held in another pool of the token is seen and closed there', async () => {
  const { v, api, ctx, fills, sync } = setup();
  await v.connect();
  // PEPE (not a core market): its WETH-USDC pool, sized in whole PEPE (18 decimals) at the ask, USDC collateral.
  api.statuses = [{ status: 'executed', orderKeys: ['0xpepe'] }];
  assert.equal(await v.placeOrder({ sym: 'PEPE', side: 'bid', size: 10_000_000, leverage: 5 }), '0xpepe');
  const open = api.bodies('/v2/orders/txns/prepare')[0];
  assert.deepEqual([open.symbol, open.kind, open.direction, open.collateralToken, open.size, open.collateralToPay], [
    'kPEPE/USD [WETH-USDC]', 'increase', 'long', 'USDC', toE30(10_000_000 * 0.00000391), { amount: rawUp((10_000_000 * 0.00000391) / 5, 6), token: 'USDC' },
  ]);
  const pepePool = market('kPEPE/USD [WETH-USDC]');
  api.trades = [{ ...fx.trades.increase, id: '0xpepe:1', orderKey: '0xpepe', marketAddress: pepePool.marketTokenAddress, isLong: true, sizeDeltaInTokens: '10000000000000000000000000' } as RawTrade];
  const bought = { ...POSITION, key: 'pepe-long', marketAddress: pepePool.marketTokenAddress, isLong: true, sizeInTokens: '10000000000000000000000000',
    sizeInUsd: String(toE30(39.1)), collateralAmount: '7820000', collateralUsd: String(toE30(7.82)), entryPrice: String(toE30(0.00000391)) };
  // And a GMX long in the GMX-collateral pool (the user's, or opened before another pool was picked): GMX's position.
  const gmxPool = market('GMX/USD [GMX-GMX]');
  const held = { ...POSITION, key: 'gmx-long', marketAddress: gmxPool.marketTokenAddress, collateralTokenAddress: gmxPool.shortTokenAddress, isLong: true,
    sizeInTokens: '2000000000000000000', sizeInUsd: String(toE30(14)), collateralAmount: '1000000000000000000', collateralUsd: String(toE30(7)), entryPrice: String(toE30(7)) };
  api.trades.push({ ...fx.trades.increase, id: '0xgmx:1', orderKey: '0xbyhand', marketAddress: gmxPool.marketTokenAddress, isLong: true, sizeDeltaInTokens: held.sizeInTokens } as RawTrade);
  api.positions = [...fx.positions, bought, held];
  await sync();
  await sync();
  assert.deepEqual(fills.map((f) => [f.sym, f.side, f.size, f.external]).sort(), [['GMX', 'bid', 2, true], ['PEPE', 'bid', 10_000_000, false]]); // same second
  assert.deepEqual(v.position('PEPE'), { size: 10_000_000, entryPrice: 0.00000391, marginUsd: 7.82 });
  assert.deepEqual(v.position('GMX'), { size: 2, entryPrice: 7, marginUsd: 7 });
  assert.equal(v.settling(), false);
  assert.equal(v.account().balanceUsd, 1411.645652); // the GMX long's collateral counts at its dollar value
  // Reduced and closed in its own pool, taking its own collateral token, though Flume opens GMX in GMX-USDC.
  assert.equal(ctx.markets.GMX!.name, 'GMX/USD [GMX-USDC]');
  const close = v.translate({ sym: 'GMX', side: 'ask', size: 1, leverage: 5 }, ctx.markets.GMX!)!;
  assert.deepEqual([close.req.symbol, close.req.kind, close.req.direction, close.req.collateralToken, close.req.receiveToken, close.req.size], [
    'GMX/USD [GMX-GMX]', 'decrease', 'long', 'GMX', 'USDC', toE30(7),
  ]);
  // A kill closes every position in its own pool.
  api.statuses = [{ status: 'executed', orderKeys: ['0xclose'] }];
  api.positions = [];
  api.trades = [
    { ...fx.trades.decreaseWithFundingAndSwap, id: '0xclose:1', orderKey: '0xclose', sizeDeltaInTokens: POSITION.sizeInTokens } as RawTrade,
    { ...fx.trades.decrease, id: '0xclose:2', orderKey: '0xclose', marketAddress: pepePool.marketTokenAddress, isLong: true, sizeDeltaInTokens: bought.sizeInTokens } as RawTrade,
    { ...fx.trades.decrease, id: '0xclose:3', orderKey: '0xclose', marketAddress: gmxPool.marketTokenAddress, isLong: true, sizeDeltaInTokens: held.sizeInTokens } as RawTrade,
  ];
  await v.flatten();
  assert.deepEqual(api.bodies('/v2/orders/txns/prepare').slice(1).map((b) => [b.symbol, b.collateralToken]).sort(), [
    ['BTC/USD [BTC-USDC]', 'USDC'], ['GMX/USD [GMX-GMX]', 'GMX'], ['kPEPE/USD [WETH-USDC]', 'USDC'],
  ]);
  assert.deepEqual(fills.slice(2).map((f) => [f.sym, f.side, f.size]).sort(), [['BTC', 'bid', 0.1765558], ['GMX', 'ask', 2], ['PEPE', 'ask', 10_000_000]]);
  assert.deepEqual([v.position('PEPE'), v.position('GMX')], [{ size: 0, entryPrice: 0 }, { size: 0, entryPrice: 0 }]);
});

it('translates orders against the short: reduce in its own USD, close whole, stops and take profits, never flip', async () => {
  const { v, ctx } = setup();
  await v.connect();
  const btc = ctx.markets.BTC!;
  const t = (o: any) => v.translate({ sym: 'BTC', leverage: 5, ...o }, btc)!;
  const sizeUsd = BigInt(POSITION.sizeInUsd);
  const closing = { kind: 'decrease', symbol: 'BTC/USD [BTC-USDC]', direction: 'short', collateralToken: 'USDC', receiveToken: 'USDC', keepLeverage: true, mode: 'express', from: ACCOUNT };

  // Selling adds to the short.
  assert.deepEqual([t({ side: 'ask', size: 0.01 }).req.kind, t({ side: 'ask', size: 0.01 }).req.direction], ['increase', 'short']);
  // Buying reduces it, by the same share of its USD size as of its tokens (not at today's price).
  assert.deepEqual(t({ side: 'bid', size: 0.05 }), { resting: false, increase: false, req: { ...closing, size: (sizeUsd * BigInt(Math.round((0.05 / 0.1765558) * 1e9))) / 10n ** 9n, orderType: 'market', slippage: 100 } });
  assert.throws(() => t({ side: 'bid', size: 0.5 }), code('rejected', /turn the BTC short into a long/));
  // A market close of all of it (or more) is the exact position.
  assert.equal(t({ side: 'bid', size: 1, close: true }).req.size, sizeUsd);
  // Stop loss and take profit on a short, by which side the trigger is on; sent 10% over a whole position (GMX trims).
  const sl = t({ side: 'bid', size: 0.1765558, close: true, slippageBps: 300, trigger: { price: 46_000, when: 'gte' } });
  assert.deepEqual(sl, { resting: true, increase: false, req: { ...closing, size: (sizeUsd * 1_100_000_000n) / 10n ** 9n, orderType: 'stop-loss', triggerPrice: toE30(46_000), acceptablePriceImpactBps: 300n } });
  assert.equal(t({ side: 'bid', size: 1, close: true, trigger: { price: 44_000, when: 'lte' } }).req.orderType, 'take-profit');
  // A post-only close is a take profit at its price; one through the oracle is refused, an IOC one is a market close.
  const tp = t({ side: 'bid', size: 0.1765558, close: true, price: 44_000, postOnly: true });
  assert.deepEqual([tp.req.orderType, tp.req.triggerPrice], ['take-profit', toE30(44_000)]);
  assert.throws(() => t({ side: 'bid', size: 0.1, close: true, price: 45_100, postOnly: true }), code('crosses_book'));
  assert.deepEqual([t({ side: 'bid', size: 0.1, close: true, price: 45_100 }).req.orderType, t({ side: 'bid', size: 0.1, close: true, price: 45_100 }).req.slippage], ['market', 10]);
  assert.throws(() => t({ side: 'ask', size: 0.1, close: true }), code('rejected', /No BTC position/));
});

// ---- orders: the request path ----

it('places an order: subaccount status, prepare, signed by the subaccount for the main account, submitted, followed', async () => {
  const { v, api, fills } = setup();
  await v.connect();
  api.statuses = [{ status: 'relay_submitted' }, { status: 'executed', orderKeys: ['0xk1'] }];
  const key = await v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 5, slippageBps: 50 });
  assert.equal(key, '0xk1');
  assert.equal(v.working(key), false); // a market order is done once executed

  const prep = api.bodies('/v2/orders/txns/prepare')[0];
  assert.deepEqual([prep.kind, prep.symbol, prep.direction, prep.orderType, prep.slippage, prep.from, prep.subaccountAddress], ['increase', 'ETH/USD [WETH-USDC]', 'long', 'market', 50, ACCOUNT, SUB]);
  assert.equal(prep.subaccountApproval.signature, '0x'); // the approval is already on chain: nothing for the main wallet to sign
  const sub = api.bodies('/v2/orders/txns/submit')[0];
  assert.deepEqual([sub.mode, sub.requestId, sub.from, sub.eip712Data.batchParams, sub.eip712Data.relayParams], ['express', 'req-1', ACCOUNT, { b: 1 }, { r: 1 }]);
  // EIP-712 by the subaccount key: deterministic, the same as viem and the SDK's own signer give, and it recovers to the subaccount.
  const expected = await privateKeyToAccount(SUB_KEY).signTypedData(TYPED_DATA as never);
  assert.equal(sub.signature, expected);
  assert.equal(sub.signature, await new PrivateKeySigner(SUB_KEY).signTypedData(TYPED_DATA.domain, TYPED_DATA.types, TYPED_DATA.message));
  assert.equal(await recoverTypedDataAddress({ ...TYPED_DATA, signature: sub.signature } as never), SUB);
  assert.equal(v.actionsLeft(), 89n);

  // Its fill comes from the account's trades: Flume's own order, so not external.
  api.trades = [{ ...fx.trades.increase, id: '0xnew:1', orderKey: '0xk1', marketAddress: fx.markets[2].marketTokenAddress, isLong: true, sizeDeltaInTokens: '100000000000000000' } as RawTrade];
  await (v as any).sync();
  assert.deepEqual(fills.map((f) => [f.orderKey, f.side, f.size, f.external]), [['0xk1', 'bid', 0.1, false]]);
});

it('a resting order works at once, edits in place, and cancels', async () => {
  const { v, api } = setup();
  await v.connect();
  api.statuses = [{ status: 'created', orderKeys: ['0xlimit'] }];
  const key = await v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 5, price: 1300, postOnly: true });
  assert.equal(key, '0xlimit');
  assert.equal(v.working(key), true); // before GMX's listing shows it
  assert.equal(await v.amendOrder(key, { price: 1250 }), key); // GMX edits in place: the same key
  // Still 0.1 ETH: GMX holds an order's size in USD, so a new price alone needs a new size too.
  assert.deepEqual(api.bodies('/v2/orders/txns/edit/prepare')[0], { orderIds: ['0xlimit'], mode: 'express', from: ACCOUNT, newTriggerPrice: toE30(1250), newSize: toE30(125), subaccountAddress: SUB, subaccountApproval: api.bodies('/v2/orders/txns/edit/prepare')[0].subaccountApproval });
  api.orders = [...fx.orders, { ...fx.orders[0], key: '0xlimit', marketAddress: fx.markets[2].marketTokenAddress, orderType: 3, isLong: true }];
  await v.cancelOrder(key);
  assert.deepEqual(api.bodies('/v2/orders/txns/cancel/prepare')[0].orderIds, ['0xlimit']);
  assert.equal(v.working(key), false);
  await (v as any).sync(); // a cached listing still showing it does not bring it back
  assert.equal(v.working(key), false);
  const sent = api.posts.length;
  await v.cancelOrder('0xnot-ours-or-gone');
  assert.equal(api.posts.length, sent);
  assert.equal(v.actionsLeft(), 87n);
});

it('amend: a close keeps its share of the position whatever its trigger, and its price limit follows the trigger', async () => {
  const { v, api } = setup();
  await v.connect();
  const held = -v.position('BTC').size;
  const sizeUsd = BigInt(POSITION.sizeInUsd);
  // Half of the short, bought back 20% under its entry, up to 1% past the trigger.
  api.statuses = [{ status: 'created', orderKeys: ['0xtp'] }];
  const key = await v.placeOrder({ sym: 'BTC', side: 'bid', size: held / 2, leverage: 5, close: true, slippageBps: 100, trigger: { price: 36_000, when: 'lte' } });
  const edit = () => api.bodies('/v2/orders/txns/edit/prepare').at(-1);
  await v.amendOrder(key, { size: held });
  assert.deepEqual([edit().newSize, edit().newTriggerPrice], [(sizeUsd * 11n) / 10n, undefined]); // all of it, 10% over as when placed
  await v.amendOrder(key, { size: held / 4 });
  assert.equal(edit().newSize, sizeUsd / 4n);
  await v.amendOrder(key, { triggerPrice: 35_000 });
  assert.deepEqual([edit().newSize, edit().newTriggerPrice, edit().newAcceptablePrice], [undefined, toE30(35_000), toE30(35_350)]);
  // The listed take profit has no price limit (GMX stores the largest number for it): it keeps none. A stop loss never has.
  await v.amendOrder(TP_KEY, { triggerPrice: 43_000 });
  assert.deepEqual([edit().orderIds, edit().newAcceptablePrice], [[TP_KEY], undefined]);
  api.statuses = [{ status: 'created', orderKeys: ['0xsl'] }];
  const sl = await v.placeOrder({ sym: 'BTC', side: 'bid', size: held, leverage: 5, close: true, slippageBps: 100, trigger: { price: 80_000, when: 'gte' } });
  await v.amendOrder(sl, { triggerPrice: 81_000 });
  assert.deepEqual([edit().newTriggerPrice, edit().newAcceptablePrice], [toE30(81_000), undefined]);
});

it('amend: done only once GMX applied it; until then, or when it did not, the order stays as it was', async () => {
  const { v, api } = setup();
  await v.connect();
  const amend = () => v.amendOrder(TP_KEY, { triggerPrice: 43_000 });
  const trigger = () => (v as any).orders.get(TP_KEY).triggerPrice;
  // The desk cancels and places anew on a refusal that says "in place" or "cannot change": never on these.
  const kept = (c: string, re: RegExp) => (e: unknown) => code(c, re)(e) && !/cannot (change|amend)|not supported|in place/i.test((e as Error).message);
  api.statuses = [{ status: 'relay_submitted' }]; // still on its way when the wait runs out
  await assert.rejects(amend(), kept('unconfirmed', /not confirmed the change/));
  // A delayed change: `created` says that it landed, not that it is in force.
  api.prepared = { delayedOrderChange: { delaySeconds: 0.1 } };
  api.statuses = [{ status: 'created' }];
  await assert.rejects(amend(), kept('unconfirmed', /not confirmed the change/));
  api.statuses = [{ status: 'created', orderChange: { orders: [{ outcome: 'executed' }] } }];
  await assert.rejects(amend(), kept('rejected', /executed first/));
  api.statuses = [{ status: 'cancelled' }];
  await assert.rejects(amend(), kept('rejected', /did not make the change/));
  assert.deepEqual([v.working(TP_KEY), trigger()], [true, 43_878.22]);
  api.statuses = [{ status: 'created' }, { status: 'created', orderChange: { orders: [{}] } }, { status: 'created', orderChange: { orders: [{ outcome: 'applied' }] } }];
  assert.equal(await amend(), TP_KEY);
  assert.equal(trigger(), 43_000);
});

it('a delayed cancel is done once it took effect; a kill never mixes a pending market order into its batch', async () => {
  const { v, api, sync } = setup();
  await v.connect();
  api.prepared = { delayedOrderChange: { delaySeconds: 0.1 } };
  api.statuses = [{ status: 'created' }];
  await assert.rejects(v.cancelOrder(TP_KEY), code('rejected', /not confirmed the cancel/));
  assert.equal(v.working(TP_KEY), true); // it can still execute

  // GMX refuses a batch with both, and its contracts a cancel of a market order in its first five minutes.
  const market = (key: string, ageMs: number) => ({ ...fx.orders[0], key, orderType: 2, updatedAtTime: String(Math.floor((Date.now() - ageMs) / 1000)) });
  api.orders = [...fx.orders, market('0xnew', 2_000), market('0xstuck', 400_000)];
  await sync();
  api.statuses = [{ status: 'created', orderChange: { orders: [{ outcome: 'cancelled' }] } }];
  api.posts = [];
  await assert.rejects(v.cancelAll(), code('rejected', /1 GMX order\(s\) still resting/)); // the new one: the kill comes back
  assert.deepEqual(api.bodies('/v2/orders/txns/cancel/prepare').map((b) => b.orderIds).sort(), [['0xstuck'], [TP_KEY]].sort());
});

it('a Stop cancels nothing (no quotes on GMX); a kill sweeps every order in one batch, then flattens', async () => {
  const { v, api } = setup();
  await v.connect();
  await v.cancelAll(true);
  assert.equal(api.posts.length, 0);
  api.statuses = [{ status: 'executed' }];
  await v.cancelAll();
  assert.deepEqual(api.bodies('/v2/orders/txns/cancel/prepare')[0].orderIds, [TP_KEY]);
  assert.equal(v.working(TP_KEY), false);

  api.statuses = [{ status: 'executed', orderKeys: ['0xclose'] }];
  api.positions = [];
  api.trades = [{ ...fx.trades.decreaseWithFundingAndSwap, id: '0xclose:1', orderKey: '0xclose', sizeDeltaInTokens: POSITION.sizeInTokens } as RawTrade];
  await v.flatten();
  const close = api.bodies('/v2/orders/txns/prepare')[0];
  assert.deepEqual([close.kind, close.direction, close.orderType, close.size, close.receiveToken], ['decrease', 'short', 'market', BigInt(POSITION.sizeInUsd), 'USDC']);
  assert.deepEqual(v.position('BTC'), { size: 0, entryPrice: 0 });
});

it('a sweep GMX has not confirmed, or that leaves an order, is not done', async () => {
  const { v, api } = setup();
  await v.connect();
  api.statuses = [{ status: 'relay_submitted' }]; // still on its way when the wait runs out
  await assert.rejects(v.cancelAll(), code('rejected', /not confirmed/));
  assert.equal(v.working(TP_KEY), true);

  api.statuses = [{ status: 'executed' }];
  api.orders = [...fx.orders, { ...fx.orders[0], key: '0xlate', marketAddress: fx.markets[2].marketTokenAddress, orderType: 3, isLong: true }]; // landed behind it
  await assert.rejects(v.cancelAll(), code('rejected', /1 GMX order\(s\) still resting/));
  await v.cancelAll();
  assert.deepEqual(api.bodies('/v2/orders/txns/cancel/prepare')[2].orderIds, ['0xlate']);
  assert.equal(v.working('0xlate'), false);
});

it('keeps the last actions for closing: increases refused, closes still sent', async () => {
  const { v, api } = setup({ sub: { used: 100n - RESERVED_ACTIONS } });
  await v.connect();
  await assert.rejects(v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 5 }), code('rejected', /5 actions left/));
  api.statuses = [{ status: 'executed', orderKeys: ['0xc'] }];
  assert.equal(await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.05, leverage: 5, close: true }), '0xc');
});

// ---- errors ----

it('maps GMX refusals to VenueError codes', async () => {
  const { v, api, errors } = setup();
  await v.connect();
  const o = { sym: 'ETH' as const, side: 'bid' as const, size: 0.1, leverage: 5 };
  api.prepareError = new HttpError(400, 'HTTP 400', { code: 'INSUFFICIENT_LIQUIDITY', message: 'Insufficient liquidity', details: { availableLiquidity: '0', baseAvailableLiquidity: '0', jitAvailableLiquidity: '0', limitingFactor: 'reserve', jitDataStatus: 'available', marketDataStatus: 'fresh', requestedSizeUsd: '1' } });
  await assert.rejects(v.placeOrder(o), code('rejected', /not enough liquidity/));
  api.prepareError = new HttpError(400, 'HTTP 400', { message: { size: { message: 'size must be a positive integer' } } });
  await assert.rejects(v.placeOrder(o), code('rejected', /size: size must be a positive integer/));
  api.prepareError = new HttpError(429, 'HTTP 429', {});
  await assert.rejects(v.placeOrder(o), code('rate_limited'));
  api.prepareError = new HttpError(503, 'HTTP 503', { message: 'CHAIN_READ_UNAVAILABLE' });
  await assert.rejects(v.placeOrder(o), code('disconnected'));
  api.prepareError = null;

  api.submit = { status: 'relay_failed', error: { code: 'RELAY_REVERTED', message: 'SubaccountApprovalExpired' } };
  await assert.rejects(v.placeOrder(o), code('revoked'));
  api.submit = { status: 'relay_accepted' };
  api.statuses = [{ status: 'cancelled', cancellationReason: 'OrderNotFulfillableAtAcceptablePrice' }];
  await assert.rejects(v.placeOrder(o), code('rejected', /GMX cancelled the order: the price moved past the order's slippage limit/));
  api.statuses = [{ status: 'relay_pending' }];
  await assert.rejects(v.placeOrder(o), code('unconfirmed', /had not executed the market order yet/));

  // Typed data that would pay another address: never signed, and the session is stopped.
  const posted = api.bodies('/v2/orders/txns/submit').length;
  api.typedData = { ...TYPED_DATA, message: { ...TYPED_DATA.message, createOrderParamsList: [{ addresses: { receiver: SUB.replace('f39', 'f40') } }] } };
  await assert.rejects(v.placeOrder(o), code('fatal', /Refused to sign/));
  assert.equal(api.bodies('/v2/orders/txns/submit').length, posted);
  assert.deepEqual(errors.map((e) => e.code), ['fatal']);
  // And typed data for a contract that is not GMX's relay router.
  api.typedData = { ...TYPED_DATA, domain: { ...TYPED_DATA.domain, verifyingContract: SUB } };
  await assert.rejects(v.placeOrder(o), code('fatal', /verifyingContract/));
});

it('signs an edit and a cancel for the contract GMX takes delayed order changes on, which SDK 3.3 refused to', async () => {
  for (const chain of [42161, 421614] as const) assert.match(getContract(chain, 'SubaccountGelatoRelayOrderChangeRouter'), /^0x[0-9a-fA-F]{40}$/);
  const { v, api } = setup();
  await v.connect();
  api.typedData = {
    ...TYPED_DATA,
    domain: { ...TYPED_DATA.domain, verifyingContract: getContract(42161, 'SubaccountGelatoRelayOrderChangeRouter') },
    message: { account: ACCOUNT, nonce: 7, createOrderParamsList: [], cancelOrderKeys: [TP_KEY] },
  };
  api.prepared = { delayedOrderChange: { delaySeconds: 0.1 } };
  api.statuses = [{ status: 'created', orderChange: { orders: [{ outcome: 'applied' }] } }];
  assert.equal(await v.amendOrder(TP_KEY, { triggerPrice: 43_000 }), TP_KEY);
  api.statuses = [{ status: 'created', orderChange: { orders: [{ outcome: 'cancelled' }] } }];
  await v.cancelOrder(TP_KEY);
  assert.equal(v.working(TP_KEY), false);
  assert.equal(api.bodies('/v2/orders/txns/submit').filter((b) => /^0x[0-9a-f]{130}$/.test(b.signature)).length, 2);
});

it('the SDK refusing an inactive subaccount is a revoked key', async () => {
  const { v, api } = setup();
  await v.connect();
  api.subStatus = { ...api.subStatus, active: false, remainingActions: '0' };
  await assert.rejects(v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 5 }), code('revoked', /Re-approve/));
});

it('tells the runner once when the chain says the subaccount is gone', async () => {
  const { v, errors } = setup();
  await v.connect();
  const chain = (v as any).deps.chain;
  chain.subaccount = async () => ({ listed: false, expiresAt: 0, maxAllowed: 0n, used: 0n });
  (v as any).chainAt = 0;
  await (v as any).tick();
  await (v as any).tick();
  assert.deepEqual(errors.map((e) => e.code), ['read_only_key']);
  assert.equal(v.account().canTrade, false);
});

// ---- fills and settling ----

it('fills from real executed trades: side, size, price, fees and realised PnL as GMX reports them', async () => {
  const { v, api, fills } = setup();
  api.trades = [fx.trades.increase as RawTrade, fx.trades.decreaseWithFundingAndSwap as RawTrade, fx.trades.increase as RawTrade];
  await v.connect(); // fills since the lookback come out on connect, once each
  assert.equal(fills.length, 2);
  const [open, close] = fills;
  // A short opened (MarketIncrease, isLong false): Flume sold. Its PnL is its fee: nothing realised.
  assert.deepEqual([open.id, open.sym, open.side, open.size, open.isMaker, open.external, open.orderKey, open.ts], [
    `gmx:${fx.trades.increase.id}`, 'BTC', 'ask', 0.1765558, false, true, fx.trades.increase.orderKey, fx.trades.increase.timestamp * 1000,
  ]);
  assert.equal(open.price, 44957.7324909667114727483181);
  assert.equal(open.feeUsd, 3.173879); // 3.174348 USDC position fee at 0.9998522 USD
  assert.equal(open.realizedUsd, 0);
  // A short closed (MarketDecrease): Flume bought. Costs: position fee 1.370812 + borrowing 0.188373 + funding 0.584444
  // USDC; realised = basePnl -3.619 + price impact -3.005, so realised - fee = GMX's pnlUsd exactly.
  assert.deepEqual([close.side, close.size, close.price], ['bid', 0.05086064, 45002.5066970032317662404106]);
  assert.equal(close.feeUsd, 2.143289);
  assert.equal(close.realizedUsd, -6.624284);
  assert.ok(Math.abs(close.realizedUsd - close.feeUsd - Number(fx.trades.decreaseWithFundingAndSwap.pnlUsd) / 1e30) < 2e-6);
  // A filled take profit waited for its price: counted as a maker fill.
  api.trades = [{ ...fx.trades.decrease, id: '0xtp:1', orderType: 5 } as RawTrade];
  await (v as any).sync();
  assert.equal(fills.at(-1)!.isMaker, true);
});

it('settling: a fill and its position change are believed together, in either order', async () => {
  const { v, api, sync } = setup();
  await v.connect();
  const reduced = [{ ...POSITION, sizeInTokens: String(17655580 - 5086064), sizeInUsd: String((BigInt(POSITION.sizeInUsd) * 12569516n) / 17655580n) }];
  const fill = { ...fx.trades.decreaseWithFundingAndSwap, id: '0xa:1' } as RawTrade; // buys back 0.05086064 BTC

  // Fill first: the position is the old one until GMX shows the change twice in a row.
  api.trades = [fill];
  await sync();
  assert.equal(v.settling(), true);
  assert.equal(v.position('BTC').size, -0.1765558);
  api.positions = reduced;
  await sync();
  assert.equal(v.settling(), true); // seen once: not yet believed
  assert.equal(v.position('BTC').size, -0.1765558);
  await sync();
  assert.equal(v.settling(), false);
  assert.equal(v.position('BTC').size, -0.12569516);

  // Position first: settling until its fill arrives.
  api.positions = fx.positions;
  await sync();
  await sync();
  assert.equal(v.position('BTC').size, -0.1765558);
  assert.equal(v.settling(), true);
  api.trades = [fill, { ...fx.trades.increase, id: '0xb:1', sizeDeltaInTokens: '5086064' } as RawTrade];
  await sync();
  assert.equal(v.settling(), false);
});

it('settling gives up after a minute (a change with no fill: a collateral edit, a missed trade)', async () => {
  const { v, api, sync } = setup();
  await v.connect();
  api.positions = [{ ...POSITION, sizeInTokens: '1', sizeInUsd: '1' }];
  await sync();
  await sync();
  assert.equal(v.settling(), true);
  const now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  assert.equal(v.settling(), false);
});

it('a resting increase keeps its collateral in the balance until it fills or is cancelled', async () => {
  const { v, api, sync } = setup();
  await v.connect();
  api.orders = [...fx.orders, { ...fx.orders[0], key: '0xlim', marketAddress: fx.markets[2].marketTokenAddress, orderType: 3, isLong: true, initialCollateralTokenAddress: fx.markets[0].shortTokenAddress, initialCollateralDeltaAmount: '27948000' }];
  (v as any).deps.chain.wallet = async () => ({ balances: new Map([[USDC, 1_000_000_000n - 27_948_000n]]), allowances: new Map([[USDC, 1n]]) });
  await sync();
  await sync();
  assert.equal(v.account().balanceUsd, 1396.825652);
});

it('a resting order GMX confirms only after the wait is cancelled when it lands: its plan was told it failed', async () => {
  const { v, api } = setup();
  await v.connect();
  api.statuses = [{ status: 'relay_submitted' }];
  await assert.rejects(v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 5, price: 1300, postOnly: true }), code('rejected', /not confirmed/));
  const { requestId } = api.bodies('/v2/orders/txns/submit')[0];
  api.statuses = [{ status: 'executed' }];
  api.orders = [...fx.orders, { ...fx.orders[0], key: '0xlate', marketAddress: fx.markets[2].marketTokenAddress, orderType: 3, isLong: true, requestId }];
  await (v as any).sync();
  await vi.waitFor(() => assert.deepEqual(api.bodies('/v2/orders/txns/cancel/prepare').map((b) => b.orderIds), [['0xlate']]));
  await vi.waitFor(() => assert.equal(v.working('0xlate'), false));
  assert.equal(v.working(TP_KEY), true);
});

it('readFills reports the trades since the time given, which the positions count already', async () => {
  const { v, api, fills } = setup();
  await v.connect();
  api.trades = [{ ...fx.trades.increase, id: '0xold:1' } as RawTrade];
  await v.readFills(0);
  await v.readFills(0);
  assert.deepEqual(fills.map((f) => f.id), ['gmx:0xold:1']);
  assert.equal(v.settling(), false);
});

it("a fill listed before GMX says the order executed, or even names it, is Flume's own; one made elsewhere is not", async () => {
  const { v, api, fills, sync } = setup();
  await v.connect();
  const listed = (id: string, orderKey: string) => ({ ...fx.trades.increase, id, orderKey, timestamp: Math.floor(Date.now() / 1000), marketAddress: fx.markets[2].marketTokenAddress, isLong: true, sizeDeltaInTokens: '100000000000000000' } as RawTrade);
  const send = () => v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 5, slippageBps: 50 });
  // Named, not executed yet: the account is read between two looks at the status.
  api.statuses = [{ status: 'created', orderKeys: ['0xk1'] }];
  let sent = send();
  await new Promise((r) => setTimeout(r, 30));
  api.trades = [listed('0xnew:1', '0xk1')];
  await sync();
  api.statuses = [{ status: 'executed', orderKeys: ['0xk1'] }];
  assert.equal(await sent, '0xk1');
  assert.deepEqual(fills.map((f) => [f.orderKey, f.external]), [['0xk1', false]]);
  // Not named yet: the fill waits for the name.
  api.statuses = [{ status: 'relay_submitted' }];
  sent = send();
  await new Promise((r) => setTimeout(r, 30));
  api.trades = [listed('0xnew:2', '0xk2')];
  await sync();
  assert.equal(fills.length, 1);
  api.statuses = [{ status: 'executed', orderKeys: ['0xk2'] }];
  await sent;
  await sync();
  assert.deepEqual(fills.slice(1).map((f) => [f.orderKey, f.external]), [['0xk2', false]]);
  // Nothing of Flume's on its way: a trade on GMX's own site.
  api.trades = [listed('0xnew:3', '0xtheirs')];
  await sync();
  assert.deepEqual(fills.slice(2).map((f) => [f.orderKey, f.external]), [['0xtheirs', true]]);
});
