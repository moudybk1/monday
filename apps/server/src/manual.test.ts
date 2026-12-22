import { describe, expect, it } from 'vitest';
import type { MarketSpec, MarketSym } from '@monday/core';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
const { ManualDesk, ManualError } = await import('./manual');
const { SimVenue } = await import('./venue/sim');
const { upsertUser } = await import('./db');

const BTC: MarketSpec = { sym: 'BTC', marketId: 16, priceTick: 0.1, sizeStep: 0.00001, makerFeeBps: 0.45, takerFeeBps: 3.45, maxLeverage: 15, maintLeverage: 25 };
const addr = () => `0x${Math.random().toString(16).slice(2).padEnd(40, 'b')}`;

async function setup() {
  let px = 60_000;
  const snapshot = (sym: MarketSym) => (sym === 'BTC' ? {
    sym, mark: px, oracle: px, mid: px, bestBid: px - 0.1, bestAsk: px + 0.1, bids: [], asks: [], fundingRate: 0, openInterest: 0, updatedAt: Date.now(),
  } : null);
  const market = { snapshot, specs: () => ({ BTC }), price: () => px };
  const feed = { ...market, start: async () => {}, stop: () => {}, candles: async () => [] };
  const v = new SimVenue(market, { wallet: addr(), accountId: 1, token: 't', secret: 's' }, () => {});
  await v.connect();
  const alerts: string[] = [];
  const desk = new ManualDesk(upsertUser(addr()), feed as never, () => v, (_s, m) => void alerts.push(m));
  const fills: string[] = [];
  v.on('fill', (f) => {
    if (desk.owns(f)) {
      fills.push(f.id);
      desk.onFill(f, false);
    }
  });
  const settle = async () => {
    for (let j = 0; j < 8; j++) await new Promise((r) => setImmediate(r));
  };
  const tick = async () => {
    v.checkOrders();
    desk.tick();
    await settle();
  };
  const ctx = { freeUsd: v.account().balanceUsd, taken: [] as MarketSym[], capNotionalUsd: null };
  return { v, desk, alerts, fills, tick, ctx, move: (to: number) => void (px = to) };
}

describe('Trade tab: orders placed by hand', () => {
  it('buys at the market, claims the fill, and rests the take profit and stop loss as reduce-only triggers', async () => {
    const t = await setup();
    const placed = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5, tpPrice: 61_000, slPrice: 59_000 }, t.ctx);
    await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(0.01);
    expect(t.fills.length).toBeGreaterThan(0);
    expect(placed.map((o) => o.role).sort()).toEqual(['sl', 'tp']);
    expect(t.desk.views().orders.every((o) => o.reduceOnly)).toBe(true);
    expect(t.desk.opening('BTC')).toBe(false); // they only close
    // The stop loss fires on the mark and closes the position; the take profit is dropped once nothing is left to close.
    t.move(58_900);
    await t.tick();
    await t.tick();
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.desk.views().orders).toHaveLength(0);
  });

  it('waits for a position frame that lands after the acknowledgement, then protects it; a late fill stays manual', async () => {
    const t = await setup();
    // Perpl answers the order before it sends the new position: hide the position for 300 ms after the order.
    const real = t.v.position.bind(t.v), send = t.v.placeOrder.bind(t.v);
    let hideUntil = 0;
    t.v.position = (sym) => (Date.now() < hideUntil ? { ...real(sym), size: 0 } : real(sym));
    t.v.placeOrder = (o) => {
      if (!o.close) hideUntil = Date.now() + 300;
      return send(o);
    };
    const placed = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5, tpPrice: 61_000, slPrice: 59_000 }, t.ctx);
    expect(t.alerts).toEqual([]);
    expect(placed.map((o) => o.role).sort()).toEqual(['sl', 'tp']);
    expect(t.desk.owns({ sym: 'BTC', orderKey: 'unnamed' } as never)).toBe(true);
  });

  it("claims its own order's fill by key, even one the venue calls external, but no trade made elsewhere while placing", async () => {
    const t = await setup();
    const [o] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', size: 0.01, leverage: 3, price: 59_500 }, t.ctx);
    // Resting across a restart, the venue no longer knows the order as Flume's: its stored key still does.
    expect(t.desk.owns({ sym: 'BTC', orderKey: o!.key, external: true } as never)).toBe(true);
    expect(t.desk.owns({ sym: 'BTC', orderKey: 'not-ours', external: true } as never)).toBe(false);
  });

  it('rests a post-only limit, and cancels it', async () => {
    const t = await setup();
    const [o] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', size: 0.01, leverage: 3, price: 59_500 }, t.ctx);
    expect(o?.price).toBe(59_500);
    expect(t.desk.views().orders).toHaveLength(1);
    await t.desk.cancel(o!.key);
    expect(t.desk.views().orders).toHaveLength(0);
  });

  it('refuses what would go wrong: a crossing post-only, a stop on the wrong side, too little margin, a taken market', async () => {
    const t = await setup();
    const err = (p: Promise<unknown>) => p.then(() => null, (e) => e);
    expect(await err(t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', size: 0.01, leverage: 3, price: 60_100 }, t.ctx))).toBeInstanceOf(ManualError);
    expect((await err(t.desk.place({ sym: 'BTC', side: 'bid', kind: 'stop', size: 0.01, leverage: 3, triggerPrice: 59_000 }, t.ctx)))?.field).toBe('triggerPrice');
    expect((await err(t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 1, leverage: 1 }, { ...t.ctx, freeUsd: 100 })))?.field).toBe('size');
    expect((await err(t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 1 }, { ...t.ctx, taken: ['BTC'] })))?.status).toBe(409);
    expect((await err(t.desk.place({ sym: 'BTC', side: 'ask', kind: 'market', size: 0.01, leverage: 1, reduceOnly: true }, t.ctx)))?.field).toBe('reduceOnly');
  });

  it('closes a position at the market and drops its protective orders', async () => {
    const t = await setup();
    await t.desk.place({ sym: 'BTC', side: 'ask', kind: 'market', size: 0.02, leverage: 5 }, t.ctx);
    await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(-0.02);
    await t.desk.protect('BTC', 59_000, 61_000, []);
    expect(t.desk.views().orders).toHaveLength(2);
    expect(await t.desk.closeAll([])).toEqual(['BTC']);
    await t.tick();
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.desk.views().orders).toHaveLength(0);
  });
});

describe('Trade tab: scale orders', () => {
  const scale = (o: Partial<{ side: 'bid' | 'ask'; size: number; from: number; to: number; count: number; priceSkew: number; sizeSkew: number; reduceOnly: boolean }> = {}) =>
    ({ sym: 'BTC' as const, side: 'bid' as const, size: 0.01, leverage: 5, from: 59_900, to: 59_500, count: 5, priceSkew: 0, sizeSkew: 0, ...o });

  it('rests the whole ladder as post-only limits, and it fills as the price comes down', async () => {
    const t = await setup();
    const placed = await t.desk.placeScale(scale(), t.ctx);
    expect(placed.map((o) => o.price)).toEqual([59_900, 59_800, 59_700, 59_600, 59_500]);
    expect(placed.every((o) => o.kind === 'limit' && o.size === 0.002)).toBe(true);
    expect(t.desk.views().orders).toHaveLength(5);
    t.move(59_650);
    await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(0.006, 8); // three rungs at or over the price
  });

  it('refuses a ladder that would cross, share a price, fall under a size step, or need too much margin', async () => {
    const t = await setup();
    await expect(t.desk.placeScale(scale({ from: 60_100 }), t.ctx)).rejects.toThrow(/under the best ask/);
    await expect(t.desk.placeScale(scale({ from: 59_900, to: 59_899.8, count: 5 }), t.ctx)).rejects.toThrow(/share a price/);
    await expect(t.desk.placeScale(scale({ size: 0.00003, count: 5 }), t.ctx)).rejects.toThrow(/size step/);
    await expect(t.desk.placeScale(scale({ size: 10 }), t.ctx)).rejects.toThrow(/margin/);
    await expect(t.desk.placeScale(scale({ count: 21 }), t.ctx)).rejects.toThrow(/Between 2 and 20/);
    expect(t.desk.views().orders).toHaveLength(0);
  });

  it('cancels what it placed when the venue refuses one rung', async () => {
    const t = await setup();
    const send = t.v.placeOrder.bind(t.v);
    let n = 0;
    t.v.placeOrder = (o) => (++n === 3 ? Promise.reject(new Error('rate limited')) : send(o));
    await expect(t.desk.placeScale(scale(), t.ctx)).rejects.toThrow(/Order 3 of 5 was refused.*2 already placed were cancelled/);
    await t.tick();
    expect(t.desk.views().orders).toHaveLength(0);
  });

  it('scales out of a position reduce-only, never more than it holds', async () => {
    const t = await setup();
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5 }, t.ctx);
    await t.tick();
    await expect(t.desk.placeScale(scale({ side: 'ask', from: 60_100, to: 60_500, size: 0.02, reduceOnly: true }), t.ctx)).rejects.toThrow(/at most/);
    const placed = await t.desk.placeScale(scale({ side: 'ask', from: 60_100, to: 60_500, size: 0.01, reduceOnly: true }), t.ctx);
    expect(placed.every((o) => o.reduceOnly && o.role === 'close')).toBe(true);
  });
});
