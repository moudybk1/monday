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
    sym, mark: px, oracle: px, mid: px, bestBid: px - 0.1, bestAsk: px + 0.1, bids: [{ price: px - 0.1, size: 0.05 }], asks: [{ price: px + 0.1, size: 0.05 }], fundingRate: 0, openInterest: 0, updatedAt: Date.now(),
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

describe('Trade tab: time in force, stop-limits, trailing stops, icebergs, amend and batch cancel', () => {
  it('a GTC limit takes at once when it can and rests when it cannot; FOK goes only when the book holds it all', async () => {
    const t = await setup();
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', tif: 'gtc', price: 59_500, size: 0.01, leverage: 5 }, t.ctx);
    expect(t.desk.views().orders).toHaveLength(1); // rests under the ask
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', tif: 'gtc', price: 60_010, size: 0.01, leverage: 5 }, t.ctx);
    expect(t.v.position('BTC').size).toBeCloseTo(0.01); // crossed, so it took
    await expect(t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', tif: 'fok', price: 60_010, size: 0.06, leverage: 5 }, t.ctx)).rejects.toThrow(/Fill or kill: the book holds 0.05/);
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', tif: 'fok', price: 60_010, size: 0.02, leverage: 5 }, t.ctx);
    expect(t.v.position('BTC').size).toBeCloseTo(0.03);
  });

  it('a stop-limit rests its limit once the trigger fires; a GTD order is cancelled at its time', async () => {
    const t = await setup();
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'stop', triggerPrice: 60_500, price: 60_400, size: 0.01, leverage: 5 }, t.ctx);
    t.move(60_500);
    await t.tick(); // fired: the limit at 60,400 is under the touch, so it rests
    expect(t.v.position('BTC').size).toBe(0);
    t.move(60_400);
    await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(0.01);
    await expect(t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', tif: 'gtd', price: 59_000, size: 0.01, leverage: 5, expiresAt: Date.now() + 1_000 }, t.ctx)).rejects.toThrow(/between a minute and 30 days/);
    const [o] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', tif: 'gtd', price: 59_000, size: 0.01, leverage: 5, expiresAt: Date.now() + 120_000 }, t.ctx);
    expect(o.tif).toBe('gtd');
    t.desk.views().orders.find((x) => x.key === o.key)!.expiresAt = Date.now() - 1;
    await t.tick();
    expect(t.v.working(o.key)).toBe(false);
    expect(t.desk.views().orders.find((x) => x.key === o.key)).toBeUndefined();
  });

  it('a trailing stop follows the best mark and closes once the price comes back by its distance', async () => {
    const t = await setup();
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5 }, t.ctx);
    await expect(t.desk.place({ sym: 'BTC', side: 'bid', kind: 'trailing', size: 0.01, leverage: 5, callbackPct: 1 }, t.ctx)).rejects.toThrow(/No BTC short position/);
    const [trail] = await t.desk.place({ sym: 'BTC', side: 'ask', kind: 'trailing', size: 0.01, leverage: 5, callbackPct: 1 }, t.ctx);
    expect(trail).toMatchObject({ kind: 'trailing', managed: true, reduceOnly: true });
    t.move(61_000);
    await t.tick();
    expect(t.desk.views().orders[0]).toMatchObject({ extreme: 61_000, triggerPrice: 60_390 });
    t.move(60_500);
    await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(0.01); // not back 1% yet
    t.move(60_380);
    await t.tick();
    await t.tick();
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.desk.views().orders).toHaveLength(0);
    expect(t.alerts.some((a) => /trailing stop fired/.test(a))).toBe(true);
  });

  it('an iceberg shows one clip at a time until the whole size has filled', async () => {
    const t = await setup();
    const [ice] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'iceberg', price: 59_990, size: 0.03, visibleSize: 0.01, leverage: 5 }, t.ctx);
    await t.tick();
    expect(ice).toMatchObject({ kind: 'iceberg', total: 0.03, size: 0.01 });
    t.move(59_990);
    for (let i = 0; i < 8; i++) await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(0.03);
    expect(t.desk.views().orders).toHaveLength(0);
    expect(t.alerts.some((a) => /iceberg done: 0.03 of 0.03/.test(a))).toBe(true);
  });

  it('an iceberg clip that fills before the venue answers counts, so no more than the total is bought', async () => {
    const t = await setup();
    // GTC over the ask: every clip takes at once, its fill reported before its key.
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'iceberg', tif: 'gtc', price: 60_010, size: 0.03, visibleSize: 0.01, leverage: 5 }, t.ctx);
    for (let i = 0; i < 12; i++) await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(0.03);
    expect(t.fills).toHaveLength(3);
    expect(t.desk.views().orders).toHaveLength(0);
    expect(t.alerts.some((a) => /iceberg done: 0.03 of 0.03/.test(a))).toBe(true);
  });

  it('amends in place where the venue can, else cancels and places it again; cancels several at once', async () => {
    const t = await setup();
    const [a] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', price: 59_000, size: 0.01, leverage: 5 }, t.ctx);
    const moved = await t.desk.amend(a.key, { price: 59_500, size: 0.02 });
    expect(moved).toMatchObject({ key: a.key, price: 59_500, size: 0.02 });
    await expect(t.desk.amend(a.key, { price: 60_500 })).rejects.toThrow(/post-only buy must stay under the best ask/);
    (t.v as { amendOrder?: unknown }).amendOrder = undefined;
    const again = await t.desk.amend(a.key, { price: 59_400 });
    expect(again.key).not.toBe(a.key);
    expect(t.v.working(a.key)).toBe(false);
    expect(again).toMatchObject({ price: 59_400, size: 0.02, tif: 'post' });
    const [b] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', price: 58_000, size: 0.01, leverage: 5 }, t.ctx);
    expect(await t.desk.cancelMany([again.key, b.key, 'nope'])).toBe(2);
    expect(t.desk.views().orders).toHaveLength(0);
  });
});

describe('Trade tab: one-triggers-other', () => {
  it('a resting limit carries its take profit and stop loss, placed for what filled once it is done', async () => {
    const t = await setup();
    const [o] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', price: 59_900, size: 0.01, leverage: 5, tpPrice: 61_000, slPrice: 59_000 }, t.ctx);
    expect(o.then).toEqual({ tpPrice: 61_000, slPrice: 59_000 });
    expect(t.desk.views().orders).toHaveLength(1);
    t.move(59_900);
    await t.tick();
    await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(0.01);
    const roles = t.desk.views().orders.map((x) => x.role).sort();
    expect(roles).toEqual(['sl', 'tp']);
  });

  it('what filled of it is protected when it expires, is cancelled or is placed again changed; Cancel All leaves nothing', async () => {
    for (const how of ['expires', 'cancel', 'amend', 'cancel all'] as const) {
      const t = await setup();
      await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.004, leverage: 5 }, t.ctx); // stands in for the part that filled
      const [o] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', tif: 'gtd', price: 59_500, size: 0.01, leverage: 5, slPrice: 59_000, expiresAt: Date.now() + 120_000 }, t.ctx);
      t.desk.onFill({ id: 'part', sym: 'BTC', side: 'bid', price: 59_500, size: 0.004, feeUsd: 0, realizedUsd: 0, isMaker: true, ts: Date.now(), orderKey: o.key } as never, false);
      if (how === 'expires') t.desk.views().orders.find((x) => x.key === o.key)!.expiresAt = Date.now() - 1;
      if (how === 'cancel') await t.desk.cancel(o.key);
      if (how === 'cancel all') await t.desk.cancelAll();
      if (how === 'amend') {
        (t.v as { amendOrder?: unknown }).amendOrder = undefined;
        expect(await t.desk.amend(o.key, { price: 59_400 })).toMatchObject({ size: 0.006, then: { slPrice: 59_000 } });
      }
      await t.tick();
      const stops = t.desk.views().orders.filter((x) => x.role === 'sl').map((x) => [x.size, x.triggerPrice]);
      expect([how, stops]).toEqual([how, how === 'cancel all' ? [] : [[0.004, 59_000]]]);
      expect(t.desk.views().orders.filter((x) => x.role === 'entry')).toHaveLength(how === 'amend' ? 1 : 0);
    }
  });
});

describe('Trade tab: request for quote', () => {
  it('asks the venue for quotes, takes one once, and keeps a quote inside the cap on real funds', async () => {
    const t = await setup();
    const asked: unknown[] = [];
    const v = t.v as unknown as Record<string, unknown>;
    v.requestQuotes = async (r: unknown) => {
      asked.push(r);
      return [{ id: 'q1', venue: 'paradex', sym: 'BTC', side: 'bid', size: 0.01, price: 60_010, expiresAt: Date.now() + 10_000 }];
    };
    v.acceptQuote = async () => ({ filled: 0.01, price: 60_010 });
    const quotes = await t.desk.requestQuotes('BTC', 'bid', 0.01, { taken: [], capNotionalUsd: null });
    expect(quotes).toHaveLength(1);
    expect(asked).toEqual([{ sym: 'BTC', side: 'bid', size: 0.01, timeoutMs: 5_000 }]);
    await expect(t.desk.acceptQuote('q1')).resolves.toEqual({ filled: 0.01, price: 60_010 });
    await expect(t.desk.acceptQuote('q1')).rejects.toThrow(/already taken/);
    // $600 asked for under a $500 cap: refused before the venue is asked.
    await expect(t.desk.requestQuotes('BTC', 'bid', 0.01, { taken: [], capNotionalUsd: 500 })).rejects.toThrow(/capped/);
    await expect(t.desk.requestQuotes('BTC', 'bid', 0.01, { taken: ['BTC'], capNotionalUsd: null })).rejects.toThrow(/market maker or a running plan/);
    expect(asked).toHaveLength(1);
  });

  it('refuses on a venue without RFQ', async () => {
    const t = await setup();
    await expect(t.desk.requestQuotes('BTC', 'bid', 0.01, { taken: [], capNotionalUsd: null })).rejects.toThrow(/no request-for-quote/);
  });
});
