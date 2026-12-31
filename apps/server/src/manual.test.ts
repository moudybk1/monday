import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MarketSpec, MarketSym } from '@monday/core';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
const { ManualDesk, ManualError } = await import('./manual');
const { SimVenue } = await import('./venue/sim');
const { VenueError } = await import('./venue/types');
const { saveVenueKey, standDown, stillHere } = await import('./accounts');
const { upsertUser } = await import('./db');

const BTC: MarketSpec = { sym: 'BTC', marketId: 16, priceTick: 0.1, sizeStep: 0.00001, makerFeeBps: 0.45, takerFeeBps: 3.45, maxLeverage: 15, maintLeverage: 25 };
const addr = () => `0x${Math.random().toString(16).slice(2).padEnd(40, 'b')}`;

async function setup() {
  let px = 60_000, half = 0.1;
  const snapshot = (sym: MarketSym) => (sym === 'BTC' ? {
    sym, mark: px, oracle: px, mid: px, bestBid: px - half, bestAsk: px + half, bids: [{ price: px - half, size: 0.05 }], asks: [{ price: px + half, size: 0.05 }], fundingRate: 0, openInterest: 0, updatedAt: Date.now(),
  } : null);
  const market = { snapshot, specs: () => ({ BTC }), price: () => px };
  const feed = { ...market, start: async () => {}, stop: () => {}, candles: async () => [] };
  const v = new SimVenue(market, { wallet: addr(), accountId: 1, token: 't', secret: 's' }, () => {});
  await v.connect();
  const alerts: string[] = [];
  const uid = saveVenueKey(upsertUser(addr()), 'hyperliquid', 'paper', { wallet: addr(), accountId: 1, token: 't', secret: 's' });
  /** The desk as a (re)start opens it, over what is stored. */
  const open = () => new ManualDesk(uid, feed as never, () => v, (_s, m) => void alerts.push(m));
  const desk = open();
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
  return { v, uid, open, desk, alerts, fills, tick, settle, ctx, move: (to: number) => void (px = to), spread: (to: number) => void (half = to / 2) };
}
/** Timers and the clock by hand, for what waits on a fill. */
const byHand = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
afterEach(() => void vi.useRealTimers());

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
    const moved = await t.desk.amend(a.key, { price: 59_500, size: 0.02 }, t.ctx);
    expect(moved).toMatchObject({ key: a.key, price: 59_500, size: 0.02 });
    await expect(t.desk.amend(a.key, { price: 60_500 }, t.ctx)).rejects.toThrow(/post-only buy must stay under the best ask/);
    (t.v as { amendOrder?: unknown }).amendOrder = undefined;
    const again = await t.desk.amend(a.key, { price: 59_400 }, t.ctx);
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
        expect(await t.desk.amend(o.key, { price: 59_400 }, t.ctx)).toMatchObject({ size: 0.006, then: { slPrice: 59_000 } });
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
    await expect(t.desk.acceptQuote('q1', t.ctx)).resolves.toEqual({ filled: 0.01, price: 60_010 });
    await expect(t.desk.acceptQuote('q1', t.ctx)).rejects.toThrow(/already taken/);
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

describe('Trade tab: the ceiling on real funds', () => {
  // $1,000 of BTC at 60,000 is 0.01666; 0.01 is $600.
  const capped = async () => {
    const t = await setup();
    const ctx = { ...t.ctx, capNotionalUsd: 1_000 };
    const place = (o: object) => t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5, ...o } as never, ctx);
    return { ...t, ctx, place };
  };
  const over = /capped at \$1,000/;

  it('counts what is held and every order working on that side', async () => {
    const t = await capped();
    await t.place({ kind: 'limit', price: 59_000, tif: 'post' });
    await expect(t.place({ kind: 'limit', price: 58_000, tif: 'post' })).rejects.toThrow(over);
    await expect(t.place({})).rejects.toThrow(over);
    await expect(t.desk.placeScale({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 5, from: 58_000, to: 57_000, count: 3, priceSkew: 0, sizeSkew: 0 }, t.ctx)).rejects.toThrow(over);
    await t.place({ side: 'ask', kind: 'limit', price: 61_000, tif: 'post' }); // the other side has its own
    await t.place({ size: 0.006 }); // $360 beside the $590 working
    await t.tick();
    await expect(t.place({ size: 0.002 })).rejects.toThrow(over);
    t.move(58_990); // the limit fills: $354 held already and $590 more
    await t.tick();
    await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(0.016);
    await expect(t.place({ size: 0.002 })).rejects.toThrow(over);
    await t.desk.place({ sym: 'BTC', side: 'ask', kind: 'market', size: 0.016, leverage: 5, reduceOnly: true }, t.ctx); // closing is always allowed
  });

  it('counts orders sent together, and a ladder whole while its rungs go out', async () => {
    const t = await capped();
    const both = await Promise.allSettled([t.place({}), t.place({}), t.place({ kind: 'limit', price: 59_000, tif: 'post' })]);
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'rejected']);
    const u = await capped();
    const ladder = u.desk.placeScale({ sym: 'BTC', side: 'bid', size: 0.012, leverage: 5, from: 59_000, to: 58_000, count: 4, priceSkew: 0, sizeSkew: 0 }, u.ctx);
    await expect(u.place({})).rejects.toThrow(over);
    expect(await ladder).toHaveLength(4);
    await expect(u.place({})).rejects.toThrow(over);
  });

  it('lets go of what was refused at once, and of what may still fill after a moment', async () => {
    const t = await capped();
    const send = t.v.placeOrder.bind(t.v);
    t.v.placeOrder = async () => { throw new VenueError('rejected', 'no'); };
    await expect(t.place({})).rejects.toThrow('no');
    vi.useFakeTimers();
    try {
      t.v.placeOrder = async () => { throw new VenueError('unconfirmed', 'no answer'); };
      await expect(t.place({})).rejects.toThrow('no answer');
      t.v.placeOrder = send;
      await expect(t.place({})).rejects.toThrow(over); // it may have gone through
      vi.advanceTimersByTime(5_000);
      await t.place({});
    } finally {
      vi.useRealTimers();
    }
  });

  it('values an order at what it can cost, not at the price it names', async () => {
    const t = await capped();
    await expect(t.place({ size: 0.02, price: 46_000 })).rejects.toThrow(over); // a market order pays the market
    await expect(t.place({ side: 'ask', kind: 'limit', price: 46_000, tif: 'ioc', size: 0.02 })).rejects.toThrow(over); // sold at the bid
    await expect(t.place({ side: 'bid', kind: 'stop', triggerPrice: 61_000, price: 46_000, size: 0.02 })).rejects.toThrow(over);
    await expect(t.place({ side: 'ask', kind: 'iceberg', price: 46_000, tif: 'gtc', size: 0.02, visibleSize: 0.001 })).rejects.toThrow(over);
    expect(t.v.position('BTC').size).toBe(0);
  });

  it('counts all that is left of an iceberg, not the clip it shows', async () => {
    const t = await capped();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await expect(t.place({ kind: 'iceberg', price: 59_990, size: 0.02, visibleSize: 0.001 })).rejects.toThrow(over);
      const [ice] = await t.place({ kind: 'iceberg', price: 59_990, size: 0.015, visibleSize: 0.005 }); // $900 in all, $300 shown
      await t.tick();
      await expect(t.place({ size: 0.002 })).rejects.toThrow(over);
      t.move(59_990); // the first clip fills
      await t.tick();
      expect(t.v.position('BTC').size).toBeCloseTo(0.005);
      vi.advanceTimersByTime(5_000);
      // $300 held and $600 to come: what filled is not counted twice.
      await expect(t.place({ size: 0.002 })).rejects.toThrow(over);
      await t.place({ size: 0.001 });
      await t.desk.cancel(ice.key);
      vi.advanceTimersByTime(5_000);
      await t.place({ size: 0.008 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds for an order made bigger or dearer, and for a quote at the moment it is taken', async () => {
    const t = await capped();
    const [o] = await t.place({ kind: 'limit', price: 59_000, tif: 'post' });
    const asked: unknown[] = [];
    const amend = t.v.amendOrder!.bind(t.v);
    t.v.amendOrder = (key, change) => (asked.push(change), amend(key, change));
    await expect(t.desk.amend(o.key, { size: 0.02 }, t.ctx)).rejects.toThrow(over);
    expect(asked).toEqual([]);
    const bigger = await t.desk.amend(o.key, { size: 0.016 }, t.ctx); // $944 in all
    await t.desk.amend(bigger.key, { size: 0.01 }, t.ctx);
    const [ice] = await t.place({ side: 'ask', kind: 'iceberg', price: 61_000, size: 0.01, visibleSize: 0.005 });
    await expect(t.desk.amend(ice.key, { size: 0.03 }, t.ctx)).rejects.toThrow(over);
    await t.desk.amend(ice.key, { size: 0.015 }, t.ctx);

    const v = t.v as unknown as Record<string, unknown>;
    const taken: unknown[] = [];
    v.requestQuotes = async () => [{ id: 'q', venue: 'paradex', sym: 'BTC', side: 'bid', size: 0.006, price: 60_010, expiresAt: Date.now() + 10_000 }];
    v.acceptQuote = async (q: unknown) => (taken.push(q), { filled: 0.006, price: 60_010 });
    await expect(t.desk.requestQuotes('BTC', 'bid', 0.01, t.ctx)).rejects.toThrow(over); // beside the $590 working
    await t.desk.requestQuotes('BTC', 'bid', 0.006, t.ctx);
    await t.place({ kind: 'limit', price: 58_000, size: 0.005, tif: 'post' }); // $290 more since it was asked for
    await expect(t.desk.acceptQuote('q', t.ctx)).rejects.toThrow(over);
    expect(taken).toEqual([]);
  });
});

describe('Trade tab: a server that was away', () => {
  const back = (hours: number, uid: number) => {
    const now = Date.now();
    stillHere(now - hours * 3_600_000);
    return standDown(now).includes(uid);
  };

  it('an iceberg goes on after a short stop; after a long one only the clip on the book stays, and a trailing stop still guards', async () => {
    const t = await setup();
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5 }, t.ctx);
    await t.desk.place({ sym: 'BTC', side: 'ask', kind: 'trailing', size: 0.01, leverage: 5, callbackPct: 1 }, t.ctx);
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'iceberg', price: 59_900, size: 0.03, visibleSize: 0.01, leverage: 5 }, t.ctx);
    await t.settle();
    expect(t.desk.tended()).toBe(true);
    expect(back(0.5, t.uid)).toBe(false);
    const clip = t.open().views().orders.find((o) => o.kind === 'iceberg')!.child!;
    expect(t.v.working(clip)).toBe(true);

    expect(back(2, t.uid)).toBe(true);
    const desk = t.open();
    expect(desk.views().orders.map((o) => [o.kind, o.key === clip, o.size]).sort()).toEqual([['limit', true, 0.01], ['trailing', false, 0.01]]);
    t.move(59_900); // the clip fills, and none follows it
    for (let i = 0; i < 6; i++) {
      t.v.checkOrders();
      desk.tick();
      await t.settle();
    }
    expect(t.v.position('BTC').size).toBeCloseTo(0.02);
    expect(desk.views().orders.map((o) => o.kind)).toEqual(['trailing']);
    t.move(59_000); // back by more than 1%: it closes what it was set for
    for (let i = 0; i < 3; i++) {
      desk.tick();
      await t.settle();
    }
    expect(t.v.position('BTC').size).toBeCloseTo(0.01);
  });
});

describe('Trade tab: an accepted order is not a filled one', () => {
  const long = async (o: object = {}) => {
    byHand();
    const t = await setup();
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5, slPrice: 59_000, ...o } as never, t.ctx);
    /** From here a close takes at most `max` per order: a thin book. */
    const thin = (max: number) => {
      const send = t.v.placeOrder.bind(t.v);
      t.v.placeOrder = (x) => send(x.close && !x.trigger ? { ...x, size: Math.min(x.size, max) } : x);
    };
    const wait = async <T>(p: Promise<T>, ms = 7_000) => (await vi.advanceTimersByTimeAsync(ms), p);
    const list = () => t.desk.views().orders.map((x) => [x.role, x.size]);
    return { ...t, thin, wait, list };
  };

  it('Close tries once more at a wider limit, says what is left, and drops the stop loss only when flat', async () => {
    const t = await long();
    t.spread(3_000); // the best bid is 2.5% off: past both limits
    expect(await t.wait(t.desk.close('BTC', []))).toBe(0.01);
    expect(t.list()).toEqual([['sl', 0.01]]);
    expect(t.alerts).toEqual([expect.stringMatching(/BTC is not closed: 0.01 of 0.01 is still open/)]);
    t.spread(600); // 0.5% off the mark plus: past the first 50 bps, inside the second try's 2%
    t.move(59_900);
    expect(await t.wait(t.desk.close('BTC', []))).toBe(0);
    expect([t.v.position('BTC').size, t.list()]).toEqual([0, []]);
  });

  it('a close that fills in part keeps the stop loss on the rest; Close All names only what is flat', async () => {
    const t = await long();
    t.thin(0.003);
    expect(await t.wait(t.desk.close('BTC', []))).toBeCloseTo(0.004, 8);
    expect(t.list()).toEqual([['sl', 0.01]]);
    t.thin(0.001);
    expect(await t.wait(t.desk.closeAll([]))).toEqual([]);
    expect(await t.wait(t.desk.stillOpen([], []))).toEqual([{ sym: 'BTC', size: expect.closeTo(0.002, 8) }]);
    expect(t.list()).toEqual([['sl', 0.01]]);
  });

  it('a fired trailing stop stays until its size is really closed, and says so once', async () => {
    const t = await long({ slPrice: undefined });
    await t.desk.place({ sym: 'BTC', side: 'ask', kind: 'trailing', size: 0.01, leverage: 5, callbackPct: 1 }, t.ctx);
    await t.tick();
    t.thin(0.002);
    t.move(59_300);
    await t.tick();
    await vi.advanceTimersByTimeAsync(7_000);
    expect(t.list()).toEqual([['close', 0.006]]);
    for (let i = 0; i < 30; i++) {
      await t.tick();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect([t.v.position('BTC').size, t.list()]).toEqual([0, []]);
    expect(t.alerts).toEqual([expect.stringMatching(/fired but 0.006 of 0.01 is still open/), expect.stringMatching(/trailing stop fired at about 59300: closed/)]);
  });

  it('a market order that fills nothing says so', async () => {
    const t = await long();
    t.spread(3_000);
    expect(await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.001, leverage: 5 }, t.ctx)).toEqual([]);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(t.alerts).toEqual([expect.stringMatching(/Your BTC market buy filled nothing/)]);
  });

  it('an entry that fills in pieces, or only after the wait, is covered whole', async () => {
    const t = await long({ slPrice: undefined });
    const send = t.v.placeOrder.bind(t.v);
    // The first piece shows at once, the rest while its exits are on their way.
    t.v.placeOrder = async (o) => (o.close ? send(o) : (setTimeout(() => t.v.fill('BTC', 'bid', 60_000, 0.007, false, 'pieces'), 50), t.v.fill('BTC', 'bid', 60_000, 0.003, false, 'pieces'), 'pieces'));
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5, slPrice: 59_000, tpPrice: 62_000 }, t.ctx);
    expect(t.list().sort()).toEqual([['sl', 0.02], ['tp', 0.02]]); // the 0.01 held before and all of this one
    await vi.advanceTimersByTimeAsync(100); // the rest is in
    await t.desk.cancelAll();
    t.v.placeOrder = async (o) => (o.close ? send(o) : 'late');
    await t.wait(t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5, slPrice: 59_000 }, t.ctx));
    expect(t.list()).toEqual([]);
    t.v.fill('BTC', 'bid', 60_000, 0.01, false, 'late');
    await t.settle();
    expect(t.list()).toEqual([['sl', 0.01]]);
  });
});

describe('Trade tab: a stop loss is never lost to a change', () => {
  const guarded = async () => {
    const t = await setup();
    await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5, slPrice: 59_000 }, t.ctx);
    const send = t.v.placeOrder.bind(t.v);
    const exits = () => t.desk.views().orders.map((o) => [o.role, o.triggerPrice]).sort();
    /** The venue refuses what `no` names, with its words. */
    const refuse = (no: (o: Parameters<typeof send>[0]) => string | null) => void (t.v.placeOrder = async (o) => {
      const why = no(o);
      if (why) throw new VenueError('rejected', why);
      return send(o);
    });
    return { ...t, exits, refuse, sl: t.desk.views().orders[0]! };
  };

  it('a refused level leaves the old one standing, and does not stop the other', async () => {
    const t = await guarded();
    t.refuse(() => 'too many requests');
    await expect(t.desk.protect('BTC', undefined, 59_500, [])).rejects.toThrow('The stop loss was refused: too many requests. The one you had still stands.');
    expect(t.exits()).toEqual([['sl', 59_000]]);
    t.refuse((o) => (o.trigger!.when === 'gte' ? 'bad take profit' : null));
    await expect(t.desk.protect('BTC', 61_000, 59_500, [])).rejects.toThrow('The take profit was refused: bad take profit. The stop loss is set.');
    expect(t.exits()).toEqual([['sl', 59_500]]);
  });

  it('a venue that keeps one closing stop: the old goes first and comes back if the new is refused, or the user is told', async () => {
    const t = await guarded();
    const one = 'An open stop or take profit order with GTE and closePosition in the direction is existing.';
    const has = () => t.desk.views().orders.some((o) => o.role === 'sl');
    t.refuse(() => (has() ? one : null));
    await t.desk.protect('BTC', undefined, 59_200, []);
    expect(t.exits()).toEqual([['sl', 59_200]]);
    t.refuse((o) => (has() ? one : o.trigger!.price === 59_400 ? 'Order would immediately trigger.' : null));
    await expect(t.desk.protect('BTC', undefined, 59_400, [])).rejects.toThrow(/immediately trigger/);
    expect([t.exits(), t.alerts]).toEqual([[['sl', 59_200]], []]);
    t.refuse(() => (has() ? one : 'down'));
    await expect(t.desk.protect('BTC', undefined, 59_400, [])).rejects.toThrow('down');
    expect([t.exits(), t.alerts]).toEqual([[], [expect.stringMatching(/BTC stop loss could not be changed .* it is gone/)]]);
  });

  it('an amend is checked as a new order is: the side of the mark, the exits it brings, the margin', async () => {
    const t = await guarded();
    await expect(t.desk.amend(t.sl.key, { triggerPrice: 60_500 }, t.ctx)).rejects.toMatchObject({ field: 'triggerPrice' });
    // Where the venue cannot change it in place, a refused new one leaves the old.
    t.v.amendOrder = async () => { throw new VenueError('rejected', 'Aster cannot change a trigger price in place: cancel the order and place a new one.'); };
    t.refuse(() => 'no');
    await expect(t.desk.amend(t.sl.key, { triggerPrice: 59_500 }, t.ctx)).rejects.toThrow('no');
    expect(t.exits()).toEqual([['sl', 59_000]]);
    t.refuse(() => null);
    const [entry] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', price: 59_900, size: 0.001, leverage: 5, slPrice: 59_500 }, t.ctx);
    await expect(t.desk.amend(entry.key, { price: 59_400 }, t.ctx)).rejects.toThrow(/stop loss for a long sits below the entry/);
    await expect(t.desk.amend(entry.key, { size: 5 }, t.ctx)).rejects.toThrow(/Needs \$59,900.00 of margin at 5x/);
    // And a refused change of an entry puts it back.
    t.refuse((o) => (o.price === 59_800 ? 'no' : null));
    await expect(t.desk.amend(entry.key, { price: 59_800 }, t.ctx)).rejects.toThrow('The change was refused: no. The order is back as it was.');
    expect(t.desk.views().orders.find((o) => o.role === 'entry')).toMatchObject({ price: 59_900, size: 0.001, then: { slPrice: 59_500 } });
  });

  it('an order placed again counts what filled while the old one was being cancelled', async () => {
    const t = await setup();
    const [o] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', tif: 'gtc', price: 59_900, size: 0.01, leverage: 5 }, t.ctx);
    const part = (size: number) => t.v.fill('BTC', 'bid', 59_900, size, true, o.key);
    part(0.002);
    t.v.amendOrder = async () => { throw new VenueError('rejected', 'This BTC order has partly filled: Flume does not amend it in place on Lighter.'); };
    const cancel = t.v.cancelOrder.bind(t.v);
    t.v.cancelOrder = async (k) => (part(0.005), cancel(k));
    expect((await t.desk.amend(o.key, { price: 59_950 }, t.ctx)).size).toBeCloseTo(0.003, 8);
  });
});

describe('Trade tab: what a resting order still owes', () => {
  it('waits for a fill that is settling before it places the stop loss, and a late one gets its own', async () => {
    byHand();
    const t = await setup();
    const place = () => t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', price: 59_900, size: 0.01, leverage: 5, slPrice: 59_000 }, t.ctx);
    const stops = () => t.desk.views().orders.filter((x) => x.role === 'sl').map((x) => x.size);
    await place();
    // As on GMX: the fill comes with the poll that drops the order, the position only with the next one.
    let settling = false;
    const position = t.v.position.bind(t.v);
    t.v.position = (s) => (settling ? { size: 0, entryPrice: 0 } : position(s));
    (t.v as { settling?: () => boolean }).settling = () => settling;
    t.v.checkOrders();
    t.move(59_900);
    settling = true;
    for (let i = 0; i < 5; i++) {
      await t.tick();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect([stops(), t.desk.views().orders.length]).toEqual([[], 1]); // still on the list
    settling = false;
    await t.tick();
    await t.tick();
    expect(stops()).toEqual([0.01]);

    // Cancelled just as it filled: the venue tells of the fill afterwards.
    t.move(60_000);
    const [o] = await place();
    await t.desk.cancel(o.key);
    t.v.fill('BTC', 'bid', 59_900, 0.01, true, o.key);
    await t.settle();
    expect(stops()).toEqual([0.01, 0.01]);
    expect(t.alerts).toEqual([]);
  });

  it('tells the user when the position a fill made never shows', async () => {
    byHand();
    const t = await setup();
    const [o] = await t.desk.place({ sym: 'BTC', side: 'bid', kind: 'limit', price: 59_900, size: 0.01, leverage: 5, slPrice: 59_000 }, t.ctx);
    await t.v.cancelOrder(o.key);
    t.desk.onFill({ id: 'x', sym: 'BTC', side: 'bid', price: 59_900, size: 0.01, feeUsd: 0, realizedUsd: 0, isMaker: true, ts: Date.now(), orderKey: o.key } as never, false);
    for (let i = 0; i < 20; i++) {
      await t.tick();
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(t.alerts).toEqual([expect.stringMatching(/BTC order filled but its stop loss was not placed: no position shows/)]);
  });

  it('an iceberg ends at its time with the clip on the book, and shows no more than a reduced total', async () => {
    const t = await setup();
    const place = (o: object) => t.desk.place({ sym: 'BTC', side: 'bid', kind: 'iceberg', price: 59_900, size: 0.03, visibleSize: 0.01, leverage: 5, ...o } as never, t.ctx);
    const [dated] = await place({ tif: 'gtd', expiresAt: Date.now() + 120_000 });
    await t.settle();
    const clip = dated.child!;
    dated.expiresAt = Date.now() - 1;
    for (let i = 0; i < 3; i++) await t.tick();
    expect([t.v.working(clip), t.desk.views().orders, t.alerts]).toEqual([false, [], ['BTC iceberg expired with 0 of 0.03 filled.']]);

    const [ice] = await place({});
    await t.settle();
    await t.desk.amend(ice.key, { size: 0.002 }, t.ctx);
    for (let i = 0; i < 3; i++) await t.tick();
    t.move(59_890);
    for (let i = 0; i < 4; i++) await t.tick();
    expect(t.v.position('BTC').size).toBeCloseTo(0.002, 8);
  });
});
