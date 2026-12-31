// Offline replay of the trading venue: the real connect() path (agent check, listenKey, snapshot) against a canned
// REST router and a fake user-stream socket, then order translation, stream events, fills and reconnects.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import type { MarketSnapshot, MarketFeed, VenueFill } from '../types';
import { VenueError } from '../types';
import { EXCHANGE_INFO, FUNDING_INFO } from './fixtures';
import { ASTER, parseContext, type AsterContext } from './rest';
import type { LinkHandlers } from './socket';

const links: { h: LinkHandlers; url: string | null; stopped: boolean }[] = [];
vi.mock('./socket', () => ({
  // Like the real link: the URL factory runs at once, and a failure to get one is reported as a close.
  openLink: (url: string | (() => Promise<string>), h: LinkHandlers) => {
    const l = { h, url: null as string | null, stopped: false };
    links.push(l);
    if (typeof url === 'function') url().then((u) => (l.url = u), (e) => h.closed(0, 'no stream url', e));
    return { bounce() {}, stop: () => void (l.stopped = true) };
  },
}));
const { AsterVenue } = await import('./trading');

const KEY = `0x${'11'.repeat(32)}` as const;
const AGENT = privateKeyToAccount(KEY).address;
const USER = '0x1111111111111111111111111111111111111111';
const FAR = 4_102_444_800_000; // 2100

type Req = { method: string; path: string; p: Record<string, string> };
type Route = (p: Record<string, string>) => unknown | Promise<unknown>;
let sent: Req[] = [];
let routes: Record<string, Route> = {};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  links.length = 0;
  sent = [];
});

function stubRest(overrides: Record<string, Route> = {}) {
  routes = { ...baseRoutes(), ...overrides };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const method = init?.method ?? 'GET';
    const p = Object.fromEntries(new URLSearchParams(init?.body ? String(init.body) : u.search));
    sent.push({ method, path: u.pathname, p });
    const route = routes[`${method} ${u.pathname}`];
    if (!route) return new Response(JSON.stringify({ code: -1000, msg: `no route ${method} ${u.pathname}` }), { status: 400 });
    try {
      return new Response(JSON.stringify(await route(p)), { status: 200 });
    } catch (e) {
      const { status, body } = e as { status: number; body: unknown };
      return new Response(JSON.stringify(body), { status });
    }
  }));
}
const refuse = (status: number, code: number, msg: string) => () => {
  throw { status, body: { code, msg } };
};

const order = (o: Record<string, unknown>) => ({
  symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', origType: 'LIMIT', status: 'NEW', price: '45000.0', origQty: '0.010', executedQty: '0',
  reduceOnly: false, closePosition: false, timeInForce: 'GTX', updateTime: 1000, ...o,
});

function baseRoutes(): Record<string, Route> {
  let id = 100;
  return {
    'GET /fapi/v3/time': () => ({ serverTime: Date.now() }),
    'GET /fapi/v3/agent': () => [{ agentAddress: AGENT.toLowerCase(), agentName: 'flume', ipWhitelist: '', expired: FAR, canRead: true, canSpotTrade: false, canPerpTrade: true, canWithdraw: false }],
    'POST /fapi/v3/listenKey': () => ({ listenKey: 'lk1' }),
    'PUT /fapi/v3/listenKey': () => ({}),
    'GET /fapi/v3/account': () => ({
      canTrade: true,
      assets: [{ asset: 'USDT', walletBalance: '1000.00', updateTime: 10 }, { asset: 'USDC', walletBalance: '50' }, { asset: 'BTC', walletBalance: '0.1' }],
      positions: [
        { symbol: 'BTCUSDT', positionAmt: '0.500', entryPrice: '84000.0', leverage: '5', isolated: false, isolatedWallet: '0', positionSide: 'BOTH', updateTime: 100 },
        { symbol: 'MONUSDT', positionAmt: '0', entryPrice: '0', leverage: '10', isolated: false, positionSide: 'BOTH', updateTime: 0 },
        { symbol: 'BTCUSD1', positionAmt: '2', entryPrice: '3000', leverage: '10', positionSide: 'BOTH', updateTime: 0 }, // not one of Flume's markets
      ],
    }),
    'GET /fapi/v3/openOrders': () => [
      order({ orderId: 5, clientOrderId: 'flmqmabc123' }), // Flume's bid
      order({ orderId: 6, clientOrderId: 'flmqmabc456', price: '44990.0' }), // a second Flume bid: a stray
      order({ orderId: 8, clientOrderId: 'web_abc', price: '44000.0' }), // the user's own bid
      order({ orderId: 9, clientOrderId: 'and_xyz', side: 'SELL', price: '46000.0', origQty: '0.020' }), // remembered as Flume's
      order({ orderId: 10, clientOrderId: 'flmpq1', type: 'STOP_MARKET', origType: 'STOP_MARKET', side: 'SELL', price: '0', origQty: '0', closePosition: true }), // a plan's stop
      order({ symbol: 'BTCUSD1', orderId: 11, clientOrderId: 'flmqzzz' }), // not one of Flume's markets
    ],
    'DELETE /fapi/v3/order': (p) => order({ orderId: Number(p.orderId), status: 'CANCELED', updateTime: 2000 }),
    'PUT /fapi/v3/order': (p) => order({ orderId: Number(p.orderId), price: p.price, origQty: p.quantity, updateTime: 3000 }),
    // IOC and MARKET orders fill at once; post-only, GTC and trigger orders rest.
    'POST /fapi/v3/order': (p) => order({
      symbol: p.symbol, orderId: ++id, clientOrderId: p.newClientOrderId, side: p.side, type: p.type, origType: p.type, price: p.price ?? '0', origQty: p.quantity ?? '0', timeInForce: p.timeInForce ?? 'GTC',
      status: p.timeInForce === 'IOC' || p.type === 'MARKET' ? 'FILLED' : 'NEW', executedQty: p.timeInForce === 'IOC' || p.type === 'MARKET' ? p.quantity ?? '0' : '0', updateTime: 4000,
    }),
    'POST /fapi/v3/leverage': (p) => ({ leverage: Number(p.leverage), maxNotionalValue: '1000000', symbol: p.symbol }),
    'DELETE /fapi/v3/allOpenOrders': () => ({ code: '200', msg: 'The operation of cancel all open order is done.' }),
    'GET /fapi/v3/leverageBrackets': () => [{ symbol: 'BTCUSDT', brackets: [{ bracket: 1, initialLeverage: 125, notionalCap: 50000, notionalFloor: 0, maintMarginRatio: 0.004, cum: 0 }] }],
    'GET /fapi/v3/commissionRate': (p) => ({ symbol: p.symbol, makerCommissionRate: '0.0000', takerCommissionRate: '0.00035' }),
    'GET /fapi/v3/userTrades': () => [],
    'POST /fapi/v3/countdownCancelAll': (p) => ({ symbol: p.symbol, countdownTime: p.countdownTime }),
  };
}

const book = (bestBid: number, bestAsk: number, mark: number) => ({ sym: 'BTC', mark, oracle: mark, mid: (bestBid + bestAsk) / 2, bestBid, bestAsk, bids: [{ price: bestBid, size: 1 }], asks: [{ price: bestAsk, size: 1 }], fundingRate: 0, openInterest: 0, updatedAt: Date.now() }) as MarketSnapshot;

async function connected(opts: { overrides?: Record<string, Route>; own?: string[]; rates?: boolean } = {}) {
  // The account's fees and brackets load in the background, one market a second; only the first test wants them.
  stubRest({ ...(opts.rates ? {} : { 'GET /fapi/v3/leverageBrackets': refuse(400, -1000, 'not in this test') }), ...opts.overrides });
  const ctx: AsterContext = parseContext(EXCHANGE_INFO, FUNDING_INFO);
  let snap: MarketSnapshot | null = book(45050, 45060, 45055);
  const watched: string[] = [];
  const feed = { snapshot: () => snap, watch: (s: string) => void watched.push(s) } as unknown as MarketFeed;
  const saved: string[][] = [];
  const v = new AsterVenue(ASTER.testnet, async () => ctx, feed, { wallet: USER, accountId: 0, token: AGENT, secret: KEY }, { load: () => opts.own ?? ['BTCUSDT:9'], save: (k) => void saved.push(k) });
  const fills: VenueFill[] = [];
  const errors: VenueError[] = [];
  v.on('fill', (f) => fills.push(f));
  v.on('error', (e) => errors.push(e));
  const connecting = v.connect();
  await until(() => links.length > 0 && links[0].url !== null);
  links[0].h.open();
  const account = await connecting;
  await tick(); // the stray quote's cancel
  return { v, ctx, link: links[0], account, fills, errors, saved, watched, setBook: (s: MarketSnapshot | null) => void (snap = s) };
}

async function until(cond: () => boolean, ms = 2_000) {
  for (const end = Date.now() + ms; !cond(); await new Promise((r) => setTimeout(r, 1))) if (Date.now() > end) throw new Error('timed out');
}

const link0 = () => links[0];
/** An order's parameters as sent, without the signing fields and the random client id. */
const shape = (p: Record<string, string>) => Object.fromEntries(Object.entries(p).filter(([k]) => !['nonce', 'user', 'signer', 'signature', 'newClientOrderId'].includes(k)));
const calls = (method: string, path: string) => sent.filter((r) => r.method === method && r.path === path);
const tick = () => new Promise((r) => setTimeout(r, 5));

it('connect: checks the agent, opens the stream, adopts Flume\'s quotes and leaves the user\'s orders alone', async () => {
  const { v, ctx, link, account, saved } = await connected({ rates: true });
  assert.equal(link.url, 'wss://fstream.asterdex-testnet.com/ws/lk1');
  // Every signed call names the main wallet and the agent.
  const agentCall = calls('GET', '/fapi/v3/agent')[0];
  assert.deepEqual([agentCall.p.user, agentCall.p.signer], [USER, AGENT]);
  assert.match(agentCall.p.signature, /^0x[0-9a-f]{130}$/);
  assert.deepEqual(account, { accountId: 0, balanceUsd: 1050, canTrade: true }); // USDT + USDC; BTC collateral not counted
  assert.ok(calls('PUT', '/fapi/v3/listenKey').length === 0 && calls('GET', '/fapi/v3/time').length <= 1);
  assert.deepEqual(v.position('BTC'), { size: 0.5, entryPrice: 84000 });
  assert.deepEqual(v.position('MON'), { size: 0, entryPrice: 0 });
  assert.deepEqual(v.quote('BTC', 'bid'), { price: 45000, size: 0.01 });
  assert.deepEqual(v.quote('BTC', 'ask'), { price: 46000, size: 0.02 }); // adopted from the store, not by its client id
  assert.deepEqual(calls('DELETE', '/fapi/v3/order').map((r) => r.p.orderId), ['6']); // the stray, never the user's 8
  assert.equal(v.working('BTCUSDT:8'), true); // tracked for a Kill
  assert.equal(v.working('BTCUSDT:10'), true); // the plan's stop
  assert.equal(v.working('BTCUSD1:11'), false);
  assert.deepEqual(saved.at(-1)!.sort(), ['BTCUSDT:5', 'BTCUSDT:9']);
  // The leverage brackets (one schedule for every account) land in the shared specs; the account's own fee tier does not,
  // since the specs are every user's.
  await until(() => ctx.markets.BTC!.spec.maxLeverage === 125);
  assert.deepEqual([ctx.markets.BTC!.spec.maxLeverage, ctx.markets.BTC!.spec.maintLeverage, ctx.markets.BTC!.spec.makerFeeBps, ctx.markets.BTC!.spec.takerFeeBps], [125, 250, 0, 4]);
  assert.equal(calls('GET', '/fapi/v3/commissionRate').length, 0);
  v.close();
  assert.equal(link.stopped, true);
  assert.equal(v.connected(), false);
});

it('quotes: amend in place, cancel and re-post when the amend would cross, set leverage once, GTX expiry is crosses_book', async () => {
  const { v, link, setBook, watched } = await connected();
  sent = [];
  // Resting bid 5 -> a new price: one PUT with the order's new total and the price on the tick.
  await v.setQuote('BTC', 'bid', { price: 45010.04, size: 0.02 }, 5);
  assert.deepEqual(watched, ['BTC']); // the book that tells an amend from a crossing price is kept live
  assert.deepEqual(sent.map((r) => `${r.method} ${r.path}`), ['PUT /fapi/v3/order']);
  assert.deepEqual([sent[0].p.symbol, sent[0].p.orderId, sent[0].p.side, sent[0].p.quantity, sent[0].p.price], ['BTCUSDT', '5', 'BUY', '0.020', '45010.0']);
  assert.deepEqual(v.quote('BTC', 'bid'), { price: 45010, size: 0.02 });
  await v.setQuote('BTC', 'bid', { price: 45010, size: 0.02 }, 5); // unchanged: nothing sent
  assert.equal(sent.length, 1);
  // Partly filled: the amend's quantity is the filled part plus the size wanted.
  link.h.frame({ e: 'ORDER_TRADE_UPDATE', E: 3500, T: 3500, o: { s: 'BTCUSDT', c: 'flmqmabc123', S: 'BUY', o: 'LIMIT', ot: 'LIMIT', f: 'GTX', q: '0.020', p: '45010.0', X: 'PARTIALLY_FILLED', x: 'TRADE', i: 5, l: '0.005', z: '0.005', L: '45010.0', n: '0', N: 'USDT', T: 3500, t: 70, m: true, R: false, rp: '0' } });
  assert.deepEqual(v.quote('BTC', 'bid'), { price: 45010, size: 0.015 });
  await v.setQuote('BTC', 'bid', { price: 45020, size: 0.02 }, 5);
  assert.deepEqual([sent[1].p.quantity, sent[1].p.price], ['0.025', '45020.0']);
  // A bid at or above the best ask: cancel, then a fresh GTX order, which Aster expires.
  routes['POST /fapi/v3/order'] = (p) => order({ orderId: 50, clientOrderId: p.newClientOrderId, price: p.price, origQty: p.quantity, status: 'EXPIRED', updateTime: 5000 });
  await assert.rejects(v.setQuote('BTC', 'bid', { price: 45060, size: 0.02 }, 5), (e) => e instanceof VenueError && e.code === 'crosses_book');
  assert.deepEqual(sent.slice(2).map((r) => `${r.method} ${r.path}`), ['DELETE /fapi/v3/order', 'POST /fapi/v3/order']);
  assert.equal(v.quote('BTC', 'bid'), null);
  assert.equal(v.working('BTCUSDT:50'), false);
  routes['POST /fapi/v3/order'] = baseRoutes()['POST /fapi/v3/order'];
  // A new quote at another leverage: the account's BTC leverage moves first (it was 5), then the GTX order.
  sent = [];
  await v.setQuote('BTC', 'bid', { price: 45040, size: 0.01 }, 7);
  assert.deepEqual(sent.map((r) => `${r.method} ${r.path}`), ['POST /fapi/v3/leverage', 'POST /fapi/v3/order']);
  assert.deepEqual(sent[0].p.leverage, '7');
  const p = sent[1].p;
  assert.deepEqual([p.symbol, p.side, p.type, p.timeInForce, p.quantity, p.price, p.newOrderRespType], ['BTCUSDT', 'BUY', 'LIMIT', 'GTX', '0.010', '45040.0', 'RESULT']);
  assert.match(p.newClientOrderId, /^flmq[0-9a-z]{8,}[0-9a-f]{12}$/);
  assert.ok(p.newClientOrderId.length <= 36);
  assert.deepEqual(v.quote('BTC', 'bid'), { price: 45040, size: 0.01 });
  await v.setQuote('BTC', 'bid', { price: 45041, size: 0.01 }, 7);
  assert.equal(calls('POST', '/fapi/v3/leverage').length, 1); // once per change, not per quote
  // No book to check against (nothing yet, or a market not watched: mark only): never an amend, which might take.
  for (const [i, s] of [null, { ...book(45050, 45060, 45055), bestBid: null, bestAsk: null, bids: [], asks: [], mid: null }].entries()) {
    setBook(s);
    sent = [];
    await v.setQuote('BTC', 'bid', { price: 45030 + i, size: 0.01 }, 7);
    assert.deepEqual(sent.map((r) => `${r.method} ${r.path}`), ['DELETE /fapi/v3/order', 'POST /fapi/v3/order']);
  }
  setBook(book(45050, 45060, 45055));
  // Cancelling a quote Aster no longer has is a success: it is gone either way.
  routes['DELETE /fapi/v3/order'] = refuse(400, -2011, 'Unknown order sent.');
  await v.setQuote('BTC', 'ask', null, 7);
  assert.equal(v.quote('BTC', 'ask'), null);
  v.close();
});

it('stream: fills carry fee, PnL, maker, key and ownership once; the position catches up from ACCOUNT_UPDATE', async () => {
  const { v, ctx, link, fills } = await connected();
  const trade = (o: Record<string, unknown>) => ({ e: 'ORDER_TRADE_UPDATE', E: 2000, T: 2000, o: { s: 'BTCUSDT', S: 'BUY', o: 'LIMIT', ot: 'LIMIT', f: 'GTX', q: '0.010', p: '45000.0', x: 'TRADE', l: '0.010', z: '0.010', L: '45000.0', T: 2000, R: false, ...o } });
  const quoteFill = trade({ c: 'flmqmabc123', i: 5, X: 'FILLED', n: '0', N: 'USDT', t: 77, m: true, rp: '0' });
  link.h.frame(quoteFill);
  link.h.frame(quoteFill); // delivered twice
  assert.equal(fills.length, 1);
  assert.deepEqual(fills[0], { id: `aster:${USER.toLowerCase()}:BTCUSDT:77:5`, sym: 'BTC', side: 'bid', price: 45000, size: 0.01, feeUsd: 0, realizedUsd: 0, isMaker: true, ts: 2000, external: false, orderKey: 'BTCUSDT:5' });
  assert.equal(v.working('BTCUSDT:5'), false);
  assert.equal(v.quote('BTC', 'bid'), null);
  // Its ACCOUNT_UPDATE has not landed: the position is the last one plus the fill, and the venue is settling.
  assert.deepEqual(v.position('BTC'), { size: 0.51, entryPrice: (84000 * 0.5 + 45000 * 0.01) / 0.51 });
  assert.equal(v.settling(), true);
  link.h.frame({ e: 'ACCOUNT_UPDATE', E: 2001, T: 2000, a: { m: 'ORDER', B: [{ a: 'USDT', wb: '999.50', cw: '999.50', bc: '0' }], P: [{ s: 'BTCUSDT', pa: '0.510', ep: '83235.29411', cr: '0', up: '0', mt: 'cross', iw: '0', ps: 'BOTH' }] } });
  assert.equal(v.settling(), false);
  assert.deepEqual(v.position('BTC'), { size: 0.51, entryPrice: 83235.29411 });
  assert.equal(v.account().balanceUsd, 1049.5);
  // The user's own order fills, its fee paid in ASTER: external, the fee valued at the account's taker rate.
  link.h.frame(trade({ c: 'web_abc', i: 8, S: 'SELL', X: 'PARTIALLY_FILLED', l: '0.002', L: '44000.0', n: '0.01', N: 'ASTER', t: 78, m: false, rp: '-80.0', T: 2500 }));
  const f = fills[1];
  assert.deepEqual([f.side, f.external, f.isMaker, f.realizedUsd, f.orderKey], ['ask', true, false, -80, 'BTCUSDT:8']);
  assert.ok(Math.abs(f.feeUsd - (44000 * 0.002 * ctx.markets.BTC!.spec.takerFeeBps) / 1e4) < 1e-9);
  // A late, older description of an order never reopens a finished one, nor overwrites a newer one.
  link.h.frame({ e: 'ORDER_TRADE_UPDATE', E: 3000, T: 3000, o: { s: 'BTCUSDT', c: 'web_abc', S: 'BUY', o: 'LIMIT', q: '0.010', p: '44000.0', x: 'CANCELED', X: 'CANCELED', i: 8, l: '0', z: '0.002', T: 3000 } });
  link.h.frame({ e: 'ORDER_TRADE_UPDATE', E: 1000, T: 1000, o: { s: 'BTCUSDT', c: 'web_abc', S: 'BUY', o: 'LIMIT', q: '0.010', p: '44000.0', x: 'NEW', X: 'NEW', i: 8, l: '0', z: '0', T: 1000 } });
  assert.equal(v.working('BTCUSDT:8'), false);
  // A plan's order fills: Flume's (not external), not a quote.
  link.h.frame(trade({ c: 'flmpq1', i: 10, S: 'SELL', o: 'MARKET', ot: 'STOP_MARKET', X: 'FILLED', n: '0.7', N: 'USDT', t: 79, m: false, rp: '12.5', T: 2600 }));
  assert.deepEqual([fills[2].external, fills[2].feeUsd, fills[2].realizedUsd], [false, 0.7, 12.5]);
  // Leverage and Hedge Mode changes made elsewhere.
  link.h.frame({ e: 'ACCOUNT_CONFIG_UPDATE', E: 4000, T: 4000, ac: { s: 'BTCUSDT', l: 7 } });
  sent = [];
  await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 7, price: 45000, postOnly: true });
  assert.equal(calls('POST', '/fapi/v3/leverage').length, 0); // already 7
  const errors: VenueError[] = [];
  v.on('error', (e) => errors.push(e));
  link.h.frame({ e: 'ACCOUNT_CONFIG_UPDATE', E: 5000, T: 5000, ai: { j: false, f: false, d: true } });
  assert.deepEqual(errors.map((e) => e.code), ['fatal']);
  assert.equal(v.connected(), false);
});

it('placeOrder: market as a capped IOC or MARKET, post-only, IOC, reduce-only closes, stops and take-profits on the mark', async () => {
  const { v, link, watched } = await connected();
  link.h.frame({ e: 'ACCOUNT_UPDATE', E: 200, T: 200, a: { m: 'ORDER', B: [], P: [{ s: 'PUMPUSDT', pa: '-1000', ep: '0.002', cr: '0', up: '0', mt: 'cross', iw: '0', ps: 'BOTH' }] } });
  const last = () => sent.at(-1)!.p;
  sent = [];
  // Market buy, 50 bps past the best ask (45,060), rounded down onto the tick.
  const k1 = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.1, leverage: 5, slippageBps: 50 });
  assert.deepEqual(shape(last()), { symbol: 'BTCUSDT', side: 'BUY', quantity: '0.100', type: 'LIMIT', timeInForce: 'IOC', price: '45285.3', newOrderRespType: 'RESULT' });
  assert.match(last().newClientOrderId, /^flmp/);
  assert.match(k1, /^BTCUSDT:\d+$/);
  assert.equal(v.working(k1), false); // filled at once
  // 5% would be past PERCENT_PRICE (mark x 1.02): capped there, or Aster refuses the order.
  await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.1, leverage: 5, slippageBps: 500 });
  assert.equal(last().price, '45956.1');
  await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.1, leverage: 5, slippageBps: 500 });
  assert.equal(last().price, '44153.9'); // mark x 0.98, rounded up
  // No slippage bound given: a plain MARKET.
  await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.1, leverage: 5 });
  assert.deepEqual(shape(last()), { symbol: 'BTCUSDT', side: 'SELL', quantity: '0.100', type: 'MARKET', newOrderRespType: 'RESULT' });
  // Limits: post-only rests (and the key works), IOC takes.
  const k2 = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.02, leverage: 5, price: 44000.04, postOnly: true });
  assert.deepEqual([last().type, last().timeInForce, last().price], ['LIMIT', 'GTX', '44000.0']);
  assert.equal(v.working(k2), true);
  assert.deepEqual(v.quote('BTC', 'bid'), { price: 45000, size: 0.01 }); // a plan's order is never a quote
  await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.02, leverage: 5, price: 45050 });
  assert.equal(last().timeInForce, 'IOC');
  // Closes: reduce-only, clamped to the 0.5 long, and no leverage change for them.
  sent = [];
  await v.placeOrder({ sym: 'BTC', side: 'ask', size: 2, leverage: 9, close: true, slippageBps: 30 });
  assert.deepEqual([last().reduceOnly, last().quantity, last().timeInForce], ['true', '0.500', 'IOC']);
  assert.equal(calls('POST', '/fapi/v3/leverage').length, 0);
  await assert.rejects(v.placeOrder({ sym: 'BTC', side: 'bid', size: 1, leverage: 5, close: true }), (e) => e instanceof VenueError && e.code === 'rejected' && /No BTC position/.test(e.message));
  await assert.rejects(v.placeOrder({ sym: 'MON', side: 'ask', size: 1, leverage: 5, close: true }), /No MON position/);
  // A stop loss for the long: sell when the mark is at or below. Close-all, so it covers whatever the position grows to.
  const sl = await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.7, leverage: 5, close: true, slippageBps: 100, trigger: { price: 40000, when: 'lte' } });
  assert.deepEqual(shape(last()), { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP_MARKET', stopPrice: '40000.0', workingType: 'MARK_PRICE', closePosition: 'true', newOrderRespType: 'RESULT' });
  assert.equal(v.working(sl), true);
  await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.7, leverage: 5, close: true, trigger: { price: 50000, when: 'gte' } });
  assert.equal(last().type, 'TAKE_PROFIT_MARKET');
  // The short's stop and target: buy at or above / at or below.
  await v.placeOrder({ sym: 'PUMP', side: 'bid', size: 1000, leverage: 2, close: true, trigger: { price: 0.0021, when: 'gte' } });
  assert.deepEqual([last().type, last().stopPrice], ['STOP_MARKET', '0.002100']);
  await v.placeOrder({ sym: 'PUMP', side: 'bid', size: 1000, leverage: 2, close: true, trigger: { price: 0.0019, when: 'lte' } });
  assert.equal(last().type, 'TAKE_PROFIT_MARKET');
  // One for part of the 0.5 long closes that part only. A rounding's difference from the whole is still the whole.
  await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.1, leverage: 5, close: true, slippageBps: 100, trigger: { price: 40000, when: 'lte' } });
  assert.deepEqual([last().type, last().quantity, last().reduceOnly, last().closePosition], ['STOP_MARKET', '0.100', 'true', undefined]);
  for (const [size, whole] of [[0.499, undefined], [0.4999, 'true'], [0.5, 'true']] as const) {
    await v.placeOrder({ sym: 'BTC', side: 'ask', size, leverage: 5, close: true, trigger: { price: 40000, when: 'lte' } });
    assert.equal(last().closePosition, whole, String(size));
  }
  // An opening stop carries its size.
  await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.05, leverage: 5, trigger: { price: 46000, when: 'gte' } });
  assert.deepEqual([last().type, last().quantity, last().closePosition], ['STOP_MARKET', '0.050', undefined]);
  // A market beyond the core: its own tick and step, and its book watched.
  await v.placeOrder({ sym: 'DOGE', side: 'ask', size: 1234.6, leverage: 3, price: 0.1325449, postOnly: true });
  assert.deepEqual([last().symbol, last().quantity, last().price, last().timeInForce], ['DOGEUSDT', '1235', '0.13254', 'GTX']);
  assert.equal(watched.at(-1), 'DOGE');
  // Refused before anything is sent.
  await assert.rejects(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.0001, leverage: 5, price: 45000 }), /invalid size/);
  await assert.rejects(v.placeOrder({ sym: 'ETH', side: 'bid', size: 1, leverage: 5 }), /not tradable/);
  v.close();
});

it('cancelAll: a Stop cancels Flume\'s quotes only, a Kill every order in Flume\'s markets; flatten closes in pieces', async () => {
  const { v } = await connected();
  sent = [];
  await v.cancelAll(true);
  assert.deepEqual(calls('DELETE', '/fapi/v3/order').map((r) => r.p.orderId).sort(), ['5', '9']);
  assert.deepEqual([v.working('BTCUSDT:8'), v.working('BTCUSDT:10')], [true, true]);
  // A Kill: one sweep per market with orders, as Aster lists them now (a DOGE stop the stream never reported) and as
  // Flume knows them; never the hundreds of markets without any, nor a pair that is not Flume's.
  routes['GET /fapi/v3/openOrders'] = () => [
    order({ orderId: 8, clientOrderId: 'web_abc', price: '44000.0' }),
    order({ symbol: 'DOGEUSDT', orderId: 30, clientOrderId: 'web_doge', type: 'STOP_MARKET', origType: 'STOP_MARKET', side: 'SELL', price: '0' }),
    order({ symbol: 'BTCUSD1', orderId: 31, clientOrderId: 'web_usd1' }),
  ];
  sent = [];
  await v.cancelAll();
  assert.deepEqual(calls('DELETE', '/fapi/v3/allOpenOrders').map((r) => r.p.symbol).sort(), ['BTCUSDT', 'DOGEUSDT']);
  assert.deepEqual([v.working('BTCUSDT:8'), v.working('BTCUSDT:10')], [false, false]);
  // Aster cannot list them: what Flume knows of is swept, and the Kill says it may be short.
  link0().h.frame({ e: 'ORDER_TRADE_UPDATE', E: 7000, T: 7000, o: { s: 'MONUSDT', c: 'web_mon', S: 'BUY', o: 'LIMIT', q: '10', p: '0.02', x: 'NEW', X: 'NEW', i: 40, l: '0', z: '0', T: 7000 } });
  routes['GET /fapi/v3/openOrders'] = refuse(503, -1001, 'Internal error');
  sent = [];
  await assert.rejects(v.cancelAll(), (e) => e instanceof VenueError && e.code === 'disconnected');
  assert.deepEqual(calls('DELETE', '/fapi/v3/allOpenOrders').map((r) => r.p.symbol), ['MONUSDT']);
  assert.equal(v.working('MONUSDT:40'), false);
  // A 0.5 BTC long and a 100M PUMP short (Aster takes at most 70M per market order).
  routes['GET /fapi/v3/account'] = () => ({ canTrade: true, assets: [], positions: [
    { symbol: 'BTCUSDT', positionAmt: '0', entryPrice: '0', positionSide: 'BOTH', updateTime: 9000 },
    { symbol: 'PUMPUSDT', positionAmt: '0', entryPrice: '0', positionSide: 'BOTH', updateTime: 9000 },
  ] });
  (v as any).setPosition('PUMP', { size: -100_000_000, entryPrice: 0.002, t: 150 });
  sent = [];
  await v.flatten(); // the stream never says flat here: REST does, after the wait
  const closes = calls('POST', '/fapi/v3/order').map((r) => [r.p.symbol, r.p.side, r.p.type, r.p.quantity, r.p.reduceOnly]);
  assert.deepEqual(closes.sort(), [['BTCUSDT', 'SELL', 'MARKET', '0.500', 'true'], ['PUMPUSDT', 'BUY', 'MARKET', '30000000', 'true'], ['PUMPUSDT', 'BUY', 'MARKET', '70000000', 'true']]);
  assert.deepEqual(v.position('BTC').size, 0);
  // Still open after the close and the REST check: say so.
  routes['GET /fapi/v3/account'] = () => ({ canTrade: true, assets: [], positions: [{ symbol: 'BTCUSDT', positionAmt: '0.1', entryPrice: '45000', positionSide: 'BOTH', updateTime: 9500 }] });
  (v as any).setPosition('BTC', { size: 0.1, entryPrice: 45000, t: 9400 });
  await assert.rejects(v.flatten(), (e) => e instanceof VenueError && e.code === 'rejected' && /still open/.test(e.message));
  v.close();
});

it('refuses a key that can withdraw, cannot trade perps, is not approved or expired; Hedge Mode; no deposit', async () => {
  const attempt = async (overrides: Record<string, Route>) => {
    stubRest({ 'GET /fapi/v3/leverageBrackets': refuse(400, -1000, 'not in this test'), ...overrides });
    const ctx = parseContext(EXCHANGE_INFO, FUNDING_INFO);
    const v = new AsterVenue(ASTER.mainnet, async () => ctx, { snapshot: () => null } as unknown as MarketFeed, { wallet: USER, accountId: 0, token: AGENT, secret: KEY });
    let done = false;
    const outcome = v.connect().then(() => 'connected', (e: VenueError) => `${e.code}: ${e.message}`).finally(() => (done = true));
    await until(() => done || Boolean(links.at(-1)?.url) || links.length > 0);
    await new Promise((r) => setTimeout(r, 20)); // a listenKey refusal arrives as a close
    if (!done && links.at(-1)?.url) links.at(-1)!.h.open();
    const result = await outcome;
    v.close();
    links.length = 0;
    return result;
  };
  const agent = (a: Record<string, unknown>) => ({ 'GET /fapi/v3/agent': () => [{ agentAddress: AGENT, canPerpTrade: true, canWithdraw: false, expired: FAR, ...a }] });
  assert.match(await attempt(agent({ canWithdraw: true })), /^rejected: .*allowed to withdraw/);
  assert.match(await attempt(agent({ canWithdraw: undefined })), /^rejected: .*did not say whether/);
  assert.match(await attempt({ 'GET /fapi/v3/agent': () => ({ data: 'not a list' }) }), /^rejected: .*cannot confirm/);
  assert.match(await attempt(agent({ canPerpTrade: false })), /^read_only_key: /);
  assert.match(await attempt(agent({ agentAddress: '0x2222222222222222222222222222222222222222' })), /^bad_signature: .*not approved/);
  assert.match(await attempt(agent({ expired: 1_700_000_000_000 })), /^revoked: .*expired on 2023-11-14/);
  assert.match(await attempt({ 'GET /fapi/v3/agent': refuse(400, -1000, 'No agent found') }), /^bad_signature: .*not approved/);
  assert.match(await attempt({ 'POST /fapi/v3/listenKey': refuse(400, -5050, 'This function can only be used after deposit') }), /^no_account: .*deposit/);
  assert.match(await attempt({ 'GET /fapi/v3/account': () => ({ canTrade: true, assets: [], positions: [{ symbol: 'BTCUSDT', positionAmt: '0', entryPrice: '0', positionSide: 'LONG' }, { symbol: 'BTCUSDT', positionAmt: '0', entryPrice: '0', positionSide: 'SHORT' }] }) }), /^rejected: .*Hedge Mode/);
  assert.equal(await attempt({}), 'connected');
  // A key that is not the agent's own, or not a key at all, never reaches Aster.
  const wrong = new AsterVenue(ASTER.mainnet, async () => parseContext(EXCHANGE_INFO, FUNDING_INFO), { snapshot: () => null } as unknown as MarketFeed, { wallet: USER, accountId: 0, token: USER, secret: KEY });
  await assert.rejects(wrong.connect(), (e) => e instanceof VenueError && e.code === 'bad_signature');
  const junk = new AsterVenue(ASTER.mainnet, async () => parseContext(EXCHANGE_INFO, FUNDING_INFO), { snapshot: () => null } as unknown as MarketFeed, { wallet: USER, accountId: 0, token: AGENT, secret: 'nope' });
  await assert.rejects(junk.connect(), (e) => e instanceof VenueError && e.code === 'bad_signature');
});

it('reconnect: fetches the fills missed while down, replays what the stream sent during the snapshot; a dead key is revoked', async () => {
  const { v, link, fills, errors } = await connected();
  // The stream drops while bid 5 rests and the 0.5 BTC long is open.
  assert.equal(link.h.closed(1006, ''), true); // keep retrying
  assert.deepEqual(errors.map((e) => e.code), ['disconnected']);
  assert.equal(v.connected(), false);
  await assert.rejects(v.setQuote('BTC', 'bid', { price: 45000, size: 0.01 }, 5), (e) => e instanceof VenueError && e.code === 'disconnected');
  // Meanwhile bid 5 filled. The new socket's snapshot no longer has it; userTrades does.
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  routes['GET /fapi/v3/openOrders'] = async () => (await gate, [order({ orderId: 8, clientOrderId: 'web_abc', price: '44000.0' })]);
  routes['GET /fapi/v3/userTrades'] = (p) => (p.symbol === 'BTCUSDT'
    ? [{ buyer: true, commission: '0.0', commissionAsset: 'USDT', id: 90, maker: true, orderId: 5, price: '45000.0', qty: '0.010', quoteQty: '450', realizedPnl: '0', side: 'BUY', positionSide: 'BOTH', symbol: 'BTCUSDT', time: 1500 }]
    : []);
  link.h.open();
  await tick();
  // Events while the snapshot loads are held: a new order of the user's, and the same fill the backfill returns.
  link.h.frame({ e: 'ORDER_TRADE_UPDATE', E: 6000, T: 6000, o: { s: 'BTCUSDT', c: 'web_new', S: 'SELL', o: 'LIMIT', q: '0.010', p: '47000.0', x: 'NEW', X: 'NEW', i: 20, l: '0', z: '0', T: 6000 } });
  link.h.frame({ e: 'ORDER_TRADE_UPDATE', E: 1500, T: 1500, o: { s: 'BTCUSDT', c: 'flmqmabc123', S: 'BUY', o: 'LIMIT', q: '0.010', p: '45000.0', x: 'TRADE', X: 'FILLED', i: 5, l: '0.010', z: '0.010', L: '45000.0', n: '0', N: 'USDT', T: 1500, t: 90, m: true, rp: '0' } });
  assert.equal(v.working('BTCUSDT:20'), false);
  release();
  await until(() => v.connected());
  const backfill = calls('GET', '/fapi/v3/userTrades');
  assert.deepEqual(backfill.map((r) => r.p.symbol), ['BTCUSDT']); // only where Flume had orders or a position
  assert.ok(Number(backfill[0].p.startTime) <= Date.now() - 5_000);
  assert.equal(fills.length, 1); // the backfill and the held event are one fill
  assert.deepEqual([fills[0].orderKey, fills[0].external, fills[0].isMaker], ['BTCUSDT:5', false, true]);
  assert.equal(v.working('BTCUSDT:20'), true);
  assert.equal(v.quote('BTC', 'bid'), null);
  assert.equal(calls('GET', '/fapi/v3/agent').length, 2); // its rights are checked again on every new socket
  // The next socket cannot get a listenKey: the agent was deleted. After a good session that is a revoked key.
  assert.equal(link.h.closed(0, 'no stream url', new VenueError('bad_signature', 'No agent found')), false);
  assert.equal(errors.at(-1)!.code, 'revoked');
  assert.equal(v.connected(), false);
});

it('an agent given withdrawal rights while Flume runs stops the session at the next reconnect', async () => {
  const { v, link, errors } = await connected();
  routes['GET /fapi/v3/agent'] = () => [{ agentAddress: AGENT, canPerpTrade: true, canWithdraw: true, expired: FAR }];
  link.h.closed(1006, '');
  link.h.open();
  await until(() => errors.length === 2);
  assert.deepEqual(errors.map((e) => e.code), ['disconnected', 'revoked']);
  assert.match(errors[1].message, /allowed to withdraw/);
  assert.equal(v.connected(), false);
  assert.equal(link.stopped, true);
});

it('placeOrder: GTC limits take what they can and rest the rest; a trigger with a price is a stop-limit', async () => {
  const { v } = await connected();
  const last = () => shape(sent.at(-1)!.p);
  sent = [];
  const gtc = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.02, leverage: 5, price: 44000.04, tif: 'gtc' });
  assert.deepEqual(last(), { symbol: 'BTCUSDT', side: 'BUY', quantity: '0.020', type: 'LIMIT', timeInForce: 'GTC', price: '44000.0', newOrderRespType: 'RESULT' });
  assert.equal(v.working(gtc), true);
  // tif means nothing with post-only (GTX) or without a price (a market order); without it a priced order is IOC.
  await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.02, leverage: 5, price: 44000, tif: 'gtc', postOnly: true });
  assert.equal(last().timeInForce, 'GTX');
  await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.02, leverage: 5, tif: 'gtc' });
  assert.deepEqual([last().type, last().timeInForce, last().price], ['MARKET', undefined, undefined]);
  await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.02, leverage: 5, price: 45100 });
  assert.equal(last().timeInForce, 'IOC');
  // Stop-limit closing the 0.5 long: a sell STOP on the mark that rests at its price; reduce-only and clamped to the
  // position, since Aster's close-all is for the market forms only.
  const sl = await v.placeOrder({ sym: 'BTC', side: 'ask', size: 2, leverage: 5, close: true, price: 39900.04, trigger: { price: 40000, when: 'lte' } });
  assert.deepEqual(last(), { symbol: 'BTCUSDT', side: 'SELL', type: 'STOP', quantity: '0.500', price: '39900.0', timeInForce: 'GTC', reduceOnly: 'true', stopPrice: '40000.0', workingType: 'MARK_PRICE', newOrderRespType: 'RESULT' });
  assert.equal(v.working(sl), true);
  await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.5, leverage: 5, close: true, price: 50100, trigger: { price: 50000, when: 'gte' } });
  assert.deepEqual([last().type, last().price, last().stopPrice], ['TAKE_PROFIT', '50100.0', '50000.0']);
  // Opening ones: a buy stop above the market, a buy take-profit below it, each with its size.
  await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.05, leverage: 5, price: 46100, trigger: { price: 46000, when: 'gte' } });
  assert.deepEqual(last(), { symbol: 'BTCUSDT', side: 'BUY', type: 'STOP', quantity: '0.050', price: '46100.0', timeInForce: 'GTC', stopPrice: '46000.0', workingType: 'MARK_PRICE', newOrderRespType: 'RESULT' });
  await v.placeOrder({ sym: 'DOGE', side: 'bid', size: 1000, leverage: 2, price: 0.12, trigger: { price: 0.1205, when: 'lte' } });
  assert.deepEqual([last().symbol, last().type, last().quantity, last().price, last().stopPrice], ['DOGEUSDT', 'TAKE_PROFIT', '1000', '0.12000', '0.12050']);
  v.close();
});

it('amendOrder: a working limit\'s price and total size in one PUT, same key; trigger orders and orders gone are refused', async () => {
  const { v, link } = await connected();
  let filled = '0';
  routes['PUT /fapi/v3/order'] = (p) => order({ orderId: Number(p.orderId), price: p.price, origQty: p.quantity, executedQty: filled, timeInForce: 'GTC', updateTime: Date.now() });
  const key = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.02, leverage: 5, price: 44000, tif: 'gtc' });
  const id = key.split(':')[1];
  sent = [];
  // Price: on the tick, the size kept.
  assert.equal(await v.amendOrder(key, { price: 44100.04 }), key);
  assert.deepEqual(sent.map((r) => [r.method, r.path, shape(r.p)]), [['PUT', '/fapi/v3/order', { symbol: 'BTCUSDT', orderId: id, side: 'BUY', quantity: '0.020', price: '44100.0' }]]);
  assert.equal(await v.amendOrder(key, { price: 44100 }), key); // what it already is: nothing sent
  assert.equal(sent.length, 1);
  // Size: the new total, so a partly filled order keeps what filled.
  link.h.frame({ e: 'ORDER_TRADE_UPDATE', E: Date.now(), T: Date.now(), o: { s: 'BTCUSDT', c: 'x', S: 'BUY', o: 'LIMIT', ot: 'LIMIT', f: 'GTC', q: '0.020', p: '44100.0', X: 'PARTIALLY_FILLED', x: 'TRADE', i: Number(id), l: '0.005', z: '0.005', L: '44100.0', n: '0', N: 'USDT', T: Date.now(), t: 501, m: true, R: false, rp: '0' } });
  filled = '0.005';
  await v.amendOrder(key, { size: 0.03 });
  assert.deepEqual([sent[1].p.quantity, sent[1].p.price], ['0.030', '44100.0']);
  await v.amendOrder(key, { price: 44090, size: 0.025 });
  assert.deepEqual([sent[2].p.quantity, sent[2].p.price], ['0.025', '44090.0']);
  // Not above what has filled: refused before anything is sent.
  for (const size of [0.004, 0.005]) {
    await assert.rejects(v.amendOrder(key, { size }), (e) => e instanceof VenueError && e.code === 'rejected' && /already filled/.test(e.message));
  }
  assert.equal(sent.length, 3);
  // Trigger orders and trigger prices: Aster cannot change them in place, so the caller cancels and places anew.
  const stopLimit = await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.5, leverage: 5, close: true, price: 39900, trigger: { price: 40000, when: 'lte' } });
  sent = [];
  for (const [k, change] of [['BTCUSDT:10', { triggerPrice: 39000 }], ['BTCUSDT:10', { price: 1 }], [stopLimit, { price: 39800 }], [key, { triggerPrice: 44000 }]] as const) {
    await assert.rejects(v.amendOrder(k, change), (e) => e instanceof VenueError && e.code === 'rejected' && /Aster cannot change .* in place/.test(e.message));
  }
  assert.equal(sent.length, 0);
  // A post-only order is never moved across the book (best ask 45,060).
  const post = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 5, price: 44000, postOnly: true });
  sent = [];
  await assert.rejects(v.amendOrder(post, { price: 45060 }), (e) => e instanceof VenueError && e.code === 'crosses_book');
  assert.equal(sent.length, 0);
  // Unknown, or filled since: refused, and no longer working.
  await assert.rejects(v.amendOrder('BTCUSDT:999', { price: 44000 }), (e) => e instanceof VenueError && e.code === 'rejected' && /not working/.test(e.message));
  routes['PUT /fapi/v3/order'] = refuse(400, -2013, 'Order does not exist.');
  await assert.rejects(v.amendOrder(key, { price: 44200 }), (e) => e instanceof VenueError && e.code === 'rejected' && /filled or was cancelled/.test(e.message));
  assert.equal(v.working(key), false);
  await assert.rejects(v.amendOrder(key, { price: 44200 }), /not working/);
  v.close();
});

it('deadman: arms a countdown per quoted market, skips one already set about there, disarms the markets left and all on null', async () => {
  const { v } = await connected();
  const countdowns = () => calls('POST', '/fapi/v3/countdownCancelAll').map((r) => [r.p.symbol, Number(r.p.countdownTime)] as const);
  const near = (ms: number, want: number) => ms <= want && ms > want - 1_000; // the time left, less what the test took
  sent = [];
  const at = Date.now() + 60_000;
  await v.deadman(at, ['BTC', 'DOGE', 'ETH']); // ETH is not listed here: nothing to arm
  let c = countdowns();
  assert.deepEqual(c.map(([s]) => s), ['BTCUSDT', 'DOGEUSDT']);
  assert.ok(c.every(([, ms]) => near(ms, 60_000)), JSON.stringify(c));
  assert.ok(calls('POST', '/fapi/v3/countdownCancelAll').every((r) => r.p.signature && r.p.user === USER));
  // Called again with a deadline within 5 s of the one set: nothing sent.
  sent = [];
  await v.deadman(at + 3_000, ['BTC', 'DOGE']);
  assert.equal(sent.length, 0);
  // The runner's next beat, 30 s later: every market again, one request each, one after another.
  await v.deadman(at + 30_000, ['DOGE', 'BTC']);
  c = countdowns();
  assert.deepEqual(c.map(([s]) => s), ['DOGEUSDT', 'BTCUSDT']);
  assert.ok(c.every(([, ms]) => near(ms, 90_000)), JSON.stringify(c));
  // DOGE no longer quoted: BTC armed, then DOGE disarmed with 0.
  sent = [];
  await v.deadman(at + 60_000, ['BTC']);
  c = countdowns();
  assert.deepEqual(c.map(([s, ms]) => [s, s === 'BTCUSDT' ? near(ms, 120_000) : ms]), [['BTCUSDT', true], ['DOGEUSDT', 0]]);
  // A refusal: the rest still go out, the first refusal is thrown as 'rejected', and that market is tried again next time.
  sent = [];
  routes['POST /fapi/v3/countdownCancelAll'] = (p) => {
    if (p.symbol === 'MONUSDT') throw { status: 400, body: { code: -1000, msg: 'An unknown error occured while processing the request.' } };
    return { symbol: p.symbol, countdownTime: p.countdownTime };
  };
  await assert.rejects(v.deadman(at + 90_000, ['MON', 'BTC']), (e) => e instanceof VenueError && e.code === 'rejected' && /MONUSDT/.test(e.message));
  assert.deepEqual(countdowns().map(([s]) => s), ['MONUSDT', 'BTCUSDT']);
  routes['POST /fapi/v3/countdownCancelAll'] = baseRoutes()['POST /fapi/v3/countdownCancelAll'];
  sent = [];
  await v.deadman(at + 91_000, ['MON', 'BTC']);
  assert.deepEqual(countdowns().map(([s]) => s), ['MONUSDT']); // BTC was set a second ago
  // Stopped: every armed market disarmed, once.
  sent = [];
  await v.deadman(null, []);
  assert.deepEqual(countdowns().sort(), [['BTCUSDT', 0], ['MONUSDT', 0]]);
  sent = [];
  await v.deadman(null, ['BTC']);
  assert.equal(sent.length, 0);
  // Calls made together run one after another, in order.
  const both = [v.deadman(Date.now() + 60_000, ['BTC']), v.deadman(null, [])];
  await Promise.all(both);
  assert.deepEqual(countdowns().map(([s, ms]) => [s, ms > 0]), [['BTCUSDT', true], ['BTCUSDT', false]]);
  v.close();
});

it('deadman: an arm that got no answer may stand: the next arm sends it again and a clear covers it', async () => {
  const { v } = await connected();
  const countdowns = () => calls('POST', '/fapi/v3/countdownCancelAll').map((r) => [r.p.symbol, Number(r.p.countdownTime) > 0] as const);
  const at = Date.now() + 60_000;
  for (const next of ['arm', 'clear']) {
    routes['POST /fapi/v3/countdownCancelAll'] = refuse(503, -1006, 'execution status unknown');
    await assert.rejects(v.deadman(at, ['BTC']), (e) => e instanceof VenueError && e.code === 'rejected');
    routes['POST /fapi/v3/countdownCancelAll'] = baseRoutes()['POST /fapi/v3/countdownCancelAll'];
    sent = [];
    if (next === 'arm') await v.deadman(at, ['BTC']);
    await v.deadman(null, []);
    assert.deepEqual(countdowns(), next === 'arm' ? [['BTCUSDT', true], ['BTCUSDT', false]] : [['BTCUSDT', false]]);
  }
  v.close();
});

it('reconnect: fills missed while down that cannot be read are asked for again, before anything trades', async () => {
  const { v, link, fills } = await connected();
  const trade = { commission: '0', commissionAsset: 'USDT', id: 90, maker: true, orderId: 5, price: '45000.0', qty: '0.010', realizedPnl: '0', side: 'BUY', symbol: 'BTCUSDT', time: 1500 };
  link.h.closed(1006, '');
  // Meanwhile bid 5 filled and the long closed: the new snapshot names neither.
  routes['GET /fapi/v3/openOrders'] = () => [];
  routes['GET /fapi/v3/account'] = () => ({ canTrade: true, assets: [{ asset: 'USDT', walletBalance: '1000.00', updateTime: 10 }], positions: [] });
  routes['GET /fapi/v3/userTrades'] = refuse(503, -1001, 'try later');
  link.h.open();
  await until(() => calls('GET', '/fapi/v3/userTrades').length === 1);
  await tick();
  assert.equal(v.connected(), false);
  routes['GET /fapi/v3/userTrades'] = () => [trade];
  link.h.closed(1006, ''); // the link was bounced
  link.h.open();
  await until(() => v.connected());
  assert.deepEqual(calls('GET', '/fapi/v3/userTrades').map((r) => r.p.symbol), ['BTCUSDT', 'BTCUSDT']);
  assert.deepEqual(fills.map((f) => f.orderKey), ['BTCUSDT:5']);
  assert.equal(v.settling(), false);
});

it("a plan's order whose answer was lost is cancelled when it turns up", async () => {
  const { v, link } = await connected();
  routes['POST /fapi/v3/order'] = refuse(503, -1006, 'execution status unknown');
  await assert.rejects(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 5, price: 44_000, postOnly: true }), (e) => e instanceof VenueError && e.code === 'disconnected');
  const cid = calls('POST', '/fapi/v3/order').at(-1)!.p.newClientOrderId;
  link.h.frame({ e: 'ORDER_TRADE_UPDATE', E: 6000, T: 6000, o: { s: 'BTCUSDT', c: cid, S: 'BUY', o: 'LIMIT', q: '0.010', p: '44000.0', x: 'NEW', X: 'NEW', i: 77, l: '0', z: '0', T: 6000 } });
  await until(() => calls('DELETE', '/fapi/v3/order').some((r) => r.p.orderId === '77'));
  assert.equal(v.working('BTCUSDT:77'), false);
});

it('reconnect: reads back from the last sign of life, also a market whose order was sent into the dead stream', async () => {
  const { v, link, fills } = await connected();
  // The stream dies without a close, which the watchdog notices only 60 s later. Since then the user's ask 9 filled...
  const seenAt = Date.now() - 60_000;
  const trade = (o: { id: number; orderId: number; price: string; qty: string; side: string; symbol: string }) => ({ commission: '0.1', commissionAsset: 'USDT', maker: true, realizedPnl: '0', time: seenAt + 20_000, ...o });
  const open = (await baseRoutes()['GET /fapi/v3/openOrders']({})) as { orderId: number }[];
  routes['GET /fapi/v3/openOrders'] = () => open.filter((o) => o.orderId !== 9);
  // ...and a market order opened DOGE, which was flat and has no order in the book.
  await v.placeOrder({ sym: 'DOGE', side: 'bid', size: 1000, leverage: 3 });
  const trades = [
    trade({ id: 91, orderId: 9, price: '46000.0', qty: '0.020', side: 'SELL', symbol: 'BTCUSDT' }),
    trade({ id: 92, orderId: 101, price: '0.13', qty: '1000', side: 'BUY', symbol: 'DOGEUSDT' }),
  ];
  routes['GET /fapi/v3/userTrades'] = (p) => trades.filter((t) => t.symbol === p.symbol && t.time >= Number(p.startTime));
  link.h.closed(1006, '', undefined, seenAt);
  link.h.open();
  await until(() => v.connected());
  assert.deepEqual(fills.map((f) => [f.orderKey, f.size, f.external]).sort(), [['BTCUSDT:9', 0.02, false], ['DOGEUSDT:101', 1000, false]]);
  v.close();
});

it('readFills: the markets that matter first, then all the others in the background, from the time given', async () => {
  const { v, ctx, fills } = await connected({ own: ['PUMPUSDT:3'] }); // a quote from before the restart, gone since
  const trade = (symbol: string, id: number) => ({ commission: '0.1', commissionAsset: 'USDT', id, maker: false, orderId: 9, price: '45000.0', qty: '0.010', realizedPnl: '-2', side: 'SELL', symbol, time: 5_000 });
  // A stop that closed DOGE while Flume was away: nothing there now but the order itself.
  routes['GET /fapi/v3/allOrders'] = () => [order({ symbol: 'DOGEUSDT', orderId: 9, status: 'FILLED', executedQty: '0.010', updateTime: 5_000 }), order({ symbol: 'MONUSDT', orderId: 8, status: 'FILLED', executedQty: '1', updateTime: 3_000 })];
  let budget = 1;
  routes['GET /fapi/v3/userTrades'] = (p) => (budget-- > 0 ? [trade(p.symbol, 91)] : refuse(429, -1003, 'Too many requests')());
  const asked = () => calls('GET', '/fapi/v3/userTrades').map((r) => r.p.symbol);

  await assert.rejects(v.readFills(4_000), (e) => e instanceof VenueError && e.code === 'rate_limited');
  assert.deepEqual(asked(), ['BTCUSDT', 'PUMPUSDT']);
  sent = [];
  budget = 99;
  await v.readFills(4_000); // goes on with what is unread
  assert.deepEqual(asked(), ['PUMPUSDT', 'DOGEUSDT']);
  await until(() => asked().length === ctx.bySymbol.size - 1, 5_000);
  assert.deepEqual(new Set(['BTCUSDT', ...asked()]), new Set(ctx.bySymbol.keys())); // every listed market, once
  assert.ok(calls('GET', '/fapi/v3/userTrades').every((r) => r.p.startTime === '4000'));
  await until(() => fills.length === ctx.bySymbol.size);
  assert.deepEqual([v.position('BTC').size, v.settling()], [0.5, false]); // the position counts those fills already
  v.close();
});

it('readFills: a background read that fails is tried again until it succeeds', async () => {
  const { v } = await connected();
  let refused = 0;
  routes['GET /fapi/v3/userTrades'] = (p) => (p.symbol !== 'BTCUSDT' && refused++ < 1 ? refuse(429, -1003, 'Too many requests')() : []);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  await v.readFills(4_000);
  await vi.advanceTimersByTimeAsync(30_000);
  const others = () => calls('GET', '/fapi/v3/userTrades').map((r) => r.p.symbol).filter((s) => s !== 'BTCUSDT');
  assert.equal(others().length, 1); // refused: nothing more for a minute
  await vi.advanceTimersByTimeAsync(60_000);
  assert.equal(others()[1], others()[0]);
  assert.equal((v as any).unread, null); // all read
  v.close();
});
