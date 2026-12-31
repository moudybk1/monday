// A Delta Neutral pair over two real accounts of one user: Paradex runs it, its second leg is on Hyperliquid. What each
// account books and limits, and what the pair does when the second venue answers late, not at all, or is killed.

import { afterEach, expect, it, vi } from 'vitest';
import type { MarketSpec, MarketSym, NeutralInput, Policy, VenueId } from '@monday/core';
import type { OrderSpec, VenueFill } from './venue/types';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_PROVIDER: 'anthropic', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '' });
const { Runner } = await import('./runner');
const { VenueHedge } = await import('./hedge/venue');
const { VenueError } = await import('./venue/types');
const { legsOn, saveVenueKey } = await import('./accounts');
const { db, upsertUser } = await import('./db');
const { Collector } = await import('./collector');

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((ok) => setImmediate(ok));
};
afterEach(() => void vi.useRealTimers());

const spec = (sym: MarketSym): MarketSpec => ({ sym, marketId: 1, priceTick: 0.1, sizeStep: 0.001, makerFeeBps: 0, takerFeeBps: 0, maxLeverage: 10, maintLeverage: 20, fundingIntervalSec: 3600 });
const POLICY: Policy = { mode: 'maker', markets: ['ETH'], preset: 'custom', quoteSizeUsd: 50, maxInventoryUsd: 500, minHalfSpreadBps: 4, maxDailyLossUsd: 15, maxLeverage: 3 };
const PAIR: NeutralInput = { kind: 'neutral', sym: 'BTC', bias: 'short', marginUsd: 200, leverage: 2, minAprPct: 15, exitAprPct: 0, lossLimitPct: 10, expiryHours: 168, hedgeVenue: 'hyperliquid' };
/** $400 a leg at 1,000, in four chunks. */
const FULL = 0.4, CHUNK = 0.1;
const px = { mark: 1_000 };
let users = 0;

/** An exchange account: what is true there (`real`), and what its session has been told (`position`). */
function exchange(name: string, funding: number) {
  let onFill: (f: VenueFill) => void = () => {};
  let n = 0;
  const flat = { size: 0, entryPrice: 0 };
  const v = {
    up: true, cash: 1_000, sent: [] as OrderSpec[], orders: new Map<string, OrderSpec>(),
    /** `lose`: the order is done but its answer never comes. `mute`: the stream says nothing. `lag`: the position trails its fills. */
    lose: false, mute: false, lag: false,
    real: flat, shown: flat, untold: [] as VenueFill[],
    trade: (side: 'bid' | 'ask', size: number, orderKey?: string) => {
      const d = side === 'bid' ? size : -size;
      const { size: was, entryPrice } = v.real;
      const cut = was * d < 0 ? Math.min(size, Math.abs(was)) : 0;
      const realizedUsd = cut * Math.sign(was) * (px.mark - entryPrice);
      const now = Number((was + d).toFixed(9));
      v.real = { size: now, entryPrice: !now ? 0 : cut ? entryPrice : (Math.abs(was) * entryPrice + size * px.mark) / Math.abs(now) };
      v.cash += realizedUsd;
      v.untold.push({ id: `${name}:${users}:${++n}`, sym: 'BTC', side, price: px.mark, size, feeUsd: 0, realizedUsd, isMaker: false, ts: Date.now(), orderKey });
      if (!v.mute) v.tell();
    },
    tell: () => {
      if (!v.lag) v.shown = v.real;
      for (const f of v.untold.splice(0)) onFill(f);
    },
    settling: () => v.shown !== v.real && !v.mute,
    readFills: async () => v.tell(),
    connect: async () => {
      if (!v.up) throw new VenueError('disconnected', 'down');
      return v.account();
    },
    close: () => void (onFill = () => {}), connected: () => v.up, quote: () => null, setQuote: async () => {},
    on: (e: string, cb: (f: VenueFill) => void) => {
      const had = onFill;
      if (e === 'fill') onFill = (f) => (had(f), cb(f));
    },
    account: () => ({ accountId: 1, balanceUsd: v.cash, canTrade: true }),
    position: (s: MarketSym) => (s === 'BTC' ? v.shown : flat),
    cancelAll: async (own = false) => void (own || v.orders.clear()),
    flatten: async () => void (v.real.size && v.trade(v.real.size > 0 ? 'ask' : 'bid', Math.abs(v.real.size))),
    placeOrder: async (o: OrderSpec) => {
      if (!v.up) throw new VenueError('disconnected', 'down');
      const key = `${name}:o${++n}`;
      if (o.trigger || o.postOnly) return v.orders.set(key, o), key;
      v.sent.push(o);
      v.trade(o.side, o.size, key);
      if (v.lose) throw new VenueError('disconnected', 'no answer');
      return key;
    },
    cancelOrder: async (key: string) => void v.orders.delete(key),
    working: (key: string) => v.orders.has(key),
  };
  const book = [{ price: 1_000, size: 1e6 }];
  const feed = {
    specs: () => ({ BTC: spec('BTC'), ETH: spec('ETH') }), candles: async () => [], fundingDay: async () => [funding],
    snapshot: (sym: MarketSym) => ({
      sym, mark: px.mark, oracle: px.mark, mid: px.mark, bestBid: px.mark - 0.1, bestAsk: px.mark + 0.1, bids: [{ ...book[0], price: px.mark - 0.1 }], asks: [{ ...book[0], price: px.mark + 0.1 }],
      fundingRate: funding, openInterest: 0, updatedAt: Date.now(),
    }),
  };
  return { v, feed };
}

/** Both accounts and their runners, wired to each other as the server does (index.ts). */
async function world() {
  vi.useFakeTimers({ toFake: ['Date'] });
  px.mark = 1_000;
  const uid = upsertUser(`0x${(++users).toString(16).padStart(40, 'd')}`);
  const alerts: string[] = [];
  const open = (venue: VenueId, other: VenueId, { v, feed }: ReturnType<typeof exchange>) => {
    const ledger = saveVenueKey(uid, venue, 'mainnet', { wallet: '0x1', accountId: 1, token: 't', secret: 's' });
    const r: InstanceType<typeof Runner> = new Runner(ledger, '0x1', 1, POLICY, {
      driver: { kind: 'live', venue, open: () => v, feed } as never, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet: '0x1', accountId: 1, token: 't', secret: 's' }),
      tell: (_s, m) => void alerts.push(m),
      hedge: (to) => (to === other && t.gone !== other ? (t.legs[other] ??= new VenueHedge(t[other]!.r, false, 0)) : null),
      hedged: () => legsOn(uid, venue, 'mainnet'),
      legFill: (f, reduces) => void [true, false].some((live) => t[other]!.r.plans.onHedgeFill(venue, f, reduces, live)),
      endPairs: () => t[other]!.r.plans.onKill(venue),
    });
    return { v, r, ledger };
  };
  const t = { gone: null as VenueId | null, legs: {} as Partial<Record<VenueId, InstanceType<typeof VenueHedge>>> } as Record<'paradex' | 'hyperliquid', ReturnType<typeof open>> & Record<VenueId, ReturnType<typeof open> | undefined> & { gone: VenueId | null; legs: Partial<Record<VenueId, InstanceType<typeof VenueHedge>>> };
  const a = exchange('paradex', 0.0001), b = exchange('hyperliquid', 0);
  const A = (t.paradex = open('paradex', 'hyperliquid', a)), B = (t.hyperliquid = open('hyperliquid', 'paradex', b));
  await A.r.connect();
  await B.r.connect();
  /** The server restarts: new runners on the same accounts. */
  const restart = async () => {
    done();
    t.legs = {};
    A.r = open('paradex', 'hyperliquid', a).r;
    B.r = open('hyperliquid', 'paradex', b).r;
    await A.r.connect();
    await B.r.connect();
  };
  const run = async (sec: number) => {
    for (let i = 0; i < sec; i++) {
      vi.setSystemTime(Date.now() + 1_000);
      A.r.tick();
      await settle();
      B.r.tick();
      await settle();
    }
  };
  const plan = () => A.r.plans.views()[0]!;
  const begin = async (sec = 70) => {
    await run(2); // the day's funding is read
    A.r.plans.create(PAIR, []);
    await run(sec);
  };
  const booked = () => (db.prepare("select count(*) as n, coalesce(sum(json_extract(detail, '$.realized')), 0) as usd from journal where user_id = ? and kind = 'hedge_fill'").get(A.ledger) as { n: number; usd: number });
  const opened = () => B.v.sent.filter((o) => o.side === 'bid').length;
  const done = () => (A.r.dispose(), B.r.dispose());
  return { A, B, t, run, begin, plan, booked, opened, alerts, done, restart };
}

it('hedges each chunk once', async () => {
  const { A, B, begin, plan, opened, booked, done } = await world();
  await begin();
  expect([plan().status, A.v.real.size, B.v.real.size, opened(), booked().n]).toEqual(['open', -FULL, FULL, 4, 4]);
  done();
});

it('books the second leg whoever closes it: its band stop, a kill there, the user', async () => {
  for (const how of ['stop', 'hand', 'kill', 'stop while the server is down', 'stop with the position a moment behind'] as const) {
    const { A, B, begin, run, plan, booked, done, restart } = await world();
    await begin();
    await run(60); // long after Flume's own last order there
    px.mark = 1_050;
    B.v.mute = how === 'stop while the server is down';
    B.v.lag = how === 'stop with the position a moment behind';
    if (how === 'kill') await B.r.kill('manual');
    else B.v.trade('ask', FULL, how === 'hand' ? 'elsewhere' : [...B.v.orders.keys()][0]);
    if (B.v.mute) await restart();
    if (B.v.lag) {
      expect(B.v.shown.size).toBe(FULL);
      expect(Math.abs(plan().neutral!.pnlUsd)).toBeLessThan(1); // not the booked result and the open one both
      B.v.lag = false;
      B.v.tell();
    }
    await run(5);
    expect(A.v.real.size).toBe(0);
    expect([how, plan().status, booked().n, booked().usd]).toEqual([how, 'done', 5, 20]);
    expect(Math.abs(plan().neutral!.pnlUsd)).toBeLessThan(1); // the other leg lost as much
    done();
  }
});

it("a move that nets out across the pair reaches neither account's daily or session limits, before and after it ends", async () => {
  for (const mark of [1_060, 940]) {
    const { A, B, begin, run, plan, done } = await world();
    await begin();
    const pnl = (r: typeof A.r) => [r.state().session!.pnlUsd, r.state().pnl.lossLimitUsedPct].map((x) => Math.round(x));
    await A.r.start({ stopLossUsd: 10, takeProfitUsd: 10 });
    await B.r.start({ stopLossUsd: 10, takeProfitUsd: 10 });
    px.mark = mark; // $24 on each leg
    await run(5);
    expect([A.r.status, B.r.status, plan().status]).toEqual(['quoting', 'quoting', 'open']);
    expect([pnl(A.r), pnl(B.r)]).toEqual([[0, 0], [0, 0]]);
    await A.r.plans.cancel(plan().id, true);
    await run(5);
    expect([plan().status, A.v.real.size, B.v.real.size]).toEqual(['done', 0, 0]);
    expect([A.r.status, B.r.status]).toEqual(['quoting', 'quoting']);
    expect([pnl(A.r), pnl(B.r)]).toEqual([[0, 0], [0, 0]]);
    done();
  }
});

it("a leg closed today while the server was down is in neither account's day once it is back", async () => {
  const { A, B, begin, plan, run, booked, done, restart } = await world();
  await begin();
  vi.setSystemTime(Date.parse('2030-01-02T09:00:00Z'));
  px.mark = 1_050;
  B.v.mute = true;
  B.v.trade('ask', FULL, [...B.v.orders.keys()][0]);
  vi.setSystemTime(Date.parse('2030-01-02T12:00:00Z'));
  await restart();
  B.v.mute = false;
  await run(5);
  expect([plan().status, booked().usd]).toEqual(['done', 20]);
  for (const r of [A.r, B.r]) expect(r.state().pnl.lossLimitUsedPct).toBeLessThan(5); // $15 is the limit
  done();
});

it("the Trade tab leaves the pair's leg on the other account alone", async () => {
  const { B, begin, done } = await world();
  await begin();
  expect(B.r.takenMarkets()).toContain('BTC');
  expect(B.r.state().markets.BTC!.holder).toBe('plan');
  await expect(B.r.manual.close('BTC', B.r.takenMarkets())).rejects.toThrow();
  expect(B.v.real.size).toBe(FULL);
  done();
});

it('a Kill on the second account ends the pair, one still entering or waiting included', async () => {
  for (const at of ['entering', 'in flight', 'waiting'] as const) {
    const { A, B, begin, run, plan, opened, done } = await world();
    let release = () => {};
    if (at === 'in flight') {
      const place = B.v.placeOrder;
      B.v.placeOrder = async (o) => (o.trigger || o.close || (await new Promise<void>((ok) => (release = ok))), place(o));
    }
    if (at === 'waiting') {
      await run(2);
      A.r.plans.create({ ...PAIR, minAprPct: 90 }, []); // it earns 87.6% now
      await run(3);
    } else await begin(3);
    expect([at, plan().status]).toEqual([at, at === 'waiting' ? 'waiting' : 'entering']);
    const before = opened();
    const killed = B.r.kill('manual');
    await settle();
    release();
    await settle();
    await killed;
    expect(B.v.real.size).toBe(0); // the Kill itself swept what landed behind it, whatever the pair does next
    await run(60);
    expect([at, plan().status, plan().outcome, A.v.real.size, B.v.real.size]).toEqual([at, 'done', 'killed', 0, 0]);
    expect(opened() - before).toBe(at === 'in flight' ? 1 : 0);
    done();
  }
});

it('sends no second order for one whose answer or fill has not come', async () => {
  for (const how of ['lost answer', 'silent stream', 'late position'] as const) {
    const { A, B, begin, run, plan, opened, done } = await world();
    if (how === 'lost answer') B.v.lose = B.v.mute = true;
    if (how === 'silent stream') B.v.mute = true;
    if (how === 'late position') B.v.lag = true;
    await begin(4);
    expect([how, opened(), B.v.real.size]).toEqual([how, 1, CHUNK]);
    if (how === 'late position') {
      await run(3);
      expect(opened()).toBe(1);
      B.v.shown = B.v.real;
      B.v.lag = false;
    } else await run(50); // read back by then
    expect(-A.v.real.size).toBeCloseTo(opened() * CHUNK, 9);
    B.v.lose = B.v.mute = false;
    await run(70);
    expect([how, plan().status, opened(), A.v.real.size, B.v.real.size]).toEqual([how, 'open', 4, -FULL, FULL]);
    done();
  }
});

it('an order that never filled is sent again once the venue says so', async () => {
  const { B, begin, run, plan, done } = await world();
  const place = B.v.placeOrder;
  B.v.placeOrder = async () => {
    throw new VenueError('disconnected', 'no answer');
  };
  await begin(5);
  B.v.placeOrder = place;
  await run(20);
  expect(B.v.real.size).toBe(0); // it may still land
  await run(100);
  expect([plan().status, B.v.real.size]).toEqual(['open', FULL]);
  done();
});

/** The pair's stops resting on the second venue. */
const stopsOn = (v: { orders: Map<string, OrderSpec> }) => [...v.orders.values()].flatMap((o) => (o.trigger ? [o.trigger.when] : []));

it('a restart finds the band on the second venue again: not laid twice, and gone with the pair', async () => {
  const { A, B, begin, run, plan, restart, done } = await world();
  await begin();
  const keys = [...B.v.orders.keys()];
  expect(stopsOn(B.v)).toEqual(['gte', 'lte']);
  await restart();
  await run(40);
  expect([...B.v.orders.keys()]).toEqual(keys);
  expect(plan().neutral!.hedgeStopsOnVenue).toBe(true);
  // One of the two is gone while the server is: only that one is placed again.
  B.v.orders.delete(keys[1]);
  await restart();
  await run(40);
  expect([stopsOn(B.v), B.v.orders.has(keys[0])]).toEqual([['gte', 'lte'], true]);
  await A.r.plans.cancel(plan().id, true);
  await run(10);
  expect([plan().status, stopsOn(B.v)]).toEqual(['done', []]);
  done();
});

it('a band the second venue takes only half of is not piled up, and one it will not let go is told to the user', async () => {
  const { A, B, begin, run, plan, alerts, done } = await world();
  const place = B.v.placeOrder, cancel = B.v.cancelOrder;
  B.v.placeOrder = async (o) => {
    if (o.trigger?.when === 'lte') throw new VenueError('rejected', 'price out of range');
    return place(o);
  };
  await begin();
  await run(120);
  expect(stopsOn(B.v)).toEqual(['gte']);
  B.v.placeOrder = place;
  await run(15);
  expect(stopsOn(B.v)).toEqual(['gte', 'lte']);
  B.v.cancelOrder = async () => { throw new VenueError('rejected', 'Too many requests'); };
  await A.r.plans.cancel(plan().id, true);
  await run(6);
  expect([plan().status, A.v.real.size, B.v.real.size]).toEqual(['open', 0, 0]); // both legs closed, its stops still there
  B.v.cancelOrder = cancel;
  await run(6);
  expect([plan().status, stopsOn(B.v), alerts.filter((a) => /may still rest/.test(a))]).toEqual(['done', [], []]);

  const w = await world();
  await w.begin();
  w.B.v.cancelOrder = async () => { throw new VenueError('rejected', 'Too many requests'); };
  await w.A.r.plans.cancel(w.plan().id, true);
  await w.run(30);
  expect([w.plan().status, w.alerts.filter((a) => /may still rest on Hyperliquid. Cancel it there/.test(a)).length]).toEqual(['done', 1]);
  w.done();
  done();
});

it('with the second venue gone, a leg with no hedge is closed, and the user hears of it', async () => {
  const { A, B, begin, run, plan, alerts, done } = await world();
  const place = B.v.placeOrder;
  B.v.placeOrder = async (o) => ((B.v.up = false), place(o)); // it goes down with the first hedge
  await begin(6);
  expect(A.v.real.size).toBe(-CHUNK);
  await run(30);
  expect(A.v.real.size).toBe(0);
  expect(alerts.filter((a) => /cannot reach Hyperliquid.*0\.1 BTC on Paradex has no hedge/.test(a)).length).toBe(1);
  await A.r.plans.cancel(plan().id, true);
  await run(10);
  expect(plan().status).not.toBe('done'); // that first hedge may have filled
  B.v.up = true;
  await run(40);
  expect([plan().status, plan().outcome]).toEqual(['done', 'cancelled']); // both legs were flat when it was asked for
  done();
});

it('with the second venue gone, a hedged pair keeps both legs until Close or a limit, and waits to close the other one', async () => {
  for (const how of ['close', 'band', 'key gone'] as const) {
    const { A, B, t, begin, run, plan, alerts, done } = await world();
    await begin();
    B.v.up = false;
    if (how === 'key gone') t.gone = 'hyperliquid';
    await run(60);
    expect([how, plan().status, A.v.real.size]).toEqual([how, 'open', -FULL]);
    expect(alerts.filter((a) => /The pair stays open/.test(a)).length).toBe(1);
    expect(Math.abs(plan().neutral!.hedgeSize)).toBe(FULL); // as last seen
    if (how === 'band') px.mark = plan().neutral!.bandUp! + 1;
    else await A.r.plans.cancel(plan().id, true);
    await run(10);
    expect([how, A.v.real.size, B.v.real.size]).toEqual([how, 0, FULL]);
    expect(plan().status).not.toBe('done');
    expect(plan().neutral!.closing).toBe(true);
    expect(alerts.filter((a) => /the Hyperliquid leg \(0\.4 BTC\) stays open with no hedge/.test(a)).length).toBe(1);
    B.v.up = true;
    t.gone = null;
    await run(15);
    expect([how, plan().status, plan().outcome, B.v.real.size]).toEqual([how, 'done', how === 'band' ? 'stop_loss' : 'closed', 0]);
    done();
  }
});
