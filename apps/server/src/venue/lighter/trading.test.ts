// Offline: the key check, the order state machine, fills, positions and the socket lifecycle, against a stubbed REST
// API, a fake signer and a fake account socket. Account-channel frames follow the documented Order / Trade / Position
// JSON (docs: api/websocket); public market specs come from real responses (fixtures/).

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { VenueError, type MarketFeed, type VenueFill } from '../types';
import details from './fixtures/orderBookDetails.json';
import feeTiers from './fixtures/feeTiers.json';
import { NETWORKS } from './index';
import { parseMarkets, parseTiers, type LighterContext } from './rest';
import type { LighterSigner } from './signer';
import type { LinkHandlers } from './socket';
import { LighterVenue } from './trading';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const OWNER = '0x478686468057D9873E8718083D40d2927b12F91A';
const tiers = parseTiers(feeTiers);
const ctx: LighterContext = { ...parseMarkets(details, tiers), tiers }; // BTC 1 (px 10, sz 1e5), ETH 0, PUMP 45, NEAR 10, LITE 178 (px 100, sz 1e4)
/** Whether a promise has settled yet. */
const settled = (p: Promise<unknown>) => {
  let done = false;
  p.then(() => (done = true), () => (done = true));
  return () => done;
};
// A plan's resting orders expire a minute short of Lighter's longest, 30 days.
const EXPIRY_MS = 30 * 86_400_000 - 60_000;
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

interface Tx { type: number; nonce: number; [k: string]: any }

interface RfqCall { path: string; form: Record<string, string> | null; auth: string | undefined }

function harness(o: {
  restrictions?: any; owner?: string; limits?: any; store?: string[]; signer?: () => Promise<LighterSigner>;
  feed?: Partial<MarketFeed>;
  /** Lighter's answer to an RFQ endpoint (rfq/create, rfq/get, rfq/update). */
  rfq?: (call: RfqCall) => unknown;
} = {}) {
  const net = {
    rfq: [] as RfqCall[],
    nonce: 100, txs: [] as Tx[], gets: [] as string[], refuse: null as null | { code: number; message: string },
    drop: false, // sendTx gets no answer (the transaction is still taken)
    landed: [] as string[], // hashes GET /tx knows
    trades: [] as any[] | null, // the account's trades; null: the server is down
    beforeReply: null as null | ((tx: Tx) => void),
  };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (u.pathname === '/api/v1/sendTx') {
      const f = new URLSearchParams(init!.body as URLSearchParams);
      const info = JSON.parse(f.get('tx_info')!);
      if (net.refuse) return json(net.refuse, 400);
      const tx = { type: Number(f.get('tx_type')), ...info };
      net.txs.push(tx);
      net.landed.push(`h${info.nonce}`);
      if (net.drop) throw new TypeError('fetch failed');
      net.beforeReply?.(tx);
      return json({ code: 200, tx_hash: `h${info.nonce}`, predicted_execution_time_ms: 1 });
    }
    if (u.pathname.startsWith('/api/v1/rfq/')) {
      const call = { path: `${u.pathname}${u.search}`, form: init?.body ? Object.fromEntries(new URLSearchParams(init.body as URLSearchParams)) : null, auth: (init?.headers as any)?.Authorization };
      net.rfq.push(call);
      const body = o.rfq?.(call) ?? { code: 200 };
      return json(body, (body as any).code === 200 ? 200 : 400);
    }
    net.gets.push(`${u.pathname}${u.search}`);
    switch (u.pathname) {
      case '/api/v1/account':
        return json({ code: 200, total: 1, accounts: [{ index: 7, l1_address: o.owner ?? OWNER, collateral: '1000.000000' }] });
      case '/api/v1/accountLimits':
        return o.limits ? json(o.limits, o.limits.code === 200 ? 200 : 401) : json({ code: 200, user_tier: 'plus', user_tier_name: 'plus', current_maker_fee_tick: 40, current_taker_fee_tick: 100 });
      case '/api/v1/apikeys':
        return json({ code: 200, api_keys: [{ account_index: 7, api_key_index: 4, nonce: 100, key_type: 1, public_key: '0xabc', restrictions: o.restrictions ?? { market_ids: [1, 0, 99], series: [], allowed_ips: [], valid_until: 0 } }] });
      case '/api/v1/nextNonce':
        return json({ code: 200, nonce: net.nonce });
      case '/api/v1/trades':
        return net.trades ? json({ code: 200, trades: net.trades }) : json(null, 502);
      case '/api/v1/tx':
        return net.landed.includes(u.searchParams.get('value')!) ? json({ code: 200, hash: u.searchParams.get('value'), status: 1 }) : json({ code: 21500, message: 'transaction not found' }, 400);
      default:
        return json({ code: 29404, message: 'not found' }, 400);
    }
  });
  const signer: LighterSigner = {
    createClient: () => {},
    createAuthToken: () => 'tok',
    signCreateOrder: (a, nonce) => ({ txType: 14, txInfo: JSON.stringify({ ...a, nonce }), txHash: `h${nonce}` }),
    signModifyOrder: (a, nonce) => ({ txType: 17, txInfo: JSON.stringify({ ...a, nonce }), txHash: `h${nonce}` }),
    signCancelOrder: (marketIndex, orderIndex, nonce) => ({ txType: 15, txInfo: JSON.stringify({ marketIndex, orderIndex, nonce }), txHash: `h${nonce}` }),
    signCancelMarketOrders: (marketIndex, nonce) => ({ txType: 16, txInfo: JSON.stringify({ marketIndex, nonce }), txHash: `h${nonce}` }),
  };
  const socket = { h: null as LinkHandlers | null, sent: [] as any[], bounced: 0, stopped: false };
  const feed = { snapshot: () => ({ bestBid: 44_990, bestAsk: 45_010, mark: 45_000 }), ...o.feed } as unknown as MarketFeed;
  const saved: string[][] = [];
  const store = { load: () => o.store ?? [], save: (k: string[]) => saved.push([...k].sort()) };
  const v = new LighterVenue(NETWORKS.testnet, async () => ctx, feed, { wallet: OWNER.toLowerCase(), accountId: 7, token: '4', secret: '0xkey' }, store, {
    signer: o.signer ?? (async () => signer),
    connect: (_url, h) => {
      socket.h = h;
      return { send: (m) => (socket.sent.push(m), true), bounce: () => void socket.bounced++, ok() {}, stop: () => void (socket.stopped = true) };
    },
  });
  const fills: VenueFill[] = [];
  const errors: VenueError[] = [];
  v.on('fill', (f) => fills.push(f));
  v.on('error', (e) => errors.push(e));
  const frame = (m: unknown) => socket.h!.frame(m);
  /** connect(), the socket opens, and the three snapshots arrive. */
  async function connect(snap: { orders?: any[]; positions?: Record<string, any>; collateral?: string } = {}) {
    const done = v.connect();
    await flush();
    socket.h!.open();
    frame({ type: 'connected' });
    frame({ type: 'subscribed/account_all', channel: 'account_all:7', account: 7, positions: snap.positions ?? {}, trades: {} });
    frame({ type: 'subscribed/account_all_orders', channel: 'account_all_orders:7', orders: { 1: snap.orders ?? [] } });
    frame({ type: 'subscribed/user_stats', channel: 'user_stats:7', stats: { collateral: snap.collateral ?? '1000.000000' } });
    return done;
  }
  return { v, net, socket, frame, connect, fills, errors, saved };
}

/** An order as account_all_orders sends it. */
const order = (o: Record<string, unknown>) => ({
  order_index: 500, client_order_index: 0, market_index: 1, owner_account_index: 7, initial_base_amount: '0.01000', remaining_base_amount: '0.01000',
  filled_base_amount: '0', price: '45000.0', is_ask: false, type: 'limit', time_in_force: 'post-only', reduce_only: false, trigger_price: '0', status: 'open', ...o,
});
const orders = (...os: Record<string, unknown>[]) => ({ type: 'update/account_all_orders', channel: 'account_all_orders:7', orders: { 1: os.map(order) } });

it('refuses a key that can withdraw, one whose whitelist holds no listed market, a stranger account, a bad key and no signer', async () => {
  const refused = async (o: Parameters<typeof harness>[0], code: string, text: RegExp) => {
    const h = harness(o);
    await assert.rejects(h.v.connect(), (e) => e instanceof VenueError && e.code === code && text.test(e.message));
    assert.equal(h.socket.h, null); // nothing opened
    assert.equal(h.net.txs.length, 0); // nothing sent
  };
  await refused({ restrictions: { market_ids: [], series: [], allowed_ips: [], valid_until: 0 } }, 'rejected', /no market whitelist[\s\S]*withdraw/);
  await refused({ restrictions: { market_ids: [99, 200], series: [], allowed_ips: [], valid_until: 0 } }, 'rejected', /\(99, 200\) holds no perpetual market Lighter testnet lists/);
  await refused({ restrictions: { market_ids: [], series: [{ creator_account_index: 3, tag: 'btc-updown-5m' }], allowed_ips: [], valid_until: 0 } }, 'rejected', /series only/);
  await refused({ restrictions: { market_ids: [1], series: [], allowed_ips: [], valid_until: 1_000 } }, 'revoked', /expired/);
  await refused({ owner: '0x00000000000000000000000000000000000000ab' }, 'no_account', /belongs to 0x0+ab/);
  await refused({ limits: { code: 20013, message: 'invalid auth' } }, 'bad_signature', /does not match the private key/);
  await refused({ limits: { code: 71006, message: 'api key is not allowed to send from this ip address' } }, 'revoked', /IP/);
  await refused({ signer: () => Promise.reject(new Error("Lighter's transaction signer is not installed on this server")) }, 'fatal', /not installed/);
});

it('signs in, then places, amends in place, and cancels a post-only quote', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
  const { v, net, socket, frame, connect, saved } = harness();
  assert.deepEqual(await connect(), { accountId: 7, balanceUsd: 1000, canTrade: true });
  assert.deepEqual(socket.sent, [
    { type: 'subscribe', channel: 'account_all/7' },
    { type: 'subscribe', channel: 'user_stats/7' },
    { type: 'subscribe', channel: 'height' },
    { type: 'subscribe', channel: 'account_all_orders/7', auth: 'tok' },
    { type: 'subscribe', channel: 'account_tx/7', auth: 'tok' },
  ]);
  assert.equal(v.connected(), true);
  assert.equal(v.requests(), 3); // account, accountLimits, apikeys

  // No quote yet: a post-only GTT limit, expiring in an hour, nonce from nextNonce.
  const bid = v.setQuote('BTC', 'bid', { price: 45_000, size: 0.01 }, 3);
  await flush();
  const create = net.txs[0];
  assert.deepEqual(create, {
    type: 14, marketIndex: 1, clientOrderIndex: 1_800_000_000_000, baseAmount: 1000, price: 450000, isAsk: false, orderType: 0, timeInForce: 2,
    reduceOnly: false, triggerPrice: 0, orderExpiry: 1_800_000_000_000 + 3_600_000, nonce: 100,
  });
  frame(orders({ order_index: 500, client_order_index: create.clientOrderIndex, status: 'in-progress' })); // not a verdict yet
  frame(orders({ order_index: 500, client_order_index: create.clientOrderIndex }));
  await bid;
  assert.deepEqual(v.quote('BTC', 'bid'), { price: 45_000, size: 0.01 });
  assert.deepEqual(saved.at(-1), ['1:500']);

  // Same target: nothing sent. A new price: one ModifyOrder on the same order, nonce + 1.
  await v.setQuote('BTC', 'bid', { price: 45_000, size: 0.01 }, 3);
  const amend = v.setQuote('BTC', 'bid', { price: 45_010.5, size: 0.02 }, 3);
  await flush();
  assert.deepEqual(net.txs[1], { type: 17, marketIndex: 1, orderIndex: 500, baseAmount: 2000, price: 450105, triggerPrice: 0, nonce: 101 });
  frame(orders({ order_index: 500, client_order_index: create.clientOrderIndex, price: '45000.0', remaining_base_amount: '0.01000' })); // stale: waits
  frame(orders({ order_index: 500, client_order_index: create.clientOrderIndex, price: '45010.5', initial_base_amount: '0.02000', remaining_base_amount: '0.02000' }));
  await amend;
  assert.deepEqual(v.quote('BTC', 'bid'), { price: 45_010.5, size: 0.02 });

  // A partial fill, then a new price: replaced (cancel + post-only), not modified.
  frame(orders({ order_index: 500, client_order_index: create.clientOrderIndex, price: '45010.5', initial_base_amount: '0.02000', remaining_base_amount: '0.01500' }));
  const replace = v.setQuote('BTC', 'bid', { price: 45_020, size: 0.02 }, 3);
  await flush();
  assert.deepEqual([net.txs[2].type, net.txs[2].orderIndex, net.txs[2].nonce], [15, 500, 102]);
  frame(orders({ order_index: 500, client_order_index: create.clientOrderIndex, status: 'canceled' }));
  await flush();
  assert.deepEqual([net.txs[3].type, net.txs[3].timeInForce, net.txs[3].price, net.txs[3].nonce], [14, 2, 450200, 103]);
  frame(orders({ order_index: 501, client_order_index: net.txs[3].clientOrderIndex, price: '45020.0', initial_base_amount: '0.02000', remaining_base_amount: '0.02000' }));
  await replace;

  // null cancels; account_tx reporting it executed settles it even before the order update.
  const pull = v.setQuote('BTC', 'bid', null, 3);
  await flush();
  assert.deepEqual([net.txs[4].type, net.txs[4].orderIndex], [15, 501]);
  frame({ type: 'update/account_tx', channel: 'account_tx:7', txs: [{ hash: 'h104', type: 15, status: 2, event_info: '{"a":7,"i":501,"u":0,"ae":""}' }] });
  await pull;
  frame(orders({ order_index: 501, status: 'canceled' }));
  assert.equal(v.quote('BTC', 'bid'), null);
  assert.deepEqual(saved.at(-1), []);
  assert.equal(net.gets.filter((g) => g.startsWith('/api/v1/nextNonce')).length, 1); // the nonce was read once
});

it('maps refusals: a crossing post-only, an account_tx failure, an API refusal, the minimum, the whitelist', async () => {
  const { v, net, frame, connect } = harness();
  await connect();
  const cross = v.setQuote('BTC', 'ask', { price: 44_000, size: 0.01 }, 3);
  await flush();
  frame(orders({ order_index: 600, client_order_index: net.txs[0].clientOrderIndex, is_ask: true, status: 'canceled-post-only' }));
  await assert.rejects(cross, (e) => e instanceof VenueError && e.code === 'crosses_book');
  assert.equal(v.quote('BTC', 'ask'), null);

  // Accepted, then failed in the sequencer: the reason comes from account_tx's event_info.
  const margin = v.setQuote('BTC', 'ask', { price: 46_000, size: 0.01 }, 3);
  await flush();
  frame({ type: 'update/account_tx', txs: [{ hash: `h${net.txs[1].nonce}`, status: 0, event_info: '{"ae":"21739 not enough margin to create the order"}' }] });
  await assert.rejects(margin, (e) => e instanceof VenueError && e.code === 'rejected' && /21739/.test(e.message));

  // Refused by the API: the nonce stays for the next one.
  net.refuse = { code: 21734, message: 'limit order price is too far from the mark price' };
  await assert.rejects(v.setQuote('BTC', 'ask', { price: 60_000, size: 0.01 }, 3), /21734/);
  net.refuse = null;
  const next = v.setQuote('BTC', 'ask', { price: 46_000, size: 0.01 }, 3);
  await flush();
  assert.equal(net.txs.at(-1)!.nonce, 102);
  frame(orders({ order_index: 601, client_order_index: net.txs.at(-1)!.clientOrderIndex, is_ask: true, price: '46000.0' }));
  await next;

  // Checked before anything is signed.
  await assert.rejects(v.setQuote('BTC', 'bid', { price: 45_000, size: 0.0002 }, 3), /minimum order/); // $9 < $10
  await assert.rejects(v.setQuote('PUMP', 'bid', { price: 0.0025, size: 10_000 }, 3), /not in this Lighter API key's market whitelist/);
  await assert.rejects(v.placeOrder({ sym: 'NEAR', side: 'bid', size: 10, leverage: 2 }), /whitelist/);
  await assert.rejects(v.setQuote('LITE', 'bid', { price: 630, size: 0.02 }, 3), /whitelist/); // listed, beyond the core markets, not whitelisted
  assert.equal(net.txs.length, 3);
});

it('a key whitelisted to a market beyond the core ones trades it, and every other market is refused before anything is signed', async () => {
  const { v, net, frame, connect } = harness({ restrictions: { market_ids: [178, 1], series: [], allowed_ips: [], valid_until: 0 } });
  assert.equal((await connect()).canTrade, true);
  const q = v.setQuote('LITE', 'bid', { price: 630, size: 0.02 }, 3);
  await flush();
  assert.deepEqual([net.txs[0].type, net.txs[0].marketIndex, net.txs[0].price, net.txs[0].baseAmount], [14, 178, 63_000, 200]);
  const lite = order({ order_index: 700, market_index: 178, client_order_index: net.txs[0].clientOrderIndex, price: '630.00', initial_base_amount: '0.0200', remaining_base_amount: '0.0200' });
  frame({ type: 'update/account_all_orders', channel: 'account_all_orders:7', orders: { 178: [lite] } });
  await q;
  assert.deepEqual(v.quote('LITE', 'bid'), { price: 630, size: 0.02 });
  assert.equal(v.working('178:700'), true);

  // Listed on Lighter, core or not, but outside the whitelist: a clear refusal, nothing signed.
  const refused = (e: unknown) => e instanceof VenueError && e.code === 'rejected' && /ETH|PUMP|NEAR/.test(e.message) && /not in this Lighter API key's market whitelist/.test(e.message);
  await assert.rejects(v.setQuote('ETH', 'ask', { price: 1500, size: 0.01 }, 3), refused);
  await assert.rejects(v.placeOrder({ sym: 'PUMP', side: 'bid', size: 10_000, leverage: 2, price: 0.0025, postOnly: true }), refused);
  await assert.rejects(v.placeOrder({ sym: 'NEAR', side: 'ask', size: 10, leverage: 2, close: true }), refused);
  await assert.rejects(v.placeOrder({ sym: 'DOGE', side: 'bid', size: 1, leverage: 2 }), /DOGE is not tradable on Lighter/); // not listed
  assert.equal(net.txs.length, 1);
});

it("fills: Lighter's pre-trade position gives the realised PnL, fee ticks the fee; positions, balance, settling", async () => {
  const { v, net, frame, connect, fills } = harness();
  await connect({ positions: { 1: { market_id: 1, symbol: 'BTC', sign: -1, position: '0.50000', avg_entry_price: '44000.0', margin_mode: 0, allocated_margin: '0' } } });
  assert.deepEqual(v.position('BTC'), { size: -0.5, entryPrice: 44_000 });
  frame(orders({ order_index: 700, client_order_index: 0 })); // the user's own bid: tracked, not Flume's

  // We bought 0.2 as the maker (the resting bid): it closes 0.2 of a 0.5 short entered at 44,000.
  const trade = {
    trade_id: 9001, type: 'trade', market_id: 1, size: '0.20000', price: '45000.0', usd_amount: '9000.000000', ask_id: 800, bid_id: 700,
    ask_account_id: 123, bid_account_id: 7, is_maker_ask: false, timestamp: 1_800_000_000_123, taker_fee: 100, maker_fee: 40,
    maker_position_size_before: '-0.50000', maker_entry_quote_before: '22000.000000', maker_initial_margin_fraction_before: 500,
    taker_initial_margin_fraction_before: 200,
  };
  frame({ type: 'update/account_all', account: 7, trades: { 1: [trade] }, positions: {} });
  frame({ type: 'update/account_all', account: 7, trades: { 1: [trade] }, positions: {} }); // delivered twice
  assert.deepEqual(fills, [{
    id: 'lighter:7:9001', sym: 'BTC', side: 'bid', price: 45_000, size: 0.2, feeUsd: 0.36, realizedUsd: -200, isMaker: true,
    ts: 1_800_000_000_123, external: true, orderKey: '1:700',
  }]);
  // Its position update has not come: the position is what the fills say.
  assert.equal(v.settling(), true);
  assert.deepEqual(v.position('BTC'), { size: -0.3, entryPrice: 44_000 });
  frame({ type: 'update/account_all', account: 7, trades: {}, positions: { 1: { market_id: 1, sign: -1, position: '0.30000', avg_entry_price: '44000.0', margin_mode: 1, allocated_margin: '150.000000' } } });
  assert.equal(v.settling(), false);
  assert.deepEqual(v.position('BTC'), { size: -0.3, entryPrice: 44_000, marginUsd: 150 }); // isolated
  frame({ type: 'update/user_stats', stats: { collateral: '980.500000' } });
  assert.equal(v.account().balanceUsd, 1130.5); // cross collateral + the isolated position's margin

  // As the taker, selling into someone's bid, with no pre-trade block: average cost against the basis.
  frame({ type: 'update/account_all', account: 7, trades: { 1: [{ ...trade, trade_id: 9002, bid_account_id: 55, ask_account_id: 7, ask_id: 801, bid_id: 900, is_maker_ask: false, size: '0.10000', price: '43000.0', usd_amount: '4300.000000', maker_position_size_before: undefined, maker_entry_quote_before: undefined, maker_initial_margin_fraction_before: undefined, taker_initial_margin_fraction_before: undefined }] }, positions: {} });
  assert.deepEqual([fills[1].side, fills[1].isMaker, fills[1].feeUsd, fills[1].realizedUsd], ['ask', false, 0.43, 0]); // adds to the short
  assert.deepEqual(v.position('BTC'), { size: -0.4, entryPrice: 43_750 });
  // A fill of Flume's own quote that arrives before the quote's order update is Flume's all the same: by client index.
  void v.setQuote('BTC', 'ask', { price: 45_100, size: 0.01 }, 3);
  await flush();
  const coi = net.txs.at(-1)!.clientOrderIndex;
  frame({ type: 'update/account_all', account: 7, trades: { 1: [{ ...trade, trade_id: 9005, ask_account_id: 7, bid_account_id: 55, ask_id: 1000, ask_client_id: coi, is_maker_ask: true, size: '0.01000', price: '45100.0', usd_amount: '451.000000' }] }, positions: {} });
  assert.deepEqual([fills[2].external, fills[2].orderKey, fills[2].isMaker], [false, '1:1000', true]);
  // Another account's trade in the same market is not ours; neither is a market outside the context.
  frame({ type: 'update/account_all', account: 7, trades: { 1: [{ ...trade, trade_id: 9003, bid_account_id: 1, ask_account_id: 2 }], 77: [{ ...trade, trade_id: 9004, market_id: 77 }] }, positions: {} });
  assert.equal(fills.length, 3);
});

it("leaves the user's orders alone, adopts Flume's own after a restart, and sweeps everything on a kill", async () => {
  // Before a restart Flume had two bids resting (1:500 and 1:501); 1:502 is the user's.
  const { v, net, frame, connect, saved } = harness({ store: ['1:500', '1:501'] });
  await connect({ orders: [
    order({ order_index: 500, client_order_index: 11 }),
    order({ order_index: 501, client_order_index: 12, price: '44990.0' }),
    order({ order_index: 502, client_order_index: 0, price: '44980.0' }),
  ] });
  assert.deepEqual(v.quote('BTC', 'bid'), { price: 45_000, size: 0.01 });
  await flush();
  assert.deepEqual(net.txs.map((t) => [t.type, t.orderIndex]), [[15, 501]]); // the stray duplicate, never the user's
  frame(orders({ order_index: 501, status: 'canceled' }));
  assert.deepEqual(saved.at(-1), ['1:500']);

  // A Stop cancels Flume's orders only.
  const stop = v.cancelAll(true);
  await flush();
  assert.deepEqual(net.txs.slice(1).map((t) => [t.type, t.orderIndex]), [[15, 500]]);
  frame(orders({ order_index: 500, status: 'canceled' }));
  await stop;
  assert.equal(v.working('1:502'), true);

  // A kill sweeps each market with orders in one cancel-all, settled by account_tx.
  const kill = v.cancelAll(false);
  await flush();
  assert.deepEqual(net.txs.at(-1), { type: 16, marketIndex: 1, nonce: net.txs.at(-1)!.nonce });
  frame({ type: 'update/account_tx', txs: [{ hash: `h${net.txs.at(-1)!.nonce}`, status: 2, event_info: '{}' }] });
  await kill;
});

it("a plan's orders: stops and take-profits rest on the mark, market orders carry a worst price, closes reduce only", async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
  const { v, net, frame, connect } = harness();
  await connect({ positions: { 1: { market_id: 1, sign: 1, position: '0.50000', avg_entry_price: '44000.0', margin_mode: 0 } } });

  // A stop loss on the long: sell when the mark is at or under 42,000, filling no worse than 1% under it.
  const sl = v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.5, leverage: 3, close: true, slippageBps: 100, trigger: { price: 42_000, when: 'lte' } });
  await flush();
  assert.deepEqual(net.txs[0], {
    type: 14, marketIndex: 1, clientOrderIndex: net.txs[0].clientOrderIndex, baseAmount: 50000, price: 415800, isAsk: true, orderType: 2, timeInForce: 0,
    reduceOnly: true, triggerPrice: 420000, orderExpiry: 1_800_000_000_000 + EXPIRY_MS, nonce: 100,
  });
  frame(orders({ order_index: 900, client_order_index: net.txs[0].clientOrderIndex, is_ask: true, type: 'stop-loss', time_in_force: 'immediate-or-cancel', reduce_only: true, status: 'pending' }));
  assert.equal(await sl, '1:900');
  assert.equal(v.working('1:900'), true);
  assert.equal(v.quote('BTC', 'ask'), null); // never a quote

  // Take profit on the long (sell at or over), and a stop on a would-be short (buy at or over) with a limit price.
  void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.5, leverage: 3, close: true, trigger: { price: 48_000, when: 'gte' } });
  void v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.1, leverage: 3, price: 47_100, trigger: { price: 47_000, when: 'gte' } });
  await flush();
  assert.deepEqual([net.txs[1].orderType, net.txs[1].timeInForce, net.txs[1].price], [4, 0, 475200]); // take profit, 1% under 48,000
  assert.deepEqual([net.txs[2].orderType, net.txs[2].timeInForce, net.txs[2].price, net.txs[2].reduceOnly], [3, 1, 471000, false]); // stop-loss limit, GTT

  // A market buy: IOC, worst price 50 bps over the best ask, no expiry.
  const buy = v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 3, slippageBps: 50 });
  await flush();
  assert.deepEqual([net.txs[3].orderType, net.txs[3].timeInForce, net.txs[3].price, net.txs[3].orderExpiry], [1, 0, Math.ceil(45_010 * 1.005 * 10), 0]);
  frame(orders({ order_index: 901, client_order_index: net.txs[3].clientOrderIndex, type: 'market', time_in_force: 'immediate-or-cancel', status: 'canceled-not-enough-liquidity' }));
  assert.equal(await buy, '1:901'); // an IOC that ran out of book is done, not failed
  // A limit IOC and a post-only limit.
  void v.placeOrder({ sym: 'ETH', side: 'ask', size: 0.1, leverage: 3, price: 1400 });
  void v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 3, price: 1300, postOnly: true });
  await flush();
  assert.deepEqual([net.txs[4].marketIndex, net.txs[4].orderType, net.txs[4].timeInForce, net.txs[4].price, net.txs[4].isAsk], [0, 0, 0, 140000, true]);
  assert.deepEqual([net.txs[5].timeInForce, net.txs[5].orderExpiry], [2, 1_800_000_000_000 + EXPIRY_MS]);

  // A close must reduce: a buy against a long is refused before it is sent.
  await assert.rejects(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.5, leverage: 3, close: true }), /No BTC position/);
  assert.equal(net.txs.length, 6);
  // A margin failure of an IOC is a failure.
  const big = v.placeOrder({ sym: 'BTC', side: 'bid', size: 5, leverage: 3 });
  await flush();
  frame(orders({ order_index: 902, client_order_index: net.txs[6].clientOrderIndex, type: 'market', time_in_force: 'immediate-or-cancel', status: 'canceled-margin-not-allowed' }));
  await assert.rejects(big, /not enough margin/);
  // cancelOrder by key.
  const cancel = v.cancelOrder('1:900');
  await flush();
  assert.deepEqual([net.txs[7].type, net.txs[7].orderIndex], [15, 900]);
  frame(orders({ order_index: 900, status: 'canceled' }));
  await cancel;
  assert.equal(v.working('1:900'), false);

  // A stop for a position still being built keeps its whole size; a close at the market is cut to what is held.
  void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.8, leverage: 3, close: true, trigger: { price: 42_000, when: 'lte' } });
  void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.8, leverage: 3, close: true });
  await flush();
  assert.deepEqual([net.txs[8].baseAmount, net.txs[9].baseAmount], [80000, 50000]);
});

it("GTC: a limit that takes what it can and rests the rest, as GTT with Lighter's longest expiry", async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
  const { v, net, frame, connect } = harness();
  await connect();
  const gtc = v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 3, price: 44_000, tif: 'gtc' });
  await flush();
  assert.deepEqual(net.txs[0], {
    type: 14, marketIndex: 1, clientOrderIndex: net.txs[0].clientOrderIndex, baseAmount: 1000, price: 440000, isAsk: false, orderType: 0, timeInForce: 1,
    reduceOnly: false, triggerPrice: 0, orderExpiry: 1_800_000_000_000 + 30 * 86_400_000 - 60_000, nonce: 100,
  });
  // Partly taken on arrival, the rest resting: placed, working, and never a quote.
  frame(orders({ order_index: 800, client_order_index: net.txs[0].clientOrderIndex, time_in_force: 'good-till-time', price: '44000.0', remaining_base_amount: '0.00600', filled_base_amount: '0.00400' }));
  assert.equal(await gtc, '1:800');
  assert.equal(v.working('1:800'), true);
  assert.equal(v.quote('BTC', 'bid'), null);

  // tif is ignored without a price (a market order) and under postOnly (post-only).
  void v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 3, tif: 'gtc' });
  void v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 3, price: 44_000, postOnly: true, tif: 'gtc' });
  await flush();
  assert.deepEqual([net.txs[1].orderType, net.txs[1].timeInForce, net.txs[1].orderExpiry], [1, 0, 0]);
  assert.deepEqual([net.txs[2].orderType, net.txs[2].timeInForce], [0, 2]);
  // It may rest, so it meets the resting minimum.
  await assert.rejects(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.0002, leverage: 3, price: 44_000, tif: 'gtc' }), /minimum order/);
  assert.equal(net.txs.length, 3);
});

it('a trigger with a price is a stop-limit or take-profit-limit (GTT); a trigger alone, a stop or take-profit market (IOC)', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
  const { v, net, connect } = harness();
  await connect();
  const cases = [
    // [side, when, limit price] -> [order type, time in force, wire price]
    ['ask', 'lte', undefined, 2, 0, Math.floor(40_000 * 0.99 * 10)], // sell stop: stop-loss market, 1% under the trigger at worst
    ['ask', 'lte', 39_900, 3, 1, 399000], // sell stop-limit
    ['ask', 'gte', undefined, 4, 0, Math.floor(40_000 * 0.99 * 10)], // sell take-profit market
    ['ask', 'gte', 40_100, 5, 1, 401000], // sell take-profit limit
    ['bid', 'gte', undefined, 2, 0, Math.ceil(40_000 * 1.01 * 10)], // buy stop: stop-loss market, 1% over at worst
    ['bid', 'gte', 40_100, 3, 1, 401000], // buy stop-limit
    ['bid', 'lte', undefined, 4, 0, Math.ceil(40_000 * 1.01 * 10)], // buy take-profit market
    ['bid', 'lte', 39_900, 5, 1, 399000], // buy take-profit limit
  ] as const;
  for (const [side, when, price] of cases) void v.placeOrder({ sym: 'BTC', side, size: 0.01, leverage: 3, price, trigger: { price: 40_000, when } });
  await flush();
  assert.deepEqual(
    net.txs.map((t) => [t.isAsk ? 'ask' : 'bid', t.orderType, t.timeInForce, t.price, t.triggerPrice, t.orderExpiry]),
    cases.map(([side, , , type, tif, price]) => [side, type, tif, price, 400000, 1_800_000_000_000 + EXPIRY_MS]),
  );
});

it('amendOrder changes price, size and trigger in place with one ModifyOrder, keeping the key', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
  const { v, net, frame, connect } = harness();
  await connect();
  const gtc = { order_index: 800, client_order_index: 0, time_in_force: 'good-till-time', price: '44000.0' };
  frame(orders(gtc)); // a resting GTC limit, 0.01 BTC
  const stop = { order_index: 801, is_ask: true, type: 'stop-loss', time_in_force: 'immediate-or-cancel', price: '41580.0', trigger_price: '42000.0', status: 'pending' };
  frame(orders(stop));

  // Price: one ModifyOrder, same size, no trigger.
  const a = v.amendOrder('1:800', { price: 44_100 });
  await flush();
  assert.deepEqual(net.txs[0], { type: 17, marketIndex: 1, orderIndex: 800, baseAmount: 1000, price: 441000, triggerPrice: 0, nonce: 100 });
  const aDone = settled(a);
  frame(orders({ ...gtc, price: '44000.0' })); // an update from before the change: still waiting
  await flush();
  assert.equal(aDone(), false);
  frame(orders({ ...gtc, price: '44100.0' }));
  assert.equal(await a, '1:800');

  // Size: the new total.
  const b = v.amendOrder('1:800', { size: 0.025 });
  await flush();
  assert.deepEqual([net.txs[1].type, net.txs[1].orderIndex, net.txs[1].baseAmount, net.txs[1].price], [17, 800, 2500, 441000]);
  frame(orders({ ...gtc, price: '44100.0', initial_base_amount: '0.02500', remaining_base_amount: '0.02500' }));
  assert.equal(await b, '1:800');
  assert.equal(await v.amendOrder('1:800', { price: 44_100, size: 0.025 }), '1:800'); // no change: nothing sent
  assert.equal(net.txs.length, 2);

  // A stop-market's trigger: its worst price moves with it (1% under, as placed).
  const c = v.amendOrder('1:801', { triggerPrice: 41_000 });
  await flush();
  assert.deepEqual(net.txs[2], { type: 17, marketIndex: 1, orderIndex: 801, baseAmount: 1000, price: 405900, triggerPrice: 410000, nonce: 102 });
  const cDone = settled(c);
  frame(orders({ ...stop, price: '40590.0', trigger_price: '42000.0' })); // the price moved but not the trigger yet: waits
  await flush();
  assert.equal(cDone(), false);
  frame(orders({ ...stop, price: '40590.0', trigger_price: '41000.0' }));
  assert.equal(await c, '1:801');
  // Trigger and limit together (a stop-limit).
  const d = v.amendOrder('1:801', { triggerPrice: 41_500, price: 41_400 });
  await flush();
  assert.deepEqual([net.txs[3].price, net.txs[3].triggerPrice], [414000, 415000]);
  frame(orders({ ...stop, price: '41400.0', trigger_price: '41500.0' }));
  assert.equal(await d, '1:801');

  // The order went away under the change: Lighter reports the modify's order gone, and the amend did not hold.
  const e = v.amendOrder('1:800', { price: 44_200 });
  await flush();
  frame({ type: 'update/account_tx', txs: [{ hash: `h${net.txs[4].nonce}`, status: 0, event_info: '{"ae":"21700 order not found"}' }] });
  await assert.rejects(e, (err) => err instanceof VenueError && err.code === 'rejected' && /no longer working/.test(err.message));
  assert.equal(v.working('1:800'), false);
});

it('amendOrder refuses before signing: an unknown key, a market outside the whitelist, a quote, a partly filled order, a bad change', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
  const { v, net, frame, connect } = harness();
  await assert.rejects(v.amendOrder('1:800', { price: 1 }), (e) => e instanceof VenueError && e.code === 'disconnected');
  await connect();
  const refused = (text: RegExp) => (e: unknown) => e instanceof VenueError && e.code === 'rejected' && text.test(e.message);
  await assert.rejects(v.amendOrder('1:999', { price: 44_000 }), refused(/not working/));
  await assert.rejects(v.amendOrder('not-a-key', { price: 44_000 }), refused(/not working/));
  // PUMP (45) and LITE (178) are listed but not whitelisted ([1, 0, 99]): named as such even with an order there.
  frame({ type: 'update/account_all_orders', channel: 'account_all_orders:7', orders: { 45: [order({ order_index: 5, market_index: 45, price: '0.002500', initial_base_amount: '10000', remaining_base_amount: '10000' })] } });
  await assert.rejects(v.amendOrder('45:5', { price: 0.0026 }), refused(/PUMP is not in this Lighter API key's market whitelist/));
  await assert.rejects(v.amendOrder('178:5', { size: 1 }), refused(/LITE is not in this Lighter API key's market whitelist/));

  // A quote belongs to setQuote.
  const q = v.setQuote('BTC', 'bid', { price: 45_000, size: 0.01 }, 3);
  await flush();
  frame(orders({ order_index: 500, client_order_index: net.txs[0].clientOrderIndex }));
  await q;
  await assert.rejects(v.amendOrder('1:500', { price: 44_900 }), refused(/market-making quotes/));

  // Partly filled: below the filled part is refused as such; any other change too (Lighter's modify size is ambiguous).
  frame(orders({ order_index: 800, time_in_force: 'good-till-time', price: '44000.0', initial_base_amount: '0.02000', remaining_base_amount: '0.01500', filled_base_amount: '0.00500' }));
  await assert.rejects(v.amendOrder('1:800', { size: 0.004 }), refused(/less than the 0.005 already filled/));
  await assert.rejects(v.amendOrder('1:800', { price: 44_100 }), refused(/partly filled/));

  frame(orders({ order_index: 801, time_in_force: 'good-till-time', price: '44000.0' }));
  await assert.rejects(v.amendOrder('1:801', { triggerPrice: 43_000 }), refused(/no trigger price/));
  await assert.rejects(v.amendOrder('1:801', { size: 0 }), refused(/invalid size/));
  await assert.rejects(v.amendOrder('1:801', { size: 0.0002 }), refused(/minimum order/)); // $9 < $10
  assert.equal(net.txs.length, 1); // the quote's create only
});

it('flatten closes each position with a reduce-only IOC and waits for the position to clear', async () => {
  const { v, net, frame, connect } = harness();
  await connect({ positions: {
    1: { market_id: 1, sign: -1, position: '0.30000', avg_entry_price: '44000.0', margin_mode: 0 },
    45: { market_id: 45, sign: 1, position: '1000', avg_entry_price: '0.0025', margin_mode: 0 }, // PUMP: outside the whitelist, left alone
  } });
  const flat = v.flatten();
  await flush();
  assert.equal(net.txs.length, 1);
  assert.deepEqual([net.txs[0].marketIndex, net.txs[0].isAsk, net.txs[0].baseAmount, net.txs[0].orderType, net.txs[0].timeInForce, net.txs[0].reduceOnly, net.txs[0].price],
    [1, false, 30000, 1, 0, true, Math.ceil(45_010 * 1.02 * 10)]);
  frame(orders({ order_index: 950, client_order_index: net.txs[0].clientOrderIndex, type: 'market', time_in_force: 'immediate-or-cancel', reduce_only: true, status: 'filled' }));
  setTimeout(() => frame({ type: 'update/account_all', account: 7, trades: {}, positions: { 1: { market_id: 1, sign: 1, position: '0.00000', avg_entry_price: '0.0', margin_mode: 0 } } }), 150);
  await flat;
  assert.deepEqual(v.position('BTC'), { size: 0, entryPrice: 0 });
});

it('socket lifecycle: a drop is reported and resynced, a token refresh is quiet, a revoked key is fatal to the session', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const h = harness();
  const connected = h.connect();
  await vi.advanceTimersByTimeAsync(0);
  await connected;

  // An order is in flight when the socket drops: it is sent over REST, so it survives and settles from the snapshot.
  const bid = h.v.setQuote('BTC', 'bid', { price: 45_000, size: 0.01 }, 3);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(h.socket.h!.closed(1006, ''), true);
  assert.deepEqual(h.errors.map((e) => e.code), ['disconnected']);
  assert.equal(h.v.connected(), false);
  await assert.rejects(h.v.setQuote('BTC', 'ask', { price: 46_000, size: 0.01 }, 3), /down/);
  h.socket.h!.open();
  h.frame({ type: 'subscribed/account_all', account: 7, positions: {}, trades: {} });
  h.frame({ type: 'subscribed/account_all_orders', orders: { 1: [order({ order_index: 510, client_order_index: h.net.txs[0].clientOrderIndex })] } });
  h.frame({ type: 'subscribed/user_stats', stats: { collateral: '1000' } });
  await bid;
  await vi.advanceTimersByTimeAsync(0); // the fills of the gap are read before it is ready
  assert.equal(h.v.connected(), true);
  assert.deepEqual(h.v.quote('BTC', 'bid'), { price: 45_000, size: 0.01 });

  // Every 6 h the socket reconnects for a fresh auth token, without an error.
  await vi.advanceTimersByTimeAsync(6 * 3_600_000);
  assert.equal(h.socket.bounced, 1);
  assert.equal(h.socket.h!.closed(1006, ''), true);
  assert.equal(h.errors.length, 1);

  // A confirmation that never comes fails the request after 15 s.
  h.socket.h!.open();
  h.frame({ type: 'subscribed/account_all', account: 7, positions: {}, trades: {} });
  h.frame({ type: 'subscribed/account_all_orders', orders: { 1: [order({ order_index: 510, client_order_index: h.net.txs[0].clientOrderIndex })] } });
  h.frame({ type: 'subscribed/user_stats', stats: { collateral: '1000' } });
  await vi.advanceTimersByTimeAsync(0);
  const lost = h.v.setQuote('BTC', 'ask', { price: 46_000, size: 0.01 }, 3);
  const failed = assert.rejects(lost, /did not confirm/);
  await vi.advanceTimersByTimeAsync(15_000);
  await failed;

  // Lighter refuses the auth token on the socket: the key is revoked, the session ends.
  h.frame({ error: { code: 20013, message: 'invalid auth: account_tx:7' } });
  assert.deepEqual(h.errors.map((e) => e.code), ['disconnected', 'revoked']);
  assert.equal(h.socket.stopped, true);
  assert.equal(h.v.connected(), false);
});

it('reconnect: fills made while the socket was away are read back once, before it is ready, after a token refresh too', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const h = harness();
  const connected = h.connect();
  await vi.advanceTimersByTimeAsync(0);
  await connected;
  const trade = (id: number, ago: number) => ({ trade_id: id, market_id: 1, size: '0.01000', price: '45000.0', ask_id: 800, bid_id: 510, ask_account_id: 1, bid_account_id: 7, is_maker_ask: false, timestamp: Date.now() - ago });
  /** The snapshots of a new socket: the order gone, the position there, no trade (Lighter replays none). */
  const reopen = async () => {
    h.socket.h!.open();
    h.frame({ type: 'subscribed/account_all', account: 7, positions: { 1: { market_id: 1, symbol: 'BTC', sign: 1, position: '0.01000', avg_entry_price: '45000.0', margin_mode: 0, allocated_margin: '0' } }, trades: {} });
    h.frame({ type: 'subscribed/account_all_orders', orders: { 1: [] } });
    h.frame({ type: 'subscribed/user_stats', stats: { collateral: '1000' } });
    h.frame({ type: 'update/height', height: 1 });
    assert.equal(h.v.connected(), false); // not before the fills are known
    await vi.advanceTimersByTimeAsync(0);
  };
  const place = h.v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 3, price: 45_000, postOnly: true });
  await vi.advanceTimersByTimeAsync(0);
  h.frame(orders({ order_index: 510, client_order_index: h.net.txs[0].clientOrderIndex }));
  const key = await place;
  await vi.advanceTimersByTimeAsync(60_000);

  // The connection died 12 s before the watchdog closed it; the bid filled in between. The first read fails.
  h.net.trades = null;
  h.socket.h!.closed(1006, '');
  await reopen();
  assert.deepEqual([h.v.connected(), h.socket.bounced, h.fills.length], [false, 1, 0]);
  h.net.trades = [trade(31, 10_000)];
  h.socket.h!.closed(1006, '');
  await reopen();
  assert.deepEqual([h.v.connected(), h.v.working(key), h.v.position('BTC').size, h.v.settling()], [true, false, 0.01, false]);
  assert.deepEqual(h.fills.map((f) => [f.id, f.orderKey]), [['lighter:7:31', key]]);

  // The six-hourly reconnect for a fresh token: the same, and nothing is reported twice.
  await vi.advanceTimersByTimeAsync(6 * 3_600_000);
  assert.equal(h.socket.bounced, 2);
  h.socket.h!.closed(1006, '');
  h.net.trades = [trade(32, 0), trade(31, 6 * 3_600_000), trade(30, 7 * 3_600_000)];
  await reopen();
  assert.deepEqual([h.v.connected(), h.fills.map((f) => f.id)], [true, ['lighter:7:31', 'lighter:7:32']]);
});

it('a send with no answer still settles from the account channels, and its nonce is not reused', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const h = harness();
  const connected = h.connect();
  await vi.advanceTimersByTimeAsync(0);
  await connected;

  // sendTx gets no answer, but Lighter took the order: its update settles the request.
  h.net.drop = true;
  const bid = h.v.setQuote('BTC', 'bid', { price: 45_000, size: 0.01 }, 3);
  await vi.advanceTimersByTimeAsync(0);
  h.frame(orders({ order_index: 520, client_order_index: h.net.txs[0].clientOrderIndex }));
  await bid;
  assert.deepEqual(h.v.quote('BTC', 'bid'), { price: 45_000, size: 0.01 });

  // The next transaction looks the lost one up first: it landed, so its nonce (100) is taken even though nextNonce
  // still says 100.
  h.net.drop = false;
  const ask = h.v.setQuote('BTC', 'ask', { price: 46_000, size: 0.01 }, 3);
  await vi.advanceTimersByTimeAsync(2_000);
  assert.deepEqual(h.net.txs.map((t) => t.nonce), [100, 101]);
  assert.ok(h.net.gets.some((g) => g === '/api/v1/tx?by=hash&value=h100'));

  // account_tx can report the outcome before sendTx answers: it is kept until the hash is known.
  h.net.beforeReply = (tx) => h.frame({ type: 'update/account_tx', txs: [{ hash: `h${tx.nonce}`, status: 0, event_info: '{"ae":"21739 not enough margin"}' }] });
  const early = assert.rejects(h.v.setQuote('ETH', 'bid', { price: 1_300, size: 0.1 }, 3), /21739/);
  await vi.advanceTimersByTimeAsync(0);
  await early;
  h.frame(orders({ order_index: 521, client_order_index: h.net.txs[1].clientOrderIndex, is_ask: true, price: '46000.0' }));
  await ask;
});

// ---- RFQ: Lighter's makers answer with a status and post-only orders on the book; a taker takes them with an IOC ----

const BOOK = {
  asks: [{ price: 45_010, size: 0.2 }, { price: 45_020, size: 0.2 }, { price: 45_050, size: 1 }],
  bids: [{ price: 44_990, size: 0.1 }, { price: 44_950, size: 0.5 }],
};
/** A harness whose RFQ 42 got these maker answers, over a book `age` ms old. */
function rfqHarness(responses: { status: string }[], age = 0) {
  const watched: string[] = [];
  const h = harness({
    feed: { watch: (s) => void watched.push(s), snapshot: () => ({ ...BOOK, bestBid: 44_990, bestAsk: 45_010, mark: 45_000, updatedAt: Date.now() - age }) as any },
    rfq: ({ path }) => path === '/api/v1/rfq/create' ? { code: 200, id: 42, status: 'opened' }
      : path.startsWith('/api/v1/rfq/get') ? { code: 200, rfq: { id: 42, status: 'opened', responses: responses.map((r, i) => ({ account_index: 90 + i, ...r })) } }
      : { code: 200 },
  });
  return { ...h, watched };
}
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

it("RFQ: the request is signed in with the key, and a maker's liquidity comes back as one quote priced off the book", async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
  const { v, net, connect, watched } = rfqHarness([{ status: 'not_interested' }, { status: 'liquidity_provided' }]);
  await connect();
  const [buy, ...more] = await v.requestQuotes!({ sym: 'BTC', side: 'bid', size: 0.5, timeoutMs: 10 });
  assert.deepEqual(watched, ['BTC']); // the book it is priced off is kept live
  assert.deepEqual(net.rfq.map((c) => [c.path, c.form, c.auth]), [
    ['/api/v1/rfq/create', { market_index: '1', direction: '1', base_amount: '50000' }, 'tok'],
    ['/api/v1/rfq/get?rfq_id=42', null, 'tok'],
  ]);
  // A buy takes the asks: 0.2 at 45,010, 0.2 at 45,020 and 0.1 at 45,050. On average 45,022, as deep as 45,050.
  assert.equal(more.length, 0);
  assert.deepEqual({ ...buy, price: 0 }, { id: 'lighter-rfq:42:450500', sym: 'BTC', side: 'bid', size: 0.5, price: 0, expiresAt: 1_800_000_060_000 });
  near(buy.price, 45_022);

  // A sell takes the bids, and a size past the book is quoted for what the book holds.
  const [sell] = await v.requestQuotes!({ sym: 'BTC', side: 'ask', size: 5, timeoutMs: 10 });
  assert.deepEqual(net.rfq.at(-2)!.form, { market_index: '1', direction: '0', base_amount: '500000' });
  assert.deepEqual([sell.id, sell.size], ['lighter-rfq:42:449500', 0.6]);
  near(sell.price, (0.1 * 44_990 + 0.5 * 44_950) / 0.6);
  assert.equal(net.txs.length, 0); // nothing is signed until a quote is taken
  v.close();
});

it('RFQ: no maker liquidity, or a stale book, is no quote, and the request is closed', async () => {
  for (const [responses, age] of [[[{ status: 'acknowledged' }, { status: 'not_interested' }], 0], [[{ status: 'liquidity_provided' }], 6_000]] as const) {
    const { v, net, connect } = rfqHarness([...responses], age);
    await connect();
    assert.deepEqual(await v.requestQuotes!({ sym: 'BTC', side: 'bid', size: 0.5, timeoutMs: 10 }), []);
    await flush();
    assert.deepEqual(net.rfq.at(-1), { path: '/api/v1/rfq/update', form: { rfq_id: '42', status: 'closed' }, auth: 'tok' });
    v.close();
  }
});

it('RFQ: accepting is an IOC limit at the deepest price, reporting what filled and at what average', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
  const { v, net, frame, connect } = rfqHarness([{ status: 'liquidity_provided' }]);
  await connect();
  const [q] = await v.requestQuotes!({ sym: 'BTC', side: 'bid', size: 0.5, timeoutMs: 10 });
  const ioc = { order_index: 990, type: 'limit', time_in_force: 'immediate-or-cancel', price: '45050.0', initial_base_amount: '0.50000', remaining_base_amount: '0' };

  const all = v.acceptQuote!(q);
  await flush();
  assert.deepEqual(net.txs[0], {
    type: 14, marketIndex: 1, clientOrderIndex: net.txs[0].clientOrderIndex, baseAmount: 50000, price: 450500, isAsk: false, orderType: 0, timeInForce: 0,
    reduceOnly: false, triggerPrice: 0, orderExpiry: 0, nonce: 100,
  });
  frame(orders({ ...ioc, client_order_index: net.txs[0].clientOrderIndex, filled_base_amount: '0.50000', filled_quote_amount: '22511.000000', status: 'filled' }));
  assert.deepEqual(await all, { filled: 0.5, price: 45_022 });
  await flush();
  assert.deepEqual(net.rfq.at(-1), { path: '/api/v1/rfq/update', form: { rfq_id: '42', status: 'order_created' }, auth: 'tok' }); // the makers are told

  // The book thinned: part of it, at what it filled at.
  const part = v.acceptQuote!(q);
  await flush();
  frame(orders({ ...ioc, order_index: 991, client_order_index: net.txs[1].clientOrderIndex, filled_base_amount: '0.20000', filled_quote_amount: '9002.000000', remaining_base_amount: '0.30000', status: 'canceled-not-enough-liquidity' }));
  assert.deepEqual(await part, { filled: 0.2, price: 45_010 });

  // Pulled: nothing filled.
  const none = v.acceptQuote!(q);
  await flush();
  frame(orders({ ...ioc, order_index: 992, client_order_index: net.txs[2].clientOrderIndex, filled_base_amount: '0', filled_quote_amount: '0', remaining_base_amount: '0.50000', status: 'canceled-not-enough-liquidity' }));
  await assert.rejects(none, (e) => e instanceof VenueError && e.code === 'rejected' && /Nothing filled/.test(e.message));

  // Settled by account_tx alone (no order update seen): its fills, matched by client order index, tell.
  const quiet = v.acceptQuote!(q);
  await flush();
  const coi = net.txs[3].clientOrderIndex;
  frame({ type: 'update/account_all', account: 7, positions: {}, trades: { 1: [
    { trade_id: 9101, market_id: 1, size: '0.30000', price: '45010.0', usd_amount: '13503.000000', ask_id: 1, bid_id: 993, ask_account_id: 55, bid_account_id: 7, bid_client_id: coi, is_maker_ask: true, timestamp: Date.now() },
    { trade_id: 9102, market_id: 1, size: '0.20000', price: '45040.0', usd_amount: '9008.000000', ask_id: 2, bid_id: 993, ask_account_id: 56, bid_account_id: 7, bid_client_id: coi, is_maker_ask: true, timestamp: Date.now() },
  ] } });
  frame({ type: 'update/account_tx', txs: [{ hash: `h${net.txs[3].nonce}`, status: 2, event_info: '{}' }] });
  const got = await quiet;
  assert.equal(got.filled, 0.5);
  near(got.price, (0.3 * 45_010 + 0.2 * 45_040) / 0.5);
  v.close();
});

it('RFQ: refused before anything is sent or signed outside the whitelist, and when the quote expired or is not one', async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date'] });
  const { v, net, connect } = rfqHarness([{ status: 'liquidity_provided' }]);
  await assert.rejects(v.requestQuotes!({ sym: 'BTC', side: 'bid', size: 0.5 }), (e) => e instanceof VenueError && e.code === 'disconnected');
  await connect();
  const refused = (text: RegExp) => (e: unknown) => e instanceof VenueError && e.code === 'rejected' && text.test(e.message);
  // PUMP and LITE are listed, not whitelisted ([1, 0, 99]).
  await assert.rejects(v.requestQuotes!({ sym: 'PUMP', side: 'bid', size: 10_000, timeoutMs: 10 }), refused(/PUMP is not in this Lighter API key's market whitelist/));
  await assert.rejects(v.acceptQuote!({ id: 'lighter-rfq:7:2600', sym: 'LITE', side: 'bid', size: 1, price: 26, expiresAt: Date.now() + 60_000 }), refused(/LITE is not in this Lighter API key's market whitelist/));
  await assert.rejects(v.requestQuotes!({ sym: 'DOGE', side: 'bid', size: 1, timeoutMs: 10 }), refused(/not tradable/));
  await assert.rejects(v.requestQuotes!({ sym: 'BTC', side: 'bid', size: 0, timeoutMs: 10 }), refused(/invalid size/));
  assert.equal(net.rfq.length, 0);

  const [q] = await v.requestQuotes!({ sym: 'BTC', side: 'bid', size: 0.5, timeoutMs: 10 });
  vi.setSystemTime(q.expiresAt);
  await assert.rejects(v.acceptQuote!(q), refused(/expired/));
  await assert.rejects(v.acceptQuote!({ ...q, id: 'hl-rfq:1', expiresAt: Date.now() + 1 }), refused(/Not a Lighter RFQ quote/));
  assert.equal(net.txs.length, 0);
  v.close();
});

it("RFQ: Lighter's refusal is the request's (a 400 with its code), and an unaccepted quote's request is closed when it lapses", async () => {
  vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  let refuse = true;
  const calls: string[] = [];
  const { v, net, connect } = harness({
    feed: { snapshot: () => ({ ...BOOK, bestBid: 44_990, bestAsk: 45_010, mark: 45_000, updatedAt: Date.now() }) as any },
    rfq: ({ path, form }) => {
      calls.push(`${path} ${form?.status ?? ''}`.trim());
      if (path === '/api/v1/rfq/create') return refuse ? { code: 64013, message: 'too many open rfqs' } : { code: 200, id: 'abc' };
      return path.startsWith('/api/v1/rfq/get') ? { code: 200, rfqs: [{ id: 'abc', responses: [{ status: 'liquidity_provided' }] }] } : { code: 200 };
    },
  });
  const connecting = connect();
  await vi.advanceTimersByTimeAsync(0);
  await connecting;
  await assert.rejects(v.requestQuotes!({ sym: 'BTC', side: 'bid', size: 0.5, timeoutMs: 10 }), (e) => e instanceof VenueError && e.code === 'rejected' && /RFQ \(64013\): Lighter allows 3 open RFQs/.test(e.message));
  assert.equal(v.connected(), true); // the session is untouched

  refuse = false;
  const asking = v.requestQuotes!({ sym: 'BTC', side: 'bid', size: 0.5, timeoutMs: 5_000 });
  await vi.advanceTimersByTimeAsync(5_000);
  const [q] = await asking;
  assert.equal(q.id, 'lighter-rfq:abc:450500');
  await vi.advanceTimersByTimeAsync(54_999);
  assert.equal(calls.filter((c) => c.endsWith('closed')).length, 0);
  await vi.advanceTimersByTimeAsync(1);
  assert.deepEqual(calls, ['/api/v1/rfq/create', '/api/v1/rfq/create', '/api/v1/rfq/get?rfq_id=abc', '/api/v1/rfq/update closed']);
  assert.equal(net.txs.length, 0);
  v.close();
});

it("a plan's order that lands after it was given up is cancelled; one Lighter executed is not settled without its key", async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const h = harness();
  const connected = h.connect();
  await vi.advanceTimersByTimeAsync(0);
  await connected;
  const place = () => h.v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 3, price: 44_000, postOnly: true });
  const created = () => h.net.txs.filter((t) => t.type === 14);
  const cancelled = () => h.net.txs.filter((t) => t.type === 15).map((t) => t.orderIndex);

  // Lighter says it executed, but the order's update is late: no word of success without a key to watch it by.
  const lost = assert.rejects(place(), /did not confirm/);
  await vi.advanceTimersByTimeAsync(0);
  h.frame({ type: 'update/account_tx', txs: [{ hash: `h${created()[0].nonce}`, status: 2 }] });
  await vi.advanceTimersByTimeAsync(15_000);
  await lost;

  // The plan sends another; then the first one shows up.
  const retry = place();
  await vi.advanceTimersByTimeAsync(0);
  h.frame(orders({ order_index: 531, client_order_index: created()[1].clientOrderIndex, price: '44000.0' }));
  assert.equal(await retry, '1:531');
  h.frame(orders({ order_index: 530, client_order_index: created()[0].clientOrderIndex, price: '44000.0' }, { order_index: 531, client_order_index: created()[1].clientOrderIndex, price: '44000.0' }));
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual(cancelled(), [530]);
  assert.equal(h.v.working('1:531'), true);
});

it('readFills: pages back through the account\'s trades to the time asked, books each once, oldest first, and leaves the position alone', async () => {
  const { v, net, connect, fills } = harness({ store: ['1:700'] });
  await connect({ positions: { 1: { market_id: 1, symbol: 'BTC', sign: 1, position: '0.30000', avg_entry_price: '45000.0', margin_mode: 0, allocated_margin: '0' } } });
  const trade = (id: number, timestamp: number) => ({ trade_id: id, market_id: 1, size: '0.10000', price: '45000.0', ask_id: 800, bid_id: 700, ask_account_id: 1, bid_account_id: 7, is_maker_ask: false, maker_fee: 40, timestamp });
  const pages: Record<string, unknown> = { '': { trades: [trade(3, 3_000), trade(2, 2_000)], next_cursor: 'p2' }, p2: { trades: [trade(1, 1_000), trade(0, 10)], next_cursor: 'p3' } };
  const { fetch } = globalThis;
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.pathname !== '/api/v1/trades') return fetch(url, init);
    net.gets.push(u.search);
    return new Response(JSON.stringify({ code: 200, ...(pages[u.searchParams.get('cursor') ?? ''] as object) }));
  });
  net.gets.length = 0;
  await v.readFills(1_000);
  await v.readFills(1_000);
  assert.deepEqual(net.gets.slice(0, 2), ['?account_index=7&sort_by=timestamp&limit=100', '?account_index=7&sort_by=timestamp&limit=100&cursor=p2']);
  assert.deepEqual(fills.map((f) => [f.id, f.external]), [['lighter:7:1', false], ['lighter:7:2', false], ['lighter:7:3', false]]);
  assert.deepEqual([v.position('BTC').size, v.settling()], [0.3, false]);
});
