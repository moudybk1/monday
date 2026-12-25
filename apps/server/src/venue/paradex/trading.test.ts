// Offline replay of the subkey session: REST answers in the documented shapes (docs.paradex.trade API reference), the
// private channels as JSON-RPC notifications, a fake socket and a stubbed fetch. The live half is smoke.ts.

import { readFileSync } from 'node:fs';
import { ec, typedData } from 'starknet';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VenueError, type MarketFeed, type MarketSnapshot, type VenueFill } from '../types';
import { createParadexDriver, credentialsFrom, KEY_FIELDS } from './index';
import { NETWORKS, ParadexHttpError, parseMarkets, type ParadexContext } from './rest';
import { modifyTypedData, orderTypedData, publicKeyOf } from './signing';
import type { LinkHandlers } from './socket';
import { advance, authError, MAIN_KEY_MESSAGE, ParadexVenue, refusal, venueError, type WireOrder } from './trading';

const link = vi.hoisted(() => ({ h: null as LinkHandlers | null, sent: [] as { method: string; params: any; id: number }[], bounced: 0 }));
vi.mock('./socket', async (orig) => ({
  ...(await orig<typeof import('./socket')>()),
  openLink: (_url: string, h: LinkHandlers) => {
    Object.assign(link, { h, sent: [], bounced: 0 });
    queueMicrotask(() => h.open());
    return { send: (method: string, params: any, id: number) => (link.sent.push({ method, params, id }), true), bounce: () => link.bounced++, ok() {}, stop() {}, lastFrameAt: () => Date.now() };
  },
}));

const markets = parseMarkets(JSON.parse(readFileSync(new URL('./fixtures/markets-perp.json', import.meta.url), 'utf8')));
const ctx: ParadexContext = { chainId: 'PRIVATE_SN_PARACLEAR_TESTNET', markets, bySymbol: new Map(Object.values(markets).map((m) => [m.symbol, m])) };
const ACCOUNT = '0x129f3dc1b8962d8a87abc692424c78fda963ade0e1cd17bf3d1c26f8d41ee7a';
const SUBKEY = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcd';
const MAIN_PUB = '0x7a6b1c5e0c3d7f2b0ff8b2c5b3a8f0b3e4c9d1a2b3c4d5e6f708192a3b4c5d6';
const tick = () => new Promise((r) => setTimeout(r, 0));
const jwt = (exp: number) => `x.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.y`;

const snap: MarketSnapshot = { sym: 'BTC', mark: 45_000, oracle: 45_010, mid: 45_000, bestBid: 44_990, bestAsk: 45_010, bids: [], asks: [], fundingRate: 0, openInterest: 0, updatedAt: Date.now() };
const feed = { snapshot: (sym: string) => (sym === 'BTC' ? snap : null) } as unknown as MarketFeed;

interface Call { method: string; path: string; headers: Record<string, string>; body: any }
let calls: Call[];
let routes: Record<string, (c: Call) => unknown>;
const route = (key: string, fn: (c: Call) => unknown) => (routes[key] = fn);

beforeEach(() => {
  Object.assign(link, { h: null, sent: [], bounced: 0 });
  calls = [];
  routes = {
    [`POST /auth/${publicKeyOf(SUBKEY)}`]: () => ({ jwt_token: jwt(Math.floor(Date.now() / 1000) + 300) }),
    'GET /account/info': () => ({ results: [{ account: ACCOUNT, public_key: MAIN_PUB, is_deployed: true, onboarding_status: 'ONBOARDED', kind: 'main' }] }),
    'GET /orders': () => ({ results: [] }),
    'GET /positions': () => ({ results: [] }),
    'GET /balance': () => ({ results: [{ token: 'USDC', size: '1000.5', last_updated_at: 1 }] }),
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const c: Call = { method: init.method ?? 'GET', path: u.pathname.replace('/v1', '') + u.search, headers: init.headers as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(c);
    const fn = routes[`${c.method} ${c.path}`] ?? routes[`${c.method} ${u.pathname.replace('/v1', '')}`];
    if (!fn) return new Response(JSON.stringify({ error: 'NOT_FOUND', message: c.path }), { status: 404 });
    try {
      const body = fn(c);
      return body === null ? new Response(null, { status: 204 }) : new Response(JSON.stringify(body), { status: 200 });
    } catch (e) {
      const h = e as ParadexHttpError;
      return new Response(JSON.stringify({ error: h.code, message: h.message }), { status: h.status });
    }
  }));
});
afterEach(() => vi.unstubAllGlobals());

const push = (channel: string, data: unknown) => link.h!.message({ channel, market: (data as { market?: string }).market, data });

/** Signs in: auth, the four subscriptions, the REST snapshot. */
async function connected(opts: { own?: string[]; saved?: string[][] } = {}) {
  const saved: string[][] = opts.saved ?? [];
  const v = new ParadexVenue({ cfg: NETWORKS.testnet, context: async () => ctx, feed, creds: credentialsFrom({ account: ACCOUNT, subkey: SUBKEY }), own: { load: () => opts.own ?? [], save: (k) => saved.push(k) } });
  const fills: VenueFill[] = [];
  const errors: VenueError[] = [];
  v.on('fill', (f) => fills.push(f));
  v.on('error', (e) => errors.push(e));
  const p = v.connect();
  for (let i = 0; i < 20 && !link.sent.length; i++) await tick();
  expect(link.sent[0]).toMatchObject({ method: 'auth', id: 1 });
  link.h!.answer({ id: 1, result: { node_id: 'n' } });
  expect(link.sent.slice(1).map((s) => s.params.channel)).toEqual(['orders.ALL', 'fills.ALL', 'positions', 'balance_events']);
  for (const s of link.sent.slice(1)) link.h!.answer({ id: s.id, result: { channel: s.params.channel } });
  await p;
  return { v, fills, errors, saved };
}

const order = (o: Partial<WireOrder>): WireOrder => ({
  id: '100', account: ACCOUNT, client_id: '', market: 'BTC-USD-PERP', side: 'BUY', type: 'LIMIT', instruction: 'POST_ONLY', size: '0.01', remaining_size: '0.01',
  price: '44000', status: 'OPEN', flags: [], last_updated_at: 1000, ...o,
});

const verifies = (sig: string, td: ReturnType<typeof orderTypedData>) => {
  const [r, s] = JSON.parse(sig) as [string, string];
  return ec.starkCurve.verify(new ec.starkCurve.Signature(BigInt(r), BigInt(s)), typedData.getMessageHash(td, ACCOUNT), ec.starkCurve.getPublicKey(SUBKEY));
};

describe('credentials', () => {
  it('the key form is the account and the subkey', () => {
    expect(KEY_FIELDS.map((f) => [f.name, !!f.secret])).toEqual([['account', false], ['subkey', true]]);
    expect(credentialsFrom({ account: ` ${ACCOUNT.toUpperCase().replace('0X', '0x')} `, subkey: SUBKEY })).toEqual({ wallet: ACCOUNT, accountId: 0, token: publicKeyOf(SUBKEY), secret: SUBKEY });
  });

  it('names the field that is wrong', () => {
    const bad = (body: unknown, re: RegExp) => expect(() => credentialsFrom(body)).toThrow(re);
    bad({ subkey: SUBKEY }, /account/);
    bad({ account: ACCOUNT }, /subkey/);
    bad(null, /account and subkey/);
    bad({ account: 'paradex', subkey: SUBKEY }, /^account:/);
    bad({ account: '0x0', subkey: SUBKEY }, /^account:/);
    bad({ account: ACCOUNT, subkey: 'hunter2' }, /^subkey:/);
    try {
      credentialsFrom({ account: ACCOUNT, subkey: 'x' });
    } catch (e) {
      expect(e).toBeInstanceOf(VenueError);
      expect((e as VenueError).code).toBe('rejected');
    }
  });
});

describe('sign-in', () => {
  it('mints a JWT with the subkey for the main account, then reads the account', async () => {
    const { v } = await connected();
    const auth = calls[0];
    expect(auth.path).toBe(`/auth/${publicKeyOf(SUBKEY)}`); // the subkey's own path, or Paradex checks the main key
    expect(auth.headers['PARADEX-STARKNET-ACCOUNT']).toBe(ACCOUNT);
    expect(Number(auth.headers['PARADEX-SIGNATURE-EXPIRATION']) - Number(auth.headers['PARADEX-TIMESTAMP'])).toBe(300);
    expect(calls.slice(1).map((c) => `${c.method} ${c.path}`)).toEqual(['GET /account/info', 'GET /orders', 'GET /positions', 'GET /balance']);
    expect(calls[1].headers.Authorization).toMatch(/^Bearer x\./);
    expect(v.connected()).toBe(true);
    expect(v.account()).toEqual({ accountId: 0, balanceUsd: 1000.5, canTrade: true });
    v.close();
  });

  it('refuses the main key: it can withdraw', async () => {
    routes['GET /account/info'] = () => ({ results: [{ account: ACCOUNT, public_key: `0x00${publicKeyOf(SUBKEY).slice(2)}`, is_deployed: true }] });
    const v = new ParadexVenue({ cfg: NETWORKS.testnet, context: async () => ctx, feed, creds: credentialsFrom({ account: ACCOUNT, subkey: SUBKEY }) });
    await expect(v.connect()).rejects.toMatchObject({ code: 'rejected', message: MAIN_KEY_MESSAGE });
    expect(link.h).toBeNull(); // no socket was opened
  });

  it('fails closed when Paradex does not name the main key', async () => {
    routes['GET /account/info'] = () => ({ results: [{ account: ACCOUNT, is_deployed: true }] });
    const v = new ParadexVenue({ cfg: NETWORKS.testnet, context: async () => ctx, feed, creds: credentialsFrom({ account: ACCOUNT, subkey: SUBKEY }) });
    await expect(v.connect()).rejects.toMatchObject({ code: 'rejected', message: expect.stringMatching(/cannot confirm/) });
  });

  it('maps /auth refusals to what they say about the key', async () => {
    routes[`POST /auth/${publicKeyOf(SUBKEY)}`] = () => {
      throw new ParadexHttpError(401, 'INVALID_STARKNET_SIGNATURE', 'signature does not verify');
    };
    const v = new ParadexVenue({ cfg: NETWORKS.testnet, context: async () => ctx, feed, creds: credentialsFrom({ account: ACCOUNT, subkey: SUBKEY }) });
    await expect(v.connect()).rejects.toMatchObject({ code: 'bad_signature' });
    const e = (code: string, status = 400) => authError(new ParadexHttpError(status, code, code), false).code;
    expect([e('SUBKEY_REVOKED'), e('NOT_ONBOARDED'), e('GEO_IP_BLOCK', 403), e('IP_NOT_ALLOWED', 403), e('X', 429), e('X', 503)]).toEqual(['revoked', 'no_account', 'fatal', 'rejected', 'rate_limited', 'disconnected']);
    expect(authError(new ParadexHttpError(401, 'UNAUTHORIZED_ERROR', ''), true).code).toBe('revoked'); // was good, now refused
    expect(authError(new TypeError('fetch failed'), true).code).toBe('disconnected');
  });

  it('an account waiting for its first deposit cannot trade', async () => {
    routes['GET /account/info'] = () => ({ results: [{ account: ACCOUNT, public_key: MAIN_PUB, is_deployed: false, onboarding_status: 'ONBOARDING' }] });
    const { v } = await connected();
    expect(v.account().canTrade).toBe(false);
    v.close();
  });

  it("adopts Flume's quotes from before a restart, cancels a second one on a side, leaves the user's orders alone", async () => {
    routes['GET /orders'] = () => ({ results: [
      order({ id: '1', client_id: 'flqold1', price: '44000' }), // Flume's bid, by its client id
      order({ id: '2', client_id: 'flqold2', price: '43900' }), // a second Flume bid: a stray
      order({ id: '3', client_id: 'mine', price: '43000' }), // the user's own bid
      order({ id: '4', client_id: '', side: 'SELL', price: '46000' }), // remembered as Flume's ask by the store
    ] });
    routes['DELETE /orders/2'] = () => null;
    const { v, saved } = await connected({ own: ['4', '99'] });
    await tick();
    expect(v.quote('BTC', 'bid')).toEqual({ price: 44_000, size: 0.01 });
    expect(v.quote('BTC', 'ask')).toEqual({ price: 46_000, size: 0.01 });
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/orders/2']);
    expect(saved.at(-1)!.sort()).toEqual(['1', '2', '4']); // '99' was gone; '2' until its cancel lands
    push('orders', order({ id: '2', client_id: 'flqold2', status: 'CLOSED', remaining_size: '0.01', last_updated_at: 2000 }));
    expect(saved.at(-1)!.sort()).toEqual(['1', '4']);
    expect(v.working('3')).toBe(true);
    v.close();
  });
});

describe('quotes', () => {
  it('places a post-only limit, signed, and resolves when it rests', async () => {
    const { v } = await connected();
    route('POST /orders', (c) => order({ id: '500', client_id: c.body.client_id, status: 'NEW', price: c.body.price, size: c.body.size, remaining_size: c.body.size, last_updated_at: 10 }));
    let done = false;
    const p = v.setQuote('BTC', 'bid', { price: 44_000.04, size: 0.011 }, 3).then(() => (done = true));
    for (let i = 0; i < 10 && !calls.some((c) => c.method === 'POST' && c.path === '/orders'); i++) await tick();
    const post = calls.find((c) => c.path === '/orders' && c.method === 'POST')!;
    expect(post.body).toMatchObject({ market: 'BTC-USD-PERP', side: 'BUY', type: 'LIMIT', price: '44000', size: '0.011', instruction: 'POST_ONLY' });
    expect(post.body.client_id).toMatch(/^flq/);
    expect(post.body.flags).toBeUndefined();
    expect(verifies(post.body.signature, orderTypedData(ctx.chainId, post.body, post.body.signature_timestamp))).toBe(true);
    await tick();
    expect(done).toBe(false); // NEW is not resting yet
    push('orders', order({ id: '500', client_id: post.body.client_id, price: '44000', size: '0.011', remaining_size: '0.011', last_updated_at: 20 }));
    await p;
    expect(v.quote('BTC', 'bid')).toEqual({ price: 44_000, size: 0.011 });
    // The same target again costs nothing.
    const n = calls.length;
    await v.setQuote('BTC', 'bid', { price: 44_000, size: 0.011 }, 3);
    expect(calls.length).toBe(n);
    v.close();
  });

  it('changes a resting quote in place with a signed ModifyOrder', async () => {
    routes['GET /orders'] = () => ({ results: [order({ id: '7', client_id: 'flqa', price: '44000' })] });
    const { v } = await connected();
    route('PUT /orders/7', (c) => order({ id: '7', client_id: 'flqa', price: '44000', status: 'OPEN', last_updated_at: 1500, request_info: { id: 'r1', request_type: 'MODIFY_ORDER', status: 'PENDING' }, ...{ size: c.body.size } }));
    const p = v.setQuote('BTC', 'bid', { price: 44_100, size: 0.02 }, 3);
    for (let i = 0; i < 10 && !calls.some((c) => c.method === 'PUT'); i++) await tick();
    const put = calls.find((c) => c.method === 'PUT')!;
    expect(put.body).toMatchObject({ id: '7', market: 'BTC-USD-PERP', side: 'BUY', type: 'LIMIT', price: '44100', size: '0.02' });
    expect(verifies(put.body.signature, modifyTypedData(ctx.chainId, put.body, put.body.signature_timestamp))).toBe(true);
    push('orders', order({ id: '7', client_id: 'flqa', price: '44100', size: '0.02', remaining_size: '0.02', last_updated_at: 2000, request_info: { request_type: 'MODIFY_ORDER', status: 'SUCCESS' } }));
    await p;
    expect(v.quote('BTC', 'bid')).toEqual({ price: 44_100, size: 0.02 });
    v.close();
  });

  it('a refused change and a post-only that would take come back as errors; a change to a gone order is not one', async () => {
    routes['GET /orders'] = () => ({ results: [order({ id: '7', client_id: 'flqa' })] });
    const { v } = await connected();
    route('PUT /orders/7', () => order({ id: '7', client_id: 'flqa', last_updated_at: 1500 }));
    const p = v.setQuote('BTC', 'bid', { price: 44_100, size: 0.01 }, 3);
    for (let i = 0; i < 10 && !calls.some((c) => c.method === 'PUT'); i++) await tick();
    push('orders', order({ id: '7', client_id: 'flqa', last_updated_at: 2000, request_info: { request_type: 'MODIFY_ORDER', status: 'REJECTED', message: 'POST_ONLY_WOULD_CROSS' } }));
    await expect(p).rejects.toMatchObject({ code: 'crosses_book' });

    route('PUT /orders/7', () => {
      throw new ParadexHttpError(400, 'ORDER_IS_CLOSED', 'closed');
    });
    await v.setQuote('BTC', 'bid', { price: 44_200, size: 0.01 }, 3); // filled under us: the slot is empty, no error
    expect(v.quote('BTC', 'bid')).toBeNull();

    route('POST /orders', (c) => order({ id: '8', client_id: c.body.client_id, status: 'NEW', last_updated_at: 3000 }));
    const q = v.setQuote('BTC', 'ask', { price: 44_000, size: 0.01 }, 3);
    for (let i = 0; i < 10 && !calls.some((c) => c.method === 'POST' && c.path === '/orders'); i++) await tick();
    const cid = calls.find((c) => c.method === 'POST' && c.path === '/orders')!.body.client_id;
    push('orders', order({ id: '8', client_id: cid, side: 'SELL', status: 'CLOSED', cancel_reason: 'POST_ONLY_WOULD_CROSS', last_updated_at: 4000 }));
    await expect(q).rejects.toMatchObject({ code: 'crosses_book' });
    expect(v.quote('BTC', 'ask')).toBeNull();
    v.close();
  });

  it('replaces a partly filled quote rather than changing its size', async () => {
    routes['GET /orders'] = () => ({ results: [order({ id: '7', client_id: 'flqa', size: '0.02', remaining_size: '0.015' })] });
    const { v } = await connected();
    route('DELETE /orders/7', () => null);
    route('POST /orders', (c) => order({ id: '9', client_id: c.body.client_id, price: c.body.price, size: c.body.size, remaining_size: c.body.size, last_updated_at: 5000 }));
    const p = v.setQuote('BTC', 'bid', { price: 44_000, size: 0.02 }, 3);
    for (let i = 0; i < 10 && !calls.some((c) => c.method === 'DELETE'); i++) await tick();
    push('orders', order({ id: '7', client_id: 'flqa', status: 'CLOSED', last_updated_at: 4000 }));
    await p;
    expect(calls.filter((c) => c.method !== 'GET' && !c.path.startsWith('/auth')).map((c) => `${c.method} ${c.path}`)).toEqual(['DELETE /orders/7', 'POST /orders']);
    expect(v.quote('BTC', 'bid')).toEqual({ price: 44_000, size: 0.02 });
    v.close();
  });

  it('refuses a quote under the minimum order without a request', async () => {
    const { v } = await connected();
    await expect(v.setQuote('BTC', 'bid', { price: 44_000, size: 0.0002 }, 3)).rejects.toMatchObject({ code: 'rejected', message: expect.stringMatching(/\$10 minimum/) });
    v.close();
  });

  it("a Stop cancels Flume's quotes only; a kill cancels every order in the market", async () => {
    routes['GET /orders'] = () => ({ results: [order({ id: '1', client_id: 'flqa' }), order({ id: '3', client_id: 'user', price: '43000' }), order({ id: '5', client_id: 'flpplan', type: 'STOP_LOSS_MARKET', side: 'SELL', status: 'UNTRIGGERED', flags: ['REDUCE_ONLY'] })] });
    const { v } = await connected();
    route('DELETE /orders/1', () => {
      queueMicrotask(() => push('orders', order({ id: '1', client_id: 'flqa', status: 'CLOSED', last_updated_at: 2000 })));
      return null;
    });
    await v.cancelAll(true);
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/orders/1']);
    expect([v.working('3'), v.working('5')]).toEqual([true, true]);
    route('DELETE /orders', (c) => {
      expect(c.path).toBe('/orders?market=BTC-USD-PERP');
      queueMicrotask(() => ['3', '5'].forEach((id) => push('orders', order({ id, status: 'CLOSED', last_updated_at: 3000 }))));
      return null;
    });
    await v.cancelAll(false);
    expect([v.working('3'), v.working('5')]).toEqual([false, false]);
    v.close();
  });
});

describe('plan orders', () => {
  let n = 0;
  const placed = async (v: ParadexVenue, spec: Parameters<ParadexVenue['placeOrder']>[0], status: Partial<WireOrder> = { status: 'OPEN' }) => {
    route('POST /orders', (c) => order({ id: `p${++n}`, client_id: c.body.client_id, side: c.body.side, type: c.body.type, last_updated_at: 10, ...status }));
    const key = await v.placeOrder(spec);
    return { key, body: calls.filter((c) => c.method === 'POST' && c.path === '/orders').at(-1)!.body };
  };

  it('translates OrderSpec into Paradex orders', async () => {
    routes['GET /positions'] = () => ({ results: [{ market: 'BTC-USD-PERP', size: '0.5', average_entry_price: '44000', status: 'OPEN', last_updated_at: 1 }] });
    const { v } = await connected();
    // A limit that rests; a limit that takes.
    expect((await placed(v, { sym: 'BTC', side: 'bid', size: 0.01, leverage: 2, price: 44_000, postOnly: true })).body).toMatchObject({ type: 'LIMIT', instruction: 'POST_ONLY', price: '44000' });
    expect((await placed(v, { sym: 'BTC', side: 'bid', size: 0.01, leverage: 2, price: 45_100 }, { status: 'CLOSED', remaining_size: '0' })).body).toMatchObject({ type: 'LIMIT', instruction: 'IOC' });
    // A market order with Flume's cap: an IOC limit at the far touch plus the slippage, rounded inside it.
    const capped = (await placed(v, { sym: 'BTC', side: 'bid', size: 0.01, leverage: 2, slippageBps: 50 }, { status: 'CLOSED', remaining_size: '0' })).body;
    expect(capped).toMatchObject({ type: 'LIMIT', instruction: 'IOC', price: '45235' }); // 45,010 * 1.005 = 45,235.05
    // Without one: Paradex's market order, which signs price 0 and sends none.
    const market = (await placed(v, { sym: 'BTC', side: 'ask', size: 0.01, leverage: 2 }, { status: 'CLOSED', remaining_size: '0' })).body;
    expect(market.type).toBe('MARKET');
    expect(market.price).toBeUndefined();
    expect(market.client_id).toMatch(/^flp/);
    // A close is reduce-only and clamped to the position.
    expect((await placed(v, { sym: 'BTC', side: 'ask', size: 2, leverage: 2, close: true, slippageBps: 50 }, { status: 'CLOSED', remaining_size: '0' })).body).toMatchObject({ size: '0.5', flags: ['REDUCE_ONLY'], price: '44765.1' }); // 44,990 * 0.995 = 44,765.05, up to the tick
    // Triggers on a long: above the mark a take profit, below a stop loss; both keep their size.
    const tp = await placed(v, { sym: 'BTC', side: 'ask', size: 2, leverage: 2, close: true, trigger: { price: 47_000, when: 'gte' } }, { status: 'UNTRIGGERED' });
    expect(tp.body).toMatchObject({ type: 'TAKE_PROFIT_MARKET', trigger_price: '47000', size: '2', flags: ['REDUCE_ONLY'] });
    expect(tp.body.price).toBeUndefined();
    expect(v.working(tp.key)).toBe(true);
    expect((await placed(v, { sym: 'BTC', side: 'ask', size: 0.5, leverage: 2, close: true, trigger: { price: 43_000, when: 'lte' } }, { status: 'UNTRIGGERED' })).body.type).toBe('STOP_LOSS_MARKET');
    // A stop that opens: a plain stop.
    expect((await placed(v, { sym: 'BTC', side: 'bid', size: 0.01, leverage: 2, trigger: { price: 46_000, when: 'gte' } }, { status: 'UNTRIGGERED' })).body.type).toBe('STOP_MARKET');
    // A trigger the mark has passed goes as the order it would become.
    expect((await placed(v, { sym: 'BTC', side: 'ask', size: 0.5, leverage: 2, close: true, trigger: { price: 45_500, when: 'lte' } }, { status: 'CLOSED', remaining_size: '0' })).body.type).toBe('MARKET');
    v.close();
  });

  it('refuses what Paradex would refuse, before sending it', async () => {
    const { v } = await connected();
    await expect(v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, close: true })).rejects.toMatchObject({ code: 'rejected', message: 'No BTC position for this order to close.' });
    await expect(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.0001, leverage: 1 })).rejects.toMatchObject({ message: expect.stringMatching(/minimum/) });
    await expect(v.placeOrder({ sym: 'MON', side: 'bid', size: 1000, leverage: 1, slippageBps: 10 })).rejects.toMatchObject({ message: expect.stringMatching(/no MON price/) });
    expect(calls.some((c) => c.method === 'POST' && c.path === '/orders')).toBe(false);
    v.close();
  });

  it('an order closed with nothing done is refused with its reason; HTTP errors map to codes', async () => {
    const { v } = await connected();
    route('POST /orders', (c) => order({ id: 'z', client_id: c.body.client_id, status: 'CLOSED', cancel_reason: 'NOT_ENOUGH_MARGIN', last_updated_at: 10 }));
    await expect(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 1 })).rejects.toMatchObject({ code: 'rejected', message: expect.stringMatching(/NOT_ENOUGH_MARGIN/) });
    route('POST /orders', () => {
      throw new ParadexHttpError(429, 'RATE_LIMITED', 'slow down');
    });
    await expect(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 1 })).rejects.toMatchObject({ code: 'rate_limited' });
    expect(venueError(new ParadexHttpError(403, 'INVALID_TOKEN_SCOPE', ''), 'x').code).toBe('read_only_key');
    expect(venueError(new ParadexHttpError(400, 'INVALID_ORDER_SIZE', ''), 'x').code).toBe('rejected');
    expect(venueError(new ParadexHttpError(502, 'HTTP_502', ''), 'x').code).toBe('disconnected');
    expect(venueError(new Error('timeout'), 'x').code).toBe('disconnected');
    expect(refusal(undefined, 'closed it').message).toBe('Paradex closed it: no reason given');
    v.close();
  });

  it('flatten closes every position with reduce-only market orders', async () => {
    routes['GET /positions'] = () => ({ results: [{ market: 'BTC-USD-PERP', size: '-0.25', average_entry_price: '45000', status: 'OPEN', last_updated_at: 1 }, { market: 'ETH-USD-PERP', size: '0', status: 'CLOSED', last_updated_at: 1 }] });
    const { v } = await connected();
    route('POST /orders', (c) => {
      queueMicrotask(() => push('fills', { id: 'f9', account: ACCOUNT, market: 'BTC-USD-PERP', order_id: 'c1', client_id: c.body.client_id, side: 'BUY', liquidity: 'TAKER', price: '45010', size: '0.25', fee: '2.25', realized_pnl: '-2.5', created_at: Date.now(), fill_type: 'FILL' }));
      return order({ id: 'c1', client_id: c.body.client_id, side: 'BUY', type: 'MARKET', size: '0.25', remaining_size: '0', status: 'CLOSED', last_updated_at: 10 });
    });
    await v.flatten();
    const body = calls.find((c) => c.method === 'POST' && c.path === '/orders')!.body;
    expect(body).toMatchObject({ type: 'MARKET', side: 'BUY', size: '0.25', flags: ['REDUCE_ONLY'] });
    expect(v.position('BTC').size).toBe(0);
    v.close();
  });
});

describe('fills, positions, balance', () => {
  it('emits each fill once, with fees, realised PnL, maker flag, order key and who placed it', async () => {
    routes['GET /orders'] = () => ({ results: [order({ id: '1', client_id: 'flqa' })] });
    const { v, fills } = await connected();
    const f = { id: 'f1', account: ACCOUNT, market: 'BTC-USD-PERP', order_id: '1', client_id: 'flqa', side: 'BUY', liquidity: 'MAKER', price: '44000', size: '0.01', fee: '-0.01', realized_pnl: '0', created_at: 5_000, fill_type: 'FILL' };
    push('fills', f);
    push('fills', f); // delivered twice
    push('fills', { ...f, id: 'f2', order_id: 'u1', client_id: 'by-hand', side: 'SELL', liquidity: 'TAKER', fee: '0.09', realized_pnl: '1.5', created_at: 6_000 });
    push('fills', { ...f, id: 'f3', market: 'AAPL-USD-PERP' }); // not one of Flume's markets
    expect(fills).toEqual([
      { id: `paradex:${ACCOUNT}:FILL:f1`, sym: 'BTC', side: 'bid', price: 44_000, size: 0.01, feeUsd: -0.01, realizedUsd: 0, isMaker: true, ts: 5_000, external: false, orderKey: '1' },
      { id: `paradex:${ACCOUNT}:FILL:f2`, sym: 'BTC', side: 'ask', price: 44_000, size: 0.01, feeUsd: 0.09, realizedUsd: 1.5, isMaker: false, ts: 6_000, external: true, orderKey: 'u1' },
    ]);
    v.close();
  });

  it('the position follows the fills until the position update lands', async () => {
    routes['GET /positions'] = () => ({ results: [{ market: 'BTC-USD-PERP', size: '0.1', average_entry_price: '40000', status: 'OPEN', last_updated_at: 1_000 }] });
    const { v } = await connected();
    expect(v.position('BTC')).toEqual({ size: 0.1, entryPrice: 40_000 });
    push('fills', { id: 'f1', account: ACCOUNT, market: 'BTC-USD-PERP', order_id: 'p1', client_id: 'flpx', side: 'BUY', liquidity: 'TAKER', price: '46000', size: '0.1', fee: '0', realized_pnl: '0', created_at: 2_000, fill_type: 'FILL' });
    expect(v.position('BTC').size).toBe(0.2);
    expect(v.position('BTC').entryPrice).toBeCloseTo(43_000, 6);
    expect(v.settling()).toBe(true);
    push('positions', { market: 'BTC-USD-PERP', size: '0.2', average_entry_price: '43000.5', status: 'OPEN', last_updated_at: 2_000 });
    expect(v.position('BTC')).toEqual({ size: 0.2, entryPrice: 43_000.5 });
    expect(v.settling()).toBe(false);
    push('positions', { market: 'BTC-USD-PERP', size: '0.1', average_entry_price: '1', status: 'OPEN', last_updated_at: 1_500 }); // older: ignored
    expect(v.position('BTC').size).toBe(0.2);
    push('positions', { market: 'BTC-USD-PERP', size: '0', average_entry_price: '0', status: 'CLOSED', last_updated_at: 3_000 });
    expect(v.position('BTC')).toEqual({ size: 0, entryPrice: 0 });
    v.close();
  });

  it('the balance moves with balance events, never backwards', async () => {
    const { v } = await connected();
    push('balance_events', { settlement_asset_name: 'USDC', settlement_asset_balance_after: '990.25', created_at: 5_000, type: 'TRANSACTION_FILL' });
    expect(v.account().balanceUsd).toBe(990.25);
    push('balance_events', { settlement_asset_name: 'USDC', settlement_asset_balance_after: '1', created_at: 4_000 });
    expect(v.account().balanceUsd).toBe(990.25);
    v.close();
  });

  it('average cost: increase, reduce, flip, close', () => {
    expect(advance({ size: 1, entryPrice: 100 }, 1, 110, 0.01)).toEqual({ size: 2, entryPrice: 105 });
    expect(advance({ size: 2, entryPrice: 105 }, -0.5, 200, 0.01)).toEqual({ size: 1.5, entryPrice: 105 });
    expect(advance({ size: 1.5, entryPrice: 105 }, -2, 90, 0.01)).toEqual({ size: -0.5, entryPrice: 90 });
    expect(advance({ size: 0.3, entryPrice: 1 }, -0.1 - 0.2, 1, 0.1)).toEqual({ size: 0, entryPrice: 0 });
  });
});

describe('session', () => {
  it('a dropped socket fails what is in flight, reports it, and resyncs with the fills it missed', async () => {
    const { v, fills, errors } = await connected();
    route('POST /orders', (c) => order({ id: '500', client_id: c.body.client_id, status: 'NEW', last_updated_at: 10 }));
    const p = v.setQuote('BTC', 'bid', { price: 44_000, size: 0.01 }, 3);
    for (let i = 0; i < 10 && !calls.some((c) => c.method === 'POST' && c.path === '/orders'); i++) await tick();
    await tick();
    expect(link.h!.closed(1006, '')).toBe(true);
    await expect(p).rejects.toMatchObject({ code: 'disconnected' });
    expect(errors.map((e) => e.code)).toEqual(['disconnected']);
    expect(v.connected()).toBe(false);
    // Back: the quote landed after all (Flume's client id), and a fill happened while the socket was down.
    routes['GET /orders'] = () => ({ results: [order({ id: '500', client_id: calls.find((c) => c.path === '/orders' && c.method === 'POST')!.body.client_id })] });
    route('GET /fills', (c) => {
      expect(c.path).toMatch(/^\/fills\?start_at=\d+&page_size=500$/);
      return { results: [{ id: 'f7', account: ACCOUNT, market: 'BTC-USD-PERP', order_id: '500', client_id: 'flqz', side: 'BUY', liquidity: 'MAKER', price: '44000', size: '0.005', fee: '0', realized_pnl: '0', created_at: Date.now(), fill_type: 'FILL' }] };
    });
    link.sent = [];
    link.h!.open();
    for (let i = 0; i < 20 && !link.sent.length; i++) await tick();
    link.h!.answer({ id: 1, result: {} });
    for (const s of link.sent.slice(1)) link.h!.answer({ id: s.id, result: {} });
    for (let i = 0; i < 20 && !v.connected(); i++) await tick();
    expect(v.connected()).toBe(true);
    expect(v.quote('BTC', 'bid')).toEqual({ price: 44_000, size: 0.01 });
    expect(fills.map((f) => f.id)).toEqual([`paradex:${ACCOUNT}:FILL:f7`]);
    v.close();
  });

  it("a plan's order whose answer was lost is cancelled when it turns up", async () => {
    const { v } = await connected();
    route('POST /orders', () => { throw new ParadexHttpError(502, 'BAD_GATEWAY', 'no answer'); });
    route('DELETE /orders/900', () => null);
    await expect(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 3, price: 44_000, postOnly: true })).rejects.toMatchObject({ code: 'disconnected' });
    const { client_id } = calls.find((c) => c.method === 'POST' && c.path === '/orders')!.body;
    push('orders', order({ id: '900', client_id }));
    for (let i = 0; i < 20 && !calls.some((c) => c.method === 'DELETE'); i++) await tick();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual(['/orders/900']);
    v.close();
  });

  it('readFills reports what filled before the session once, oldest first, and leaves the position alone', async () => {
    const { v, fills } = await connected();
    const fill = { id: 'f1', account: ACCOUNT, market: 'BTC-USD-PERP', order_id: '1', client_id: 'x', side: 'BUY', liquidity: 'MAKER', price: '44000', size: '0.005', fee: '0', realized_pnl: '0', created_at: 5_000, fill_type: 'FILL' };
    route('GET /fills', () => ({ results: [{ ...fill, id: 'f2', created_at: 6_000 }, fill] }));
    await v.readFills(4_000);
    await v.readFills(4_000);
    expect(calls.filter((c) => c.path.startsWith('/fills')).map((c) => c.path)[0]).toBe('/fills?start_at=4000&page_size=500');
    expect(fills.map((f) => f.ts)).toEqual([5_000, 6_000]);
    expect([v.position('BTC').size, v.settling()]).toEqual([0, false]);
    v.close();
  });

  it('a refused region ends the session; an expired token is minted again', async () => {
    const { v, errors } = await connected();
    link.h!.open();
    for (let i = 0; i < 20 && link.sent.filter((s) => s.method === 'auth').length < 2; i++) await tick();
    link.h!.answer({ id: 1, error: { code: 40111, message: 'invalid bearer token' } });
    expect(link.bounced).toBe(1);
    link.h!.answer({ id: 1, error: { code: 40112, message: 'service access restricted in your region' } });
    expect(errors.at(-1)?.code).toBe('fatal');
    expect(v.connected()).toBe(false);
  });

  it('counts its order requests for the runner budget', async () => {
    routes['GET /orders'] = () => ({ results: [order({ id: '1', client_id: 'flqa' })] });
    const { v } = await connected();
    route('DELETE /orders/1', () => {
      queueMicrotask(() => push('orders', order({ id: '1', client_id: 'flqa', status: 'CLOSED', last_updated_at: 2000 })));
      return null;
    });
    await v.setQuote('BTC', 'bid', null, 3);
    expect(v.requests()).toBe(1);
    v.close();
  });
});

describe('driver', () => {
  it('detectAccount answers from what signed-in sessions reported', async () => {
    const d = await createParadexDriver({ network: 'testnet' });
    expect(d).toMatchObject({ kind: 'live', venue: 'paradex' });
    expect(await d.detectAccount(ACCOUNT)).toBeNull();
    expect(await d.detectAccount('not an address')).toBeNull();
    const creds = credentialsFrom({ account: ACCOUNT, subkey: SUBKEY });
    const v = d.open(creds) as ParadexVenue;
    (v as any).d.context = async () => ctx; // no network here
    const p = v.connect();
    for (let i = 0; i < 20 && !link.sent.length; i++) await tick();
    link.h!.answer({ id: 1, result: {} });
    for (const s of link.sent.slice(1)) link.h!.answer({ id: s.id, result: {} });
    await p;
    expect(await d.detectAccount(ACCOUNT.replace('0x', '0x000'))).toEqual({ accountId: 0, balanceUsd: 1000.5 });
    v.close();
    expect(() => d.minDepositUsd()).toThrow(/not loaded/);
  });
});
