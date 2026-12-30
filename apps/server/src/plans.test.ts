import { describe, expect, it, vi } from 'vitest';
import { sliceWeights, type Bar, type MarketSpec, type MarketSym, type PlanInput, type TradeInput, type TwapInput } from '@monday/core';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
const { PlanBook } = await import('./plans');
const { SimVenue } = await import('./venue/sim');
const { upsertUser } = await import('./db');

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
  const book = new PlanBook(upsertUser(`0x${Math.random().toString(16).slice(2).padEnd(40, '0')}`), w.feed as never, () => v, (_s, m) => void alerts.push(m));
  v.on('fill', (f) => {
    const id = book.claim(f);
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
  return { ...w, v, book, tick, create, alerts, plan: () => book.views()[0], at: () => now };
}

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
    expect((await t.book.pause(w.id)).pausedByUser).toBe(true);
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
    await t.book.pause(p.id);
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
    expect(() => t.book.amend(w.id, { durationMin: 5 })).toThrow(/can only grow/);
    expect(() => t.book.amend(w.id, { marginUsd: 1 })).toThrow(/has filled already/);
    const changed = t.book.amend(w.id, { durationMin: 20, marginUsd: 200, limitPrice: 61_000 });
    expect(changed.input).toMatchObject({ durationMin: 20, marginUsd: 200, limitPrice: 61_000 });
    expect(changed.targetSize).toBeCloseTo(0.01666, 4);
    await t.book.pause(w.id);
    await expect(t.book.pause(999)).rejects.toThrow(/No such plan/);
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
    t.move(61_300); // through the trailed stop: the position closes in profit
    await t.tick(4);
    expect(t.v.position('BTC').size).toBe(0);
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
});

describe('Liquidity Bot and scheduling', () => {
  // The simulator's resting orders (its order map is private).
  const resting = (t: { v: unknown }) => [...(t.v as { orders: Map<string, { o: { sym: string; price?: number } }> }).orders.values()].map((x) => x.o).filter((o) => o.sym === 'BTC' && o.price != null);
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

  it('lays one order per side at each depth', async () => {
    const t = await setup(60_000);
    await t.create(liq({ mode: 'levels', depthsPct: [0.05, 0.2], refills: 1 }));
    await t.tick(6);
    const prices = resting(t).map((o) => o.price!).sort((a, b) => a - b);
    expect(prices).toEqual([59_880, 59_970, 60_030, 60_120]);
  });

  it('waits for its start time, then starts as if created then', async () => {
    const t = await setup(60_000);
    const startAt = Date.now() + 30_000;
    const view = await t.create(liq({ startAt }));
    expect(view.startsAt).toBe(startAt);
    await t.tick(10);
    expect(resting(t).length).toBe(0);
    expect(t.book.views()[0].note).toMatch(/^Starts at \d\d:\d\d UTC/);
    await t.tick(30);
    expect(resting(t).length).toBeGreaterThan(0);
    expect(t.book.views()[0].startsAt).toBeNull();
  });

  it('refuses a start time more than a week away', async () => {
    const t = await setup(60_000);
    expect(() => t.book.create(liq({ startAt: Date.now() + 8 * 86_400_000 }), [])).toThrow(/7 days/);
  });
});
