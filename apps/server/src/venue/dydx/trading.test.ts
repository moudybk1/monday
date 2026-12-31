// Offline replay of the indexer's subaccount stream into a venue whose socket and node are fakes. Signing is replaced
// by a recorder (chain.test.ts covers it), so each test reads the exact order messages the venue would send. Frames
// follow the indexer's message types (indexer/packages/postgres/src/types/websocket-message-types.ts); order, fill and
// subaccount objects are shaped like real ones from the public API (fixtures/).

import assert from 'node:assert/strict';
import { tradingKeyUtils } from '@dydxprotocol/v4-client-js';
import { afterEach, beforeEach, describe, it, vi } from 'vitest';
import { VenueError, type VenueFill } from '../types';
import { orderUuid, subaccountUuid, walletFrom, type TxResult } from './chain';
import fillsJson from './fixtures/fills.json';
import marketsJson from './fixtures/markets.json';
import type { LinkHandlers } from './socket';
import { parseMarkets, type DydxContext } from './rest';

const sockets: { h: LinkHandlers; sent: any[]; bounced: number }[] = [];
vi.mock('./socket', () => ({
  openLink: (_url: string, h: LinkHandlers) => {
    const s = { h, sent: [] as any[], bounced: 0 };
    sockets.push(s);
    return { send: (f: unknown) => (s.sent.push(f), true), bounce: () => void s.bounced++, ok() {}, stop() {} };
  },
}));
const signed: { msgs: any[]; seq: number }[] = [];
vi.mock('./chain', async (orig) => ({
  ...(await orig<typeof import('./chain')>()),
  signTx: async (_s: unknown, msgs: any[], seq: number) => (signed.push({ msgs, seq }), new Uint8Array([signed.length])),
}));
const { DydxVenue } = await import('./trading');

const TEST_KEY = 'e92a6595c934c991d3b3e987ea9b3125bf61a076deab3a9cb519787b7b3e8d77'; // the official client's published test key
const OWNER = 'dydx1fxu2ndxwju2evh28js0cflkxn5wxzvlhw4gec5';
const SUB = subaccountUuid(OWNER, 0);
const keyOf = (clientId: number, clobPairId: number, flags: number) => orderUuid(SUB, { clientId, clobPairId, flags });
const markets = parseMarkets(marketsJson);
const ctx: DydxContext = {
  markets: Object.fromEntries(markets.map((m) => [m.sym, m])), byTicker: new Map(markets.map((m) => [m.ticker, m])), byClob: new Map(markets.map((m) => [m.clobPairId, m])),
  params: { makerFeeBps: 1, takerFeeBps: 5, minDepositUsd: 20, statefulLimits: [[100, 50]] },
};
const ok: TxResult = { code: 0, codespace: '', log: '', hash: 'H' };
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

let answers: TxResult[];
let auths: { id: string; type: string; config: Uint8Array }[];
let books: Record<string, any>;
beforeEach(async () => {
  answers = [];
  const w = await walletFrom(TEST_KEY);
  // The dYdX app's API trading key, exactly as the official client builds it: place, cancel, batch cancel, subaccount 0.
  const { type, data } = tradingKeyUtils.getAuthorizeNewTradingKeyArguments({ generatedWalletPubKey: w.pubKey!.value });
  auths = [{ id: '9', type, config: data }];
  books = { BTC: { bestBid: 45_000, bestAsk: 45_010, oracle: 45_005 }, ETH: { bestBid: 1_400, bestAsk: 1_400.2, oracle: 1_400.1 } };
});
afterEach(() => {
  sockets.length = 0;
  signed.length = 0;
  vi.unstubAllGlobals();
});

/**
 * The chain's rule for a stateful cancel (x/clob/keeper/orders.go, PerformOrderCancellationStatefulValidation): its own
 * expiry is no earlier than that of the order it names, and within 95 days.
 */
const tooEarly = (tx: Uint8Array): TxResult | null => {
  const { typeUrl, value } = signed[tx[0] - 1].msgs[0];
  if (!typeUrl.endsWith('MsgCancelOrder') || !value.goodTilBlockTime) return null;
  const placed = signed.map((s) => s.msgs[0].value.order).find((o) => o?.orderId.clientId === value.orderId.clientId);
  if (value.goodTilBlockTime > Date.now() / 1000 + 95 * 86_400) return { code: 45, codespace: 'clob', log: 'past the time window', hash: '' };
  return placed && value.goodTilBlockTime < placed.goodTilBlockTime ? { code: 29, codespace: 'clob', log: 'cancellation goodTilBlockTime less than stateful order goodTilBlockTime', hash: '' } : null;
};
let nodeHeight = 1_000;
const node = {
  height: async () => nodeHeight,
  account: async (a: string) => (a === OWNER ? { accountNumber: 7, sequence: 3 } : null),
  authenticators: async () => auths,
  broadcast: async (tx: Uint8Array) => answers.shift() ?? tooEarly(tx) ?? ok,
  params: async () => ctx.params,
};

// ---- frames ----
const order = (o: { cid: number; clob?: number; flags?: number; side?: 'BUY' | 'SELL'; price: string; size: string; filled?: string; status: string; gtb?: number; tif?: string; reason?: string }) => {
  const clob = o.clob ?? 0, flags = o.flags ?? 0;
  return {
    id: keyOf(o.cid, clob, flags), subaccountId: SUB, clientId: String(o.cid), clobPairId: String(clob), side: o.side ?? 'BUY', size: o.size, totalFilled: o.filled ?? '0',
    price: o.price, type: 'LIMIT', status: o.status, timeInForce: o.tif ?? (flags === 0 ? 'GTT' : 'GTT'), postOnly: true, reduceOnly: false, orderFlags: String(flags),
    ...(flags === 0 ? { goodTilBlock: String(o.gtb ?? 1_030) } : { goodTilBlockTime: '2027-01-01T00:00:00.000Z' }),
    clientMetadata: '0', ticker: markets.find((m) => m.clobPairId === clob)!.ticker, ...(o.reason && { removalReason: o.reason }),
  };
};
const snapshotFrame = (orders: unknown[], positions: Record<string, unknown> = {}, usdc = '1000') => ({
  type: 'subscribed', connection_id: 'c', message_id: 2, channel: 'v4_subaccounts', id: `${OWNER}/0`,
  contents: {
    subaccount: {
      address: OWNER, subaccountNumber: 0, equity: usdc, freeCollateral: usdc, openPerpetualPositions: positions,
      assetPositions: { USDC: { size: usdc, symbol: 'USDC', side: 'LONG', assetId: '0', subaccountNumber: 0 } }, marginEnabled: true, updatedAtHeight: '990', latestProcessedBlockHeight: '1000',
    },
    orders,
    blockHeight: '1000',
  },
});
const update = (contents: object) => ({ type: 'channel_data', connection_id: 'c', message_id: 9, channel: 'v4_subaccounts', id: `${OWNER}/0`, version: '3.0.0', contents });
const height = (h: number) => ({ type: 'channel_data', connection_id: 'c', message_id: 9, id: 'v4_block_height', channel: 'v4_block_height', version: '1.0.0', contents: { blockHeight: String(h), time: '2026-12-17T05:24:28.864Z' } });
const btcLong = { 'BTC-USD': { market: 'BTC-USD', status: 'OPEN', side: 'LONG', size: '0.01', maxSize: '0.01', entryPrice: '45000', realizedPnl: '0', createdAt: '2026-12-17T05:00:00.000Z', createdAtHeight: '900', sumOpen: '0.01', sumClose: '0', netFunding: '0', unrealizedPnl: '0', subaccountNumber: 0 } };

/** The n-th recorded transaction's single message, flattened. */
const sent = (i: number) => {
  const m = signed[i].msgs[0];
  const o = m.value.order ?? m.value;
  return {
    type: m.typeUrl.split('.').pop() as string, cid: o.orderId?.clientId, flags: o.orderId?.orderFlags, buy: o.side === 1, q: o.quantums?.toString(), st: o.subticks?.toString(),
    gtb: o.goodTilBlock, gtbt: o.goodTilBlockTime, tif: o.timeInForce, ro: o.reduceOnly, cond: o.conditionType, trig: o.conditionalOrderTriggerSubticks?.toString(), seq: signed[i].seq,
    batch: m.value.shortTermCancels, meta: o.clientMetadata,
  };
};

async function connected(orders: unknown[] = [], own: string[] = [], positions: Record<string, unknown> = {}, usdc = '1000') {
  const saved: string[][] = [];
  const v = new DydxVenue(
    { cfg: { indexerUrl: 'https://x/v4', wsUrl: 'wss://x', chainId: 'dydx-testnet-4' }, context: async () => ctx, node: () => node, snapshot: (s) => books[s] ?? null },
    { wallet: OWNER, accountId: 0, token: '9', secret: TEST_KEY },
    { load: () => own, save: (k) => saved.push([...k].sort()) },
  ) as any;
  const fills: VenueFill[] = [];
  const errors: VenueError[] = [];
  v.on('fill', (f: VenueFill) => fills.push(f));
  v.on('error', (e: VenueError) => errors.push(e));
  const c = v.connect();
  await flush();
  const sock = sockets.at(-1)!;
  sock.h.open();
  sock.h.frame({ type: 'subscribed', connection_id: 'c', message_id: 1, channel: 'v4_block_height', id: 'v4_block_height', contents: { height: '1000', time: '2026-12-17T05:24:28.260Z' } });
  sock.h.frame(snapshotFrame(orders, positions, usdc));
  const account = await c;
  return { v, sock, fills, errors, saved, account };
}

describe('connect', () => {
  it('subscribes the subaccount, checks the key, adopts Flume\'s quote, cancels its duplicate, leaves the user\'s order', async () => {
    const mineBid = order({ cid: 111, price: '44900', size: '0.001', status: 'BEST_EFFORT_OPENED', gtb: 1_020 });
    const dupBid = order({ cid: 112, price: '44800', size: '0.001', status: 'BEST_EFFORT_OPENED', gtb: 1_025 });
    const usersAsk = order({ cid: 7, clob: 1, flags: 64, side: 'SELL', price: '1500', size: '1', status: 'OPEN' });
    const { v, sock, account, saved } = await connected([mineBid, dupBid, usersAsk], [mineBid.id, dupBid.id, 'gone-since'], btcLong, '550');
    assert.deepEqual(sock.sent, [{ type: 'subscribe', channel: 'v4_block_height' }, { type: 'subscribe', channel: 'v4_subaccounts', id: `${OWNER}/0` }]);
    // 550 USDC after paying 450 for the 0.01 BTC long: a cash balance of 1,000.
    assert.deepEqual(account, { accountId: 0, balanceUsd: 1_000, canTrade: true });
    assert.deepEqual(v.position('BTC'), { size: 0.01, entryPrice: 45_000 });
    assert.deepEqual(v.quote('BTC', 'bid'), { price: 44_900, size: 0.001 });
    await flush();
    assert.equal(signed.length, 1);
    assert.deepEqual([sent(0).type, sent(0).cid, sent(0).gtb], ['MsgCancelOrder', 112, 1_025]); // the duplicate, until its own block
    assert.ok(v.working(usersAsk.id) && v.working(mineBid.id));
    assert.deepEqual(saved.at(-1), [dupBid.id, mineBid.id].sort()); // the order that is gone is forgotten
  });

  it('refuses a key that could move funds, an unknown address, and a missing subaccount', async () => {
    const w = await walletFrom(TEST_KEY);
    auths = [{ id: '9', type: 'AllOf', config: Buffer.from(JSON.stringify([{ type: 'SignatureVerification', config: w.pubKey!.value }, { type: 'MessageFilter', config: Buffer.from('/dydxprotocol.clob.MsgPlaceOrder,/dydxprotocol.sending.MsgCreateTransfer').toString('base64') }])) }];
    const venue = (wallet: string) => new DydxVenue({ cfg: { indexerUrl: '', wsUrl: '', chainId: 'x' }, context: async () => ctx, node: () => node, snapshot: () => null }, { wallet, accountId: 0, token: '9', secret: TEST_KEY });
    await assert.rejects(venue(OWNER).connect(), (e) => e instanceof VenueError && e.code === 'rejected' && /MsgCreateTransfer/.test(e.message));
    await assert.rejects(venue('dydx1qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqnrql8a').connect(), (e) => e instanceof VenueError && e.code === 'no_account');
    await assert.rejects(new DydxVenue({ cfg: { indexerUrl: '', wsUrl: '', chainId: 'x' }, context: async () => ctx, node: () => node, snapshot: () => null }, { wallet: OWNER, accountId: 0, token: '9', secret: 'zz' }).connect(), (e) => e instanceof VenueError && e.code === 'bad_signature');

    auths = [];
    const v = venue(OWNER);
    await assert.rejects(v.connect(), (e) => e instanceof VenueError && e.code === 'bad_signature' && /no authenticator 9/.test(e.message));
  });

  it('a subaccount the indexer does not know is no_account', async () => {
    const v = new DydxVenue({ cfg: { indexerUrl: '', wsUrl: 'wss://x', chainId: 'x' }, context: async () => ctx, node: () => node, snapshot: () => null }, { wallet: OWNER, accountId: 0, token: '9', secret: TEST_KEY });
    const c = v.connect();
    await flush();
    sockets.at(-1)!.h.frame({ type: 'subscribed', connection_id: 'c', message_id: 1, channel: 'v4_subaccounts', id: `${OWNER}/0`, contents: {} });
    await assert.rejects(c, (e) => e instanceof VenueError && e.code === 'no_account');
  });
});

describe('quotes', () => {
  it('place, amend in place, keep alive, cancel and re-place all reuse one order id; a fill moves the side to a fresh one', async () => {
    const { v, sock, saved } = await connected();
    await v.setQuote('BTC', 'bid', { price: 44_990, size: 0.001 }, 3);
    const first = sent(0);
    assert.deepEqual({ ...first, cid: 0 }, { ...first, cid: 0, type: 'MsgPlaceOrder', flags: 0, buy: true, q: '10000000', st: '4499000000', gtb: 1_032, tif: 2, ro: false, seq: 3 });
    const key = keyOf(first.cid, 0, 0);
    assert.deepEqual(v.quote('BTC', 'bid'), { price: 44_990, size: 0.001 });
    assert.deepEqual(saved.at(-1), [key]);

    await v.setQuote('BTC', 'bid', { price: 44_990, size: 0.001 }, 3); // unchanged: nothing sent
    assert.equal(signed.length, 1);
    await v.setQuote('BTC', 'bid', { price: 44_995, size: 0.002 }, 3); // amend: same id, a later block
    assert.deepEqual([sent(1).cid, sent(1).gtb, sent(1).st, sent(1).q], [first.cid, 1_033, '4499500000', '20000000']);

    // The indexer reports the replacement (and, before it, the replaced version's removal, which changes nothing).
    sock.h.frame(update({ orders: [{ ...order({ cid: first.cid, price: '44990', size: '0.001', status: 'BEST_EFFORT_CANCELED', gtb: 1_032 }), removalReason: 'ORDER_REMOVAL_REASON_REPLACED' }] }));
    sock.h.frame(update({ orders: [order({ cid: first.cid, price: '44995', size: '0.002', status: 'BEST_EFFORT_OPENED', gtb: 1_033 })] }));
    assert.deepEqual(v.quote('BTC', 'bid'), { price: 44_995, size: 0.002 });

    // Keep-alive: with 6 blocks left it is placed again, same id, price and size, and counted.
    sock.h.frame(height(1_026));
    await flush();
    assert.equal(signed.length, 2);
    sock.h.frame(height(1_027));
    await flush();
    assert.deepEqual([sent(2).cid, sent(2).gtb, sent(2).st, sent(2).q], [first.cid, 1_059, '4499500000', '20000000']);
    assert.equal(v.requests(), 3);

    // Pulled: a cancel until the order's own block. Re-placed: the same id again, after that block.
    await v.setQuote('BTC', 'bid', null, 3);
    assert.deepEqual([sent(3).type, sent(3).cid, sent(3).gtb], ['MsgCancelOrder', first.cid, 1_059]);
    assert.equal(v.quote('BTC', 'bid'), null);
    assert.ok(v.orders.has(key)); // still tracked: a proposer that missed the cancel may still match it
    await v.setQuote('BTC', 'bid', { price: 44_980, size: 0.001 }, 3);
    assert.deepEqual([sent(4).cid, sent(4).gtb], [first.cid, 1_060]);

    // A partial fill (Flume's own quote: not external), then an amend: the remainder is cancelled, a fresh id placed.
    const fills: VenueFill[] = [];
    v.on('fill', (f: VenueFill) => fills.push(f));
    sock.h.frame(update({
      fills: [{ id: 'f1', subaccountId: SUB, side: 'BUY', liquidity: 'MAKER', type: 'LIMIT', clobPairId: '0', orderId: key, size: '0.0004', price: '44980', quoteAmount: '17.992', eventId: 'e', transactionHash: 'T', createdAt: '2026-12-17T05:30:00.000Z', createdAtHeight: '1028', ticker: 'BTC-USD', fee: '0.0018', positionSizeBefore: '0', positionSideBefore: 'LONG' }],
      orders: [order({ cid: first.cid, price: '44980', size: '0.001', filled: '0.0004', status: 'BEST_EFFORT_OPENED', gtb: 1_060 })],
      perpetualPositions: [{ address: OWNER, subaccountNumber: 0, positionId: 'p1', market: 'BTC-USD', side: 'LONG', status: 'OPEN', size: '0.0004', maxSize: '0.0004', netFunding: '0', entryPrice: '44980', sumOpen: '0.0004', sumClose: '0' }],
    }));
    assert.deepEqual(fills.map((f) => [f.side, f.price, f.size, f.feeUsd, f.isMaker, f.external, f.orderKey, f.realizedUsd]), [['bid', 44_980, 0.0004, 0.0018, true, false, key, 0]]);
    assert.deepEqual(v.quote('BTC', 'bid'), { price: 44_980, size: 0.0006 });
    await v.setQuote('BTC', 'bid', { price: 44_970, size: 0.001 }, 3);
    assert.deepEqual([sent(5).type, sent(5).cid], ['MsgCancelOrder', first.cid]);
    assert.notEqual(sent(6).cid, first.cid);
    assert.equal(sent(6).gtb, 1_027 + 32); // a fresh id needs no later block than its own: the height plus 32
    assert.deepEqual(v.quote('BTC', 'bid'), { price: 44_970, size: 0.001 });
  });

  it('a refused replacement leaves the old order tracked but not quoted, and its block expiry clears it', async () => {
    const { v, sock } = await connected();
    await v.setQuote('ETH', 'ask', { price: 1_400.5, size: 0.01 }, 3);
    answers.push({ code: 2003, codespace: 'clob', log: 'Post-only order would cross one or more maker orders', hash: '' });
    await assert.rejects(v.setQuote('ETH', 'ask', { price: 1_400.1, size: 0.01 }, 3), (e) => e instanceof VenueError && e.code === 'crosses_book');
    assert.equal(v.quote('ETH', 'ask'), null);
    const key = keyOf(sent(0).cid, 1, 0);
    assert.equal(v.orders.get(key).state, 'unsure');
    sock.h.frame(height(1_033)); // past its block (1,032): gone for good
    assert.equal(v.orders.has(key), false);
  });

  it("the indexer and the node disagree on the block: once more on the node's height", async () => {
    const { v } = await connected();
    nodeHeight = 990; // the node runs 10 blocks behind the indexer
    answers.push({ code: 11, codespace: 'clob', log: 'The GoodTilBlock 1032 exceeds the current blockHeight 991 plus ShortBlockWindow 40', hash: '' });
    await v.setQuote('BTC', 'ask', { price: 45_100, size: 0.001 }, 3);
    nodeHeight = 1_000;
    assert.deepEqual([sent(0).gtb, sent(1).gtb, sent(1).cid], [1_032, 1_022, sent(0).cid]);
    assert.deepEqual(v.quote('BTC', 'ask'), { price: 45_100, size: 0.001 });
  });

  it('a key removed by its owner after a good session is revoked', async () => {
    const { v } = await connected();
    answers.push({ code: 1, codespace: 'accountplus', log: 'Authenticator is not found', hash: '' });
    await assert.rejects(v.setQuote('BTC', 'bid', { price: 44_000, size: 0.001 }, 3), (e) => e instanceof VenueError && e.code === 'revoked');
  });
});

describe('markets beyond the core ones', () => {
  it('quotes DOGE in its own quantums and subticks, and realises a fill against the basis its position seeded', async () => {
    const dogeShort = { 'DOGE-USD': { ...btcLong['BTC-USD'], market: 'DOGE-USD', side: 'SHORT', size: '-5000', maxSize: '-5000', entryPrice: '0.08', sumOpen: '5000' } };
    const { v, sock, fills } = await connected([], [], dogeShort);
    assert.deepEqual(v.position('DOGE'), { size: -5_000, entryPrice: 0.08 });
    // Atomic resolution -5: 1,230 DOGE is 123 steps of 1e6 base quantums; 0.08123 is 8,123 ticks of 1e5 subticks.
    await v.setQuote('DOGE', 'bid', { price: 0.08123, size: 1_230 }, 3);
    assert.deepEqual({ ...sent(0), cid: 0 }, { ...sent(0), cid: 0, type: 'MsgPlaceOrder', flags: 0, buy: true, q: '123000000', st: '812300000', gtb: 1_032, tif: 2, ro: false });
    const key = keyOf(sent(0).cid, 10, 0);
    assert.deepEqual(v.quote('DOGE', 'bid'), { price: 0.08123, size: 1_230 });
    // A fill that does not carry the position before it: realised against the 5,000 short at 0.08 from the snapshot.
    sock.h.frame(update({ fills: [{ id: 'fd', subaccountId: SUB, side: 'BUY', liquidity: 'MAKER', type: 'LIMIT', clobPairId: '10', orderId: key, size: '1000', price: '0.079', createdAt: '2026-12-17T05:30:00.000Z', createdAtHeight: '1001', ticker: 'DOGE-USD', fee: '0' }] }));
    assert.deepEqual(fills.map((f) => [f.sym, f.side, f.size, f.external, Math.round(f.realizedUsd * 1e6) / 1e6]), [['DOGE', 'bid', 1_000, false, 1]]);
    assert.deepEqual(v.quote('DOGE', 'bid'), { price: 0.08123, size: 230 });
    await v.placeOrder({ sym: 'DOGE', side: 'bid', size: 15, leverage: 1, price: 0.08 }); // an IOC limit: 15 rounds to 2 steps
    assert.deepEqual([sent(1).tif, sent(1).q, sent(1).st], [1, '2000000', '800000000']);
  });

  it('an isolated market trades alone in its subaccount: a position or working order elsewhere refuses it, and it refuses the rest', async () => {
    books.WIF = { bestBid: 0.412, bestAsk: 0.4125, oracle: 0.41237 };
    const isolated = (e: unknown) => e instanceof VenueError && e.code === 'rejected' && /isolated/.test(e.message);
    const a = await connected([], [], btcLong);
    await assert.rejects(a.v.setQuote('WIF', 'ask', { price: 0.42, size: 100 }, 3), (e) => isolated(e) && /has BTC-USD/.test((e as Error).message));
    await assert.rejects(a.v.placeOrder({ sym: 'WIF', side: 'bid', size: 100, leverage: 1 }), isolated);
    await a.v.setQuote('WIF', 'ask', null, 3); // pulling a quote is never refused
    assert.equal(signed.length, 0);

    const b = await connected();
    await b.v.setQuote('WIF', 'ask', { price: 0.42, size: 100 }, 3);
    assert.deepEqual([sent(0).q, sent(0).st], ['100000000', '420000000']);
    await assert.rejects(b.v.setQuote('BTC', 'bid', { price: 44_000, size: 0.001 }, 3), (e) => isolated(e) && /WIF-USD/.test((e as Error).message));
    await b.v.setQuote('WIF', 'ask', null, 3);
    await b.v.setQuote('BTC', 'bid', { price: 44_000, size: 0.001 }, 3); // WIF's quote is pulled: BTC may quote
    assert.deepEqual(b.v.quote('BTC', 'bid'), { price: 44_000, size: 0.001 });
  });
});

describe("plans' orders", () => {
  it('market: a short-term IOC capped at the touch plus slippage, reduce-only when it closes', async () => {
    const { v } = await connected([], [], btcLong);
    const key = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.002, leverage: 2, slippageBps: 20 });
    // 45,010 * 1.002 = 45,100.02, floored to the 1-dollar tick.
    assert.deepEqual({ ...sent(0), cid: 0 }, { ...sent(0), cid: 0, flags: 0, buy: true, q: '20000000', st: '4510000000', tif: 1, ro: false, gtb: 1_032 });
    assert.equal(key, keyOf(sent(0).cid, 0, 0));
    assert.equal(v.working(key), false); // IOC: never rests
    await v.placeOrder({ sym: 'BTC', side: 'ask', size: 1, leverage: 2, close: true, slippageBps: 50 });
    // Clamped to the 0.01 long; 45,000 * 0.995 = 44,775, rounded up to stay inside the cap.
    assert.deepEqual([sent(1).buy, sent(1).q, sent(1).st, sent(1).ro], [false, '100000000', '4477500000', true]);
    await assert.rejects(v.placeOrder({ sym: 'ETH', side: 'ask', size: 1, leverage: 2, close: true }), /No ETH position/);
  });

  it('a resting PostOnly limit is long-term: working once the indexer has it, cancelled by time', async () => {
    const { v, sock } = await connected();
    await assert.rejects(v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 1, price: 1_400.2, postOnly: true }), (e) => e instanceof VenueError && e.code === 'crosses_book');
    assert.equal(signed.length, 0); // refused here, as Perpl would
    const p = v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 1, price: 1_390, postOnly: true });
    await flush();
    const o = sent(0);
    assert.deepEqual([o.flags, o.tif, o.st, o.q, o.gtb], [64, 2, '1390000000', '100000000', undefined]);
    assert.ok(o.gtbt > Date.now() / 1000 + 27 * 86_400);
    assert.ok(o.seq > 1_700_000_000_000); // a timestamp nonce, not the account sequence
    const key = keyOf(o.cid, 1, 64);
    assert.equal(v.working(key), true); // waiting for its block
    sock.h.frame(update({ orders: [order({ cid: o.cid, clob: 1, flags: 64, price: '1390', size: '0.1', status: 'OPEN' })] }));
    assert.equal(await p, key);
    await v.cancelOrder(key);
    assert.deepEqual([sent(1).type, sent(1).cid, sent(1).flags, sent(1).gtb], ['MsgCancelOrder', o.cid, 64, undefined]);
    assert.ok(sent(1).gtbt >= sent(0).gtbt); // no earlier than the order's, or the chain refuses the cancel
    assert.equal(v.working(key), false);
    sock.h.frame(update({ orders: [order({ cid: o.cid, clob: 1, flags: 64, price: '1390', size: '0.1', status: 'CANCELED', reason: 'ORDER_REMOVAL_REASON_USER_CANCELED' })] }));
    assert.equal(v.orders.has(key), false);
  });

  it('a long-term PostOnly that crossed by the time it landed is crosses_book; one never reported is looked up', async () => {
    const { v, sock } = await connected();
    const p = v.placeOrder({ sym: 'ETH', side: 'ask', size: 0.1, leverage: 1, price: 1_410, postOnly: true });
    await flush();
    sock.h.frame(update({ orders: [order({ cid: sent(0).cid, clob: 1, flags: 64, side: 'SELL', price: '1410', size: '0.1', status: 'CANCELED', reason: 'ORDER_REMOVAL_REASON_POST_ONLY_WOULD_CROSS_MAKER_ORDER' })] }));
    await assert.rejects(p, (e) => e instanceof VenueError && e.code === 'crosses_book');

    const looked: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => (looked.push(u), new Response('{"errors":[{"msg":"not found"}]}', { status: 404 })));
    const q = v.placeOrder({ sym: 'ETH', side: 'ask', size: 0.1, leverage: 1, price: 1_420, postOnly: true });
    await flush();
    sock.h.frame(height(1_031)); // 30 blocks with no word from the indexer
    await assert.rejects(q, /did not place/);
    assert.deepEqual(looked, [`https://x/v4/orders/${keyOf(sent(1).cid, 1, 64)}`]);
  });

  it('triggers are conditional IOC orders on the right side; a resting close is a reduce-only take-profit', async () => {
    const { v, sock } = await connected([], [], btcLong);
    const sl = v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, close: true, slippageBps: 100, trigger: { price: 44_000, when: 'lte' } });
    await flush();
    // Stop-loss sell at 44,000, executing down to 44,000 * 0.99 = 43,560.
    assert.deepEqual([sent(0).flags, sent(0).cond, sent(0).trig, sent(0).st, sent(0).tif, sent(0).ro, sent(0).buy], [32, 1, '4400000000', '4356000000', 1, true, false]);
    sock.h.frame(update({ orders: [{ ...order({ cid: sent(0).cid, flags: 32, side: 'SELL', price: '43560', size: '0.01', status: 'UNTRIGGERED' }), type: 'STOP_MARKET', triggerPrice: '44000', timeInForce: 'IOC' }] }));
    const slKey = await sl;
    assert.equal(v.working(slKey), true);

    void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, close: true, trigger: { price: 46_000, when: 'gte' } });
    await flush();
    assert.equal(sent(1).cond, 2); // a sell that fires on a rise: take-profit
    void v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 1, trigger: { price: 46_000, when: 'gte' } });
    await flush();
    assert.deepEqual([sent(2).cond, sent(2).ro], [1, false]); // a buy stop entry

    void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, close: true, price: 46_500, postOnly: true });
    await flush();
    // dYdX takes reduce-only on IOC orders only: a take-profit at 46,500, executing down to 46,267.5 -> 46,268.
    assert.deepEqual([sent(3).flags, sent(3).cond, sent(3).trig, sent(3).st, sent(3).tif, sent(3).ro], [32, 2, '4650000000', '4626800000', 1, true]);
    await assert.rejects(v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, close: true, price: 44_990, postOnly: true }), (e) => e instanceof VenueError && e.code === 'crosses_book');

    // A stop for a position still being built keeps its whole size; a close at the market is cut to the 0.01 held.
    void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.03, leverage: 1, close: true, trigger: { price: 44_000, when: 'lte' } });
    await flush();
    void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.03, leverage: 1, close: true });
    await flush();
    assert.deepEqual([Number(sent(4).q), Number(sent(5).q)], [3 * Number(sent(0).q), Number(sent(0).q)]);
  });

  it("keeps inside the chain's stateful rate", async () => {
    const { v } = await connected();
    v.ctx = { ...ctx, params: { ...ctx.params, statefulLimits: [[100, 2]] } };
    for (let i = 0; i < 2; i++) void v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 1, price: 1_300 + i, postOnly: true });
    await flush();
    await assert.rejects(v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 1, price: 1_299, postOnly: true }), (e) => e instanceof VenueError && e.code === 'rate_limited');
  });
});

describe('GTC, stop-limits, amendOrder', () => {
  const rejected = (re: RegExp) => (e: unknown) => e instanceof VenueError && e.code === 'rejected' && re.test(e.message);
  // As the indexer reports a GTC (GTT, not post-only) order.
  const gtc = (o: Parameters<typeof order>[0]) => ({ ...order({ clob: 1, flags: 64, ...o }), postOnly: false });
  const fill = (id: string, orderId: string, size: string, price: string) => ({
    id, subaccountId: SUB, side: 'BUY', liquidity: 'MAKER', type: 'LIMIT', clobPairId: '1', orderId, size, price, createdAt: '2026-12-17T05:30:00.000Z', createdAtHeight: '1001', ticker: 'ETH-USD', fee: '0',
  });

  it('a GTC limit is a long-term GTT order good for as long as the chain allows; a GTC close rests as a take-profit, or takes at once', async () => {
    const { v, sock } = await connected([], [], btcLong);
    const now = Math.floor(Date.now() / 1000);
    const p = v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 1, price: 1_400.5, tif: 'gtc' }); // through the 1,400.2 ask: it takes, then rests
    await flush();
    assert.deepEqual([sent(0).type, sent(0).flags, sent(0).tif, sent(0).st, sent(0).q, sent(0).ro, sent(0).cond, sent(0).gtb, sent(0).meta], ['MsgPlaceOrder', 64, 0, '1400500000', '100000000', false, 0, undefined, 0]);
    const ttl = sent(0).gtbt - now; // 95 days (StatefulOrderTimeWindow) less an hour
    assert.ok(ttl >= 95 * 86_400 - 3_600 && ttl <= 95 * 86_400 - 3_600 + 5, String(ttl));
    sock.h.frame(update({ orders: [gtc({ cid: sent(0).cid, price: '1400.5', size: '0.1', status: 'OPEN' })] }));
    assert.equal(await p, keyOf(sent(0).cid, 1, 64));
    assert.equal(v.working(keyOf(sent(0).cid, 1, 64)), true);

    await v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 1, tif: 'gtc' }); // no price: a market order, IOC
    assert.deepEqual([sent(1).flags, sent(1).tif], [0, 1]);
    void v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 1, price: 1_390, tif: 'gtc', postOnly: true }); // postOnly wins
    await flush();
    assert.deepEqual([sent(2).flags, sent(2).tif], [64, 2]);

    // A GTC close above the market: dYdX rests no reduce-only order, so a reduce-only take-profit at its price.
    void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, price: 46_000, tif: 'gtc', close: true });
    await flush();
    assert.deepEqual([sent(3).flags, sent(3).cond, sent(3).trig, sent(3).ro, sent(3).tif], [32, 2, '4600000000', true, 1]);
    // One through the 45,000 bid takes what it can now, IOC at its price.
    await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, price: 44_990, tif: 'gtc', close: true });
    assert.deepEqual([sent(4).flags, sent(4).tif, sent(4).st, sent(4).ro], [0, 1, '4499000000', true]);
  });

  it('a trigger with a price is a stop-limit: a conditional limit at the price once triggered, IOC when it closes', async () => {
    const { v } = await connected([], [], btcLong);
    void v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.002, leverage: 1, price: 46_100, trigger: { price: 46_000, when: 'gte' } }); // a buy stop-limit
    await flush();
    assert.deepEqual([sent(0).flags, sent(0).cond, sent(0).trig, sent(0).st, sent(0).q, sent(0).tif, sent(0).ro, sent(0).meta], [32, 1, '4600000000', '4610000000', '20000000', 0, false, 0]);
    assert.ok(sent(0).gtbt > Date.now() / 1000 + 94 * 86_400);
    void v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.002, leverage: 1, price: 43_900, postOnly: true, trigger: { price: 44_000, when: 'lte' } }); // a take-profit limit, post-only
    await flush();
    assert.deepEqual([sent(1).cond, sent(1).trig, sent(1).st, sent(1).tif], [2, '4400000000', '4390000000', 2]);
    void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, price: 43_900, close: true, trigger: { price: 44_000, when: 'lte' } });
    await flush();
    assert.deepEqual([sent(2).cond, sent(2).st, sent(2).tif, sent(2).ro, sent(2).meta], [1, '4390000000', 1, true, 0]); // reduce-only: IOC
    void v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, trigger: { price: 44_000, when: 'lte' } }); // no price: a stop-market, as before
    await flush();
    assert.deepEqual([sent(3).st, sent(3).tif, sent(3).meta], ['4378000000', 1, 1]);
  });

  it('amends a resting long-term order by cancel and replace: what is left under a new key, same expiry; the old key follows it', async () => {
    const { v, sock, fills } = await connected();
    const p = v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 1, price: 1_390, tif: 'gtc' });
    await flush();
    const c1 = sent(0).cid;
    const k1 = keyOf(c1, 1, 64);
    sock.h.frame(update({ orders: [gtc({ cid: c1, price: '1390', size: '0.1', filled: '0.04', status: 'OPEN' })] }));
    assert.equal(await p, k1);

    await assert.rejects(v.amendOrder(k1, { size: 0.03 }), rejected(/0\.04 ETH of this order has filled/));
    await assert.rejects(v.amendOrder(k1, { triggerPrice: 1_380 }), rejected(/no trigger price/));
    assert.equal(signed.length, 1);

    const a = v.amendOrder(k1, { price: 1_385, size: 0.15 }); // 0.15 in all, 0.04 filled: 0.11 left
    await flush();
    assert.deepEqual([sent(1).type, sent(1).cid, sent(1).flags], ['MsgCancelOrder', c1, 64]);
    assert.ok(sent(1).gtbt >= sent(0).gtbt); // no earlier than the order's, or the chain refuses the cancel
    const c2 = sent(2).cid;
    assert.notEqual(c2, c1);
    assert.deepEqual([sent(2).type, sent(2).flags, sent(2).st, sent(2).q, sent(2).tif, sent(2).ro, sent(2).gtbt], ['MsgPlaceOrder', 64, '1385000000', '110000000', 0, false, Date.parse('2027-01-01T00:00:00.000Z') / 1000]);
    const k2 = keyOf(c2, 1, 64);
    assert.equal(v.working(k1), true); // follows the replacement, still waiting for its block
    sock.h.frame(update({ orders: [gtc({ cid: c1, price: '1390', size: '0.1', filled: '0.04', status: 'CANCELED', reason: 'ORDER_REMOVAL_REASON_USER_CANCELED' }), gtc({ cid: c2, price: '1385', size: '0.11', status: 'OPEN' })] }));
    assert.equal(await a, k2);
    assert.ok(v.working(k1) && v.working(k2));

    // The replaced order filled once more before its cancel landed: reported under the new key, and counted.
    sock.h.frame(update({ fills: [fill('late', k1, '0.01', '1390')] }));
    assert.deepEqual(fills.map((f) => [f.orderKey, f.size, f.external]), [[k2, 0.01, false]]); // Flume's order, not a hand trade
    void v.amendOrder(k1, { size: 0.2 }); // 0.05 filled in all: 0.15 left
    await flush();
    assert.deepEqual([sent(3).type, sent(3).cid, sent(4).q, sent(4).st], ['MsgCancelOrder', c2, '150000000', '1385000000']);
    const c3 = sent(4).cid;
    sock.h.frame(update({ orders: [gtc({ cid: c2, price: '1385', size: '0.11', status: 'CANCELED' }), gtc({ cid: c3, price: '1385', size: '0.15', status: 'OPEN' })] }));
    await flush();
    await v.cancelOrder(k1); // the first key cancels the latest replacement
    assert.deepEqual([sent(5).type, sent(5).cid, sent(5).flags], ['MsgCancelOrder', c3, 64]);
    assert.equal(v.working(k1), false);
  });

  it("a stop-market's limit moves with its trigger; a replacement refused after the cancel is said so", async () => {
    const { v, sock } = await connected([], [], btcLong);
    const p = v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, slippageBps: 100, trigger: { price: 44_000, when: 'lte' } });
    await flush();
    const c1 = sent(0).cid;
    sock.h.frame(update({ orders: [{ ...order({ cid: c1, flags: 32, side: 'SELL', price: '43560', size: '0.01', status: 'UNTRIGGERED', tif: 'IOC' }), type: 'STOP_MARKET', triggerPrice: '44000', postOnly: false, clientMetadata: '1' }] }));
    const k1 = await p;
    await assert.rejects(v.amendOrder(k1, { price: 43_000 }), rejected(/change its trigger/));
    const a = v.amendOrder(k1, { triggerPrice: 43_500 });
    await flush();
    // 43,560 * 43,500 / 44,000 = 43,065: the same 1% under the new trigger, rounded up to stay inside it.
    assert.deepEqual([sent(2).flags, sent(2).cond, sent(2).trig, sent(2).st, sent(2).tif, sent(2).meta, sent(2).q], [32, 1, '4350000000', '4306500000', 1, 1, '100000000']);
    sock.h.frame(update({ orders: [{ ...order({ cid: sent(2).cid, flags: 32, side: 'SELL', price: '43065', size: '0.01', status: 'UNTRIGGERED', tif: 'IOC' }), type: 'STOP_MARKET', triggerPrice: '43500', postOnly: false, clientMetadata: '1' }] }));
    const k2 = await a;
    assert.equal(k2, keyOf(sent(2).cid, 0, 32));

    answers.push(ok, { code: 10001, codespace: 'clob', log: 'equity tier limit', hash: '' }); // the cancel passes, the replacement does not
    await assert.rejects(v.amendOrder(k2, { triggerPrice: 43_000 }), (e) => e instanceof VenueError && /cancelled but its replacement was not placed/.test(e.message));
    assert.equal(v.working(k1), false); // the old key no longer points at a replacement that never was
  });

  it('a short-term order is amended under its own id with a later block; quotes, unknown keys and finished orders are refused', async () => {
    const usersBid = order({ cid: 8, price: '44000', size: '0.001', filled: '0.0004', status: 'BEST_EFFORT_OPENED', gtb: 1_030 });
    const { v, sock } = await connected([usersBid]);
    await assert.rejects(v.amendOrder(usersBid.id, { size: 0.0003 }), rejected(/0\.0004 BTC of this order has filled/));
    assert.equal(await v.amendOrder(usersBid.id, { price: 44_100 }), usersBid.id);
    assert.deepEqual([sent(0).type, sent(0).cid, sent(0).flags, sent(0).gtb, sent(0).st, sent(0).q, sent(0).tif], ['MsgPlaceOrder', 8, 0, 1_032, '4410000000', '10000000', 2]);
    assert.equal(await v.amendOrder(usersBid.id, { size: 0.002 }), usersBid.id); // the total: 0.0016 left to fill
    assert.deepEqual([sent(1).cid, sent(1).gtb, sent(1).st, sent(1).q], [8, 1_033, '4410000000', '20000000']);
    assert.ok(v.working(usersBid.id));

    await assert.rejects(v.amendOrder('no-such-order', { price: 1 }), rejected(/not working/));
    await v.setQuote('ETH', 'ask', { price: 1_401, size: 0.01 }, 3);
    await assert.rejects(v.amendOrder(keyOf(sent(2).cid, 1, 0), { price: 1_402 }), rejected(/setQuote/));
    // A stateful order that filled meanwhile: the cancel finds nothing, and nothing new is placed.
    const usersAsk = order({ cid: 7, clob: 1, flags: 64, side: 'SELL', price: '1500', size: '1', status: 'OPEN' });
    sock.h.frame(update({ orders: [usersAsk] }));
    answers.push({ code: 3006, codespace: 'clob', log: 'Stateful order does not exist', hash: '' });
    await assert.rejects(v.amendOrder(usersAsk.id, { price: 1_490 }), rejected(/filled or was cancelled meanwhile/));
    assert.equal(signed.length, 4);
    assert.equal(v.working(usersAsk.id), false);
  });
});

describe('fills, positions, sweeps', () => {
  it('a fill realises PnL from the position it reports before it, and is external when the order was not Flume\'s', async () => {
    const { v, sock, fills } = await connected([], [], { 'BTC-USD': { ...btcLong['BTC-USD'], size: '0.0011', entryPrice: '93888' } });
    // A real fill from the public API (closing a 0.0011 BTC long bought at 93,888), as the stream carries it.
    const f = { ...fillsJson.fills[0], ticker: 'BTC-USD', clobPairId: '0', subaccountId: SUB };
    sock.h.frame(update({ fills: [f], perpetualPositions: [{ address: OWNER, subaccountNumber: 0, positionId: 'p0', market: 'BTC-USD', side: 'LONG', status: 'CLOSED', size: '0', entryPrice: '93888' }] }));
    sock.h.frame(update({ fills: [f] })); // delivered twice
    assert.equal(fills.length, 1);
    assert.deepEqual({ ...fills[0], realizedUsd: Math.round(fills[0].realizedUsd * 1e4) / 1e4 }, {
      id: `dydx:${OWNER}:0:${f.id}`, sym: 'BTC', side: 'ask', price: 74_285, size: 0.0011, feeUsd: 0, realizedUsd: -21.5633, isMaker: false,
      ts: Date.parse(f.createdAt), external: true, orderKey: f.orderId,
    });
    assert.deepEqual(v.position('BTC'), { size: 0, entryPrice: 0 });
    sock.h.frame(update({ assetPositions: [{ address: OWNER, subaccountNumber: 0, positionId: 'a', assetId: '0', symbol: 'USDC', side: 'LONG', size: '978.43' }] }));
    assert.equal(v.account().balanceUsd, 978.43);
  });

  it('an inversion closes one position and opens another in either order', async () => {
    const { v, sock } = await connected([], [], btcLong);
    const pos = (id: string, side: string, status: string, size: string) => ({ address: OWNER, subaccountNumber: 0, positionId: id, market: 'BTC-USD', side, status, size, entryPrice: '45100' });
    sock.h.frame(update({ perpetualPositions: [pos('p2', 'SHORT', 'OPEN', '-0.005'), pos('p1', 'LONG', 'CLOSED', '0')] }));
    assert.deepEqual(v.position('BTC'), { size: -0.005, entryPrice: 45_100 });
  });

  it('a stateful cancel outlives the order it cancels, or the chain refuses it: placed now, or read back after a restart', async () => {
    const until = (cid: number) => signed.map((s) => s.msgs[0]).find((m) => m.typeUrl.endsWith('MsgCancelOrder') && m.value.orderId.clientId === cid)?.value.goodTilBlockTime;
    const now = Math.floor(Date.now() / 1000);
    // Two from before the restart: one placed elsewhere to the chain's very limit, one whose expiry the indexer leaves out.
    const long = { ...order({ cid: 71, flags: 64, price: '44000', size: '0.001', status: 'OPEN' }), goodTilBlockTime: new Date((now + 95 * 86_400 - 60) * 1000).toISOString() };
    const bare = { ...order({ cid: 72, flags: 64, price: '44100', size: '0.001', status: 'OPEN' }), goodTilBlockTime: undefined };
    const { v, sock } = await connected([long, bare], [], btcLong);
    const p = v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 1, close: true, slippageBps: 100, trigger: { price: 44_000, when: 'lte' } });
    await flush();
    const { cid, gtbt } = sent(0);
    sock.h.frame(update({ orders: [{ ...order({ cid, flags: 32, side: 'SELL', price: '43560', size: '0.01', status: 'UNTRIGGERED', tif: 'IOC' }), type: 'STOP_MARKET', triggerPrice: '44000', goodTilBlockTime: new Date(gtbt * 1000).toISOString() }] }));
    await p;
    await v.cancelAll(false); // a kill: every one of them comes off
    assert.ok(until(cid) >= gtbt);
    assert.equal(until(71), now + 95 * 86_400 - 60);
    assert.ok(until(72) >= now + 95 * 86_400 - 3_600);
  });

  it("cancelAll(onlyOwn) batches Flume's short-term quotes and leaves the user's; a kill cancels everything", async () => {
    const usersAsk = order({ cid: 7, clob: 1, flags: 64, side: 'SELL', price: '1500', size: '1', status: 'OPEN' });
    const usersBid = order({ cid: 8, price: '44000', size: '0.001', status: 'BEST_EFFORT_OPENED', gtb: 1_028 });
    const { v } = await connected([usersAsk, usersBid]);
    await v.setQuote('BTC', 'bid', { price: 44_990, size: 0.001 }, 3);
    await v.setQuote('ETH', 'ask', { price: 1_401, size: 0.01 }, 3);
    await v.cancelAll(true);
    const sweep = sent(2);
    assert.equal(sweep.type, 'MsgBatchCancel');
    assert.deepEqual(sweep.batch, [{ clobPairId: 0, clientIds: [sent(0).cid] }, { clobPairId: 1, clientIds: [sent(1).cid] }]);
    assert.ok(v.working(usersAsk.id) && v.working(usersBid.id));
    await v.cancelAll(false);
    const kinds = signed.slice(3).map((_, i) => sent(3 + i));
    assert.ok(kinds.some((k) => k.type === 'MsgCancelOrder' && k.cid === 7 && k.flags === 64));
    assert.ok(kinds.some((k) => k.type === 'MsgCancelOrder' && k.cid === 8)); // a single short-term order needs no batch
  });

  it('flatten closes each position with a reduce-only IOC and waits for it', async () => {
    const { v, sock } = await connected([], [], btcLong);
    setTimeout(() => sock.h.frame(update({ perpetualPositions: [{ address: OWNER, subaccountNumber: 0, positionId: 'p', market: 'BTC-USD', side: 'LONG', status: 'CLOSED', size: '0', entryPrice: '45000' }] })), 50);
    await v.flatten();
    assert.deepEqual([sent(0).buy, sent(0).q, sent(0).tif, sent(0).ro, sent(0).st], [false, '100000000', 1, true, '4455000000']); // 45,000 * 0.99
  });

  it('flatten closes every position the subaccount holds, core market or not, pricing an unwatched one off its oracle', async () => {
    books.DOGE = { bestBid: null, bestAsk: null, oracle: 0.0812 }; // not watched: the feed has its oracle, no book
    const dogeShort = { 'DOGE-USD': { ...btcLong['BTC-USD'], market: 'DOGE-USD', side: 'SHORT', size: '-4000', maxSize: '-4000', entryPrice: '0.08', sumOpen: '4000' } };
    const { v, sock } = await connected([], [], { ...btcLong, ...dogeShort });
    const closed = (market: string) => ({ address: OWNER, subaccountNumber: 0, positionId: market, market, side: 'LONG', status: 'CLOSED', size: '0', entryPrice: '1' });
    setTimeout(() => sock.h.frame(update({ perpetualPositions: [closed('BTC-USD'), closed('DOGE-USD')] })), 50);
    await v.flatten();
    assert.deepEqual([sent(0).buy, sent(0).q, sent(0).st, sent(0).ro], [false, '100000000', '4455000000', true]);
    // 4,000 DOGE bought back at most 0.0812 * 1.01 = 0.082012, floored to the 0.00001 tick.
    assert.deepEqual([sent(1).buy, sent(1).q, sent(1).st, sent(1).ro, sent(1).tif], [true, '400000000', '820100000', true, 1]);
    assert.deepEqual(v.position('DOGE'), { size: 0, entryPrice: 0 });
  });

  it('after a reconnect, fills missed meanwhile are fetched once and replayed', async () => {
    const { v, sock, fills, errors } = await connected([], [], btcLong);
    assert.equal(v.onClosed(1006, ''), true);
    assert.deepEqual(errors.map((e) => e.code), ['disconnected']);
    assert.equal(v.connected(), false);
    const missed = { ...fillsJson.fills[2], createdAtHeight: '1003' };
    const old = { ...fillsJson.fills[1], createdAtHeight: '990' };
    const asked: string[] = [];
    vi.stubGlobal('fetch', async (u: string) => (asked.push(u), new Response(JSON.stringify({ fills: [missed, old] }))));
    sock.h.open();
    sock.h.frame(snapshotFrame([], btcLong));
    await flush();
    assert.equal(v.connected(), true);
    assert.deepEqual(asked, [`https://x/v4/fills?address=${OWNER}&subaccountNumber=0&limit=100`]);
    assert.deepEqual(fills.map((f) => f.id), [`dydx:${OWNER}:0:${missed.id}`]);
  });

  it('fills missed while down that cannot be read hold trading back, and are asked for from the same height again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { v, sock, fills } = await connected([], [], btcLong);
    const missed = { ...fillsJson.fills[2], createdAtHeight: '1003' };
    v.onClosed(1006, '');
    vi.stubGlobal('fetch', async () => { throw new TypeError('fetch failed'); });
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    sock.h.open();
    sock.h.frame(snapshotFrame([], btcLong));
    for (let i = 0; i < 10 && !sock.bounced; i++) await vi.advanceTimersByTimeAsync(5_000);
    vi.useRealTimers();
    assert.deepEqual([sock.bounced, v.connected()], [1, false]);
    v.onClosed(1006, '');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ fills: [missed] })));
    sock.h.open();
    sock.h.frame(snapshotFrame([], btcLong));
    await flush();
    assert.equal(v.connected(), true);
    assert.deepEqual(fills.map((f) => f.id), [`dydx:${OWNER}:0:${missed.id}`]);
    vi.restoreAllMocks();
  });

  it('a stateful order whose broadcast got no answer is waited for, not sent again', async () => {
    const { v, sock } = await connected();
    const { broadcast } = node;
    node.broadcast = async () => { throw new VenueError('disconnected', 'dYdX node timed out'); };
    try {
      let settled = false;
      const p = v.placeOrder({ sym: 'ETH', side: 'bid', size: 0.1, leverage: 1, price: 1_390, postOnly: true }).finally(() => (settled = true));
      await flush();
      assert.equal(settled, false);
      const { cid } = sent(0);
      sock.h.frame(update({ orders: [order({ cid, clob: 1, flags: 64, price: '1390', size: '0.1', status: 'OPEN' })] }));
      assert.equal(await p, keyOf(cid, 1, 64));
    } finally {
      node.broadcast = broadcast;
    }
  });

  it('readFills reports the fills since the time given', async () => {
    const { v, fills } = await connected([], [], btcLong);
    const [older, newer] = [{ ...fillsJson.fills[2], id: 'a', createdAt: '2026-12-17T04:00:00.000Z' }, { ...fillsJson.fills[2], id: 'b', createdAt: '2026-12-17T05:00:00.000Z' }];
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ fills: [newer, older] })));
    await v.readFills(Date.parse('2026-12-17T04:30:00.000Z'));
    assert.deepEqual(fills.map((f) => f.id), [`dydx:${OWNER}:0:b`]);
    assert.equal(v.position('BTC').size, 0.01);
  });
});
