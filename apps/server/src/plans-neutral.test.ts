import { describe, expect, it, vi } from 'vitest';
import type { MarketSpec, MarketSym, NeutralInput } from '@monday/core';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
const { PlanBook } = await import('./plans');
const { SimVenue } = await import('./venue/sim');
const { PaperHedge } = await import('./hedge/paper');
const { upsertUser } = await import('./db');

const BTC: MarketSpec = { sym: 'BTC', marketId: 16, priceTick: 0.1, sizeStep: 0.00001, makerFeeBps: 0.45, takerFeeBps: 3.45, maxLeverage: 15, maintLeverage: 25, fundingIntervalSec: 3600 };
/** Hyperliquid's resting rate, what the paper hedge pays without real prices. */
const HL_HOURLY = 0.0000125;

/** One market whose price and Perpl funding the test moves; the paper hedge prices off the same mark. */
async function setup() {
  let px = 60_000;
  let funding = 0.0001; // per hour on Perpl: shorts there earn 0.01%, about 77% a year over Hyperliquid's rate
  const snapshot = (sym: MarketSym) => (sym === 'BTC' ? {
    sym, mark: px, oracle: px, mid: px, bestBid: px - 0.1, bestAsk: px + 0.1, bids: [], asks: [], fundingRate: funding, openInterest: 0, updatedAt: Date.now(),
  } : null);
  const market = { snapshot, specs: () => ({ BTC }), price: () => px };
  const feed = { ...market, start: async () => {}, stop: () => {}, candles: async () => [] };
  const v = new SimVenue(market, { wallet: `0x${Math.random().toString(16).slice(2).padEnd(40, 'a')}`, accountId: 1, token: 't', secret: 's' }, () => {});
  await v.connect();
  const hedge = new PaperHedge(feed as never);
  let hedgeDown = false;
  const order = hedge.order.bind(hedge);
  hedge.order = (o) => (hedgeDown ? Promise.reject(new Error('Hyperliquid is down')) : order(o));
  const alerts: string[] = [];
  const book = new PlanBook(upsertUser(`0x${Math.random().toString(16).slice(2).padEnd(40, '0')}`), feed as never, () => v, (_s, m) => void alerts.push(m), () => hedge);
  v.on('fill', (f) => {
    const id = book.claim(f);
    if (id != null) book.onFill(f, id);
  });
  let now = Date.now();
  const settle = async () => {
    for (let j = 0; j < 8; j++) await new Promise((r) => setImmediate(r));
  };
  const tick = async (seconds = 1) => {
    for (let i = 0; i < seconds; i++) {
      now += 1_000;
      v.checkOrders();
      await hedge.refresh();
      book.tick(now);
      await settle();
    }
  };
  return {
    v, hedge, book, tick, alerts, plan: () => book.views()[0],
    move: (to: number) => void (px = to), fund: (f: number) => void (funding = f), down: (d: boolean) => void (hedgeDown = d),
  };
}

const pair = (o: Partial<NeutralInput> = {}): NeutralInput => ({ kind: 'neutral', sym: 'BTC', bias: 'short', marginUsd: 200, leverage: 2, minAprPct: 15, exitAprPct: 0, lossLimitPct: 10, expiryHours: 168, ...o });

describe('Delta Neutral: Perpl against Hyperliquid', () => {
  it('waits for the carry, enters Perpl in chunks, hedges every fill and rests the band on both venues', async () => {
    const t = await setup();
    t.fund(HL_HOURLY); // no gap yet
    t.book.create(pair(), []);
    await t.tick(5);
    expect(t.plan().status).toBe('waiting');
    expect(t.plan().note).toMatch(/under your 15%/);
    expect(t.v.position('BTC').size).toBe(0);

    t.fund(0.0001);
    await t.tick(70); // four chunks, 15 s apart
    const p = t.plan();
    expect(p.status).toBe('open');
    expect(t.v.position('BTC').size).toBeCloseTo(-0.00666, 5); // $400 at 60k, on the shared 0.00001 grid
    expect(t.hedge.position('BTC').size).toBeCloseTo(0.00666, 5);
    expect(Math.abs(p.neutral!.deltaUsd)).toBeLessThan(1);
    expect(p.neutral!.carryAprPct).toBeCloseTo((0.0001 - HL_HOURLY) * 8760 * 100, 1);
    // The Perpl short's stop sits above, at the band's top; Hyperliquid's band rests too.
    expect(p.slPrice).toBe(p.neutral!.bandUp);
    expect(p.tpPrice).toBe(p.neutral!.bandDown);
    expect(p.neutral!.bandDown!).toBeLessThan(60_000);
    expect(p.neutral!.bandUp!).toBeGreaterThan(60_000);
    expect(p.stopOnVenue).toBe(true);
    expect(p.neutral!.hedgeStopsOnVenue).toBe(true);
  });

  it('earns funding over time and closes both legs once the carry stays under the exit rate', async () => {
    const t = await setup();
    t.book.create(pair(), []);
    await t.tick(70);
    await t.tick(3600);
    const earned = t.plan().neutral!.fundingUsd;
    // An hour of 0.00875% on about $400.
    expect(earned).toBeGreaterThan(0.03);
    expect(earned).toBeLessThan(0.04);

    t.fund(0); // Perpl now pays less than Hyperliquid: the short there pays the gap
    await t.tick(60);
    expect(t.plan().status).toBe('open'); // not before the 30 minutes
    await t.tick(30 * 60 + 10);
    const p = t.plan();
    expect(p.status).toBe('done');
    expect(p.outcome).toBe('closed');
    expect(p.note).toMatch(/Funding turned/);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.hedge.position('BTC').size).toBe(0);
  });

  it('a price move barely changes the result: the legs cancel', async () => {
    const t = await setup();
    t.book.create(pair(), []);
    await t.tick(70);
    t.move(63_000); // +5%: the Perpl short loses what the Hyperliquid long makes
    await t.tick(2);
    expect(Math.abs(t.plan().neutral!.pnlUsd)).toBeLessThan(1);
    expect(t.plan().status).toBe('open');
  });

  it('closes the other leg when one closes by itself', async () => {
    const t = await setup();
    t.book.create(pair(), []);
    await t.tick(70);
    // The user closes the Hyperliquid leg by hand.
    const hp = t.hedge.position('BTC');
    await t.hedge.order({ sym: 'BTC', buy: false, size: hp.size, leverage: 2, slippageBps: 50, reduceOnly: true });
    await t.tick(5);
    expect(t.plan().status).toBe('done');
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.alerts.some((a) => /Hyperliquid leg closed/.test(a))).toBe(true);
  });

  it('never stays one-legged: a hedge that keeps failing closes Perpl too', async () => {
    const t = await setup();
    t.down(true);
    t.book.create(pair(), []);
    await t.tick(60);
    const p = t.plan();
    expect(p.outcome).toBe('failed');
    expect(p.note).toMatch(/hedge failed/);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.alerts.some((a) => /Closing both legs/.test(a))).toBe(true);
  });

  it('Close shuts both legs and Kill takes the Hyperliquid leg with it', async () => {
    const t = await setup();
    const a = t.book.create(pair(), []);
    await t.tick(70);
    await t.book.cancel(a.id, false);
    // A second click while the pair winds down (flat, not yet ended) must not turn a close into a cancel.
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.plan().status).not.toBe('done');
    await t.book.cancel(a.id, true);
    await t.tick(5);
    expect(t.plan().status).toBe('done');
    expect(t.plan().outcome).toBe('closed');
    expect(t.plan().note).toMatch(/^Closed by you/);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.hedge.position('BTC').size).toBe(0);

    const t2 = await setup();
    t2.book.create(pair(), []);
    await t2.tick(70);
    expect(t2.hedge.position('BTC').size).toBeGreaterThan(0);
    t2.book.onKill();
    await t2.tick(1);
    expect(t2.hedge.position('BTC').size).toBe(0);
    expect(t2.plan().outcome).toBe('killed');
  });

  it('keeps every hedge order over the Hyperliquid minimum: a small pair enters in fewer chunks', async () => {
    const t = await setup();
    const fills: number[] = [];
    const order = t.hedge.order.bind(t.hedge);
    t.hedge.order = async (o) => {
      const f = await order(o);
      if (!o.reduceOnly) fills.push(f.size * f.price);
      return f;
    };
    t.book.create(pair({ marginUsd: 15 }), []); // $30 a leg: two $15 chunks, not four of $7.50
    await t.tick(40);
    expect(t.plan().status).toBe('open');
    expect(fills.length).toBe(2);
    expect(Math.min(...fills)).toBeGreaterThan(10);
    expect(t.hedge.position('BTC').size).toBeCloseTo(-t.v.position('BTC').size, 9);
    const t2 = await setup();
    expect(() => t2.book.create(pair({ marginUsd: 5 }), [])).toThrow(/Hyperliquid refuses orders under/);
  });

  it('a hedge that fails once as the last chunk lands is retried, not taken for a leg that closed', async () => {
    const t = await setup();
    t.book.create(pair({ marginUsd: 6, leverage: 2 }), []); // $12: one chunk
    await t.tick(1);
    t.down(true);
    await t.tick(3);
    t.down(false);
    await t.tick(6);
    expect(t.plan().status).toBe('open');
    expect(t.hedge.position('BTC').size).toBeCloseTo(-t.v.position('BTC').size, 9);
    expect(t.alerts.some((a) => /closed on its own/.test(a))).toBe(false);
  });

  it('a kill retries the Hyperliquid leg it could not close, then raises a critical alert', async () => {
    const t = await setup();
    t.book.create(pair(), []);
    await t.tick(70);
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    try {
      t.down(true);
      t.book.onKill();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(t.alerts.some((a) => /could not be closed/.test(a))).toBe(false); // still trying
      await vi.advanceTimersByTimeAsync(20_000);
      expect(t.alerts.some((a) => /Hyperliquid leg could not be closed \(Hyperliquid is down\)/.test(a))).toBe(true);
      expect(t.hedge.position('BTC').size).toBeGreaterThan(0);

      const t2 = await setup();
      t2.book.create(pair(), []);
      vi.useRealTimers();
      await t2.tick(70);
      vi.useFakeTimers({ toFake: ['setTimeout'] });
      t2.down(true);
      t2.book.onKill();
      await vi.advanceTimersByTimeAsync(1_000);
      t2.down(false); // Hyperliquid answers again before the next try
      await vi.advanceTimersByTimeAsync(5_000);
      expect(t2.hedge.position('BTC').size).toBe(0);
      expect(t2.alerts.some((a) => /could not be closed/.test(a))).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('refuses a pair the hedge account cannot hold', async () => {
    const t = await setup();
    expect(() => t.book.create(pair({ marginUsd: 5_000 }), [])).toThrow(/free on Hyperliquid|free in your Perpl account/);
    expect(() => t.book.create(pair({ leverage: 8 }), [])).toThrow(/Between 1x and 5x/);
    expect(() => t.book.create(pair({ exitAprPct: 20 }), [])).toThrow(/Below the entry rate/);
  });
});
