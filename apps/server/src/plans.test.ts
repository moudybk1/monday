import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { exitSchedule, planProblems, sliceWeights, type Bar, type MarketSpec, type MarketSym, type PlanInput, type TradeInput, type TwapInput } from '@monday/core';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
const { PlanBook } = await import('./plans');
const { SimVenue } = await import('./venue/sim');
const { VenueError } = await import('./venue/types');
const { saveVenueKey, standDown, stillHere } = await import('./accounts');
const { db, upsertUser } = await import('./db');
const { config } = await import('./config');

const BTC: MarketSpec = { sym: 'BTC', marketId: 16, priceTick: 0.1, sizeStep: 0.00001, makerFeeBps: 0.45, takerFeeBps: 3.45, maxLeverage: 15, maintLeverage: 25 };
const line = (from: number, step: number, n: number) => Array.from({ length: n }, (_, i) => from + step * i);

/** Bars of `res` seconds ending with the last one closed before `to`; each opens at the previous close and wicks `wick` each way. */
function series(res: number, to: number, closes: number[], wick = 0.3): Bar[] {
  const ms = res * 1000;
  const last = Math.floor(to / ms) * ms - ms;
  return closes.map((c, i) => {
    const o = i ? closes[i - 1] : c;
    return { t: last - (closes.length - 1 - i) * ms, o, h: Math.max(o, c) + wick, l: Math.min(o, c) - wick, c };
  });
}

/**
 * One market whose price the test moves; the book is a tick either side of it. D1 and H4 trend as `htf` says; the
 * trigger timeframe rose and then fell fourteen bars in a row, so it closes far under its 20-bar average: a dip to buy with the trend,
 * on 5m bars about 0.1% wide, wide enough for a target to clear the fees. `k` scales the bars.
 */
function world(start = 60_000, htf: 'up' | 'down' | 'mixed' = 'up', k = 40) {
  let px = start;
  const snapshot = (sym: MarketSym) => (sym === 'BTC' ? {
    sym, mark: px, oracle: px, mid: px, bestBid: px - 0.1, bestAsk: px + 0.1, bids: [], asks: [], fundingRate: 0, openInterest: 0, updatedAt: Date.now(),
  } : null);
  const dip = [...line(start - 11 * k, 0.5 * k, 50), ...line(start + 13 * k, -k, 14)];
  const candles = async (_sym: MarketSym, _from: number, to: number, res = 60) => {
    if (res === 86_400) return series(res, to, htf === 'down' ? line(70_000, -150, 60) : line(50_000, 150, 60));
    if (res === 14_400) return series(res, to, htf === 'up' ? line(55_000, 80, 60) : line(65_000, -80, 60));
    return series(res, to, dip, 0.3 * k);
  };
  const market = { snapshot, specs: () => ({ BTC }), price: () => px };
  const feed = { ...market, start: async () => {}, stop: () => {}, candles };
  return { market, feed, move: (to: number) => void (px = to) };
}

async function setup(start?: number, htf?: 'up' | 'down' | 'mixed', k?: number) {
  const w = world(start, htf, k);
  const v = new SimVenue(w.market, { wallet: `0x${Math.random().toString(16).slice(2).padEnd(40, 'a')}`, accountId: 1, token: 't', secret: 's' }, () => {});
  await v.connect();
  const alerts: string[] = [];
  /** The alerts that go out to the user: not the ones about what they have just done themselves. */
  const told: string[] = [];
  /** Markets a TWAP left flat after closing a position no plan held. */
  const flat: string[] = [];
  const uid = saveVenueKey(upsertUser(`0x${Math.random().toString(16).slice(2).padEnd(40, '0')}`), 'hyperliquid', 'paper', { wallet: '0x1', accountId: 1, token: 't', secret: 's' });
  const open = () => new PlanBook(uid, w.feed as never, () => v, (_s, m, how) => {
    alerts.push(m);
    if (how !== 'quiet') told.push(m);
  }, undefined, undefined, (sym) => void flat.push(sym));
  let book = open();
  /** Orders placed by hand, by key: their fills are the Trade tab's. */
  const hand = new Set<string>();
  v.on('fill', (f) => {
    const id = book.claim(f, f.orderKey != null && hand.has(f.orderKey));
    if (id != null) book.onFill(f, id);
  });
  let now = Date.now();
  const settle = async () => {
    for (let j = 0; j < 8; j++) await new Promise((r) => setImmediate(r));
  };
  /** Seconds of the world: the venue checks its orders, the plans step, pending requests settle. */
  const tick = async (seconds = 1) => {
    for (let i = 0; i < seconds; i++) {
      now += 1_000;
      if (vi.isFakeTimers()) vi.setSystemTime(now); // a plan started mid-test starts at the world's time, not the machine's
      v.checkOrders();
      book.tick(now);
      await settle();
    }
  };
  const create = async (p: PlanInput) => {
    const view = book.create(p, []);
    await settle();
    return view;
  };
  return {
    ...w, v, uid, tick, create, settle, alerts, told, flat, hand, plan: () => book.views()[0], at: () => now,
    get book() { return book; },
    /** The process starts again: the plans come back from the database, the venue's account as it was. */
    restart: () => void (book = open()),
    /** The server was gone for `hours`, and starts again: whether it did not simply carry on with this account. */
    away: (hours: number) => {
      stillHere(now);
      now += hours * 3_600_000;
      const changed = standDown(now).includes(uid);
      book = open();
      return changed;
    },
  };
}

/** The simulator's resting limit orders (its order map is private). */
const resting = (t: { v: unknown }) => [...(t.v as { orders: Map<string, { o: { sym: string; price?: number } }> }).orders.values()].map((x) => x.o).filter((o) => o.sym === 'BTC' && o.price != null);

/** Not every exchange drops a reduce-only order once its position is gone, as the simulator does: from here on it keeps them. */
const keepCloses = (t: { v: unknown }) => void Object.assign(t.v as object, { closes: () => true });

const trade = (o: Partial<TradeInput> = {}): TradeInput => ({ kind: 'trade', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, frame: '15m', lossLimitPct: 20, profitTargetPct: 30, expiryHours: 24, ...o });

describe('Agentic Trade: a scalping session', () => {
  it('reads D1 and H4, buys the dip at market on the trigger, protects the fill, and books the scalp at its target', async () => {
    const t = await setup();
    await t.create(trade());
    await t.tick(5); // read the higher timeframes, then the trigger bar; the entry is taken at the ask
    let p = t.plan();
    expect(p.scalp).toMatchObject({ d1: 'bullish', h4: 'bullish', market: 'bullish', mode: 'follow' });
    expect(p.scalp!.why).toMatch(/a dip in an uptrend/);
    expect(p.status).toBe('open');
    expect(p.avgEntry).toBe(60_000.1);
    expect(t.v.position('BTC').size).toBeCloseTo(0.00833, 8); // $500 at 60,000.1
    expect(p.stopOnVenue && p.takeOnVenue).toBe(true);
    // Two ranges up, two down; each rounded to the 0.1 tick on its own.
    expect(p.tpPrice! - p.avgEntry!).toBeGreaterThan(100);
    expect(Math.abs(p.tpPrice! - p.avgEntry! - (p.avgEntry! - p.slPrice!))).toBeLessThanOrEqual(0.15);
    t.move(p.tpPrice! + 0.5);
    await t.tick(3);
    p = t.plan();
    expect(t.v.position('BTC').size).toBe(0);
    expect(p.scalp).toMatchObject({ scalps: 1, wins: 1, losses: 0 });
    expect(p.status).toBe('waiting'); // and goes on to the next setup
    expect(p.scalp!.sessionPnl).toBeGreaterThan(0);
  });

  it('ends the session once its loss reaches the share of the margin set', async () => {
    const t = await setup();
    await t.create(trade({ leverage: 15, lossLimitPct: 1 })); // $1 of a $100 margin
    await t.tick(5);
    expect(t.v.position('BTC').size).toBeGreaterThan(0);
    expect(t.v.position('BTC').size).toBeLessThan(0.02); // cut down so its stop costs no more than the $1
    t.move(59_650); // a gap through the stop
    await t.tick(6);
    const p = t.plan();
    expect(t.v.position('BTC').size).toBe(0);
    expect(p).toMatchObject({ status: 'done', outcome: 'stop_loss' });
    expect(p.note).toMatch(/Session loss limit reached/);
  });

  it('waits while D1 and H4 disagree, and while both run against the side', async () => {
    const mixed = await setup(60_000, 'mixed');
    await mixed.create(trade());
    await mixed.tick(5);
    expect(mixed.plan().note).toMatch(/waiting until both point up, your side/);
    expect(mixed.plan().status).toBe('waiting');
    const counter = await setup(60_000, 'down');
    await counter.create(trade());
    await counter.tick(5);
    expect(counter.plan().scalp?.mode).toBe('counter');
    expect(counter.plan().status).toBe('waiting'); // a long against D1 and H4 is not taken, however deep the dip
    expect(counter.v.position('BTC').size).toBe(0);
  });

  it('Stop takes no new scalp but lets the open one run to its exit; Close closes it now', async () => {
    const t = await setup();
    const a = await t.create(trade());
    await t.tick(5);
    await t.book.cancel(a.id, false);
    await t.tick(2);
    expect(t.v.position('BTC').size).toBeGreaterThan(0); // still open, still protected
    expect(t.plan().stopOnVenue).toBe(true);
    t.move(t.plan().tpPrice! + 0.5);
    await t.tick(4);
    expect(t.plan()).toMatchObject({ status: 'done', outcome: 'cancelled' });
    const u = await setup();
    const b = await u.create(trade());
    await u.tick(5);
    const closes: string[] = [];
    const send = u.v.placeOrder.bind(u.v);
    u.v.placeOrder = async (o) => {
      const key = await send(o);
      if (o.close && key) closes.push(key);
      return key;
    };
    await u.book.cancel(b.id, true);
    await u.tick(4);
    expect(u.v.position('BTC').size).toBe(0);
    expect(u.plan()).toMatchObject({ status: 'done', outcome: 'closed' });
    // A fill of the closing order that lands after the plan has ended is still the plan's, by its key (never the market
    // maker's): ETH, so only the key can match.
    expect(closes.length).toBeGreaterThan(0);
    expect(u.book.claim({ sym: 'ETH', orderKey: closes[0] } as never)).toBe(b.id);
  });

  it('a Stop or a Pause while the bars are on their way starts no scalp', async () => {
    for (const how of ['stop', 'pause'] as const) {
      const t = await setup();
      const candles = t.feed.candles;
      let go = () => {};
      t.feed.candles = async (sym, from, to, res) => {
        const bars = await candles(sym, from, to, res);
        if (res === 900) await new Promise<void>((r) => (go = r)); // the trigger timeframe answers late
        return bars;
      };
      const { id } = await t.create(trade());
      await t.tick(3);
      if (how === 'stop') await t.book.cancel(id, false);
      else t.book.pause(id);
      go();
      await t.settle();
      expect([how, t.v.position('BTC').size]).toEqual([how, 0]);
    }
  });

  it('skips a setup whose target would not clear the fees', async () => {
    const t = await setup(60_000, 'up', 1); // the same pattern on bars 40 times smaller: a 0.008% target
    await t.create(trade());
    await t.tick(3);
    expect(t.plan().status).toBe('waiting');
    expect(t.plan().note).toMatch(/does not clear .* of fees 3 times/);
  });

  it('places the stop loss again when it disappears from the book', async () => {
    const t = await setup();
    await t.create(trade());
    await t.tick(5);
    await t.v.cancelAll(false); // someone pulled every order on the account
    expect(t.plan().stopOnVenue).toBe(false);
    await t.tick(3);
    expect(t.plan().stopOnVenue).toBe(true);
  });
});

describe('TWAP', () => {
  const twap = (o: Partial<TwapInput> = {}): TwapInput => ({ kind: 'twap', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, durationMin: 5, slices: 5, style: 'aggressive', limitPrice: null, stopLossPct: 2, takeProfitPct: null, ...o });

  it('buys in slices on the schedule and protects the position from the first fill', async () => {
    const t = await setup();
    await t.create(twap());
    await t.tick(2);
    const first = t.v.position('BTC').size;
    expect(first).toBeGreaterThan(0);
    expect(first).toBeLessThan(0.00833);
    expect(t.plan().stopOnVenue).toBe(true);
    await t.tick(5 * 60);
    const p = t.plan();
    expect(p.status).toBe('open');
    expect(p.twap?.slicesDone).toBe(5);
    expect(t.v.position('BTC').size).toBeCloseTo(0.00833, 8);
    expect(p.slPrice).toBe(58_800); // from the arrival price
  });

  it('cancelled while its first maker slice is on its way, it takes that order off once it rests', async () => {
    const t = await setup();
    const send = t.v.placeOrder.bind(t.v);
    let answer = () => {};
    t.v.placeOrder = async (o) => {
      const key = await send(o);
      await new Promise<void>((r) => (answer = r));
      return key;
    };
    const { id } = await t.create(twap({ style: 'passive', passivenessBps: 10 }));
    expect(await t.book.cancel(id, false)).toMatchObject({ status: 'open', note: expect.stringMatching(/^Cancelling/) });
    t.v.placeOrder = send;
    answer();
    await t.settle();
    await t.tick(10);
    expect(resting(t)).toEqual([]);
    expect(t.plan()).toMatchObject({ status: 'done', outcome: 'cancelled', note: 'Cancelled before anything filled.' });
  });

  it('a slice that takes pays the discretion at most, however far away the limit is', async () => {
    for (const [limitPrice, price] of [[63_000, 60_060.1], [60_020, 60_020]]) {
      const t = await setup();
      const send = t.v.placeOrder.bind(t.v);
      const sent: (number | undefined)[] = [];
      t.v.placeOrder = (o) => (o.close || sent.push(o.price), send(o));
      await t.create(twap({ limitPrice, discretionBps: 10 })); // the best ask is 60,000.1
      expect(sent).toEqual([price]); // the exchanges bound an order by its price alone
    }
    // Nor is a maker's quote taken past it.
    const t = await setup();
    const v = t.v as unknown as Record<string, unknown>;
    let taken = 0;
    v.requestQuotes = async (r: { size: number }) => [{ id: 'q', price: 62_000, size: r.size, expiresAt: Date.now() + 5_000 }];
    v.acceptQuote = async () => { taken++; throw new VenueError('rejected', 'no'); };
    await t.create(twap({ limitPrice: 63_000, discretionBps: 10, otcAboveUsd: 1 }));
    await t.tick(3);
    expect([taken, t.v.position('BTC').size > 0]).toEqual([0, true]); // the slice went to the book
  });

  it('closing mid-way stops the slices and ends the plan once flat', async () => {
    const t = await setup();
    const w = await t.create(twap({ durationMin: 10, slices: 5 }));
    await t.tick(3);
    expect(t.v.position('BTC').size).toBeGreaterThan(0);
    await t.book.cancel(w.id, true);
    await t.tick(3);
    expect(t.plan()).toMatchObject({ status: 'done', outcome: 'closed' });
    await t.tick(10 * 60);
    expect(t.v.position('BTC').size).toBe(0); // no slice after the close
  });

  it('skips slices past the limit price and stops entering when the stop loss closes the position', async () => {
    const t = await setup();
    await t.create(twap({ limitPrice: 59_000 }));
    await t.tick(70);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.plan().note).toMatch(/past your limit/);
    const u = await setup();
    await u.create(twap({ durationMin: 10, slices: 5 }));
    await u.tick(3);
    u.move(58_000);
    await u.tick(3);
    expect(u.plan()).toMatchObject({ status: 'done', outcome: 'stop_loss' });
    await u.tick(10 * 60);
    expect(u.v.position('BTC').size).toBe(0); // no more slices after the stop
  });

  it('ends as failed, with a time and a reason, when every slice passed and nothing filled', async () => {
    const t = await setup();
    await t.create(twap({ limitPrice: 59_000 }));
    await t.tick(6 * 60);
    const p = t.plan();
    expect(p).toMatchObject({ status: 'done', outcome: 'failed' });
    expect(p.endedAt).not.toBeNull();
    expect(p.note).toMatch(/Nothing filled/);
    expect(t.alerts.some((a) => /Nothing filled/.test(a))).toBe(true);
  });

  it('a target schedule places little early and most around its target', async () => {
    const t = await setup();
    await t.create(twap({ durationMin: 10, slices: 10, trajectory: 'target', targetPct: 80 }));
    await t.tick(4 * 60);
    expect(t.v.position('BTC').size).toBeLessThan(0.00833 * 0.05); // the first four slices sit in the bell's far tail
    await t.tick(7 * 60);
    expect(t.plan().status).toBe('open');
    expect(t.v.position('BTC').size).toBeCloseTo(0.00833, 8);
    expect(t.plan().twap?.trajectory).toBe('target');
  });

  it('a front-loaded schedule takes more in its first slice than an even one', async () => {
    const even = await setup();
    const front = await setup();
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.5); // no jitter
    try {
      await even.create(twap({ durationMin: 10, slices: 10 }));
      await even.tick(2);
      await front.create(twap({ durationMin: 10, slices: 10, tilt: 1 }));
      await front.tick(2);
      expect(front.v.position('BTC').size).toBeGreaterThan(even.v.position('BTC').size * 1.7);
    } finally {
      random.mockRestore();
    }
  });

  it('pauses outside the limit instead of skipping, and runs every slice once the price is back', async () => {
    const t = await setup();
    await t.create(twap({ limitPrice: 59_000, oolPause: true }));
    await t.tick(10 * 60);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.plan()).toMatchObject({ status: 'entering' });
    expect(t.plan().twap).toMatchObject({ paused: true, slicesDone: 0 });
    expect(t.plan().note).toMatch(/Paused/);
    t.move(58_900);
    await t.tick(6 * 60);
    const p = t.plan();
    expect(p.twap).toMatchObject({ paused: false, slicesDone: 5 });
    expect(p.twap!.pausedMs).toBeGreaterThan(9 * 60_000);
    expect(t.v.position('BTC').size).toBeCloseTo(0.00833, 8);
  });

  it('shows at most the clip as a resting order', async () => {
    const t = await setup();
    await t.create(twap({ style: 'passive', durationMin: 5, slices: 2, clipUsd: 50 }));
    await t.tick(2);
    const rests = [...(t.v as unknown as { orders: Map<string, { o: { size: number; price?: number; trigger?: unknown } }> }).orders.values()].filter(({ o }) => !o.trigger);
    expect(rests).toHaveLength(1);
    expect(rests[0].o.size * rests[0].o.price!).toBeLessThanOrEqual(50);
    expect(rests[0].o.size * rests[0].o.price!).toBeGreaterThan(40);
  });

  it('holds each slice to the participation limit when the market reports volume', async () => {
    const t = await setup();
    // $60k an hour: one minute's slice may take 1% of $1,000, about $10 against a $100 slice.
    const hourly = Array.from({ length: 168 }, (_, i) => ({ t: Math.floor(Date.now() / 3_600_000) * 3_600_000 - (168 - i) * 3_600_000, o: 60_000, h: 60_000, l: 60_000, c: 60_000, v: 60_000 }));
    (t.feed as { candles: unknown }).candles = async () => hourly;
    await t.create(twap({ durationMin: 5, slices: 5, povLimitPct: 1 }));
    await t.tick(3);
    const first = t.v.position('BTC').size * 60_000;
    expect(first).toBeGreaterThan(5);
    expect(first).toBeLessThan(15);
    expect(t.plan().note).toMatch(/1% of the market's usual volume/);
  });

  it('measures the entry against the arrival price, its fees and the market VWAP once entering ends', async () => {
    const t = await setup();
    await t.create(twap());
    await t.tick(5 * 60 + 70);
    const x = t.plan().twap!.exec!;
    expect(Math.abs(x.arrivalBps)).toBeLessThan(1); // the touch is a tick from the mark
    expect(x.feeBps).toBeCloseTo(3.45, 1); // aggressive: taker fees
    expect(x.moveBps).toBe(0);
    await t.tick(70);
    const y = t.plan().twap!.exec!;
    expect(y.marketVwap).not.toBeNull();
    expect(y.vwapByVolume).toBe(false); // the test bars carry no volume
    expect(y.vwapBps).not.toBeNull();
  });

  const resting = (t: Awaited<ReturnType<typeof setup>>) => [...(t.v as unknown as { orders: Map<string, { o: { price?: number; trigger?: { price: number } } }> }).orders.values()].map(({ o }) => o);

  it('a pause holds the schedule and enters nothing; resume runs every slice and adds the time paused', async () => {
    const t = await setup();
    const w = await t.create(twap());
    await t.tick(2);
    const held = t.v.position('BTC').size;
    expect(held).toBeGreaterThan(0);
    t.book.pause(w.id, t.at());
    await t.tick(10 * 60);
    expect(t.v.position('BTC').size).toBe(held);
    expect(t.plan()).toMatchObject({ status: 'entering', stopOnVenue: true });
    expect(t.plan().twap).toMatchObject({ paused: true, pausedByUser: true, slicesDone: 1, nextAt: null });
    expect(t.plan().note).toMatch(/Paused by you/);
    t.book.resume(w.id, t.at());
    await t.tick(6 * 60);
    const p = t.plan();
    expect(p.status).toBe('open');
    expect(p.twap).toMatchObject({ paused: false, pausedByUser: false, slicesDone: 5 });
    expect(p.twap!.pausedMs).toBeGreaterThan(9 * 60_000);
    expect(t.v.position('BTC').size).toBeCloseTo(0.00833, 8);
    // The price never moved, so the entry cost the same against where it ended as against where it started.
    expect(p.twap!.exec!.departureBps).toBeCloseTo(p.twap!.exec!.arrivalBps, 6);
    expect(() => t.book.pause(w.id)).toThrow(/still entering/);
  });

  it('a pause pulls the working order, and resume puts the slice it cut short back at once', async () => {
    const t = await setup();
    // A limit one tick under the mark keeps the maker order resting: the simulated venue fills a bid the mark reaches.
    const w = await t.create(twap({ style: 'passive', durationMin: 5, slices: 2, limitPrice: 59_999.9 }));
    await t.tick(2);
    const entries = () => resting(t).filter((o) => !o.trigger);
    expect(entries()).toHaveLength(1);
    t.book.pause(w.id, t.at());
    await t.tick(30);
    expect(entries()).toHaveLength(0);
    t.book.resume(w.id, t.at());
    await t.tick(2);
    expect(entries()).toHaveLength(1);
    expect(t.plan().twap).toMatchObject({ paused: false, slicesDone: 0 });
  });

  it('amending moves the stop and the target that rest on the exchange, and refuses what would fire at once', async () => {
    const t = await setup();
    const w = await t.create(twap());
    await t.tick(2);
    expect(t.plan().slPrice).toBe(58_800);
    await t.book.amend(w.id, { stopLossPct: 1, takeProfitPct: 3 });
    await t.tick(2);
    expect(t.plan()).toMatchObject({ slPrice: 59_400, tpPrice: 61_800, stopOnVenue: true, takeOnVenue: true });
    expect(t.plan().input).toMatchObject({ stopLossPct: 1, takeProfitPct: 3 });
    // One stop and one target rest, at the new prices: the old stop came off.
    expect(resting(t).flatMap((o) => (o.trigger ? [o.trigger.price] : [])).sort()).toEqual([59_400, 61_800]);
    await expect(t.book.amend(w.id, { stopLossPct: 0.05 })).rejects.toThrow(/At least/);
    await expect(t.book.amend(w.id, { stopLossPct: 2 }, 1)).rejects.toThrow(/at most/);
    t.move(59_500);
    await expect(t.book.amend(w.id, { stopLossPct: 0.5 })).rejects.toThrow(/already past/);
    expect(t.plan().slPrice).toBe(59_400);
    // A limit under the market from now on: the slices left are skipped.
    const held = t.v.position('BTC').size;
    await t.book.amend(w.id, { limitPrice: 59_000 });
    await t.tick(70);
    expect(t.plan().note).toMatch(/past your limit/);
    expect(t.v.position('BTC').size).toBe(held);
  });

  it('never rounds a slice to nothing: a small TWAP still places its first slice', async () => {
    // Plan #12: ETH, 0.033 over 30 slices is 0.0011 a slice against a 0.001 step; jitter under 0.91 floored it to 0 and
    // skipped all 30 slices at once. Here 0.00033 BTC over 30 slices is 0.000011 against a 0.00001 step, jitter 0.8.
    const random = vi.spyOn(Math, 'random').mockReturnValue(0);
    try {
      const t = await setup();
      await t.create(twap({ marginUsd: 20, leverage: 1, durationMin: 30, slices: 30 }));
      await t.tick(2);
      expect(t.v.position('BTC').size).toBeGreaterThan(0);
      expect(t.plan()).toMatchObject({ status: 'entering' });
      expect(t.plan().twap?.slicesDone).toBe(1);
    } finally {
      random.mockRestore();
    }
  });
});

describe('TWAP exit', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());
  const twap: TwapInput = { kind: 'twap', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, durationMin: 5, slices: 5, style: 'aggressive', limitPrice: null, stopLossPct: 2, takeProfitPct: null };
  const exit = { sym: 'BTC' as const, sharePct: 100, durationMin: 5, style: 'aggressive' as const, limitPrice: null };
  /** A TWAP that has finished building 0.00833 BTC, its stop loss resting. */
  const built = async () => {
    const t = await setup();
    const parent = await t.create(twap);
    await t.tick(5 * 60 + 5);
    expect(t.book.views()[0]).toMatchObject({ id: parent.id, status: 'open', stopOnVenue: true });
    return { ...t, parent: () => t.book.views().find((p) => p.id === parent.id)!, exits: () => t.book.views().filter((p) => p.input.kind === 'twap' && p.input.exit), get book() { return t.book; } };
  };
  /** A long opened by hand: no plan holds it. */
  const byHand = async (size = 0.01) => {
    const t = await setup();
    t.hand.add((await t.v.placeOrder({ sym: 'BTC', side: 'bid', size, leverage: 5, slippageBps: 50 })) ?? '');
    await t.settle();
    expect(t.v.position('BTC').size).toBeCloseTo(size, 8);
    return t;
  };

  it("closes a TWAP's position in slices under its stop loss, and books the result on that TWAP, told once", async () => {
    const t = await built();
    expect(t.told.at(-1)).toMatch(/^TWAP long BTC: built 0\.00833 at 60000\.1 on average\. Its stop loss is at 58800\.$/);
    t.told.length = 0;
    t.move(60_600);
    const e = await t.book.exit(exit, 1);
    expect(e.input).toMatchObject({ bias: 'short', leverage: 5, marginUsd: 0, slices: 5, exit: { sharePct: 100, plan: t.parent().id } });
    await t.tick(70);
    // Part of it is closed, the rest still under the stop.
    expect(t.v.position('BTC').size).toBeGreaterThan(0);
    expect(t.v.position('BTC').size).toBeLessThan(0.00833);
    expect(t.parent()).toMatchObject({ status: 'open', stopOnVenue: true });
    await t.tick(5 * 60);
    expect(t.v.position('BTC').size).toBe(0);
    const [done] = t.exits();
    expect(done).toMatchObject({ status: 'done', outcome: 'closed', realizedUsd: 0, feesUsd: 0, avgEntry: expect.closeTo(60_599.9, 6) });
    expect(done.filledSize).toBeCloseTo(0.00833, 8);
    expect(done.note).toMatch(/^Closed 0\.00833 at 60599\.9 on average\.$/);
    // $600 a coin on 0.00833, on the plan that built it.
    expect(t.parent()).toMatchObject({ status: 'done', outcome: 'closed' });
    expect(t.parent().realizedUsd).toBeCloseTo(0.00833 * 599.8, 4);
    expect(t.told).toHaveLength(1);
    expect(t.told[0]).toMatch(/^TWAP long BTC: Closed: \+\$/);
    expect(t.flat).toEqual([]); // no orders placed by hand to take down
  });

  it('closes only its share, and the TWAP keeps the rest', async () => {
    const t = await built();
    await t.book.exit({ ...exit, sharePct: 50 }, 1);
    await t.tick(6 * 60);
    expect(t.exits()[0]).toMatchObject({ status: 'done', outcome: 'closed' });
    expect(t.exits()[0].note).toMatch(/0\.00417 stays open/);
    expect(t.v.position('BTC').size).toBeCloseTo(0.00417, 8);
    expect(t.parent()).toMatchObject({ status: 'open', stopOnVenue: true });
    // The stop fires later: that is the TWAP's own end.
    t.move(58_700);
    await t.tick(5);
    expect(t.parent()).toMatchObject({ status: 'done', outcome: 'stop_loss' });
  });

  it('stops a TWAP that is still building, and ends when its stop loss closes the rest first', async () => {
    const t = await setup();
    const parent = await t.create({ ...twap, durationMin: 10 });
    await t.tick(130);
    const held = t.v.position('BTC').size;
    expect(held).toBeGreaterThan(0);
    await t.book.exit({ ...exit, durationMin: 60 }, 1);
    await t.tick(70);
    const left = t.v.position('BTC').size;
    expect(left).toBeLessThan(held); // closing, and nothing more was bought
    t.told.length = 0;
    t.move(58_700);
    await t.tick(8);
    expect(t.v.position('BTC').size).toBe(0);
    const [e, p] = [t.book.views().find((x) => x.id !== parent.id)!, t.book.views().find((x) => x.id === parent.id)!];
    expect(p).toMatchObject({ status: 'done', outcome: 'stop_loss' });
    expect(e).toMatchObject({ status: 'done', outcome: 'closed' });
    expect(e.note).toMatch(/The rest was closed by its stop loss/);
    expect(t.told).toHaveLength(1); // the TWAP's stop loss, not both
    await t.tick(60 * 60);
    expect(t.v.position('BTC').size).toBe(0); // and no order of either sold on into a short
  });

  it('closes a position opened by hand, books it itself, and has the orders that guarded it taken down', async () => {
    const t = await byHand();
    t.move(60_600);
    const e = await t.book.exit(exit, 5);
    expect(e.input).toMatchObject({ bias: 'short', marginUsd: (0.01 * 60_600) / 5, exit: { sharePct: 100, plan: null } });
    await t.tick(6 * 60);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.plan()).toMatchObject({ status: 'done', outcome: 'closed' });
    expect(t.plan().realizedUsd).toBeCloseTo(0.01 * 599.8, 4);
    expect(t.flat).toEqual(['BTC']);
    expect(t.told.at(-1)).toMatch(/^TWAP exit of your long BTC: Closed 0\.01 at 60599\.9 on average, \+\$\d+\.\d\d after fees\.$/);
  });

  it("leaves the fill of a stop loss placed by hand to the hand, even while a slice is being sent", async () => {
    const t = await byHand();
    const sl = await t.v.placeOrder({ sym: 'BTC', side: 'ask', size: 0.01, leverage: 5, close: true, slippageBps: 100, trigger: { price: 59_000, when: 'lte' } });
    t.hand.add(sl!);
    await t.book.exit(exit, 5);
    await t.tick(70);
    const closed = t.plan().filledSize;
    expect(closed).toBeGreaterThan(0);
    t.move(58_900);
    await t.tick(8);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.plan()).toMatchObject({ status: 'done', outcome: 'closed', filledSize: closed });
    expect(t.plan().note).toMatch(/The rest was closed by its stop loss/);
  });

  it('Stop leaves the rest open and says nothing to the user who pressed it; Close closes the rest at market', async () => {
    const t = await byHand();
    const e = await t.book.exit({ ...exit, durationMin: 60 }, 5);
    await t.tick(70);
    const left = t.v.position('BTC').size;
    t.told.length = 0;
    expect(await t.book.cancel(e.id, false)).toMatchObject({ status: 'done', outcome: 'cancelled' });
    expect(t.plan().note).toMatch(/^Stopped by you after closing 0\.\d+ of 0\.01 .* stays open\.$/);
    await t.tick(60 * 60);
    expect(t.v.position('BTC').size).toBe(left);
    const f = await t.book.exit({ ...exit, durationMin: 60 }, 5);
    await t.tick(2);
    await t.book.cancel(f.id, true);
    await t.tick(10);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.plan()).toMatchObject({ id: f.id, status: 'done', outcome: 'closed' });
    expect(t.told).toEqual([]);
    // Close on an exit for half of it still closes all of it, as the button says, and that is then what it was for.
    const u = await byHand();
    const half = await u.book.exit({ ...exit, sharePct: 50, durationMin: 60 }, 5);
    expect(half.targetSize).toBeCloseTo(0.005, 8);
    await u.tick(2);
    await u.book.cancel(half.id, true);
    await u.tick(10);
    expect(u.v.position('BTC').size).toBe(0);
    expect(u.plan()).toMatchObject({ status: 'done', outcome: 'closed' });
    expect(u.plan().targetSize).toBeCloseTo(0.01, 8);
    expect(u.plan().note).toMatch(/^Closed 0\.01 at /);
  });

  it('closing the TWAP at market stops its exit, and Close on the exit closes the TWAP', async () => {
    for (const which of ['parent', 'exit'] as const) {
      const t = await built();
      const e = await t.book.exit({ ...exit, durationMin: 60 }, 1);
      await t.tick(70);
      t.told.length = 0;
      await t.book.cancel(which === 'exit' ? e.id : t.parent().id, true);
      await t.tick(5);
      expect(t.v.position('BTC').size).toBe(0);
      expect(t.parent()).toMatchObject({ status: 'done', outcome: 'closed' });
      expect(t.exits()[0]).toMatchObject({ status: 'done', outcome: 'cancelled' });
      expect(t.exits()[0].note).toMatch(/^Stopped by you after closing 0\.\d+ of 0\.00833 at .* The rest was closed at market\.$/);
      expect(t.told).toEqual([]); // the user pressed it
    }
  });

  it('waits for no price past its limit, and says what stays open when its time is up', async () => {
    const t = await byHand();
    await t.book.exit({ ...exit, limitPrice: 60_500 }, 5);
    await t.tick(60);
    expect(t.plan().note).toMatch(/past your limit/);
    t.move(60_600);
    await t.tick(130);
    t.move(60_000);
    await t.tick(4 * 60);
    const p = t.plan();
    expect(p).toMatchObject({ status: 'done', outcome: 'expired' });
    expect(p.avgEntry).toBeGreaterThanOrEqual(60_500);
    expect(t.told.at(-1)).toMatch(/Time is up after closing 0\.\d+ of 0\.01 at .* stays open\.$/);
    const u = await byHand();
    await u.book.exit({ ...exit, limitPrice: 70_000 }, 5);
    await u.tick(6 * 60);
    expect(u.plan()).toMatchObject({ status: 'done', outcome: 'failed' });
    expect(u.told.at(-1)).toMatch(/Nothing was closed: the price stayed past your limit of 70000\. 0\.01 stays open\./);
  });

  it('a maker exit rests orders that only reduce, pauses and resumes, and carries on after a restart', async () => {
    const t = await byHand();
    const orders = () => [...(t.v as unknown as { orders: Map<string, { o: { close?: boolean; postOnly?: boolean; side: string } }> }).orders.values()].map(({ o }) => o);
    // A tick above the mark, so the simulated venue leaves it resting.
    const e = await t.book.exit({ ...exit, style: 'passive', limitPrice: 60_000.1 }, 5);
    await t.tick(2);
    expect(orders()).toEqual([expect.objectContaining({ side: 'ask', close: true, postOnly: true })]);
    t.book.pause(e.id, t.at());
    await t.tick(5);
    expect(orders()).toHaveLength(0);
    t.book.resume(e.id, t.at());
    await t.tick(2);
    expect(orders()).toHaveLength(1);
    t.restart();
    t.move(60_010);
    await t.tick(7 * 60);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.plan()).toMatchObject({ id: e.id, status: 'done', outcome: 'closed' });
    expect(t.plan().twap!.makerPct).toBe(100);
  });

  it('refuses without a position, twice over, or on a position Agentic Trade closes itself', async () => {
    const t = await setup();
    await expect(t.book.exit(exit, 5)).rejects.toThrow(/holds no BTC position/);
    // A TWAP that has not bought anything yet is left to run.
    await t.create({ ...twap, limitPrice: 59_000 });
    await expect(t.book.exit(exit, 5)).rejects.toThrow(/holds no BTC position/);
    expect(t.plan().status).toBe('entering');
    const h = await byHand();
    await h.book.exit(exit, 5);
    await expect(h.book.exit(exit, 5)).rejects.toThrow(/already being closed/);
    await expect(h.book.amend(h.plan().id, { limitPrice: 1 })).rejects.toThrow(/Only a running TWAP/);
    const s = await setup();
    await s.create(trade());
    await s.tick(5);
    expect(s.v.position('BTC').size).toBeGreaterThan(0);
    await expect(s.book.exit(exit, 5)).rejects.toThrow(/Agentic Trade closes its own/);
  });

  it('cuts fewer slices when each would come near the smallest order', () => {
    const spec = { sizeStep: 0.0001, minNotionalUsd: 10 };
    expect(exitSchedule(1, 100, 30, spec, 60_000)).toEqual({ size: 1, slices: 30 });
    expect(exitSchedule(0.001, 100, 30, spec, 60_000)).toEqual({ size: 0.001, slices: 4 }); // $60 at $13 or more a slice
    expect(exitSchedule(0.0001, 100, 30, spec, 60_000)).toEqual({ size: 0.0001, slices: 1 });
    expect(exitSchedule(0.0001, 50, 30, spec, 60_000).size).toBe(0);
  });
});

describe('TWAP that starts later', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());
  const twap = (o: Partial<TwapInput> = {}): TwapInput => ({ kind: 'twap', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, durationMin: 5, slices: 5, style: 'aggressive', limitPrice: null, stopLossPct: 2, takeProfitPct: null, ...o });
  const MIN = 60_000;

  it('sends nothing before its time, then is sized, priced and scheduled from there', async () => {
    const t = await setup();
    await t.create(twap({ startAt: t.at() + 10 * MIN }));
    expect(t.plan()).toMatchObject({ status: 'waiting', note: 'Waiting for its start time.', twap: { startedAt: null, slicesDone: 0, nextAt: null } });
    t.move(50_000);
    await t.tick(9 * 60);
    expect(t.plan()).toMatchObject({ status: 'waiting', filledSize: 0 });
    expect(await t.book.amend(t.plan().id, { stopLossPct: 3 })).toMatchObject({ status: 'waiting', slPrice: null });
    expect(t.flat).toEqual([]);
    await t.tick(62);
    expect(t.flat).toEqual(['BTC']); // a stop the user left behind there must not close the TWAP's position
    expect(t.plan()).toMatchObject({ status: 'entering', targetSize: 0.01, slPrice: 48_500, stopOnVenue: true, twap: { arrival: 50_000, slicesDone: 1 } }); // $500 at 50,000, not at 60,000
    expect(t.plan().twap!.startedAt! - t.plan().createdAt).toBeGreaterThanOrEqual(10 * MIN);
    expect(t.told).toEqual(['TWAP long BTC: started at 50000.']);
    t.restart(); // the size it started with is what comes back
    expect(t.plan().targetSize).toBe(0.01);
    await t.tick(5 * 60);
    expect(t.plan()).toMatchObject({ status: 'open', twap: { slicesDone: 5 } });
    expect(t.v.position('BTC').size).toBeCloseTo(0.01, 8);
  });

  it('waits for its price from the side the price is on, also across a restart', async () => {
    const t = await setup();
    await t.create(twap({ startPrice: 61_000 }));
    expect(t.plan().note).toBe('Waiting for its start price.');
    t.restart();
    t.move(60_999.9);
    await t.tick(5);
    expect(t.plan().status).toBe('waiting');
    t.move(61_000.5);
    await t.tick(3);
    expect(t.plan()).toMatchObject({ status: 'entering', twap: { arrival: 61_000.5 } });

    const u = await setup();
    await u.create(twap({ bias: 'short', startPrice: 59_000 }));
    expect(u.plan().note).toBe('Waiting for its start price.');
    u.move(59_000.1);
    await u.tick(5);
    expect(u.plan().status).toBe('waiting');
    u.move(58_990);
    await u.tick(3);
    expect(u.plan()).toMatchObject({ status: 'entering', twap: { arrival: 58_990 } });
  });

  it('leaves the market to the user until it starts, and cancelling it touches no position', async () => {
    const t = await setup();
    const w = await t.create(twap({ startAt: t.at() + 60 * MIN }));
    t.hand.add((await t.v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 5, slippageBps: 50 })) ?? '');
    await t.tick(3);
    t.move(60_600);
    expect(t.plan()).toMatchObject({ status: 'waiting', filledSize: 0, unrealizedUsd: 0 });
    expect([t.book.markets(), t.book.trading()]).toEqual([['BTC'], []]);
    // A position of the user's own there can still be closed in slices.
    const e = await t.book.exit({ sym: 'BTC', sharePct: 50, durationMin: 5, style: 'aggressive', limitPrice: null }, 5);
    expect(e.input).toMatchObject({ exit: { plan: null } });
    await t.tick(6 * 60);
    expect(t.v.position('BTC').size).toBeCloseTo(0.005, 8);
    t.told.length = 0;
    await t.book.cancel(w.id, true);
    expect(t.book.views().find((p) => p.id === w.id)).toMatchObject({ status: 'done', outcome: 'cancelled', note: 'Cancelled before it started.' });
    await t.tick(3);
    expect(t.v.position('BTC').size).toBeCloseTo(0.005, 8);
    expect(t.told).toEqual([]); // the user did it themselves
  });

  it('ends, and says why, when it cannot start as it was set up', async () => {
    const held = await setup();
    await held.create(twap({ startPrice: 59_000 }));
    held.hand.add((await held.v.placeOrder({ sym: 'BTC', side: 'bid', size: 0.01, leverage: 5, slippageBps: 50 })) ?? '');
    await held.settle();
    held.move(58_900);
    await held.tick(2);
    expect(held.plan()).toMatchObject({ status: 'done', outcome: 'failed', filledSize: 0, note: 'Not started: this account already holds a position in BTC (0.01).' });
    expect(held.v.position('BTC').size).toBeCloseTo(0.01, 8);
    expect(held.told).toHaveLength(1);
    expect(held.flat).toEqual([]); // that position keeps its own stop

    const off = await setup();
    await off.create(twap({ startAt: off.at() + MIN }));
    config.plansLive = false;
    await off.tick(62);
    config.plansLive = true;
    expect(off.plan()).toMatchObject({ outcome: 'failed', note: 'Not started: TWAP is switched off on this server.' });

    const line = (v: object, up: boolean) => void ((v as { up: boolean }).up = up);
    const late = await setup();
    await late.create(twap({ startAt: late.at() + MIN }));
    line(late.v, false);
    await late.tick(17 * 60);
    line(late.v, true);
    await late.tick(2);
    expect(late.plan()).toMatchObject({ outcome: 'failed', note: 'Not started: Flume was not connected to the exchange at its start time.' });
    const soon = await setup();
    await soon.create(twap({ startAt: soon.at() + MIN }));
    line(soon.v, false);
    await soon.tick(5 * 60);
    line(soon.v, true);
    await soon.tick(2);
    expect(soon.plan().status).toBe('entering'); // a short outage only delays it

    const poor = await setup();
    await poor.create(twap({ startAt: poor.at() + MIN }));
    (poor.v as unknown as { balance: number }).balance = 60;
    await poor.tick(62);
    expect(poor.plan()).toMatchObject({ outcome: 'failed', note: 'Not started: its margin no longer fits. More than the $60.00 still free in your account.' });

    const week = await setup();
    vi.setSystemTime(week.at() - 7 * 24 * 60 * MIN + 5_000);
    await week.create(twap({ startPrice: 50_000 }));
    await week.tick(3);
    expect(week.plan().status).toBe('waiting');
    await week.tick(3);
    expect(week.plan()).toMatchObject({ outcome: 'expired', note: 'The price did not reach 50000 in 7 days. Nothing was traded.' });

    const killed = await setup();
    await killed.create(twap({ startPrice: 50_000 }));
    killed.book.onKill();
    expect(killed.plan()).toMatchObject({ outcome: 'killed', note: 'Kill ended it before it started.' });
  });
});

describe('Balance', () => {
  it('a plan gets only what is left: the market maker\'s hold and the running plans\' margins come off the balance', async () => {
    const t = await setup();
    const bal = t.v.account().balanceUsd;
    // The market maker holds half: a plan asking for 60% is refused, and the error names what is left.
    expect(() => t.book.create(trade({ marginUsd: bal * 0.6 }), [], bal * 0.5)).toThrow(`More than the $${(bal * 0.5).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} still free`);
    // With the market maker holding nothing, the same plan fits.
    await t.create(trade({ marginUsd: bal * 0.6 }));
    expect(t.plan()).toMatchObject({ status: 'waiting' });
  });
});

describe('Plan lifecycle: pause, resume, amend, start again', () => {
  const twap = (o: Partial<TwapInput> = {}): TwapInput => ({ kind: 'twap', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, durationMin: 5, slices: 5, style: 'aggressive', limitPrice: null, stopLossPct: 2, takeProfitPct: null, ...o });

  it('a paused TWAP sends no slice; resumed, it finishes the size', async () => {
    const t = await setup();
    const w = await t.create(twap());
    await t.tick(2);
    const first = t.v.position('BTC').size;
    expect(first).toBeGreaterThan(0);
    expect(t.book.pause(w.id).pausedByUser).toBe(true);
    await t.tick(3 * 60);
    expect(t.v.position('BTC').size).toBe(first);
    expect(t.plan().note).toMatch(/Paused by you/);
    expect(t.plan().stopOnVenue).toBe(true); // what it holds stays protected
    expect(t.book.resume(w.id).pausedByUser).toBe(false);
    await t.tick(6 * 60);
    expect(t.v.position('BTC').size).toBeCloseTo(0.00833, 8);
  });

  it('a paused scalping session starts no scalp until resumed', async () => {
    const t = await setup();
    const p = await t.create(trade());
    expect(t.book.pause(p.id).pausedByUser).toBe(true);
    await t.tick(5);
    expect(t.v.position('BTC').size).toBe(0);
    t.book.resume(p.id);
    await t.tick(5);
    expect(t.v.position('BTC').size).toBeGreaterThan(0);
  });

  it('a running TWAP takes a new limit, a longer duration and a new size, never under what filled', async () => {
    const t = await setup();
    const w = await t.create(twap({ durationMin: 10 }));
    await t.tick(2);
    await expect(t.book.amend(w.id, { durationMin: 5 })).rejects.toThrow(/can only grow/);
    await expect(t.book.amend(w.id, { marginUsd: 5 })).rejects.toThrow(/has filled already/);
    await expect(t.book.amend(w.id, { marginUsd: 200 }, null, 800)).rejects.toThrow(/capped at \$800/); // the operator's ceiling
    const changed = await t.book.amend(w.id, { durationMin: 20, marginUsd: 200, limitPrice: 61_000 });
    expect(changed.input).toMatchObject({ durationMin: 20, marginUsd: 200, limitPrice: 61_000 });
    expect(changed.targetSize).toBeCloseTo(0.01666, 4);
    t.book.pause(w.id);
    expect(() => t.book.pause(999)).toThrow(/No such plan/);
  });

  it('a new limit or a smaller size reaches the order that rests', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const t = await setup();
    const w = await t.create(twap({ style: 'passive', passivenessBps: 5, durationMin: 60 }));
    await t.tick(2);
    expect(resting(t).map((o) => o.price)).toEqual([59_969.9]);
    await t.book.amend(w.id, { limitPrice: 59_500 });
    await t.tick(5);
    t.move(59_900); // through the old order, not to the new limit
    await t.tick(5);
    expect(t.v.position('BTC').size).toBe(0);

    const u = await setup();
    const x = await u.create(twap({ style: 'passive', passivenessBps: 5, durationMin: 60 }));
    await u.tick(2);
    const before = u.v as unknown as { orders: Map<string, { o: { size: number } }> };
    expect([...before.orders.values()][0].o.size).toBeGreaterThan(0.001); // a fifth of 0.00833, give or take
    const { targetSize } = await u.book.amend(x.id, { marginUsd: 10 });
    await u.tick(3);
    u.move(59_900);
    await u.tick(3);
    expect(u.v.position('BTC').size).toBeGreaterThan(0);
    expect(u.v.position('BTC').size).toBeLessThanOrEqual(targetSize);
    vi.useRealTimers();
  });

  it('more margin than the account has free is refused, as for a new plan', async () => {
    const t = await setup();
    const w = await t.create(twap({ durationMin: 10 }));
    await t.tick(2);
    await expect(t.book.amend(w.id, { marginUsd: 50_000 })).rejects.toThrow(/still free in your account/);
    await expect(t.book.amend(w.id, { marginUsd: 500 }, null, null, 600)).rejects.toThrow(/still free/); // $600 is the market maker's
    expect((await t.book.amend(w.id, { marginUsd: 500 })).input.marginUsd).toBe(500);
  });

  it('starts a finished TWAP again: the same, or only what it had not filled', async () => {
    const t = await setup();
    const w = await t.create(twap({ durationMin: 10 }));
    await t.tick(2);
    expect(() => t.book.againOf(w.id, true)).toThrow(/still running/);
    await t.book.cancel(w.id, true);
    await t.tick(3);
    expect(t.plan().status).toBe('done');
    expect(t.book.againOf(w.id, false)).toMatchObject({ kind: 'twap', marginUsd: 100 });
    const left = t.book.againOf(w.id, true);
    expect(left.marginUsd).toBeGreaterThan(50);
    expect(left.marginUsd).toBeLessThan(100);
  });
});

describe('TWAP algorithms and execution settings', () => {
  const twap = (o: Partial<TwapInput> = {}): TwapInput => ({ kind: 'twap', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, durationMin: 5, slices: 5, style: 'aggressive', limitPrice: null, stopLossPct: 2, takeProfitPct: null, ...o });

  it('impact minimization front-loads the size, more so the more urgent', () => {
    const calm = sliceWeights(5, { trajectory: 'impact', tilt: 0, target: 0.5, urgency: 0 });
    const urgent = sliceWeights(5, { trajectory: 'impact', tilt: 0, target: 0.5, urgency: 1 });
    expect(calm[0]).toBeGreaterThan(calm[4]);
    expect(urgent[0]).toBeGreaterThan(calm[0]);
    expect(urgent.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 10);
  });

  it('waits for its start conditions, then starts its schedule and arrival price from that moment', async () => {
    const t = await setup();
    await t.create(twap({ startWhen: [{ field: 'mark', op: '<', value: 59_500 }] }));
    await t.tick(30);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.plan().note).toMatch(/Waiting to start until price < 59500/);
    t.move(59_400);
    await t.tick(3);
    expect(t.v.position('BTC').size).toBeGreaterThan(0);
    expect(t.plan().twap?.arrival).toBe(59_400);
  });

  it('a limit set in bps from the arrival price becomes a price, and slices past it are skipped', async () => {
    const t = await setup();
    await t.create(twap({ limitBps: 10 }));
    await t.tick(2);
    expect(t.plan().input).toMatchObject({ limitPrice: 60_060 });
    expect(t.v.position('BTC').size).toBeGreaterThan(0);
    t.move(60_200); // past the limit: the next slices skip
    const before = t.v.position('BTC').size;
    await t.tick(2 * 60);
    expect(t.v.position('BTC').size).toBe(before);
  });

  it('strict duration takes what is left at the end, so the size completes on time', async () => {
    const t = await setup();
    // Maker slices resting 50 bps behind the touch never fill here; at the end the rest is taken at once.
    await t.create(twap({ style: 'passive', passivenessBps: 50, strictDuration: true, discretionBps: 20 }));
    await t.tick(5 * 60 + 30);
    expect(t.v.position('BTC').size).toBeCloseTo(0.00833, 4);
    expect(t.plan().status).toBe('open');
  });

  it('the trailing exit moves the stop up behind the best price, never down', async () => {
    const t = await setup();
    await t.create(twap({ slices: 2, trailingPct: 1 }));
    await t.tick(200);
    expect(t.plan().slPrice).toBe(58_800);
    t.move(62_000);
    await t.tick(2);
    expect(t.plan().slPrice).toBe(61_380);
    t.move(61_500);
    await t.tick(2);
    expect(t.plan().slPrice).toBe(61_380);
    // Changing something else leaves the stop where it has trailed to.
    expect(await t.book.amend(t.plan().id, { takeProfitPct: 8 })).toMatchObject({ slPrice: 61_380, tpPrice: 64_800 });
    await t.tick(2);
    expect(t.plan()).toMatchObject({ slPrice: 61_380, stopOnVenue: true });
    t.move(61_300); // through the trailed stop: the position closes in profit
    await t.tick(4);
    expect(t.v.position('BTC').size).toBe(0);
  });

  it('a trailed stop the exchange would not cancel is tried again, and does not outlive the plan', async () => {
    const t = await setup();
    const { id } = await t.create(twap({ slices: 2, trailingPct: 1 }));
    await t.tick(200);
    keepCloses(t);
    const stops = () => [...(t.v as unknown as { orders: Map<string, { o: { trigger?: { price: number } } }> }).orders.values()].map((x) => x.o.trigger?.price);
    const cancel = t.v.cancelOrder.bind(t.v);
    t.v.cancelOrder = async () => { throw new VenueError('rejected', 'Too many requests'); };
    t.move(62_000);
    await t.tick(2);
    expect(stops()).toEqual([58_800, 61_380]); // never without one
    t.restart();
    t.v.cancelOrder = cancel;
    await t.tick(10);
    expect(stops()).toEqual([61_380]);
    await t.book.cancel(id, true);
    await t.tick(3);
    expect([t.plan().status, stops()]).toEqual(['done', []]);
  });

  it('a stepped take profit rests one reduce-only limit per step and closes the position in parts', async () => {
    const t = await setup();
    await t.create(twap({ slices: 2, takeProfitSteps: [{ pct: 1, sharePct: 50 }, { pct: 2, sharePct: 50 }] }));
    await t.tick(200); // both slices in (the second lands 150 s in, give or take its jitter)
    expect(t.plan().status).toBe('open');
    const full = t.v.position('BTC').size;
    expect(full).toBeGreaterThan(0);
    t.move(60_700);
    await t.tick(3);
    expect(t.v.position('BTC').size).toBeCloseTo(full / 2, 4);
    t.move(61_300);
    await t.tick(3);
    expect(t.v.position('BTC').size).toBeCloseTo(0, 6);
  });

  it('a stepped take profit leaves no step resting once the stop loss has closed the position', async () => {
    const t = await setup();
    await t.create(twap({ slices: 2, takeProfitSteps: [{ pct: 1, sharePct: 50 }, { pct: 2, sharePct: 50 }] }));
    await t.tick(200);
    expect(resting(t).length).toBe(2);
    keepCloses(t);
    t.move(58_000); // through the stop loss
    await t.tick(4);
    expect(t.v.position('BTC').size).toBe(0);
    expect(t.plan()).toMatchObject({ status: 'done', outcome: 'stop_loss' });
    expect(resting(t).length).toBe(0);
  });

  it('a step the venue confirms only after the plan has ended is taken off again', async () => {
    const t = await setup();
    const send = t.v.placeOrder.bind(t.v);
    const late: (() => void)[] = [];
    // The steps' limits reach the book, but the venue's answer stays on its way until the test lets it through.
    t.v.placeOrder = async (o) => {
      const key = await send(o);
      if (o.close && o.price != null && !o.trigger) await new Promise<void>((r) => late.push(r));
      return key;
    };
    const { id } = await t.create(twap({ slices: 2, takeProfitSteps: [{ pct: 1, sharePct: 50 }, { pct: 2, sharePct: 50 }] }));
    await t.tick(200);
    expect(late.length).toBe(2);
    keepCloses(t);
    await t.book.cancel(id, true);
    await t.tick(4);
    expect(t.plan().status).toBe('done');
    expect(resting(t).length).toBe(2);
    late.forEach((go) => go());
    await t.settle();
    expect(resting(t).length).toBe(0);
  });

  it('a step still on its way when the process died is placed again after the restart', async () => {
    const t = await setup();
    const send = t.v.placeOrder.bind(t.v);
    // The first step is placed; the second never reaches the venue, and the process dies before anyone hears of it.
    let steps = 0;
    t.v.placeOrder = (o) => (o.close && o.price != null && !o.trigger && ++steps > 1 ? new Promise(() => {}) : send(o));
    await t.create(twap({ slices: 2, takeProfitSteps: [{ pct: 1, sharePct: 50 }, { pct: 2, sharePct: 50 }] }));
    await t.tick(200);
    expect(resting(t).length).toBe(1);
    t.v.placeOrder = send;
    t.restart();
    await t.tick(5);
    expect(resting(t).length).toBe(2);
  });

  it('steps whose orders are gone unfilled (a paper restart keeps none) are placed again, for what is left of them', async () => {
    const t = await setup();
    await t.create(twap({ slices: 2, takeProfitSteps: [{ pct: 1, sharePct: 50 }, { pct: 2, sharePct: 50 }] }));
    await t.tick(200);
    const full = t.v.position('BTC').size;
    t.v.fill('BTC', 'ask', 60_600, 0.002, true); // part of the first step
    await t.v.cancelAll(false);
    t.restart();
    await t.tick(10);
    const sizes = () => resting(t).map((o) => (o as unknown as { size: number }).size);
    expect(full).toBeCloseTo(0.00833, 8); // in steps of 0.00416 and, the rest, 0.00417
    expect(sizes().map((x) => +x.toFixed(5))).toEqual([0.00216, 0.00417]);
    t.move(60_700); // the first step only
    await t.tick(10);
    expect(t.v.position('BTC').size).toBeCloseTo(full / 2, 4);
    expect(sizes().length).toBe(1); // it is done: not placed a second time
    t.move(61_300);
    await t.tick(10);
    expect([t.plan().status, t.v.position('BTC').size]).toEqual(['done', 0]);
  });

  it('a step the exchange refuses is not sent again every second, and one under its smallest order is refused up front', async () => {
    const t = await setup();
    const send = t.v.placeOrder.bind(t.v);
    let sent = 0;
    t.v.placeOrder = async (o) => {
      if (!o.close || o.trigger) return send(o);
      sent++;
      throw new VenueError('rejected', 'Order must have minimum value of $10.');
    };
    const steps = { takeProfitSteps: [{ pct: 1, sharePct: 50 }, { pct: 2, sharePct: 50 }] };
    await t.create(twap({ slices: 2, ...steps }));
    await t.tick(180);
    sent = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
    await t.tick(60);
    vi.useRealTimers();
    expect(sent).toBeGreaterThan(0);
    expect(sent).toBeLessThanOrEqual(6);
    expect(t.plan().note).toMatch(/^Take-profit step 2 not placed yet .*half a minute/);

    const ctx = { mark: 60_000, balanceUsd: null, makerMarkets: [], planMarkets: [], activePlans: 0 };
    const check = (o: Partial<TwapInput>) => planProblems(twap({ slices: 2, ...o }), { ...BTC, minNotionalUsd: 10 }, ctx).takeProfitSteps;
    expect(check({ marginUsd: 10, leverage: 2, takeProfitSteps: [{ pct: 1, sharePct: 60 }, { pct: 2, sharePct: 40 }] })).toMatch(/^Step 2 would be under the smallest BTC order here \(\$10\)/);
    expect(check(steps)).toBeUndefined();
  });

  it('a maker quote taken with no answer is not sent to the book as well', async () => {
    const run = async (code: 'unconfirmed' | 'rejected') => {
      const t = await setup();
      const v = t.v as unknown as Record<string, unknown>;
      v.requestQuotes = async (r: { size: number }) => [{ id: 'q', price: 60_000, size: r.size, expiresAt: Date.now() + 5_000 }];
      v.acceptQuote = async () => { throw new VenueError(code, 'no word'); };
      await t.create(twap({ slices: 5, otcAboveUsd: 1 }));
      await t.tick(8);
      return { size: t.v.position('BTC').size, slices: t.plan().twap!.slicesDone };
    };
    expect((await run('rejected')).size).toBeGreaterThan(0); // refused: the slice goes to the book
    expect(await run('unconfirmed')).toMatchObject({ size: 0, slices: 1 });
  });
});

describe('Liquidity Bot and scheduling', () => {
  const liq = (o: Record<string, unknown> = {}): PlanInput => ({
    kind: 'liquidity', sym: 'BTC', bias: 'long', marginUsd: 200, leverage: 5, mode: 'grid', sizeUsd: 30, stepBps: 10, perSide: 2, lean: 1, jitterPct: 0,
    maxExposureUsd: 100, cycleHours: 1, runs: 2, lossLimitPct: 50, ...o,
  } as PlanInput);

  it('lays a grid both sides, buys on the way down, stops adding at the cap, and closes what it holds when stopped', async () => {
    const t = await setup(60_000);
    const view = await t.create(liq());
    await t.tick(6);
    expect(resting(t).length).toBe(4);
    // Down 0.25%: both bids fill, the position is long two orders (~$60): under the $100 cap.
    t.move(59_850);
    await t.tick(3);
    expect(t.v.position('BTC').size).toBeGreaterThan(0);
    expect(t.book.views()[0].liquidity).toMatchObject({ runs: 2, runsDone: 0 });
    expect(t.book.views()[0].liquidity!.volumeUsd).toBeGreaterThan(50);
    await t.book.cancel(view.id, true);
    await t.tick(8);
    expect(t.v.position('BTC').size).toBeCloseTo(0, 6);
    expect(resting(t).length).toBe(0);
    expect(t.book.views()[0]).toMatchObject({ status: 'done', outcome: 'closed' });
  });

  it('shows the open profit and size of a short, as of a long', async () => {
    const t = await setup(60_000);
    await t.create(liq());
    await t.tick(6);
    t.move(60_150); // up 0.25%: the asks fill
    await t.tick(3);
    const pos = t.v.position('BTC');
    expect(pos.size).toBeLessThan(0);
    const view = t.book.views()[0];
    expect(view.unrealizedUsd).toBeLessThan(0); // sold under the price now
    expect(view.unrealizedUsd).toBeCloseTo(pos.size * (60_150 - pos.entryPrice), 6);
    expect(view.filledSize).toBeCloseTo(-pos.size, 8);
  });

  it('lays one order per side at each depth', async () => {
    const t = await setup(60_000);
    await t.create(liq({ mode: 'levels', depthsPct: [0.05, 0.2], refills: 1 }));
    await t.tick(6);
    const prices = resting(t).map((o) => o.price!).sort((a, b) => a - b);
    expect(prices).toEqual([59_880, 59_970, 60_030, 60_120]);
  });

  it('never rests more on a side than its exposure cap has room for, so one fast move cannot pass it', async () => {
    const t = await setup(60_000);
    await t.create(liq({ sizeUsd: 100, maxExposureUsd: 250, perSide: 10, stepBps: 5 }));
    await t.tick(25);
    expect(resting(t).length).toBe(4); // two a side, of the ten asked for
    expect(t.plan().note).toMatch(/4 orders resting.*exposure cap/);
    t.move(59_000); // through all of them at once
    await t.tick(1);
    expect(t.v.position('BTC').size * 60_000).toBeGreaterThan(150);
    expect(t.v.position('BTC').size * 60_000).toBeLessThanOrEqual(250);
  });

  it('with the order sizes the form offers, the whole ladder rests, and a filled order is laid again', async () => {
    for (const share of [0.05, 0.1, 0.2]) {
      const t = await setup(60_000);
      await t.create(liq({ mode: 'levels', depthsPct: [0.1, 0.25, 0.5], refills: 3, maxExposureUsd: 1_000, sizeUsd: 1_000 * share }));
      await t.tick(8);
      expect(resting(t).length).toBe(6);
      t.move(59_930); // the nearest bid fills, and the ladder is laid again around the new price
      await t.tick(10);
      expect(t.v.position('BTC').size).toBeGreaterThan(0);
      expect(resting(t).length).toBe(6);
    }
  });

  it('takes the furthest orders off when the position shrinks under the other side', async () => {
    const t = await setup(60_000);
    await t.create(liq({ sizeUsd: 50, maxExposureUsd: 100, perSide: 2, lean: 4, stepBps: 50 }));
    await t.tick(6);
    t.v.fill('BTC', 'bid', 60_000, 0.0016, true); // long $96: up to $196 may rest on the other side
    await t.tick(6);
    const asks = () => resting(t).filter((o) => o.price! > 60_100).map((o) => o.price); // the shed order at the touch aside
    expect(asks()).toHaveLength(3);
    t.v.fill('BTC', 'ask', 60_000, 0.0016, false); // flat again, by hand
    await t.tick(3);
    expect(asks()).toEqual([60_300, 60_600]);
  });

  it('an order the exchange would not cancel is not forgotten: no second ladder beside it, and no end before it is off', async () => {
    const t = await setup(60_000);
    const { id } = await t.create(liq());
    await t.tick(6);
    const cancel = t.v.cancelOrder.bind(t.v);
    const [stuck] = (t.v as unknown as { orders: Map<string, unknown> }).orders.keys();
    const { price } = resting(t)[0];
    let tries = 0;
    t.v.cancelOrder = async (key) => {
      if (key !== stuck) return cancel(key);
      tries++;
      throw new VenueError('rejected', 'Too many requests');
    };
    vi.useFakeTimers({ toFake: ['Date'] });
    t.move(60_050); // far enough to lay the ladder again
    await t.tick(9);
    expect(resting(t).map((o) => o.price)).toEqual([price]);
    expect(tries).toBeGreaterThan(1);
    expect(tries).toBeLessThanOrEqual(4); // every three seconds
    await t.book.cancel(id, false);
    await t.tick(9);
    expect(t.plan()).toMatchObject({ status: 'open', note: expect.stringMatching(/did not take an order off/) });
    t.v.cancelOrder = cancel;
    await t.tick(5);
    vi.useRealTimers();
    expect([t.plan().status, resting(t)]).toEqual(['done', []]);
  });

  it('waits for its start time, then starts as if created then', async () => {
    const t = await setup(60_000);
    const startAt = Date.now() + 30_000;
    const view = await t.create(liq({ startAt }));
    expect(view.startsAt).toBe(startAt);
    await t.tick(10);
    expect(resting(t).length).toBe(0);
    expect(t.book.views()[0].note).toBe('Waiting for its start time.');
    await t.tick(30);
    expect(resting(t).length).toBeGreaterThan(0);
    expect(t.book.views()[0].startsAt).toBeNull();
  });

  it('cancelled before its start time, it ends at once and never lays an order', async () => {
    const t = await setup(60_000);
    const view = await t.create(liq({ startAt: Date.now() + 30_000, repeatDaily: true }));
    await t.tick(5);
    await t.book.cancel(view.id, false);
    expect(t.book.views()[0].status).toBe('done');
    await t.tick(60);
    expect(resting(t).length).toBe(0);
    expect(t.book.views().length).toBe(1); // and the daily repeat ends with it
  });

  it('refuses a start time more than a week away', async () => {
    const t = await setup(60_000);
    expect(() => t.book.create(liq({ startAt: Date.now() + 8 * 86_400_000 }), [])).toThrow(/7 days/);
  });
});

describe('A server that was away', () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'] }));
  afterEach(() => void vi.useRealTimers());
  const twap = (o: Partial<TwapInput> = {}): TwapInput => ({ kind: 'twap', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, durationMin: 5, slices: 5, style: 'aggressive', limitPrice: null, stopLossPct: 2, takeProfitPct: null, ...o });

  it('carries on after a short stop; after a long one a TWAP waits for its owner, its position still guarded', async () => {
    const t = await setup();
    await t.create(twap());
    await t.tick(3);
    expect(t.away(0.01)).toBe(false);
    await t.tick(35);
    expect(t.plan().twap).toMatchObject({ slicesDone: 2, paused: false });
    const held = t.v.position('BTC').size;

    expect(t.away(2)).toBe(true);
    await t.tick(10 * 60);
    expect(t.plan()).toMatchObject({ status: 'entering', stopOnVenue: true, note: 'Paused: Flume was away for over an hour. Resume to carry on.', twap: { paused: true } });
    expect(t.v.position('BTC').size).toBe(held);
    expect(t.away(30)).toBe(true); // still paused as of when the server first left: a day of that and entering is over
    await t.tick(3);
    expect(t.plan()).toMatchObject({ status: 'open', stopOnVenue: true });
    expect(t.v.position('BTC').size).toBe(held);

    const u = await setup();
    await u.create(twap());
    await u.tick(3);
    u.away(2);
    await u.tick(3);
    u.book.resume(u.plan().id, u.at());
    await u.tick(6 * 60);
    expect(u.plan()).toMatchObject({ status: 'open', twap: { slicesDone: 5 } });
  });

  it('a TWAP due at a time still ahead is kept, and one waiting for a price ends', async () => {
    const t = await setup();
    await t.create(twap({ startAt: t.at() + 3 * 3_600_000 }));
    expect(t.away(2)).toBe(false);
    expect(t.plan().status).toBe('waiting');
    const u = await setup();
    await u.create(twap({ startPrice: 59_000 }));
    expect(u.away(2)).toBe(true);
    u.move(58_000);
    await u.tick(5);
    expect(u.plan()).toMatchObject({ status: 'done', outcome: 'cancelled' });
    expect(u.v.position('BTC').size).toBe(0);
  });

  it('plans of every kind due at a time still ahead are kept; one whose time passed, or that waited for conditions, ends', async () => {
    const liq: PlanInput = { kind: 'liquidity', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, mode: 'grid', sizeUsd: 30, stepBps: 20, perSide: 2, maxExposureUsd: 100, cycleHours: 1, runs: 1, lossLimitPct: 20 };
    for (const input of [trade(), liq] as PlanInput[]) {
      const t = await setup();
      await t.create({ ...input, startAt: t.at() + 5 * 3_600_000 });
      expect(t.away(2)).toBe(false);
      expect(t.plan().status).toBe('waiting');
      expect(t.away(4)).toBe(true);
      await t.tick(5);
      expect(t.plan()).toMatchObject({ status: 'done', outcome: 'cancelled' });
      expect([resting(t).length, t.v.position('BTC').size]).toEqual([0, 0]);
    }
    const u = await setup();
    await u.create(twap({ startWhen: [{ field: 'mark', op: '<', value: 59_000 }] }));
    expect(u.away(2)).toBe(true);
    expect(u.plan()).toMatchObject({ status: 'done', outcome: 'cancelled' });
  });

  it('a Liquidity Bot lays nothing more: flat it ends, and what it holds stays under its loss limit', async () => {
    const liq: PlanInput = { kind: 'liquidity', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, mode: 'grid', sizeUsd: 30, stepBps: 20, perSide: 2, maxExposureUsd: 100, cycleHours: 24, runs: 3, lossLimitPct: 1 };
    const t = await setup();
    await t.create(liq);
    await t.tick(6);
    expect(resting(t).length).toBe(4);
    expect(t.away(2)).toBe(true);
    await t.tick(5);
    expect(resting(t).length).toBe(0);
    expect(t.plan()).toMatchObject({ status: 'done', outcome: 'cancelled', note: expect.stringMatching(/away for over an hour/) });

    const u = await setup();
    await u.create(liq);
    await u.tick(6);
    u.move(59_850); // its bids fill
    await u.tick(3);
    const held = u.v.position('BTC').size;
    expect(held).toBeGreaterThan(0);
    u.away(2);
    await u.tick(30);
    expect([resting(u).length, u.v.position('BTC').size, u.plan().status]).toEqual([0, held, 'open']);
    u.move(57_000);
    await u.tick(5);
    expect(u.v.position('BTC').size).toBe(0);
    expect(u.plan()).toMatchObject({ status: 'done', outcome: 'stop_loss' });
  });

  it('a session takes no new scalp: between two it ends, and the one it holds runs to its own exit', async () => {
    const t = await setup(60_000, 'mixed');
    await t.create(trade());
    await t.tick(3);
    expect(t.away(2)).toBe(true);
    expect(t.plan()).toMatchObject({ status: 'done', outcome: 'cancelled' });

    const u = await setup();
    await u.create(trade());
    await u.tick(5);
    const { tpPrice } = u.plan();
    expect(u.v.position('BTC').size).toBeGreaterThan(0);
    expect(u.away(2)).toBe(true);
    await u.tick(5);
    expect(u.plan()).toMatchObject({ status: 'open', stopOnVenue: true });
    u.move(tpPrice! + 0.5);
    await u.tick(5);
    expect(u.plan()).toMatchObject({ status: 'done', outcome: 'cancelled', scalp: { scalps: 1, wins: 1 } });
    expect(u.v.position('BTC').size).toBe(0);
  });

  it('a market maker does not quote again by itself, and a Kill that was cut short only cancels', async () => {
    const t = await setup();
    const u = await setup();
    const agent = (id: number, status: string, owed: string | null) => db.prepare('insert into agents (user_id, status, owed, session_equity) values (?, ?, ?, 100)').run(id, status, owed);
    const stored = (id: number) => ({ ...db.prepare('select status, owed, session_equity from agents where user_id = ?').get(id) });
    agent(t.uid, 'quoting', null);
    agent(u.uid, 'killed', 'flatten');
    t.away(0.5);
    expect([stored(t.uid), stored(u.uid)]).toEqual([{ status: 'quoting', owed: null, session_equity: 100 }, { status: 'killed', owed: 'flatten', session_equity: 100 }]);
    expect(t.away(2)).toBe(true);
    expect([stored(t.uid), stored(u.uid)]).toEqual([{ status: 'paused', owed: 'cancel', session_equity: null }, { status: 'killed', owed: 'cancel', session_equity: null }]);
  });
});
