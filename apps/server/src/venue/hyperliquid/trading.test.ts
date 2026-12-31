// The trading venue against a stand-in Hyperliquid: /info answers from a small world (or recorded mainnet states in
// fixtures/), /exchange records every signed action. Nothing leaves the machine.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recoverTypedDataAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { actionHash } from '../../hedge/hl-sign';
import { VenueError, type VenueFill } from '../types';
import unifiedFixture from './fixtures/unified-account.json';
import standardFixture from './fixtures/ws-user-standard.json';
import type { HlMarket, HyperliquidFeed } from './feed';
import { HL_NETWORKS, newCloid } from './rest';
import { HyperliquidVenue } from './trading';
import type { UserHandlers, UserHub } from './user';

const KEY = generatePrivateKey();
const AGENT = privateKeyToAccount(KEY).address.toLowerCase();
const MASTER = `0x${'a'.repeat(40)}`;
const PARENT = `0x${'d'.repeat(40)}`;
const T0 = 1_797_472_000_000;

const MKTS: Record<string, HlMarket> = {
  BTC: { sym: 'BTC', coin: 'BTC', asset: 0, szDecimals: 5, maxLeverage: 40, isolatedOnly: false },
  ETH: { sym: 'ETH', coin: 'ETH', asset: 1, szDecimals: 4, maxLeverage: 25, isolatedOnly: false },
  // Not a core market, and not watched: its snapshot has a mark and no book.
  kPEPE: { sym: 'kPEPE', coin: 'kPEPE', asset: 15, szDecimals: 0, maxLeverage: 10, isolatedOnly: false },
};
const SNAPS: Record<string, { mid: number | null; mark: number }> = {
  BTC: { mid: 45_000, mark: 45_001 },
  ETH: { mid: 1389.65, mark: 1389.6 },
  kPEPE: { mid: null, mark: 0.0041237 },
};
const feed = {
  start: async () => {},
  market: (s: string) => MKTS[s],
  marketOfCoin: (c: string) => MKTS[c],
  snapshot: (s: string) => SNAPS[s] ?? null,
} as unknown as HyperliquidFeed;

type Order = {
  coin: string; side: string; limitPx: string; sz: string; oid: number; cloid?: string | null; reduceOnly?: boolean; isTrigger?: boolean;
  origSz?: string; orderType?: string; tif?: string | null; triggerPx?: string;
};
type Pos = { coin: string; szi: string; entryPx: string; unrealizedPnl?: string; marginUsed?: string };
type Sent = { action: any; nonce: number; signature: { r: string; s: string; v: number }; vaultAddress: string | null };

/** One account as Hyperliquid would report it, and every action sent to /exchange. */
function world() {
  const w = {
    roles: { [AGENT]: { role: 'agent', data: { user: MASTER } } } as Record<string, unknown>,
    mode: 'disabled',
    positions: [] as Pos[],
    accountValue: '1000',
    stateTime: T0,
    spot: { balances: [{ coin: 'USDC', total: '0' }] } as unknown,
    orders: [] as Order[],
    fills: [] as unknown[],
    orderStatus: { status: 'unknownOid' } as unknown,
    sent: [] as Sent[],
    info: [] as string[],
    nextOid: 100,
    answer: null as null | ((action: any) => unknown),
  };
  const state = () => ({
    assetPositions: w.positions.map((p) => ({ type: 'oneWay', position: { unrealizedPnl: '0', marginUsed: '0', leverage: { type: 'cross', value: 20 }, ...p } })),
    marginSummary: { accountValue: w.accountValue }, time: w.stateTime,
  });
  const reply = (action: any): unknown => {
    if (w.answer) return w.answer(action);
    if (action.type === 'order') return ok('order', action.orders.map((o: any) => (o.t.limit?.tif === 'Ioc' ? { filled: { totalSz: o.s, avgPx: o.p, oid: w.nextOid++ } } : { resting: { oid: w.nextOid++ } })));
    if (action.type === 'batchModify') return ok('order', action.modifies.map(() => ({ resting: { oid: w.nextOid++ } })));
    if (action.type === 'cancel') return ok('cancel', action.cancels.map(() => 'success'));
    return { status: 'ok', response: { type: 'default' } };
  };
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    if (url.endsWith('/exchange')) {
      w.sent.push(body);
      const r = reply(body.action);
      return r instanceof Response ? r : new Response(JSON.stringify(r));
    }
    w.info.push(body.type);
    const answers: Record<string, () => unknown> = {
      userRole: () => w.roles[body.user] ?? { role: 'missing' },
      userAbstraction: () => w.mode,
      clearinghouseState: state,
      spotClearinghouseState: () => w.spot,
      frontendOpenOrders: () => w.orders,
      userFillsByTime: () => w.fills,
      orderStatus: () => w.orderStatus,
    };
    return new Response(JSON.stringify(answers[body.type]()));
  });
  return { w, state };
}

const ok = (type: string, statuses: unknown[]) => ({ status: 'ok', response: { type, data: { statuses } } });

function open(own?: string[], room = true) {
  const hub = { streams: null as UserHandlers | null, watch: (_u: string, s: UserHandlers) => ((hub.streams = s), room), unwatch: () => void (hub.streams = null) };
  const saved: string[][] = [];
  const store = own ? { load: () => own, save: (k: string[]) => void saved.push([...k].sort()) } : undefined;
  const v = new HyperliquidVenue(HL_NETWORKS.testnet, feed, hub as unknown as UserHub, { wallet: MASTER, accountId: 0, token: AGENT, secret: KEY }, store);
  const fills: VenueFill[] = [];
  const errors: VenueError[] = [];
  v.on('fill', (f) => fills.push(f));
  v.on('error', (e) => errors.push(e));
  return { v, hub, saved, fills, errors };
}

const code = (c: string) => (e: unknown) => e instanceof VenueError && e.code === c;
const kinds = (sent: Sent[]) => sent.map((s) => s.action.type);

beforeEach(() => vi.spyOn(console, 'warn').mockImplementation(() => {}));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('connect: only an API wallet of this account', () => {
  it('refuses an account\'s own key (it could withdraw), an unknown wallet, and another account\'s wallet', async () => {
    const { w } = world();
    w.roles[AGENT] = { role: 'user' };
    await expect(open().v.connect()).rejects.toSatisfy((e: VenueError) => e.code === 'rejected' && /withdraw/.test(e.message));
    w.roles[AGENT] = { role: 'missing' };
    await expect(open().v.connect()).rejects.toSatisfy(code('bad_signature'));
    w.roles[AGENT] = { role: 'agent', data: { user: PARENT } };
    w.roles[MASTER] = { role: 'user' };
    await expect(open().v.connect()).rejects.toSatisfy((e: VenueError) => e.code === 'bad_signature' && /authorized by 0xdddd/.test(e.message));
  });

  it('trades a sub-account through its master\'s wallet: every action carries vaultAddress and is signed over it', async () => {
    const { w } = world();
    w.roles[AGENT] = { role: 'agent', data: { user: PARENT } };
    w.roles[MASTER] = { role: 'subAccount', data: { master: PARENT } };
    const { v } = open([]);
    expect(await v.connect()).toEqual({ accountId: 0, balanceUsd: 1000, canTrade: true });
    await v.setQuote('BTC', 'bid', { price: 44_900, size: 0.001 }, 3);
    expect(w.sent.length).toBe(2); // updateLeverage, then the order
    for (const s of w.sent) {
      expect(s.vaultAddress).toBe(MASTER);
      const signer = await recoverTypedDataAddress({
        domain: { chainId: 1337, name: 'Exchange', verifyingContract: '0x0000000000000000000000000000000000000000', version: '1' },
        types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] },
        primaryType: 'Agent',
        message: { source: 'b', connectionId: actionHash(s.action, s.nonce, MASTER as `0x${string}`) },
        signature: `0x${s.signature.r.slice(2).padStart(64, '0')}${s.signature.s.slice(2).padStart(64, '0')}${s.signature.v.toString(16)}`,
      });
      expect(signer.toLowerCase()).toBe(AGENT);
    }
    expect(w.sent[1].nonce).toBeGreaterThan(w.sent[0].nonce);
  });
});

describe('quotes', () => {
  /** Flume's bid from before a restart (saved), a duplicate quote it also placed, and a bid the user placed by hand. */
  async function resumed() {
    const t = world();
    const dup = newCloid('quote');
    t.w.orders = [
      { coin: 'BTC', side: 'B', limitPx: '44900.0', sz: '0.001', oid: 5, cloid: null },
      { coin: 'BTC', side: 'B', limitPx: '44890.0', sz: '0.001', oid: 6, cloid: dup },
      { coin: 'BTC', side: 'B', limitPx: '44000.0', sz: '0.01', oid: 8, cloid: null },
      { coin: 'xyz:XYZ100', side: 'B', limitPx: '1.0', sz: '10', oid: 9, cloid: null }, // a HIP-3 dex's market
    ];
    const o = open(['BTC:5', 'BTC:4']);
    await o.v.connect();
    await vi.waitFor(() => expect(o.v.working('BTC:6')).toBe(false)); // the duplicate's cancel went out at connect
    return { ...t, ...o };
  }

  it('takes Flume\'s quote back, cancels its duplicate, leaves the user\'s order and other dexes alone', async () => {
    const { v, w, saved } = await resumed();
    expect(v.quote('BTC', 'bid')).toEqual({ price: 44_900, size: 0.001 });
    expect(v.quote('BTC', 'ask')).toBeNull();
    expect(w.sent.map((s) => s.action)).toEqual([{ type: 'cancel', cancels: [{ a: 0, o: 6 }] }]);
    expect(v.requests()).toBe(1);
    expect([v.working('BTC:8'), v.working('BTC:6'), v.working('xyz:XYZ100:9')]).toEqual([true, false, false]);
    expect(saved.at(-1)).toEqual(['BTC:5']); // BTC:4 was no longer on the book
  });

  it('amends in place with one batchModify, post-only, priced away from the touch; an unchanged target sends nothing', async () => {
    const { v, w, saved } = await resumed();
    w.sent = [];
    await v.setQuote('BTC', 'bid', { price: 44_950.7, size: 0.00123 }, 2.5);
    expect(kinds(w.sent)).toEqual(['updateLeverage', 'batchModify']);
    expect(w.sent[0].action).toEqual({ type: 'updateLeverage', asset: 0, isCross: true, leverage: 3 });
    const m = w.sent[1].action.modifies[0];
    expect(m.oid).toBe(5);
    expect(m.order).toMatchObject({ a: 0, b: true, p: '44950', s: '0.00123', r: false, t: { limit: { tif: 'Alo' } } });
    expect(m.order.c).toMatch(/^0xf10e01/);
    expect(v.quote('BTC', 'bid')).toEqual({ price: 44_950, size: 0.00123 });
    expect(v.working('BTC:5')).toBe(false); // the modify answered with a new id
    expect(saved.at(-1)).toEqual(['BTC:100']);
    await v.setQuote('BTC', 'bid', { price: 44_950.2, size: 0.00123 }, 3);
    expect(w.sent).toHaveLength(2);
  });

  it('sends both sides of a tick as one order action, and cancels with a null target', async () => {
    const { w } = world();
    const { v } = open([]);
    await v.connect();
    await v.setQuote('ETH', 'bid', { price: 1380, size: 0.01 }, 1); // sets leverage first
    w.sent = [];
    await Promise.all([v.setQuote('ETH', 'ask', { price: 1400.04, size: 0.01 }, 1), v.setQuote('BTC', 'ask', { price: 45_100, size: 0.001 }, 40)]);
    expect(kinds(w.sent)).toEqual(['updateLeverage', 'order']); // BTC's leverage, then one batch
    expect(w.sent[1].action.orders.map((o: any) => [o.a, o.b, o.p])).toEqual([[1, false, '1400.1'], [0, false, '45100']]);
    w.sent = [];
    await v.setQuote('ETH', 'bid', null, 1);
    expect(w.sent.map((s) => s.action)).toEqual([{ type: 'cancel', cancels: [{ a: 1, o: 100 }] }]);
    expect(v.quote('ETH', 'bid')).toBeNull();
  });

  it('a post-only cross is crosses_book; a quote filled under a modify empties the slot without an error', async () => {
    const { v, w } = await resumed();
    w.answer = (a) => (a.type === 'updateLeverage' ? { status: 'ok', response: { type: 'default' } } : ok('order', [{ error: 'Post only order would have immediately matched, bbo was 44950.0@44951.0' }]));
    await expect(v.setQuote('BTC', 'ask', { price: 44_950, size: 0.001 }, 2)).rejects.toSatisfy(code('crosses_book'));
    w.answer = () => ok('order', [{ error: 'Cannot modify canceled or filled order' }]);
    await v.setQuote('BTC', 'bid', { price: 44_800, size: 0.001 }, 2);
    expect(v.quote('BTC', 'bid')).toBeNull();
  });
});

describe('plan orders', () => {
  async function long() {
    const t = world();
    t.w.positions = [{ coin: 'BTC', szi: '0.002', entryPx: '44000' }];
    const o = open([]);
    await o.v.connect();
    return { ...t, ...o };
  }
  const last = (w: { sent: Sent[] }) => w.sent.at(-1)!.action.orders[0];

  it('a market order is an IOC capped by its slippage from the mid', async () => {
    const { v, w } = await long();
    const key = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 2 });
    expect(kinds(w.sent)).toEqual(['updateLeverage', 'order']);
    expect(last(w)).toMatchObject({ a: 0, b: true, p: '47250', s: '0.001', r: false, t: { limit: { tif: 'Ioc' } } });
    expect(last(w).c).toMatch(/^0xf10e02/);
    expect([key, v.working(key)]).toEqual(['BTC:100', false]);
  });

  it('a close is reduce-only and clamped to the position; a stop keeps its size and is named by its direction', async () => {
    const { v, w } = await long();
    await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.005, leverage: 2, close: true, slippageBps: 30 });
    expect(last(w)).toMatchObject({ b: false, p: '44865', s: '0.002', r: true, t: { limit: { tif: 'Ioc' } } });
    const sl = await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.005, leverage: 2, close: true, slippageBps: 200, trigger: { price: 44_000.4, when: 'lte' } });
    expect(last(w)).toMatchObject({ b: false, p: '43120', s: '0.005', r: true, t: { trigger: { isMarket: true, triggerPx: '44000', tpsl: 'sl' } } });
    expect(v.working(sl)).toBe(true);
    await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.002, leverage: 2, close: true, trigger: { price: 46_000, when: 'gte' } });
    expect(last(w).t.trigger.tpsl).toBe('tp');
    expect(last(w).p).toBe('41400'); // 10% room once it fires
    await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 2, trigger: { price: 46_000, when: 'gte' } });
    expect(last(w)).toMatchObject({ b: true, r: false, t: { trigger: { tpsl: 'sl' } } }); // a stop entry
    const limit = await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.001, leverage: 2, close: true, price: 46_000.6, postOnly: true });
    expect(last(w)).toMatchObject({ p: '46001', t: { limit: { tif: 'Alo' } }, r: true });
    expect(v.working(limit)).toBe(true);
    // Closes leave leverage alone; the stop entry (it can add to the position) set it, once.
    expect(w.sent.filter((s) => s.action.type === 'updateLeverage').map((s) => s.action.leverage)).toEqual([2]);
    await expect(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 2, close: true })).rejects.toSatisfy(code('rejected'));
  });

  it('any listed market trades on its own size and price grid', async () => {
    const { v, w } = await long();
    await v.placeOrder({ sym: 'kPEPE', side: 'bid', size: 2_500.9, leverage: 3, price: 0.00412378, postOnly: true });
    expect(w.sent.at(-2)!.action).toEqual({ type: 'updateLeverage', asset: 15, isCross: true, leverage: 3 });
    expect(last(w)).toMatchObject({ a: 15, b: true, p: '0.004123', s: '2500', r: false, t: { limit: { tif: 'Alo' } } });
    await v.placeOrder({ sym: 'kPEPE', side: 'ask', size: 2_500, leverage: 3 }); // no book: 5% under the mark
    expect(last(w)).toMatchObject({ a: 15, b: false, p: '0.003917', s: '2500', t: { limit: { tif: 'Ioc' } } });
  });

  it('an IOC that finds nothing is rejected with Hyperliquid\'s reason', async () => {
    const { v, w } = await long();
    w.answer = (a) => (a.type === 'order' ? ok('order', [{ error: 'Order could not immediately match against any resting orders. asset=0' }]) : { status: 'ok', response: { type: 'default' } });
    await expect(v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.001, leverage: 1, close: true })).rejects.toSatisfy((e: VenueError) => e.code === 'rejected' && /could not immediately match/.test(e.message));
  });

  it('with no answer, finds the order by its cloid before calling it lost', async () => {
    const { v, w } = await long();
    w.answer = (a) => {
      if (a.type !== 'order') return { status: 'ok', response: { type: 'default' } };
      throw new TypeError('fetch failed');
    };
    w.orderStatus = { status: 'order', order: { order: { oid: 77 }, status: 'open' } };
    expect(await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.001, leverage: 1, close: true, price: 46_000, postOnly: true })).toBe('BTC:77');
    expect(v.working('BTC:77')).toBe(true);
    w.orderStatus = { status: 'unknownOid' };
    await expect(v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.001, leverage: 1, close: true, price: 46_000, postOnly: true })).rejects.toSatisfy(code('disconnected'));
  });
});

describe('GTC, stop-limits and amends', () => {
  /** A long BTC position, and a stop-market on it that the user placed by hand (no cloid). */
  async function session() {
    const t = world();
    t.w.positions = [{ coin: 'BTC', szi: '0.002', entryPx: '44000' }];
    t.w.orders = [{ coin: 'BTC', side: 'A', limitPx: '43000.0', sz: '0.002', oid: 12, cloid: null, reduceOnly: true, isTrigger: true, triggerPx: '43500.0', orderType: 'Stop Market', origSz: '0.002', tif: null }];
    const o = open([]);
    await o.v.connect();
    return { ...t, ...o };
  }
  const last = (w: { sent: Sent[] }) => w.sent.at(-1)!.action.orders[0];
  const modified = (w: { sent: Sent[] }) => w.sent.at(-1)!.action.modifies[0];

  it('a GTC limit takes what it can and rests the rest; postOnly wins over it, and without a price it means nothing', async () => {
    const { v, w } = await session();
    const key = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.003, leverage: 2, price: 44_950.7, tif: 'gtc' });
    expect(last(w)).toMatchObject({ a: 0, b: true, p: '44950', s: '0.003', r: false, t: { limit: { tif: 'Gtc' } } });
    expect(last(w).c).toMatch(/^0xf10e02/);
    expect([key, v.working(key)]).toEqual(['BTC:100', true]);
    await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 2, price: 44_000, postOnly: true, tif: 'gtc' });
    expect(last(w).t).toEqual({ limit: { tif: 'Alo' } });
    await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 2, tif: 'gtc' });
    expect(last(w)).toMatchObject({ p: '47250', t: { limit: { tif: 'Ioc' } } }); // a market order, as before
  });

  it('a trigger with a price is a stop-limit: isMarket false, the limit at the user\'s price, tp or sl by side', async () => {
    const { v, w } = await session();
    const key = await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.002, leverage: 2, close: true, price: 43_900.4, trigger: { price: 44_000.4, when: 'lte' } });
    expect(last(w)).toEqual({ a: 0, b: false, p: '43901', s: '0.002', r: true, t: { trigger: { isMarket: false, triggerPx: '44000', tpsl: 'sl' } }, c: expect.stringMatching(/^0xf10e02/) });
    expect(v.working(key)).toBe(true);
    await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.002, leverage: 2, close: true, price: 45_990, trigger: { price: 46_000, when: 'gte' } });
    expect(last(w)).toMatchObject({ p: '45990', t: { trigger: { isMarket: false, triggerPx: '46000', tpsl: 'tp' } } });
    await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 2, price: 46_100.3, trigger: { price: 46_000, when: 'gte' } });
    expect(last(w)).toMatchObject({ b: true, p: '46100', r: false, t: { trigger: { isMarket: false, triggerPx: '46000', tpsl: 'sl' } } });
  });

  it('amends a price, then a size as a new total; the key follows the new oid for fills, working and cancel', async () => {
    const { v, w, hub, fills } = await session();
    const key = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.003, leverage: 2, price: 44_950, tif: 'gtc' });
    const cloid0 = last(w).c;
    w.sent = [];
    const k1 = await v.amendOrder(key, { price: 44_800.6 });
    expect(kinds(w.sent)).toEqual(['batchModify']); // leverage is not touched
    expect(modified(w)).toEqual({ oid: 100, order: { a: 0, b: true, p: '44800', s: '0.003', r: false, t: { limit: { tif: 'Gtc' } }, c: expect.stringMatching(/^0xf10e02/) } });
    const cloid1 = modified(w).order.c;
    expect(cloid1).not.toBe(cloid0);
    expect(k1).toBe('BTC:101'); // Hyperliquid gave the changed order a new oid
    expect([v.working(key), v.working(k1)]).toEqual([false, true]);
    expect(await v.amendOrder(k1, { price: 44_800.2 })).toBe(k1); // the same price on the grid: nothing sent
    expect(w.sent).toHaveLength(1);
    // A snapshot that still lists the old oid for a moment is not believed.
    hub.streams!.orders([
      { coin: 'BTC', side: 'B', limitPx: '44950.0', sz: '0.003', oid: 100, cloid: cloid0, tif: 'Gtc', orderType: 'Limit', origSz: '0.003' },
      { coin: 'BTC', side: 'B', limitPx: '44800.0', sz: '0.003', oid: 101, cloid: cloid1, tif: 'Gtc', orderType: 'Limit', origSz: '0.003' },
    ]);
    expect([v.working(key), v.working(k1)]).toEqual([false, true]);

    // A third fills on the new oid: it is the returned key's, and Flume's.
    hub.streams!.fills([{ coin: 'BTC', px: '44800.0', sz: '0.001', side: 'B', time: T0 + 10, startPosition: '0.002', closedPnl: '0.0', oid: 101, crossed: false, fee: '0.01', tid: 9, cloid: cloid1 }], false);
    expect(fills.map((f) => [f.orderKey, f.external])).toEqual([[k1, false]]);
    const k2 = await v.amendOrder(k1, { size: 0.005 });
    expect(modified(w)).toMatchObject({ oid: 101, order: { p: '44800', s: '0.004' } }); // 0.005 in all, 0.001 of it filled
    await expect(v.amendOrder(k2, { size: 0.001 })).rejects.toSatisfy((e: VenueError) => e.code === 'rejected' && /filled already/.test(e.message));
    await expect(v.amendOrder(k2, { size: 0.0008 })).rejects.toSatisfy(code('rejected'));
    w.sent = [];
    await v.cancelOrder(k2);
    expect(w.sent.map((s) => s.action)).toEqual([{ type: 'cancel', cancels: [{ a: 0, o: 102 }] }]);
    expect(v.working(k2)).toBe(false);
  });

  it('a change whose answer is lost is asked after: it stands under its new key, or did not happen', async () => {
    const { v, w } = await session();
    const key = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.003, leverage: 2, price: 44_950, tif: 'gtc' });
    w.answer = () => { throw new TypeError('fetch failed'); };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      w.orderStatus = { status: 'order', order: { order: { oid: 301 }, status: 'open' } };
      const changed = v.amendOrder(key, { price: 44_800 });
      await vi.advanceTimersByTimeAsync(3_100);
      expect(await changed).toBe('BTC:301');
      expect([v.working(key), v.working('BTC:301')]).toEqual([false, true]);
      w.orderStatus = { status: 'unknownOid' };
      const lost = expect(v.amendOrder('BTC:301', { price: 44_700 })).rejects.toSatisfy(code('disconnected'));
      await vi.advanceTimersByTimeAsync(3_100);
      await lost;
      expect(v.working('BTC:301')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a key that is not working, and drops one Hyperliquid says filled meanwhile', async () => {
    const { v, w } = await session();
    await expect(v.amendOrder('BTC:999', { price: 44_000 })).rejects.toSatisfy((e: VenueError) => e.code === 'rejected' && /not working/.test(e.message));
    const ioc = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 2 }); // filled at once
    await expect(v.amendOrder(ioc, { price: 44_000 })).rejects.toSatisfy(code('rejected'));
    const key = await v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 2, price: 44_000, tif: 'gtc' });
    await expect(v.amendOrder(key, { triggerPrice: 43_000 })).rejects.toSatisfy((e: VenueError) => e.code === 'rejected' && /no trigger/.test(e.message));
    w.answer = () => ok('order', [{ error: 'Cannot modify canceled or filled order' }]);
    await expect(v.amendOrder(key, { price: 43_900 })).rejects.toSatisfy((e: VenueError) => e.code === 'rejected' && /no longer working/.test(e.message));
    expect(v.working(key)).toBe(false);
  });

  it('moves a stop\'s trigger, the stop-market\'s limit with it; a hand-placed stop keeps no cloid and stays external', async () => {
    const { v, w, hub, fills } = await session();
    // The user's own stop, found on the account: 43,000 limit under a 43,500 trigger.
    const k = await v.amendOrder('BTC:12', { triggerPrice: 43_400 });
    expect(modified(w)).toEqual({ oid: 12, order: { a: 0, b: false, p: '42901', s: '0.002', r: true, t: { trigger: { isMarket: true, triggerPx: '43400', tpsl: 'sl' } } } });
    expect([k, v.working('BTC:12'), v.working(k)]).toEqual(['BTC:100', false, true]);
    await expect(v.amendOrder(k, { price: 42_000 })).rejects.toSatisfy((e: VenueError) => e.code === 'rejected' && /stop-market/.test(e.message));
    hub.streams!.fills([{ coin: 'BTC', px: '43390.0', sz: '0.001', side: 'A', time: T0 + 10, startPosition: '0.002', closedPnl: '-0.6', oid: 100, crossed: true, fee: '0.02', tid: 3 }], false);
    expect(fills.map((f) => [f.orderKey, f.external])).toEqual([[k, true]]);

    const stop = await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.002, leverage: 2, close: true, trigger: { price: 44_000, when: 'lte' } });
    expect(last(w)).toMatchObject({ p: '39600', t: { trigger: { isMarket: true, triggerPx: '44000' } } });
    await v.amendOrder(stop, { triggerPrice: 43_500 });
    expect(modified(w).order).toMatchObject({ p: '39150', t: { trigger: { isMarket: true, triggerPx: '43500', tpsl: 'sl' } } }); // still 10% of room
    const sl = await v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.002, leverage: 2, close: true, price: 43_900, trigger: { price: 44_000, when: 'lte' } });
    await v.amendOrder(sl, { price: 43_800.5 });
    expect(modified(w).order).toMatchObject({ p: '43801', t: { trigger: { isMarket: false, triggerPx: '44000', tpsl: 'sl' } } });
  });
});

describe('dead-man switch', () => {
  /** Who signed an action sent to /exchange (testnet, no vault). */
  const signerOf = (s: Sent) => recoverTypedDataAddress({
    domain: { chainId: 1337, name: 'Exchange', verifyingContract: '0x0000000000000000000000000000000000000000', version: '1' },
    types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] },
    primaryType: 'Agent',
    message: { source: 'b', connectionId: actionHash(s.action, s.nonce, null) },
    signature: `0x${s.signature.r.slice(2).padStart(64, '0')}${s.signature.s.slice(2).padStart(64, '0')}${s.signature.v.toString(16)}`,
  });
  async function session() {
    const t = world();
    const o = open([]);
    await o.v.connect();
    return { ...t, ...o };
  }

  it('arms with a signed scheduleCancel carrying `time`, clears with one without, and clears once at first', async () => {
    const { v, w } = await session();
    await v.deadman!(null, []); // a crashed run may have left one armed: the first clear is sent
    const at = Date.now() + 60_000;
    await v.deadman!(at, ['BTC']);
    await v.deadman!(null, []);
    expect(w.sent.map((s) => s.action)).toEqual([{ type: 'scheduleCancel' }, { type: 'scheduleCancel', time: at }, { type: 'scheduleCancel' }]);
    expect(Object.keys(w.sent[1].action)).toEqual(['type', 'time']); // key order is part of the hash
    for (const s of w.sent) {
      expect(s.vaultAddress).toBeNull();
      expect((await signerOf(s)).toLowerCase()).toBe(AGENT);
    }
    expect(v.requests()).toBe(3);
  });

  it('is not sent again for a move under 5 s, nor cleared twice; a time too close is pushed 6 s out', async () => {
    const { v, w } = await session();
    const t = Date.now();
    await v.deadman!(t + 60_000, []);
    await v.deadman!(t + 63_000, []);
    expect(w.sent).toHaveLength(1);
    await v.deadman!(t + 90_000, []); // the runner's re-arm, 30 s on
    expect(w.sent.map((s) => s.action.time)).toEqual([t + 60_000, t + 90_000]);
    await v.deadman!(null, []);
    await v.deadman!(null, []);
    expect(w.sent).toHaveLength(3);
    const before = Date.now();
    await v.deadman!(before + 1_000, []);
    expect(w.sent.at(-1)!.action.time).toBeGreaterThanOrEqual(before + 6_000);
  });

  it('a refusal is thrown once as rejected and turns it off for the session; no answer or the request budget is retried', async () => {
    for (const refusal of [
      'Cannot set scheduled cancel time until enough volume traded. Required: $1000000. Traded: $12.34.',
      'Too many scheduled cancel triggers today.', // the daily cap, whatever its words: not the request budget
    ]) {
      const { v, w } = await session();
      w.answer = () => new Response('', { status: 502 });
      await expect(v.deadman!(Date.now() + 60_000, [])).rejects.toSatisfy(code('disconnected'));
      w.answer = () => ({ status: 'err', response: 'Too many cumulative requests sent (10001 > 10000) for cumulative volume traded $0.00.' });
      await expect(v.deadman!(Date.now() + 60_000, [])).rejects.toSatisfy(code('rate_limited'));
      w.answer = () => ({ status: 'err', response: refusal });
      await expect(v.deadman!(Date.now() + 60_000, [])).rejects.toSatisfy((e: VenueError) => e.code === 'rejected' && e.message.includes(refusal));
      expect(vi.mocked(console.warn)).toHaveBeenLastCalledWith(expect.stringMatching(/dead-man switch off for this session/));
      const sent = w.sent.length;
      await v.deadman!(Date.now() + 90_000, []);
      expect(w.sent).toHaveLength(sent); // never asked again
      // The first arm got no answer, so it may stand: it is still cleared, unless the account cannot have one at all.
      w.answer = null;
      await v.deadman!(null, []);
      await v.deadman!(null, []);
      expect(w.sent).toHaveLength(sent + (/volume/.test(refusal) ? 0 : 1));
      expect(v.connected()).toBe(true); // the session itself goes on
    }
  });

  it('a clear that fails is sent again, also once the switch is off for the session', async () => {
    const { v, w } = await session();
    const actions = () => w.sent.map((s) => ('time' in s.action ? 'arm' : 'clear'));
    await v.deadman!(Date.now() + 60_000, []);
    w.answer = () => new Response('', { status: 502 });
    await expect(v.deadman!(null, [])).rejects.toSatisfy(code('disconnected'));
    w.answer = () => ({ status: 'err', response: 'Internal error.' });
    await expect(v.deadman!(null, [])).rejects.toSatisfy(code('rejected'));
    w.answer = null;
    await v.deadman!(null, []);
    expect(actions()).toEqual(['arm', 'clear', 'clear', 'clear']);

    await v.deadman!(Date.now() + 60_000, []);
    w.answer = () => ({ status: 'err', response: 'Too many scheduled cancel triggers today.' });
    await expect(v.deadman!(Date.now() + 90_000, [])).rejects.toSatisfy(code('rejected')); // the one a minute ahead still stands
    w.answer = null;
    await v.deadman!(null, []);
    expect(actions().slice(4)).toEqual(['arm', 'arm', 'clear']);
  });

  it('is cleared instead of armed while anything but Flume\'s quotes rests: the user\'s stop must outlive Flume', async () => {
    const { v, w, hub } = await session();
    await v.setQuote('BTC', 'bid', { price: 44_900, size: 0.001 }, 2);
    const quote = { coin: 'BTC', side: 'B', limitPx: '44900.0', sz: '0.001', oid: 100, cloid: w.sent.at(-1)!.action.orders[0].c, tif: 'Alo', orderType: 'Limit', origSz: '0.001' };
    const stop = { coin: 'BTC', side: 'A', limitPx: '43000.0', sz: '0.002', oid: 12, cloid: null, reduceOnly: true, isTrigger: true, triggerPx: '43500.0', orderType: 'Stop Market', origSz: '0.002', tif: null };
    hub.streams!.orders([quote, stop]);
    w.sent = [];
    await v.deadman!(Date.now() + 60_000, ['BTC']);
    expect(w.sent.map((s) => s.action)).toEqual([{ type: 'scheduleCancel' }]);
    hub.streams!.orders([quote]); // the stop is gone: only Flume's quote rests
    const at = Date.now() + 60_000;
    await v.deadman!(at, ['BTC']);
    expect(w.sent.at(-1)!.action).toEqual({ type: 'scheduleCancel', time: at });
  });
});

describe('fills and positions', () => {
  it('a quote\'s maker fill, then a hand-placed taker close: fees, closed PnL, external, and the position until the state catches up', async () => {
    const { w } = world();
    const { v, hub, fills } = open([]);
    await v.connect();
    await v.setQuote('BTC', 'bid', { price: 44_950, size: 0.0012 }, 2);
    const cloid = w.sent.at(-1)!.action.orders[0].c;
    const fill = { coin: 'BTC', px: '44950.0', sz: '0.0012', side: 'B', time: T0 + 10, startPosition: '0.0', closedPnl: '0.0', oid: 100, crossed: false, fee: '0.008091', tid: 7, cloid, dir: 'Open Long', hash: '0x', feeToken: 'USDC' };
    const old = { ...fill, time: T0 - 60_000, tid: 6, oid: 50 };
    hub.streams!.fills([old, fill], true);
    hub.streams!.fills([fill], false); // delivered again
    expect(fills).toEqual([{ id: `hyperliquid:${MASTER}:BTC:7:100`, sym: 'BTC', side: 'bid', price: 44_950, size: 0.0012, feeUsd: 0.008091, realizedUsd: 0, isMaker: true, ts: T0 + 10, external: false, orderKey: 'BTC:100' }]);
    expect(v.quote('BTC', 'bid')).toBeNull(); // filled in full
    expect(v.position('BTC')).toEqual({ size: 0.0012, entryPrice: 44_950 });
    expect(v.settling()).toBe(true);

    hub.streams!.fills([{ ...fill, side: 'A', px: '45000.0', sz: '0.0005', startPosition: '0.0012', closedPnl: '0.025', crossed: true, fee: '0.010125', tid: 8, oid: 999, cloid: undefined, time: T0 + 20 }], false);
    expect(fills[1]).toMatchObject({ side: 'ask', isMaker: false, realizedUsd: 0.025, feeUsd: 0.010125, external: true, orderKey: 'BTC:999' });
    expect(v.position('BTC')).toEqual({ size: 0.0007, entryPrice: 44_950 });

    hub.streams!.state({ assetPositions: [{ position: { coin: 'BTC', szi: '0.0007', entryPx: '44950.0', unrealizedPnl: '0.0350', marginUsed: '15.7' } }], marginSummary: { accountValue: '1000.035' }, time: T0 + 25 });
    expect(v.settling()).toBe(false);
    expect(v.position('BTC')).toEqual({ size: 0.0007, entryPrice: 44_950, marginUsd: 15.7 });
    expect(v.account().balanceUsd).toBeCloseTo(1000, 9); // cash: account value less unrealised PnL
  });

  it("a plan's order whose answer was lost, and that rests after all, is cancelled when it shows up", async () => {
    const { w } = world();
    const { v, hub } = open([]);
    await v.connect();
    w.answer = (a) => {
      if (a.type === 'order') throw new TypeError('fetch failed');
      return a.type === 'cancel' ? ok('cancel', ['success']) : { status: 'ok', response: { type: 'default' } };
    };
    await expect(v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.001, leverage: 1, price: 44_000, postOnly: true })).rejects.toSatisfy(code('disconnected'));
    const cloid = w.sent.find((s) => s.action.type === 'order')!.action.orders[0].c;
    hub.streams!.orders([{ coin: 'BTC', side: 'B', limitPx: '44000.0', sz: '0.001', oid: 88, cloid }] as never);
    await vi.waitFor(() => expect(w.sent.at(-1)!.action).toMatchObject({ type: 'cancel', cancels: [{ a: 0, o: 88 }] }));
    expect(v.working('BTC:88')).toBe(false);
  });

  it('readFills reports what filled before the session, each once, and leaves the position as the account has it', async () => {
    const { w } = world();
    w.positions = [{ coin: 'BTC', szi: '0.002', entryPx: '45000' }];
    const { v, fills } = open(['BTC:50']);
    await v.connect();
    const fill = { coin: 'BTC', px: '45000.0', sz: '0.001', side: 'B', time: T0 - 60_000, startPosition: '0.0', closedPnl: '0.0', oid: 50, crossed: false, fee: '0.01', tid: 1 };
    w.fills = [{ ...fill, time: T0 - 30_000, startPosition: '0.001', tid: 2 }, fill];
    await v.readFills(T0 - 90_000);
    await v.readFills(T0 - 90_000);
    expect(fills.map((f) => [f.ts, f.external])).toEqual([[T0 - 60_000, false], [T0 - 30_000, false]]);
    expect([v.position('BTC').size, v.settling()]).toEqual([0.002, false]);
  });

  it('cash from recorded mainnet accounts: a standard one\'s perp state, a unified one\'s USDC balance', async () => {
    const { w } = world();
    const { v, hub } = open([]);
    await v.connect();
    const frames = standardFixture as { channel: string; data: any }[];
    const st = frames.find((f) => f.channel === 'clearinghouseState')!.data.clearinghouseState;
    hub.streams!.state(st);
    const upnl = st.assetPositions.reduce((a: number, p: any) => a + Number(p.position.unrealizedPnl), 0);
    expect(v.account().balanceUsd).toBeCloseTo(Number(st.marginSummary.accountValue) - upnl, 6);
    expect(v.position('ETH')).toEqual({ size: -22.6538, entryPrice: 1390.29, marginUsd: 1576.591211 });

    w.mode = 'unifiedAccount';
    const u = unifiedFixture as { perp: any; spot: any };
    w.spot = u.spot;
    w.positions = u.perp.assetPositions.map((p: any) => p.position);
    w.accountValue = u.perp.marginSummary.accountValue;
    const { v: uv } = open([]);
    await uv.connect();
    const uupnl = u.perp.assetPositions.reduce((a: number, p: any) => a + Number(p.position.unrealizedPnl), 0);
    expect(uv.account().balanceUsd).toBeCloseTo(Number(u.spot.balances[0].total) - uupnl, 6);
    expect(w.info).toContain('spotClearinghouseState');
  });
});

describe('stop, kill and errors', () => {
  async function busy() {
    const t = world();
    t.w.orders = [
      { coin: 'BTC', side: 'B', limitPx: '44900.0', sz: '0.001', oid: 5, cloid: newCloid('quote') },
      { coin: 'BTC', side: 'A', limitPx: '46000.0', sz: '0.001', oid: 8, cloid: null },
      { coin: 'BTC', side: 'A', limitPx: '43000.0', sz: '0.001', oid: 12, cloid: newCloid('plan'), reduceOnly: true, isTrigger: true },
    ];
    t.w.positions = [{ coin: 'ETH', szi: '-0.5', entryPx: '1390' }];
    const o = open([]);
    await o.v.connect();
    return { ...t, ...o };
  }

  it('a Stop cancels Flume\'s quotes only; a Kill sweeps every order on the main dex in one action', async () => {
    const { v, w } = await busy();
    await v.cancelAll(true);
    expect(w.sent.map((s) => s.action)).toEqual([{ type: 'cancel', cancels: [{ a: 0, o: 5 }] }]);
    await v.cancelAll();
    expect(w.sent.at(-1)!.action).toEqual({ type: 'cancel', cancels: [{ a: 0, o: 8 }, { a: 0, o: 12 }] });
    expect([v.working('BTC:8'), v.working('BTC:12')]).toEqual([false, false]);
  });

  it('flatten closes with reduce-only IOC orders and confirms on a fresh read', async () => {
    const { v, w } = await busy();
    w.answer = (a) => {
      w.positions = []; // the close filled
      return ok('order', a.orders.map((o: any) => ({ filled: { totalSz: o.s, avgPx: o.p, oid: 300 } })));
    };
    await v.flatten();
    expect(w.sent.at(-1)!.action.orders).toEqual([expect.objectContaining({ a: 1, b: true, s: '0.5', r: true, p: '1459.2', t: { limit: { tif: 'Ioc' } } })]);
    w.positions = [{ coin: 'ETH', szi: '-0.2', entryPx: '1390' }];
    w.answer = () => ok('order', [{ error: 'Order could not immediately match against any resting orders.' }]);
    await expect(v.flatten()).rejects.toSatisfy((e: VenueError) => e.code === 'rejected' && /still open/.test(e.message));
  });

  it('flatten closes a position in any listed market, priced off the mark when its book is not watched', async () => {
    const { w } = world();
    w.positions = [{ coin: 'kPEPE', szi: '-12000', entryPx: '0.0041' }];
    const { v } = open([]);
    await v.connect();
    expect(v.position('kPEPE')).toEqual({ size: -12_000, entryPrice: 0.0041, marginUsd: 0 });
    w.answer = (a) => {
      w.positions = [];
      return ok('order', a.orders.map((o: any) => ({ filled: { totalSz: o.s, avgPx: o.p, oid: 300 } })));
    };
    await v.flatten();
    // 5% above the mark, rounded up on its grid (six decimals for a market with no size decimals).
    expect(w.sent.at(-1)!.action.orders).toEqual([expect.objectContaining({ a: 15, b: true, s: '12000', r: true, p: '0.00433', t: { limit: { tif: 'Ioc' } } })]);
  });

  it('an API wallet Hyperliquid stopped knowing ends the session; rate limits are named', async () => {
    const { v, w, errors } = await busy();
    w.answer = () => ({ status: 'err', response: 'Too many cumulative requests sent (10001 > 10000) for cumulative volume traded $0.00.' });
    await expect(v.setQuote('BTC', 'ask', { price: 46_100, size: 0.001 }, 2)).rejects.toSatisfy(code('rate_limited'));
    w.answer = () => new Response('', { status: 429 });
    await expect(v.cancelOrder('BTC:8')).rejects.toSatisfy(code('rate_limited'));
    w.answer = () => ({ status: 'err', response: `User or API Wallet ${AGENT} does not exist.` });
    await expect(v.cancelOrder('BTC:8')).rejects.toSatisfy(code('revoked'));
    expect(errors.map((e) => e.code)).toEqual(['revoked']);
    expect(v.connected()).toBe(false);
  });
});

describe('polling', () => {
  it('an account the socket has no room for is polled: state, then orders and fills once a position moves', async () => {
    const { w } = world();
    const { v, fills } = open([], false);
    await v.connect();
    expect(v.connected()).toBe(true);
    // A minute on: the weight the connects of this file spent has left the IP window, so polls are not held back.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 61_000);
    const poll = () => (v as unknown as { poll(): Promise<void> }).poll();
    w.info = [];
    await poll();
    expect(w.info).toEqual(['clearinghouseState', 'frontendOpenOrders', 'userFillsByTime']); // 15 s passed: everything
    w.info = [];
    await poll();
    expect(w.info).toEqual(['clearinghouseState']); // nothing moved
    w.positions = [{ coin: 'BTC', szi: '0.001', entryPx: '45000' }];
    w.stateTime = T0 + 5_000;
    w.fills = [{ coin: 'BTC', px: '45000.0', sz: '0.001', side: 'B', time: T0 + 4_000, startPosition: '0.0', closedPnl: '0.0', oid: 41, crossed: true, fee: '0.02', tid: 1 }];
    w.info = [];
    await poll();
    expect(w.info).toEqual(['clearinghouseState', 'clearinghouseState', 'frontendOpenOrders', 'userFillsByTime']);
    expect(fills.map((f) => [f.orderKey, f.external, f.isMaker])).toEqual([['BTC:41', true, false]]);
    expect(v.position('BTC')).toEqual({ size: 0.001, entryPrice: 45_000, marginUsd: 0 });
  });
});
