// Kill, Stop, a run's end and the loss limits when something goes wrong around them: requests on their way, a restart, a
// database that takes no writes, a price that is no number.

import { afterEach, expect, it, vi } from 'vitest';
import type { LiquidityInput, MarketSpec, MarketSym, Policy, TwapInput } from '@monday/core';
import type { OrderSpec, VenueFill } from './venue/types';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_PROVIDER: 'anthropic', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '' });
const { Runner } = await import('./runner');
const { VenueError } = await import('./venue/types');
const { db, upsertUser } = await import('./db');
const { Collector } = await import('./collector');

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((ok) => setImmediate(ok));
};
afterEach(() => {
  db.exec('pragma query_only = off');
  vi.useRealTimers();
});

const MARK = 1_000;
const spec = (sym: MarketSym): MarketSpec => ({ sym, marketId: 1, priceTick: 0.1, sizeStep: 0.001, makerFeeBps: 0, takerFeeBps: 0, maxLeverage: 10, maintLeverage: 20 });
const POLICY: Policy = { mode: 'maker', markets: ['BTC'], preset: 'custom', quoteSizeUsd: 50, maxInventoryUsd: 500, minHalfSpreadBps: 4, maxDailyLossUsd: 50, maxLeverage: 3 };
const TWAP: TwapInput = { kind: 'twap', sym: 'ETH', bias: 'long', marginUsd: 100, leverage: 5, durationMin: 10, slices: 5, style: 'aggressive', limitPrice: null, stopLossPct: 2, takeProfitPct: null };
let wallets = 0;

/** One account on a venue the test controls, and the runner trading it. `gate`: placeOrder waits for it before it acts. */
function world() {
  const wallet = `0x${(++wallets).toString(16).padStart(40, 'e')}`;
  const uid = upsertUser(wallet);
  let onFill: (f: VenueFill) => void = () => {};
  let n = 0;
  const v = {
    up: true, balance: 1_000, mark: MARK, pos: {} as Partial<Record<MarketSym, number>>, orders: new Map<string, OrderSpec>(), sweeps: [] as string[], gate: null as Promise<void> | null, noCancel: false,
    connect: async () => v.account(), close() {}, connected: () => v.up, quote: () => null, setQuote: async () => {},
    on: (e: string, cb: never) => { if (e === 'fill') onFill = cb; },
    account: () => ({ accountId: 1, balanceUsd: v.balance, canTrade: true }),
    position: (s: MarketSym) => ({ size: v.pos[s] ?? 0, entryPrice: MARK }),
    cancelAll: async (own = false) => {
      if (!v.up) throw new VenueError('disconnected', 'down');
      v.sweeps.push(own ? 'own' : 'all');
      if (v.noCancel) throw new VenueError('rejected', 'the cancel was refused');
      if (!own) v.orders.clear();
    },
    flatten: async () => {
      if (!v.up) throw new VenueError('disconnected', 'down');
      v.sweeps.push('flatten');
      v.pos = {};
    },
    placeOrder: async (o: OrderSpec) => {
      if (v.gate) await v.gate;
      if (!v.up) throw new VenueError('disconnected', 'down');
      const key = `k${++n}`;
      if (o.trigger || o.postOnly) v.orders.set(key, o);
      else {
        v.pos[o.sym] = (v.pos[o.sym] ?? 0) + (o.side === 'bid' ? o.size : -o.size);
        onFill({ id: `${wallet}:${key}`, sym: o.sym, side: o.side, price: MARK, size: o.size, feeUsd: 0, realizedUsd: 0, isMaker: false, ts: Date.now(), orderKey: key });
      }
      return key;
    },
    cancelOrder: async (key: string) => void v.orders.delete(key),
    working: (key: string) => v.orders.has(key),
  };
  const feed = {
    specs: () => ({ BTC: spec('BTC'), ETH: spec('ETH'), SOL: spec('SOL') }), candles: async () => [],
    snapshot: (sym: MarketSym) => ({ sym, mark: v.mark, oracle: v.mark, mid: v.mark, bestBid: MARK - 0.1, bestAsk: MARK + 0.1, bids: [], asks: [], fundingRate: 0, openInterest: 0, updatedAt: Date.now() }),
  };
  const open = () => new Runner(uid, wallet, 1, POLICY, { driver: { kind: 'live', open: () => v, feed } as never, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet, accountId: 1, token: 't', secret: 's' }) });
  const stored = () => db.prepare('select status, owed from agents where user_id = ?').get(uid) as { status: string; owed: string | null };
  const plan = () => (db.prepare('select status, outcome from plans where user_id = ? order by id desc limit 1').get(uid) as { status: string; outcome: string | null });
  const byHand = { freeUsd: 1_000, taken: [] as MarketSym[], capNotionalUsd: null };
  return { v, open, stored, plan, byHand };
}
/** A promise and the way to settle it. */
function held() {
  let release = () => {};
  const p = new Promise<void>((ok) => (release = ok));
  return { p, release };
}

it('a second Kill closes what was opened after the first, and does nothing while nothing is open', async () => {
  const { v, open } = world();
  const r = open();
  await r.start();
  await r.kill('manual');
  const swept = v.sweeps.length;
  await r.kill('manual');
  expect(v.sweeps.length).toBe(swept);

  v.pos.ETH = 1; // opened by hand since
  await r.kill('manual');
  expect(v.pos).toEqual({});
  r.plans.create(TWAP, [], 0);
  await settle();
  expect(v.pos.ETH).toBeGreaterThan(0);
  await r.kill('manual');
  expect([v.pos, v.orders.size, r.plans.running()]).toEqual([{}, 0, []]);
  r.dispose();
});

it('an order on its way when a Kill sweeps is swept once it lands, and a ladder stops where it is', async () => {
  const { v, open, byHand } = world();
  const r = open();
  await r.connect();
  const g = held();
  v.gate = g.p;
  r.plans.create(TWAP, [], 0); // its first slice is on its way
  const hand = r.manual.place({ sym: 'SOL', side: 'bid', kind: 'market', size: 0.05, leverage: 2 }, byHand);
  const ladder = r.manual.placeScale({ sym: 'BTC', side: 'bid', size: 0.1, leverage: 2, from: 900, to: 950, count: 5, priceSkew: 1, sizeSkew: 1 }, byHand);
  ladder.catch(() => {});
  const kill = r.kill('manual');
  await settle();
  g.release();
  await Promise.all([kill, hand]);
  await expect(ladder).rejects.toThrow(/stopped by a kill/);
  expect([v.pos, v.orders.size, r.plans.running(), r.owes]).toEqual([{}, 0, [], null]);
  r.dispose();
});

it('a Kill ends an iceberg, its next clip and the one on its way included, across a restart too', async () => {
  const { v, open, byHand } = world();
  const r = open();
  await r.connect();
  const ice = { sym: 'SOL', side: 'bid', kind: 'iceberg', size: 0.05, visibleSize: 0.02, price: 990, leverage: 2 } as const;
  await r.manual.place(ice, byHand);
  await settle();
  expect(v.orders.size).toBe(1); // its first clip rests
  const g = held();
  v.gate = g.p;
  await r.manual.place({ ...ice, side: 'ask', price: 1_010 }, byHand); // this one's is on its way
  const kill = r.kill('manual');
  await settle();
  g.release();
  await kill;
  for (let i = 0; i < 5; i++) {
    r.tick();
    await settle();
  }
  expect([v.orders.size, r.manual.views().orders, v.pos]).toEqual([0, [], {}]);
  r.dispose();
  const after = open();
  await after.connect();
  after.tick();
  await settle();
  expect([v.orders.size, after.manual.active()]).toEqual([0, false]);
  after.dispose();
});

it('a hand order being changed when a Kill comes is not placed again behind it', async () => {
  const { v, open, byHand } = world();
  const r = open();
  await r.connect();
  const [order] = await r.manual.place({ sym: 'SOL', side: 'bid', kind: 'limit', size: 0.05, price: 990, leverage: 2 }, byHand);
  const g = held();
  const cancel = v.cancelOrder;
  v.cancelOrder = async (key: string) => { await g.p; return cancel(key); };
  const change = r.manual.amend(order.key, { price: 985 });
  change.catch(() => {});
  const kill = r.kill('manual');
  await settle();
  g.release();
  await kill;
  await expect(change).rejects.toThrow(/cancelled, not changed/);
  expect(v.orders.size).toBe(0);
  r.dispose();
});

it("a Liquidity Bot's order on its way is swept by a Kill, and pulled by a shutdown", async () => {
  const bot: LiquidityInput = { kind: 'liquidity', sym: 'ETH', bias: 'long', marginUsd: 100, leverage: 5, mode: 'grid', sizeUsd: 50, stepBps: 20, perSide: 2, maxExposureUsd: 300, cycleHours: 1, runs: 1, lossLimitPct: 20 };
  for (const how of ['kill', 'shutdown'] as const) {
    const { v, open } = world();
    const r = open();
    await r.connect();
    r.plans.create(bot, [], 0);
    await settle();
    expect(v.orders.size).toBe(1); // its first order rests
    const g = held();
    v.gate = g.p;
    r.tick(); // its next order is on its way
    await settle();
    expect(r.plans.sending.size).toBe(1);
    const done = how === 'kill' ? r.kill('manual') : r.shutdown();
    await settle();
    g.release();
    await done;
    await settle();
    expect(v.orders.size).toBe(0);
    r.dispose();
  }
});

it('a Kill closes the positions even when a cancel is refused, and stays owed', async () => {
  const { v, open, stored } = world();
  const r = open();
  await r.start();
  v.pos.BTC = 0.01;
  v.noCancel = true;
  await r.kill('manual');
  expect(v.pos).toEqual({});
  expect(stored()).toEqual({ status: 'killed', owed: 'flatten' });
  r.dispose();
});

it("a run's end closes the market maker's own position and leaves plans, hand trades and their stops alone, across a restart too", async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { v, open, stored, byHand } = world();
  const r = open();
  await r.start({ stopLossUsd: null, takeProfitUsd: null, runMin: 5 });
  r.plans.create(TWAP, ['BTC'], 0);
  await r.manual.place({ sym: 'SOL', side: 'bid', kind: 'market', size: 0.05, leverage: 2, slPrice: 900 }, byHand);
  r.tick();
  await settle();
  expect(v.orders.size).toBe(2); // both stops rest
  const others = { ETH: v.pos.ETH, SOL: v.pos.SOL };
  expect(others.ETH).toBeGreaterThan(0);

  v.pos.BTC = 0.01;
  v.placeOrder = ((place) => async (o: OrderSpec) => { if (o.sym === 'BTC') throw new VenueError('rejected', 'the book is empty'); return place(o); })(v.placeOrder);
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
  r.tick();
  await vi.waitFor(() => expect(r.state().alerts[0].message).toMatch(/could not be closed yet/), 4_000);
  expect(stored()).toEqual({ status: 'paused', owed: 'close' });
  await expect(r.start()).rejects.toThrow(/last run is still closing/);
  r.dispose();

  // The next process finishes it, and only it.
  v.placeOrder = async (o: OrderSpec) => {
    if (o.sym === 'BTC') v.pos.BTC = 0;
    return `late-${o.sym}`;
  };
  const after = open();
  await after.resumeCleanup();
  after.tick();
  await settle();
  expect(stored()).toEqual({ status: 'paused', owed: null });
  expect(v.pos).toEqual({ BTC: 0, ...others });
  expect(v.orders.size).toBe(2);
  expect(v.sweeps).not.toContain('all');
  expect(v.sweeps).not.toContain('flatten');
  after.dispose();
});

it('a position that lost money while the server was down counts against the loss limit; a withdrawal made flat does not', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 11, 25, 12) });
  for (const [size, status] of [[0.05, 'killed'], [0, 'quoting']] as const) {
    const { v, open } = world();
    const r = open();
    await r.start();
    v.pos.BTC = size;
    r.tick();
    await r.shutdown();
    vi.setSystemTime(Date.now() + 60_000);
    v.pos.BTC = 0; // closed meanwhile, or never there
    v.balance = 1_000 - POLICY.maxDailyLossUsd - 10;
    const after = open();
    await after.start({ stopLossUsd: null, takeProfitUsd: null });
    after.tick();
    await settle();
    expect(after.state().status).toBe(status);
    after.dispose();
    vi.setSystemTime(Date.now() + 60_000);
  }
});

it('a database that takes no writes stops no Kill, Stop or shutdown, and the outcome is saved once it does', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { v, open, stored, plan } = world();
  const r = open();
  await r.start();
  r.plans.create(TWAP, ['BTC'], 0);
  await settle();
  expect(v.pos.ETH).toBeGreaterThan(0);
  db.exec('pragma query_only = on');
  await r.kill('manual');
  expect([v.pos, v.orders.size, r.plans.running(), r.owes]).toEqual([{}, 0, [], null]);
  db.exec('pragma query_only = off');
  expect(stored().status).toBe('quoting'); // what a restart would have resumed
  r.tick();
  expect(stored()).toEqual({ status: 'killed', owed: null });
  expect(plan()).toEqual({ status: 'done', outcome: 'killed' });
  r.dispose();

  const b = world();
  const s = b.open();
  await s.start();
  db.exec('pragma query_only = on');
  await s.pause();
  expect([s.status, b.v.sweeps]).toEqual(['paused', ['own']]);
  await s.shutdown();
  expect(b.v.sweeps).toEqual(['own', 'own']);
});

it('a plan a cut-short Kill had not ended yet is over after the restart', async () => {
  const { v, open, plan } = world();
  const r = open();
  await r.start();
  r.plans.create(TWAP, ['BTC'], 0);
  await settle();
  v.flatten = () => new Promise(() => {}); // the process stops while the kill is closing
  void r.kill('manual');
  await settle();
  expect(plan().status).not.toBe('done');
  const after = open();
  expect(after.plans.running()).toEqual([]);
  expect(plan()).toEqual({ status: 'done', outcome: 'killed' });
  after.dispose();
  r.dispose();
});

it('a shutdown waits for the entry on its way and leaves its stop loss resting', async () => {
  const { v, open } = world();
  const r = open();
  await r.connect();
  const g = held();
  v.gate = g.p;
  r.plans.create(TWAP, [], 0);
  const stop = r.shutdown();
  await settle();
  expect(v.pos.ETH ?? 0).toBe(0);
  g.release();
  await stop;
  expect(v.pos.ETH).toBeGreaterThan(0);
  expect([...v.orders.values()]).toMatchObject([{ sym: 'ETH', side: 'ask', close: true, trigger: { price: 980, when: 'lte' } }]);
});

it('an equity that is no number stops a quoting agent instead of passing every limit', async () => {
  const { v, open } = world();
  const r = open();
  await r.start();
  v.pos.BTC = 0.01;
  r.tick();
  expect(r.status).toBe('quoting');
  v.mark = NaN;
  r.tick();
  await settle();
  expect([r.status, v.pos]).toEqual(['killed', {}]);
  r.dispose();
});
