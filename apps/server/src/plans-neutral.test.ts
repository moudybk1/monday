import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BookLevel, MarketSpec, MarketSym, NeutralInput } from '@monday/core';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
const { PlanBook, neutralRates } = await import('./plans');
const { SimVenue } = await import('./venue/sim');
const { VenueHedge } = await import('./hedge/venue');
const { saveVenueKey, standDown, stillHere } = await import('./accounts');
const { upsertUser } = await import('./db');

const BTC: MarketSpec = { sym: 'BTC', marketId: 16, priceTick: 0.1, sizeStep: 0.00001, makerFeeBps: 0.45, takerFeeBps: 3.45, maxLeverage: 15, maintLeverage: 25, fundingIntervalSec: 3600 };
const ETH: MarketSpec = { ...BTC, sym: 'ETH', marketId: 32, priceTick: 0.01, sizeStep: 0.0001 };
/** Hyperliquid's resting rate: the hedge venue's funding in these tests. */
const HL_HOURLY = 0.0000125;
afterEach(() => void vi.useRealTimers());

/**
 * One market whose price and the account's venue funding (Paradex here) the test moves. The hedge leg is the user's
 * Hyperliquid account, a second simulated account priced off the same mark, traded through VenueHedge as in the server.
 */
async function setup(o: { hlBalance?: number; hedgeMaker?: MarketSym[]; day?: number } = {}) {
  let px = 60_000;
  let funding = 0.0001; // per hour on Perpl: shorts there earn 0.01%, about 77% a year over Hyperliquid's rate
  let day = o.day ?? 0.0001; // what that rate averaged over the last 24 hours
  let hedgeAsks: BookLevel[] | null = null; // the hedge venue's own asks, once a test sets them
  // ETH sits still at 3000: a second market for a second pair.
  const snapshot = (sym: MarketSym) => {
    const m = sym === 'BTC' ? px : sym === 'ETH' ? 3_000 : null;
    return m == null ? null : {
      sym, mark: m, oracle: m, mid: m, bestBid: m - 0.1, bestAsk: m + 0.1, bids: [{ price: m - 0.1, size: 1e6 }], asks: [{ price: m + 0.1, size: 1e6 }], fundingRate: funding, openInterest: 0, updatedAt: Date.now(),
    };
  };
  const market = { snapshot, specs: () => ({ BTC, ETH }), price: (sym: MarketSym) => snapshot(sym)?.mark ?? px };
  const feed = { ...market, start: async () => {}, stop: () => {}, candles: async () => [], fundingDay: async () => [day] };
  const v = new SimVenue(market, { wallet: `0x${Math.random().toString(16).slice(2).padEnd(40, 'a')}`, accountId: 1, token: 't', secret: 's' }, () => {});
  await v.connect();
  const hedgeSnap = (sym: MarketSym) => {
    const s = snapshot(sym);
    return s && { ...s, fundingRate: HL_HOURLY, asks: hedgeAsks ?? s.asks };
  };
  const hedgeMarket = { snapshot: hedgeSnap, specs: () => ({ BTC: { ...BTC, minNotionalUsd: 10 }, ETH: { ...ETH, minNotionalUsd: 10 } }), price: (sym: MarketSym) => hedgeSnap(sym)?.mark ?? px };
  const hedgeFeed = { ...hedgeMarket, start: async () => {}, stop: () => {}, candles: async () => [], fundingDay: async () => [HL_HOURLY] };
  const hv = new SimVenue(hedgeMarket, { wallet: `0x${Math.random().toString(16).slice(2).padEnd(40, 'b')}`, accountId: 2, token: 't', secret: 's' }, () => {},
    o.hlBalance == null ? undefined : { load: () => ({ balance: o.hlBalance!, positions: {} }), save: () => {}, saveOrders: () => {} });
  await hv.connect();
  const hedgeRunner = {
    venueId: 'hyperliquid' as const, feed: hedgeFeed as never, tradingSession: async () => hv as never, sessionNow: () => hv as never, sessionUp: () => hv.connected(),
    foreign: () => {},
    makerMarkets: () => o.hedgeMaker ?? [], plans: { markets: () => [] as MarketSym[] } as never,
    // As the account's runner counts it: the balance less the margin its positions hold (at 2x, the pairs' leverage).
    freeUsd: () => hv.account().balanceUsd - (['BTC', 'ETH'] as const).reduce((a, s) => a + (Math.abs(hv.position(s).size) * (hedgeSnap(s)?.mark ?? 0)) / 2, 0),
  };
  const hedge = new VenueHedge(hedgeRunner, true, 0);
  let hedgeDown = false;
  const order = hedge.order.bind(hedge);
  hedge.order = (o) => (hedgeDown ? Promise.reject(new Error('Hyperliquid is down')) : order(o));
  const alerts: string[] = [];
  const uid = saveVenueKey(upsertUser(`0x${Math.random().toString(16).slice(2).padEnd(40, '0')}`), 'paradex', 'paper', { wallet: '0x1', accountId: 1, token: 't', secret: 's' });
  const open = () => new PlanBook(uid, feed as never, () => v, (_s, m) => void alerts.push(m), (venue) => (venue === 'hyperliquid' ? hedge : null), 'paradex');
  let book = open();
  v.on('fill', (f) => {
    const id = book.claim(f);
    if (id != null) book.onFill(f, id);
  });
  let there = 0; // as the account's runner there hands them on
  hv.on('fill', (f) => {
    const d = f.side === 'bid' ? f.size : -f.size;
    book.onHedgeFill('hyperliquid', f, there * d < 0, false);
    there += d;
  });
  let now = Date.now();
  const settle = async () => {
    for (let j = 0; j < 8; j++) await new Promise((r) => setImmediate(r));
  };
  const tick = async (seconds = 1) => {
    for (let i = 0; i < seconds; i++) {
      now += 1_000;
      v.checkOrders();
      hv.checkOrders();
      await hedge.refresh();
      book.tick(now);
      await settle();
    }
  };
  return {
    v, hedge, tick, alerts, plan: () => book.views()[0],
    get book() { return book; },
    /** The server was gone for two hours, and starts again. */
    away: () => {
      stillHere(now);
      now += 2 * 3_600_000;
      standDown(now);
      book = open();
    },
    move: (to: number) => void (px = to), fund: (f: number) => void (funding = f), down: (d: boolean) => void (hedgeDown = d),
    average: (f: number) => void (day = f), asks: (a: BookLevel[]) => void (hedgeAsks = a),
  };
}

const pair = (o: Partial<NeutralInput> = {}): NeutralInput => ({ kind: 'neutral', sym: 'BTC', bias: 'short', marginUsd: 200, leverage: 2, minAprPct: 15, exitAprPct: 0, lossLimitPct: 10, expiryHours: 168, hedgeVenue: 'hyperliquid', ...o });

describe('Delta Neutral: Paradex against Hyperliquid', () => {
  it('after a long absence of the server a waiting pair ends, and one still entering keeps what is in, hedged, and adds nothing', async () => {
    const w = await setup();
    w.fund(HL_HOURLY);
    w.book.create(pair(), []);
    await w.tick(3);
    w.away();
    w.fund(0.0001);
    await w.tick(30);
    expect(w.plan()).toMatchObject({ status: 'done', outcome: 'cancelled' });
    expect(w.v.position('BTC').size).toBe(0);

    const t = await setup();
    t.book.create(pair(), []);
    await t.tick(20); // two chunks of four
    const held = t.v.position('BTC').size;
    expect(held).toBeLessThan(0);
    expect(t.plan().status).toBe('entering');
    t.away();
    await t.tick(70);
    expect(t.plan().status).toBe('open');
    expect(t.v.position('BTC').size).toBe(held);
    expect(t.hedge.position('BTC').size).toBeCloseTo(-held, 8);
  });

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

  it('does not enter on a rate that only just spiked: the last 24 hours must have averaged the minimum too', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t = await setup({ day: HL_HOURLY }); // the gap opened within the hour
    t.book.create(pair(), []);
    await t.tick(30);
    expect(t.plan().status).toBe('waiting');
    expect(t.plan().note).toMatch(/earns 76\.7% a year now but averaged 0\.0% over the last 24 hours, under your 15%/);
    expect(t.v.position('BTC').size).toBe(0);
    t.average(NaN); // the venue's history cannot be read: wait rather than enter on the rate now
    vi.setSystemTime(Date.now() + 15 * 60_000); // read again every 15 minutes
    await t.tick(3);
    expect(t.plan().note).toMatch(/Waiting for the last 24 hours of funding on Paradex and Hyperliquid/);
    t.average(0.0001);
    vi.setSystemTime(Date.now() + 60_000); // and a minute after a read that failed
    await t.tick(3);
    expect(t.plan().status).toBe('entering');
    expect(t.v.position('BTC').size).toBeLessThan(0);
  });

  it('does not begin while a book is too thin for a chunk', async () => {
    const t = await setup();
    const thin = [{ price: 60_000.1, size: 0.001 }, { price: 60_600, size: 5 }]; // $60 in reach, the rest 1% away
    t.asks(thin);
    expect(() => t.book.create(pair(), [])).toThrow(/Hyperliquid has only \$60\.00 of BTC within 0\.3% of its price, and each order there would be \$99\.90/);
    t.asks([{ price: 60_000.1, size: 1 }, ...thin.slice(1)]);
    t.fund(HL_HOURLY);
    t.book.create(pair(), []);
    await t.tick(2);
    t.asks(thin); // it thinned out while the pair waited for its rate
    t.fund(0.0001);
    await t.tick(20);
    expect(t.plan().status).toBe('waiting');
    expect(t.plan().note).toMatch(/^Waiting: Hyperliquid has only \$60\.00 of BTC/);
    expect(t.v.position('BTC').size).toBe(0);
    t.asks([{ price: 60_000.1, size: 1 }, ...thin.slice(1)]);
    await t.tick(3);
    t.asks(thin); // once begun it carries on: a pair half in has no band resting yet
    await t.tick(70);
    expect(t.plan().status).toBe('open');
  });

  it('the setup page suggests the side that earned over the last 24 hours, not the one the rate now favours', async () => {
    const at = (now: number, day: number) => ({ snapshot: () => ({ mark: 100, mid: 100, fundingRate: now, updatedAt: Date.now(), bids: [], asks: [] }), specs: () => ({ BTC }), fundingDay: async () => [day] }) as never;
    const r = (await neutralRates(at(0.0001, 0.00001), at(0.00002, 0.00005))).find((x) => x.sym === 'BTC')!;
    expect(r.shortAprPct).toBeGreaterThan(0);
    expect(r.best).toBe('long');
    expect(r).toMatchObject({ venueDayHourly: 0.00001, hedge: { fundingDayHourly: 0.00005 } });
  });

  it('lists every market both venues have, and reads the averages of the core ones and the one picked only', async () => {
    const read = new Set<string>();
    const feed = () => ({
      snapshot: (sym: string) => (sym === 'WIF' ? null : { mark: 100, mid: 100, fundingRate: 0.0001, updatedAt: Date.now(), bids: [], asks: [] }),
      specs: () => ({ BTC, WIF: BTC, DOGE2: BTC }), fundingDay: async (sym: string) => (read.add(sym), [0.0001]),
    }) as never;
    const [a, b] = [feed(), feed()];
    const rows = await neutralRates(a, b, 'DOGE2');
    expect(rows.map((r) => r.sym)).toEqual(['BTC', 'WIF', 'DOGE2']);
    expect([...read].sort()).toEqual(['BTC', 'DOGE2']);
    expect(rows[1]).toMatchObject({ venueDayHourly: null, best: null }); // listed, but nothing has read its book yet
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
    await t2.tick(5);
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
    expect(() => t2.book.create(pair({ marginUsd: 5 }), [])).toThrow(/The venues refuse orders under/);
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

  it('a kill keeps the pair closing until the Hyperliquid leg is flat, and says so once it cannot close it', async () => {
    const t = await setup();
    t.book.create(pair(), []);
    await t.tick(70);
    t.down(true);
    t.book.onKill();
    await t.tick(4);
    expect(t.plan().status).not.toBe('done'); // saved as closing: a restart would finish it
    expect(t.alerts.some((a) => /could not be closed/.test(a))).toBe(false); // still trying
    await t.tick(20);
    expect(t.alerts.filter((a) => /Hyperliquid leg could not be closed after 5 tries \(Hyperliquid is down\)/.test(a)).length).toBe(1);
    expect(t.hedge.position('BTC').size).toBeGreaterThan(0);
    t.down(false);
    await t.tick(5);
    expect(t.hedge.position('BTC').size).toBe(0);
    expect(t.plan().outcome).toBe('killed');
  });

  it('with Hyperliquid prices stale, an open pair still closes at its band and on Close', async () => {
    for (const how of ['band', 'close'] as const) {
      const t = await setup();
      const a = t.book.create(pair(), []);
      await t.tick(70);
      const market = t.hedge.market.bind(t.hedge);
      t.hedge.market = (sym, maxAgeMs) => (maxAgeMs === Infinity ? market(sym) : null); // the 20 s poll has failed for minutes
      await t.tick(2);
      expect(t.plan().status).toBe('open');
      expect(t.plan().note).toMatch(/stale/);
      if (how === 'band') {
        // Both legs at Perpl's price: a 5% move nets out and keeps the pair open; the band still closes it.
        t.move(63_000);
        await t.tick(2);
        expect(t.plan().status).toBe('open');
        t.move(t.plan().neutral!.bandUp! + 100);
      } else await t.book.cancel(a.id, true);
      await t.tick(8);
      expect(t.plan().status).toBe('done');
      expect(t.v.position('BTC').size).toBe(0);
      expect(t.hedge.position('BTC').size).toBe(0);
    }
  });

  it('counts the Hyperliquid legs for the loss limit: a pair moved by the price nets out', async () => {
    const t = await setup();
    t.book.create(pair(), []);
    await t.tick(70);
    const perplU = () => {
      const pos = t.v.position('BTC');
      return pos.size * (63_000 - pos.entryPrice);
    };
    t.move(63_000);
    await t.tick(1);
    expect(perplU()).toBeLessThan(-15); // the Perpl short lost about $20
    expect(Math.abs(perplU() + t.book.hedgeBookedSince(0) + t.book.hedgeUnrealizedUsd())).toBeLessThan(1);
  });

  it('Close while a hedge is in flight waits for it, then closes what it left', async () => {
    const t = await setup();
    const a = t.book.create(pair(), []);
    await t.tick(70);
    let release!: () => void;
    const order = t.hedge.order.bind(t.hedge);
    const sent: boolean[] = [];
    t.hedge.order = async (o) => {
      sent.push(Boolean(o.reduceOnly));
      if (!o.reduceOnly) await new Promise<void>((r) => (release = r));
      return order(o);
    };
    // A Perpl top-up fills; its hedge goes out and hangs.
    await t.v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.001, leverage: 2, slippageBps: 50 });
    await t.tick(1);
    expect(sent).toEqual([false]);
    await t.book.cancel(a.id, true);
    expect(sent).toEqual([false]); // no close sent alongside the order in flight
    release();
    await t.tick(10);
    expect(t.plan().status).toBe('done');
    expect(t.plan().outcome).toBe('closed');
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.hedge.position('BTC').size).toBe(0);
  });

  it('a pair still entering keeps the Hyperliquid margin it has yet to take', async () => {
    const t = await setup({ hlBalance: 600 });
    t.book.create(pair({ marginUsd: 300 }), []); // $600 a leg, four $150 chunks
    await t.tick(3); // the averages read, then one chunk in and hedged: about $75 of margin taken, $225 still to come
    expect(t.plan().status).toBe('entering');
    expect(t.hedge.position('BTC').size).not.toBe(0);
    expect(() => t.book.create(pair({ sym: 'ETH', marginUsd: 320 }), [])).toThrow(/free on Hyperliquid/);
    expect(t.book.create(pair({ sym: 'ETH', marginUsd: 290 }), []).status).not.toBe('done');
  });

  it('Kill ends a scheduled pair at once, with nothing sent on either venue', async () => {
    const t = await setup();
    t.book.create(pair({ startAt: Date.now() + 60 * 60_000 }), []);
    await t.tick(2);
    t.book.onKill();
    expect(t.plan()).toMatchObject({ status: 'done', outcome: 'killed', note: 'Kill ended it before it started.' });
  });

  it('refuses a pair the hedge account cannot hold', async () => {
    const t = await setup();
    expect(() => t.book.create(pair({ marginUsd: 5_000 }), [])).toThrow(/free on Hyperliquid|free in your account/);
    expect(() => t.book.create(pair({ leverage: 8 }), [])).toThrow(/Between 1x and 5x/);
    expect(() => t.book.create(pair({ exitAprPct: 20 }), [])).toThrow(/Below the entry rate/);
  });
});

describe('the hedge account', () => {
  it('refuses a pair whose leg market the market maker trades on the hedge account', async () => {
    const t = await setup({ hedgeMaker: ['BTC'] });
    expect(() => t.book.create(pair(), [])).toThrow(/market maker trades BTC on your Hyperliquid account/);
    expect(() => t.book.create(pair({ sym: 'ETH' }), [])).not.toThrow();
  });
});
