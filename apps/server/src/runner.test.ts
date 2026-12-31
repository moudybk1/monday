import { afterEach, expect, it, vi } from 'vitest';
import { PRESETS, type MarketSym, type Policy, type Side, type TwapInput } from '@monday/core';
import type { OrderSpec, TapeTrade, VenueFill } from './venue/types';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_PROVIDER: 'anthropic', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '' });
const { Runner } = await import('./runner');
const { VenueError } = await import('./venue/types');
const { db, simStore, upsertUser } = await import('./db');
const { createPaperDriver } = await import('./venue/paper');
const { Collector } = await import('./collector');

const settle = () => new Promise((ok) => setImmediate(ok));
afterEach(() => void vi.useRealTimers());

/** A one-market Perpl feed with a tape the test prints to, behind the real paper venue and the SQLite account store. */
function paperWorld(extra: { minNotionalUsd?: number } = {}) {
  const listeners: ((t: TapeTrade) => void)[] = [];
  const spec = { sym: 'BTC' as const, marketId: 1, priceTick: 0.1, sizeStep: 0.0001, makerFeeBps: 0.45, takerFeeBps: 3.45, maxLeverage: 10, ...extra };
  const book = { mark: 100_000, bestBid: 99_990, bestAsk: 100_010 };
  const feed = {
    start: async () => {}, stop() {}, candles: async () => [], specs: () => ({ BTC: spec }), onTrade: (cb: (t: TapeTrade) => void) => listeners.push(cb),
    snapshot: (sym: MarketSym) => (sym !== 'BTC' ? null : {
      sym, ...book, oracle: book.mark, mid: (book.bestBid + book.bestAsk) / 2, fundingRate: 0, openInterest: 0, updatedAt: Date.now(),
      bids: [{ price: book.bestBid, size: 1 }], asks: [{ price: book.bestAsk, size: 1 }],
    }),
  };
  const driver = createPaperDriver({ kind: 'live', feed } as never, simStore);
  return { driver, feed, book, print: (t: TapeTrade) => listeners.forEach((cb) => cb(t)) };
}
const POLICY: Policy = { mode: 'maker', markets: ['BTC'], preset: 'custom', quoteSizeUsd: 50, maxInventoryUsd: 500, minHalfSpreadBps: 4, maxDailyLossUsd: 50, maxLeverage: 3 };
function runnerOn(driver: never, wallet: string, policy = POLICY) {
  const deps = { driver, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet, accountId: 1, token: 't', secret: 's' }) };
  return new Runner(upsertUser(wallet), wallet, 1, policy, deps);
}

it('a kill while Perpl is unreachable cancels and flattens once it is back', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const v = {
    up: true, orders: 2, size: 0.01,
    connect: async () => v.account(), close() {}, on() {}, connected: () => v.up, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: 1_000, canTrade: true }),
    position: () => ({ size: v.size, entryPrice: 0 }),
    cancelAll: async () => { if (!v.up) throw new VenueError('disconnected', 'trading socket is down'); v.orders = 0; },
    flatten: async () => { if (!v.up) throw new VenueError('disconnected', 'trading socket is down'); v.size = 0; },
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const policy: Policy = { mode: 'maker', markets: ['BTC'], preset: 'balanced', ...PRESETS.balanced };
  const r = new Runner(upsertUser('0xabc'), '0xabc', 1, policy, { driver, collector: {} as never, k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xabc', accountId: 1, token: 't', secret: 's' }) });
  await r.start();
  expect(r.makerMarkets()).toEqual(['BTC']);
  v.up = false;
  await r.kill('stale_data');
  expect([v.orders, v.size]).toEqual([2, 0.01]); // nothing reached Perpl
  expect(r.makerMarkets()).toEqual(['BTC']); // the position is still open: no plan may take BTC yet

  v.up = true;
  r.tick();
  await settle();
  expect(v.orders).toBe(2); // retries wait 10 s after a failure

  vi.setSystemTime(Date.now() + 11_000);
  r.tick();
  await settle();
  expect([v.orders, v.size]).toEqual([0, 0]);
  expect(r.makerMarkets()).toEqual([]); // flat and killed: BTC is free for a plan
});

it('a Kill does not wait for a sweep the exchange takes long over: it closes, and closes again what an order opened behind it', async () => {
  let swept = () => {};
  const did: string[] = [];
  const v = {
    size: 0.01, connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: 1_000, canTrade: true }), position: () => ({ size: v.size, entryPrice: 100_000 }),
    cancelAll: () => new Promise<void>((ok) => (swept = () => (did.push('swept'), ok()))),
    flatten: async () => void (did.push(`closed ${v.size}`), (v.size = 0)),
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({ BTC: { sizeStep: 0.0001 } }), snapshot: () => null, candles: async () => [] } } as never;
  const r = runnerOn(driver, '0xabd');
  await r.connect();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const kill = r.kill('manual');
  await vi.advanceTimersByTimeAsync(2_000);
  expect(did).toEqual([]); // a sweep that answers in time goes first, as before
  await vi.advanceTimersByTimeAsync(1_500);
  expect(did).toEqual(['closed 0.01']);
  expect(r.owes).toBe('flatten'); // not done while orders may still rest
  v.size = 0.02; // one of them filled before its cancel went through
  swept();
  await kill;
  expect(did).toEqual(['closed 0.01', 'swept', 'closed 0.02']);
  expect([v.size, r.owes]).toEqual([0, null]);
  r.dispose();
});

it('resume is refused while a kill still owes its flatten, and allowed once the position is closed', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const v = {
    up: true, size: 0.01,
    connect: async () => v.account(), close() {}, on() {}, connected: () => v.up, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: 1_000, canTrade: true }), position: () => ({ size: v.size, entryPrice: 0 }),
    cancelAll: async () => { if (!v.up) throw new VenueError('disconnected', 'trading socket is down'); },
    flatten: async () => { if (!v.up) throw new VenueError('disconnected', 'trading socket is down'); v.size = 0; },
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const r = new Runner(upsertUser('0xres'), '0xres', 1, POLICY, { driver, collector: {} as never, k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xres', accountId: 1, token: 't', secret: 's' }) });
  await r.start();
  v.up = false;
  await r.kill('manual');
  v.up = true;
  await expect(r.start()).rejects.toThrow(/still closing/);
  expect([r.status, r.owes, v.size]).toEqual(['killed', 'flatten', 0.01]); // the duty survives the attempt

  vi.setSystemTime(Date.now() + 11_000);
  r.tick();
  await settle();
  expect([r.owes, v.size]).toEqual([null, 0]);
  await r.start();
  expect(r.status).toBe('quoting');
});

it('a Start the balance cannot carry is refused before it quotes, with no plans running too', async () => {
  const v = {
    balance: 20, size: 0.01,
    connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: v.balance, canTrade: true }), position: () => ({ size: v.size, entryPrice: 0 }),
    cancelAll: async () => {}, flatten: async () => { v.size = 0; },
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const r = new Runner(upsertUser('0xpoor'), '0xpoor', 1, POLICY, { driver, collector: {} as never, k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xpoor', accountId: 1, token: 't', secret: 's' }) });
  await expect(r.start({ stopLossUsd: null, takeProfitUsd: null })).rejects.toThrow(/has \$20 on Hyperliquid; this market maker needs/);
  expect(r.status).not.toBe('quoting');
  expect(v.size).toBe(0.01); // nothing was killed or closed
  v.balance = 1_000;
  await r.start({ stopLossUsd: null, takeProfitUsd: null });
  expect(r.status).toBe('quoting');
});

it('a stopped agent leaves its position alone, even past the daily loss limit', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const v = {
    size: 0.01, balance: 1_000,
    connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: v.balance, canTrade: true }), position: () => ({ size: v.size, entryPrice: 0 }),
    cancelAll: async () => {}, flatten: async () => { v.size = 0; },
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const r = new Runner(upsertUser('0xstp'), '0xstp', 1, POLICY, { driver, collector: {} as never, k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xstp', accountId: 1, token: 't', secret: 's' }) });
  await r.start();
  r.tick(); // sets the day's starting equity
  await r.pause();
  expect([r.status, v.size]).toEqual(['paused', 0.01]);

  v.balance = 1_000 - POLICY.maxDailyLossUsd - 10;
  r.tick();
  await settle();
  expect([r.status, v.size]).toEqual(['paused', 0.01]); // stop means stop: the position is the user's now
});

it('a kill that could not reach Perpl is still finished after a restart', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const v = {
    up: false, size: 0.01,
    connect: async () => v.account(), close() {}, on() {}, connected: () => v.up, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: 1_000, canTrade: true }), position: () => ({ size: v.size, entryPrice: 0 }),
    cancelAll: async () => { if (!v.up) throw new VenueError('disconnected', 'trading socket is down'); },
    flatten: async () => { if (!v.up) throw new VenueError('disconnected', 'trading socket is down'); v.size = 0; },
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const deps = { driver, collector: {} as never, k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xdef', accountId: 1, token: 't', secret: 's' }) };
  const uid = upsertUser('0xdef');
  const before = new Runner(uid, '0xdef', 1, POLICY, deps);
  await before.start();
  await before.kill('manual');
  before.dispose(); // the process restarts before Perpl is back

  const after = new Runner(uid, '0xdef', 1, POLICY, deps);
  expect(after.state()).toMatchObject({ status: 'killed', killReason: 'manual' });
  await after.resumeCleanup();
  expect(after.state().closing).toBe('flatten');
  v.up = true;
  vi.setSystemTime(Date.now() + 11_000);
  after.tick();
  await settle();
  expect(v.size).toBe(0);
  expect(after.state().closing).toBeNull();
  expect((db.prepare('select owed from agents where user_id = ?').get(uid) as { owed: string | null }).owed).toBeNull();
});

it('a paper account survives a restart, and its fill traces back to the request and the market behind it', async () => {
  const w = paperWorld();
  const wallet = '0x00000000000000000000000000000000000000a1';
  const r = runnerOn(w.driver as never, wallet);
  await r.start();
  r.tick();
  await settle();
  const bid = r.state().markets.BTC!.quotes.bid!;
  expect(bid).not.toBeNull();
  w.print({ sym: 'BTC', price: bid.price - 1, size: 1, side: 'sell' }); // a taker sweeps through the bid
  const s1 = r.state();
  expect(s1.markets.BTC!.position.size).toBe(bid.size);
  expect(s1.fills[0].realizedUsd).toBeNull(); // an opening fill closed nothing

  const row = db.prepare('select quote_event_id, ctx from fills where user_id = (select id from users where wallet = ?)').get(wallet) as { quote_event_id: number; ctx: string };
  const placed = db.prepare('select action, side, price, ok from quote_events where id = ?').get(row.quote_event_id);
  expect(placed).toMatchObject({ action: 'place', side: 'bid', price: bid.price, ok: 1 });
  expect(JSON.parse(row.ctx)).toMatchObject({ quoteEventId: row.quote_event_id, market: { bestBid: 99_990, bestAsk: 100_010 }, stage: 'normal' });

  r.dispose(); // restart
  const again = runnerOn(w.driver as never, wallet);
  await again.start();
  const s2 = again.state();
  expect(s2.account.balanceUsd).toBe(s1.account.balanceUsd);
  expect(s2.markets.BTC!.position).toEqual(s1.markets.BTC!.position);
  expect(s2.pnl.realizedUsd).toBe(s1.pnl.realizedUsd);
  expect(s2.pnl.feesUsd).toBe(s1.pnl.feesUsd);
  expect(s2.fills[0].realizedUsd).toBeNull();
  again.dispose();
});

it('a fill message seen twice counts once, and a deposit is neither profit nor take profit', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let onFill: (f: VenueFill) => void = () => {};
  const v = {
    balance: 1_000,
    connect: async () => v.account(), close() {}, connected: () => true, quote: () => null, setQuote: async () => {}, cancelAll: async () => {}, flatten: async () => {},
    on: (e: string, cb: never) => { if (e === 'fill') onFill = cb; },
    account: () => ({ accountId: 1, balanceUsd: v.balance, canTrade: true }), position: () => ({ size: 0, entryPrice: 0 }),
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const deps = { driver, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xfee', accountId: 1, token: 't', secret: 's' }) };
  const r = new Runner(upsertUser('0xfee'), '0xfee', 1, POLICY, deps);
  await r.start({ stopLossUsd: null, takeProfitUsd: 5 });
  r.tick();

  const fill: VenueFill = { id: 'perpl:1:0xabc:1:7', sym: 'BTC', side: 'ask', price: 100_000, size: 0.001, feeUsd: 0.05, realizedUsd: 2, isMaker: true, ts: Date.now() };
  v.balance += 2 - 0.05;
  onFill(fill);
  onFill(fill); // the same fill again after a reconnect
  expect(r.state().pnl).toMatchObject({ realizedUsd: 2, feesUsd: 0.05 });

  v.balance += 100; // a deposit
  for (let i = 0; i < 20; i++) {
    vi.setSystemTime(Date.now() + 1_000);
    r.tick();
  }
  const s = r.state();
  expect(s.status).toBe('quoting'); // +$101.95 of equity, but only $1.95 of it is trading: no take profit
  expect(s.session!.pnlUsd).toBeCloseTo(1.95);
  expect(s.pnl.depositsUsd).toBe(100);
});

function fillVenue() {
  let onFill: (f: VenueFill) => void = () => {};
  const v = {
    size: 0, closes: [] as OrderSpec[],
    connect: async () => v.account(), close() {}, connected: () => true, quote: () => null, setQuote: async () => {}, cancelAll: async () => {},
    flatten: async () => { throw new Error('a run that ends closes its own positions, not the account'); },
    placeOrder: async (o: OrderSpec) => { v.closes.push(o); v.size = 0; return 'k'; },
    on: (e: string, cb: never) => { if (e === 'fill') onFill = cb; },
    account: () => ({ accountId: 1, balanceUsd: 1_000, canTrade: true }), position: (s: MarketSym) => ({ size: s === 'BTC' ? v.size : 0, entryPrice: 100_000 }),
    fill: (id: string, size: number) => onFill({ id, sym: 'BTC', side: 'bid', price: 100_000, size, feeUsd: 0, realizedUsd: 0, isMaker: true, ts: Date.now() }),
  };
  return v;
}

it('a run ends at its time, closes its position and starts the next while repeats are left', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const v = fillVenue();
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const r = new Runner(upsertUser('0xrun'), '0xrun', 1, POLICY, { driver, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xrun', accountId: 1, token: 't', secret: 's' }) });
  await r.start({ stopLossUsd: null, takeProfitUsd: null, runMin: 5, repeat: 1 });
  const first = r.state().session!;
  expect(first.endsAt).toBe(first.startedAt + 5 * 60_000);
  v.size = 0.001;
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
  r.tick();
  for (let i = 0; i < 5; i++) await settle();
  expect(v.closes).toMatchObject([{ sym: 'BTC', side: 'ask', size: 0.001, close: true }]);
  const second = r.state();
  expect(second.status).toBe('quoting'); // the repeat
  expect(second.session).toMatchObject({ repeat: 0 });
  expect(second.session!.startedAt).toBeGreaterThan(first.startedAt);
  expect(second.lastRun?.why).toBe('time');
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
  r.tick();
  for (let i = 0; i < 5; i++) await settle();
  expect(r.state().status).toBe('paused'); // no repeats left
  expect(v.closes).toHaveLength(1); // flat already
});

it('a run ends once its own fills reach the volume target', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const v = fillVenue();
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const r = new Runner(upsertUser('0xvol'), '0xvol', 1, POLICY, { driver, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xvol', accountId: 1, token: 't', secret: 's' }) });
  await r.start({ stopLossUsd: null, takeProfitUsd: null, volumeTargetUsd: 250 });
  v.fill('perpl:1:0xvol:1:1', 0.001); // $100
  r.tick();
  await settle();
  expect(r.state()).toMatchObject({ status: 'quoting', session: { volumeUsd: 100, volumeTargetUsd: 250 } });
  v.fill('perpl:1:0xvol:1:2', 0.002); // $300 in all
  vi.setSystemTime(Date.now() + 1_000);
  r.tick();
  for (let i = 0; i < 5; i++) await settle();
  expect(r.state()).toMatchObject({ status: 'paused', lastRun: { why: 'volume' } });
});

it('margin moving between Perpl\'s cash and position messages is not a loss; a real loss still stops Flume', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let onFill: (f: VenueFill) => void = () => {};
  const v = {
    balance: 1_000, size: 0,
    connect: async () => v.account(), close() {}, connected: () => true, quote: () => null, setQuote: async () => {}, cancelAll: async () => {}, flatten: async () => { v.size = 0; },
    on: (e: string, cb: never) => { if (e === 'fill') onFill = cb; },
    account: () => ({ accountId: 1, balanceUsd: v.balance, canTrade: true }), position: () => ({ size: v.size, entryPrice: 0 }),
    settling: () => v.pending,
    pending: false,
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const deps = { driver, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xmgn', accountId: 1, token: 't', secret: 's' }) };
  const r = new Runner(upsertUser('0xmgn'), '0xmgn', 1, { ...POLICY, maxDailyLossUsd: 1 }, deps);
  await r.start();
  const ticks = (n: number) => {
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(Date.now() + 1_000);
      r.tick();
    }
  };
  ticks(1);

  // 2026-10-12: a fill's cash message took $2 of margin out seconds before its position message showed it.
  const fill = { sym: 'BTC' as const, price: 100_000, size: 0.0002, feeUsd: 0.01, isMaker: true, ts: Date.now() };
  onFill({ ...fill, id: 'perpl:1:0xm:1:1', side: 'bid', realizedUsd: 0 });
  v.size = 0.0002;
  v.balance -= 2 + 0.01;
  ticks(4);
  expect(r.status).toBe('quoting');
  v.balance += 2;
  ticks(20);
  expect(r.state().pnl.lossLimitUsedPct).toBeCloseTo(1); // the $0.01 fee, of a $1 limit

  // The position message 20 s late, longer than the 15 s a cash move needs to be booked: still not a withdrawal.
  onFill({ ...fill, id: 'perpl:1:0xm:3:3', side: 'bid', realizedUsd: 0, feeUsd: 0 });
  v.pending = true;
  v.balance -= 2;
  ticks(20);
  v.pending = false;
  v.balance += 2;
  ticks(20);
  expect(r.state()).toMatchObject({ status: 'quoting', pnl: { depositsUsd: 0 } });
  expect(r.state().pnl.lossLimitUsedPct).toBeCloseTo(1);

  onFill({ ...fill, id: 'perpl:1:0xm:2:2', side: 'ask', realizedUsd: -1.5 });
  v.size = 0;
  v.balance -= 1.5 + 0.01;
  ticks(1);
  expect(r.state()).toMatchObject({ status: 'killed', killReason: 'loss_limit' });
  r.dispose();
});

it('the first governor review waits for volatility, and goes ahead without it when the candles never come', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const reviews = (wallet: string) => (db.prepare("select evidence from decisions where user_id = (select id from users where wallet = ?) and source in ('governor', 'fallback')").all(wallet) as { evidence: string }[])
    .map((d) => JSON.parse(d.evidence).market.sigma1mBps as number);
  const w = paperWorld();
  const waiting: ((cs: { c: number }[]) => void)[] = []; // volatility asks for candles, and so does the day's volume
  w.feed.candles = (() => new Promise((ok) => waiting.push(ok))) as never;

  const wallet = '0x00000000000000000000000000000000000000d1';
  const r = runnerOn(w.driver as never, wallet);
  await r.start();
  r.tick();
  await settle();
  r.tick();
  await settle();
  expect(reviews(wallet)).toEqual([]);
  expect(r.state().markets.BTC!.params.size_mult).toBe(0.5); // quoting meanwhile, at the cautious starting size
  for (const ok of waiting) ok([100_000, 100_100, 99_950, 100_080].map((c) => ({ c })));
  await settle();
  r.tick();
  await settle();
  expect(reviews(wallet)).toHaveLength(1);
  expect(reviews(wallet)[0]).toBeGreaterThan(0);
  r.dispose();

  const late = '0x00000000000000000000000000000000000000d2';
  const r2 = runnerOn(w.driver as never, late);
  await r2.start();
  r2.tick();
  await settle();
  expect(reviews(late)).toEqual([]);
  vi.setSystemTime(Date.now() + 31_000);
  r2.tick();
  await settle();
  expect(reviews(late)).toEqual([0]);
  r2.dispose();
});

it('dropping a market from the policy keeps its position in view and works its exit', async () => {
  const w = paperWorld();
  const wallet = '0x00000000000000000000000000000000000000b2';
  simStore.save(wallet, 1_000, { BTC: { size: 0.002, entryPrice: 99_000 } }, []); // long $200, $2 up
  // Flume's own fill opened it: the exit is Flume's to work.
  db.prepare('insert into fills (id, user_id, sym, side, price, size, fee, is_maker, ts) values (?,?,?,?,?,?,?,?,?)').run('own-b2', upsertUser(wallet), 'BTC', 'bid', 99_000, 0.002, 0, 1, Date.now());
  const r = runnerOn(w.driver as never, wallet);
  await r.start();
  r.setPolicy({ ...POLICY, markets: ['ETH'] });
  r.tick();
  await settle();
  const btc = r.state().markets.BTC!;
  expect(btc).toMatchObject({ inPolicy: false, stage: 'reduce' });
  expect(btc.position.unrealizedUsd).toBeCloseTo(2);
  expect(r.state().pnl.unrealizedUsd).toBeCloseTo(2);
  expect(btc.quotes.bid).toBeNull(); // no new inventory
  expect(btc.quotes.ask!.size).toBeLessThanOrEqual(0.002); // only the exit, never a flip
  r.dispose();

  // The same position opened by hand, in a market Flume has not traded: the user's, left alone (2026-10-12).
  const hand = '0x00000000000000000000000000000000000000b4';
  simStore.save(hand, 1_000, { BTC: { size: 0.002, entryPrice: 99_000 } }, []);
  const r2 = runnerOn(w.driver as never, hand, { ...POLICY, markets: ['ETH'] });
  await r2.start();
  r2.tick();
  await settle();
  expect(r2.state().markets.BTC!.quotes).toEqual({ bid: null, ask: null });
  expect(r2.state().pnl.unrealizedUsd).toBeCloseTo(2); // still in view and in the account's equity
  r2.dispose();
});

it('never adds to a position: with one open, only its exit is quoted (2026-10-12)', async () => {
  const w = paperWorld();
  const wallet = '0x00000000000000000000000000000000000000b3';
  simStore.save(wallet, 1_000, { BTC: { size: 0.0005, entryPrice: 99_000 } }, []); // long $50, well under the $500 limit
  const r = runnerOn(w.driver as never, wallet);
  await r.start();
  r.tick();
  await settle();
  const btc = r.state().markets.BTC!;
  expect(btc).toMatchObject({ inPolicy: true, stage: 'reduce' });
  expect(btc.quotes.bid).toBeNull();
  expect(btc.quotes.ask!.size).toBeLessThanOrEqual(0.0005);
  r.dispose();
});

it('cash that moves while Flume is stopped is not PnL: a deposit during a restart, a withdrawal while paused and flat', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const v = {
    balance: 1_000,
    connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {}, cancelAll: async () => {}, flatten: async () => {},
    account: () => ({ accountId: 1, balanceUsd: v.balance, canTrade: true }), position: () => ({ size: 0, entryPrice: 0 }),
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const deps = { driver, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xca5', accountId: 1, token: 't', secret: 's' }) };
  const uid = upsertUser('0xca5');
  const ticks = (r: InstanceType<typeof Runner>, n = 20) => {
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(Date.now() + 1_000);
      r.tick();
    }
  };
  const before = new Runner(uid, '0xca5', 1, POLICY, deps);
  await before.start();
  ticks(before, 2);
  await before.shutdown(); // Ctrl+C

  v.balance += 100; // deposited while the server was down
  const after = new Runner(uid, '0xca5', 1, POLICY, deps);
  await after.start(); // boot resume
  ticks(after);
  expect(after.state().pnl).toMatchObject({ depositsUsd: 100, lossLimitUsedPct: 0 });
  expect(after.state().pnl.todayUsd).toBeCloseTo(0);

  await after.pause();
  v.balance -= 50; // withdrawn while paused, with no position
  ticks(after);
  await after.start();
  ticks(after, 2);
  expect(after.state().status).toBe('quoting'); // not a $50 loss against a $50 limit
  expect(after.state().pnl.lossLimitUsedPct).toBe(0);
  after.dispose();
});

it('a Stop during a boot resume is saved, and cash withdrawn while stopped is not a loss at the next Start (2026-10-12)', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const v = {
    balance: 1_000,
    connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {}, cancelAll: async () => {}, flatten: async () => {},
    account: () => ({ accountId: 1, balanceUsd: v.balance, canTrade: true }), position: () => ({ size: 0, entryPrice: 0 }),
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const deps = { driver, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xb00', accountId: 1, token: 't', secret: 's' }) };
  const uid = upsertUser('0xb00');
  const status = () => (db.prepare('select status from agents where user_id = ?').get(uid) as { status: string }).status;
  const ticks = (r: InstanceType<typeof Runner>, n: number) => {
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(Date.now() + 1_000);
      r.tick();
    }
  };
  const a = new Runner(uid, '0xb00', 1, POLICY, deps);
  await a.start();
  ticks(a, 2);
  await a.shutdown(); // a deploy while quoting

  const b = new Runner(uid, '0xb00', 1, POLICY, deps); // boot is resuming it
  await b.pause(); // Stop pressed before the resume landed
  expect(status()).toBe('paused');
  b.dispose(); // and another restart while stopped

  v.balance -= 500; // withdrawn while stopped and flat
  const c = new Runner(uid, '0xb00', 1, POLICY, deps);
  ticks(c, 2);
  expect(c.state().status).toBe('paused'); // not resumed
  await c.start();
  ticks(c, 20);
  expect(c.state()).toMatchObject({ status: 'quoting', killReason: null }); // not a $500 loss against a $50 limit
  expect(c.state().pnl.lossLimitUsedPct).toBe(0);
  c.dispose();
});

/** A scripted Perpl account for the lifecycle tests: one market, a position, and every cleanup call recorded. */
function scriptedVenue(wallet: string) {
  const v = {
    size: 0.01, balance: 1_000, down: false, gate: null as Promise<void> | null, errors: [] as ((e: unknown) => void)[], cancels: [] as boolean[], flattens: 0,
    connect: async () => {
      if (v.down) throw new VenueError('disconnected', 'Perpl is unreachable');
      await v.gate;
      return v.account();
    },
    close() {}, connected: () => true, quote: () => null, setQuote: async () => {},
    on: (event: string, cb: (e: unknown) => void) => void (event === 'error' && v.errors.push(cb)),
    account: () => ({ accountId: 1, balanceUsd: v.balance, canTrade: true }), position: () => ({ size: v.size, entryPrice: 0 }),
    cancelAll: async (onlyOwn?: boolean) => void v.cancels.push(onlyOwn ?? false),
    flatten: async () => { v.flattens++; v.size = 0; },
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const deps = { driver, collector: {} as never, k: () => 0, notify: () => {}, creds: () => ({ wallet, accountId: 1, token: 't', secret: 's' }) };
  return { v, deps, uid: upsertUser(wallet) };
}

it('a Kill pressed while Start is still connecting wins: the agent stays killed and the flatten stays owed', async () => {
  const { v, deps, uid } = scriptedVenue('0xe90');
  let release!: () => void;
  v.gate = new Promise((ok) => (release = ok));
  const r = new Runner(uid, '0xe90', 1, POLICY, deps);
  const starting = r.start();
  await r.kill('manual'); // Perpl not connected yet: the flatten cannot land, so it is owed
  release();
  await starting;
  expect([r.status, r.owes, v.size]).toEqual(['killed', 'flatten', 0.01]);
});

it('Stop cancels only Flume\'s own orders, a Kill sweeps them all, and nothing that fails after Stop closes the position', async () => {
  const { v, deps, uid } = scriptedVenue('0x570');
  const r = new Runner(uid, '0x570', 1, POLICY, deps);
  await r.start();
  await r.pause();
  expect(v.cancels).toEqual([true]); // the user's own stop loss and take profit orders stay

  // Requests rejected after Stop, then the key revoked: still stopped, still holding the position, nothing owed.
  for (let i = 0; i < 3; i++) (r as unknown as { onOrderError(e: unknown): void }).onOrderError(new VenueError('rejected', 'order rejected'));
  v.errors.forEach((cb) => cb(new VenueError('revoked', 'key revoked')));
  await settle();
  expect([r.status, r.owes, v.size, v.flattens]).toEqual(['paused', null, 0.01, 0]);
  db.prepare("update perpl_credentials set status = 'active' where user_id = ?").run(uid);

  await r.start();
  await r.kill('manual');
  expect(v.cancels).toEqual([true, false]);
  expect(v.size).toBe(0);
});

it('an agent saved as quoting resumes by itself, retries while Perpl is down, and keeps its session\'s start', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { v, deps, uid } = scriptedVenue('0x2e5');
  const before = new Runner(uid, '0x2e5', 1, POLICY, deps);
  await before.start({ stopLossUsd: 20, takeProfitUsd: null });
  const startedAt = () => (db.prepare('select started_at s from agents where user_id = ?').get(uid) as { s: number }).s;
  const sessionStart = startedAt();
  before.dispose(); // the process stops without a clean shutdown

  vi.setSystemTime(Date.now() + 60_000);
  v.down = true;
  const after = new Runner(uid, '0x2e5', 1, POLICY, deps);
  after.tick();
  await settle();
  expect(after.status).toBe('idle'); // Perpl unreachable at boot

  v.down = false;
  after.tick(); // too soon: retries wait 10 s
  await settle();
  expect(after.status).toBe('idle');
  vi.setSystemTime(Date.now() + 11_000);
  after.tick();
  await settle();
  expect(after.status).toBe('quoting');
  expect(after.state().session).toMatchObject({ stopLossUsd: 20 });
  expect(startedAt()).toBe(sessionStart); // a resume must not move the session start: deposits since then stay deposits
  after.dispose();
});

/** A venue that keeps a plan's resting orders, so a tick can see what a kill left behind. */
function planVenue(wallet: string, placeOrder?: () => Promise<string>) {
  const orders = new Set<string>();
  let oid = 0;
  const v = {
    size: 0, placed: 0,
    connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: 1_000, canTrade: true }), position: () => ({ size: v.size, entryPrice: 0 }),
    // The sweep takes a moment, as Perpl's does: a tick lands while the kill is between its cancel and its flatten.
    cancelAll: async () => { orders.clear(); await new Promise((ok) => setTimeout(ok, 20)); },
    flatten: async () => { v.size = 0; },
    placeOrder: async (o: { price?: number; postOnly?: boolean }) => {
      v.placed++;
      if (placeOrder) return placeOrder();
      const key = `1:${++oid}`;
      if (o.price != null && o.postOnly) orders.add(key);
      return key;
    },
    cancelOrder: async (key: string) => void orders.delete(key), working: (key: string) => orders.has(key),
  };
  const spec = { sym: 'BTC' as const, marketId: 1, priceTick: 0.1, sizeStep: 0.0001, makerFeeBps: 0.45, takerFeeBps: 3.45, maxLeverage: 10 };
  const feed = {
    specs: () => ({ BTC: spec }), candles: async () => [],
    snapshot: (s: MarketSym) => (s === 'BTC' ? { sym: 'BTC', mark: 100_000, oracle: 100_000, mid: 100_000, bestBid: 99_990, bestAsk: 100_010, bids: [], asks: [], fundingRate: 0, openInterest: 0, updatedAt: Date.now() } : null),
  };
  const driver = { kind: 'live', open: () => v, feed } as never;
  const r = new Runner(upsertUser(wallet), wallet, 1, { ...POLICY, markets: ['ETH'] }, { driver, collector: {} as never, k: () => 0, notify: () => {}, creds: () => ({ wallet, accountId: 1, token: 't', secret: 's' }) });
  const twap = { kind: 'twap' as const, sym: 'BTC' as const, bias: 'long' as const, marginUsd: 100, leverage: 5, durationMin: 10, slices: 2, style: 'passive' as const, limitPrice: null, stopLossPct: 2, takeProfitPct: null };
  return { v, r, orders, twap };
}

it('a kill lets no plan post a new entry while it sweeps and flattens', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { v, r, orders, twap } = planVenue('0xkplan');
  await r.connect();
  r.plans.create(twap, [], 0);
  await settle();
  expect(orders.size).toBe(1); // the first slice rests as a maker order
  const kill = r.kill('manual');
  await settle(); // the sweep took the slice off the book and is still in flight
  r.tick();
  await settle();
  await kill;
  expect(r.plans.running()).toEqual([]);
  expect(orders.size).toBe(0); // nothing of the plan's rests after the kill
  r.dispose();
});

it("a TWAP slice the venue refuses is tried again after a pause, not every second", async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { v, r, twap } = planVenue('0xtwapno', async () => { throw new VenueError('rejected', 'Perpl order failed: PriceOutOfRange'); });
  await r.connect();
  r.plans.create(twap, [], 0);
  await settle();
  expect(v.placed).toBe(1);
  for (let i = 0; i < 6; i++) {
    vi.setSystemTime(Date.now() + 1_000);
    r.tick();
    await settle();
  }
  expect(v.placed).toBeLessThanOrEqual(3); // 6 seconds: at most two more attempts
  r.dispose();
});

it('closes a position opened by hand in slices, keeps its stop loss resting, and tells the owner only what Flume did itself', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { driver, book } = paperWorld();
  const told: string[] = [];
  const wallet = '0xhandexit';
  const r = new Runner(upsertUser(wallet), wallet, 1, POLICY, {
    driver: driver as never, collector: new Collector(null), k: () => 0, notify: () => {}, tell: (_s, m, push) => void (push && told.push(m)),
    creds: () => ({ wallet, accountId: 1, token: 't', secret: 's' }),
  });
  await r.connect();
  const hand = () => ({ freeUsd: r.freeUsd(), taken: r.takenMarkets(), capNotionalUsd: null });
  const run = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      vi.setSystemTime(Date.now() + 1_000);
      (r as unknown as { venue: { sweep: () => void } }).venue.sweep(); // the paper venue checks its triggers on a real timer
      r.tick();
      await settle();
    }
  };
  const exit = { sym: 'BTC' as const, sharePct: 100, durationMin: 5, style: 'aggressive' as const, limitPrice: null };
  await r.manual.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5, slPrice: 98_000 }, hand());
  await r.twapExit(exit);
  // The position's margin is counted once: $1,000 at 5x is $200, less the entry's fee.
  expect(1_000 - 200 - r.freeUsd()).toBeGreaterThan(0);
  expect(1_000 - 200 - r.freeUsd()).toBeLessThan(1);
  await run(70);
  const [e] = r.plans.views();
  expect(e.filledSize).toBeGreaterThan(0);
  expect(e.filledSize).toBeLessThan(0.01);
  // The stop loss set by hand fires on the rest: the hand's fill, and the exit ends.
  Object.assign(book, { mark: 97_900, bestBid: 97_890, bestAsk: 97_910 });
  await run(10);
  expect(r.state().markets.BTC!.position.size).toBe(0);
  expect(r.plans.views()[0]).toMatchObject({ status: 'done', outcome: 'closed', filledSize: e.filledSize });
  const rows = db.prepare("select plan_id, json_extract(ctx, '$.manual') as manual, side, size from fills where user_id = ? order by ts, rowid").all(r.userId) as { plan_id: number | null; manual: number; side: string; size: number }[];
  expect(rows[0]).toMatchObject({ plan_id: null, manual: 1, side: 'bid' });
  expect(rows.at(-1)).toMatchObject({ plan_id: null, manual: 1, side: 'ask' });
  expect(rows.slice(1, -1).every((x) => x.plan_id === e.id)).toBe(true);
  expect(told).toEqual([expect.stringMatching(/^TWAP exit of your long BTC: Closed .* The rest was closed by its stop loss/)]);

  // Closed to the end by its slices: the stop loss set by hand comes down with the position it guarded.
  await r.manual.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5, slPrice: 90_000 }, hand());
  expect(r.manual.views().orders).toHaveLength(1);
  await r.twapExit(exit);
  await run(6 * 60);
  expect(r.plans.views()[0]).toMatchObject({ status: 'done', outcome: 'closed' });
  expect(r.manual.views().orders).toHaveLength(0);

  // Close All takes one being closed in slices at market too, like any other position traded by hand.
  await r.manual.place({ sym: 'BTC', side: 'bid', kind: 'market', size: 0.01, leverage: 5 }, hand());
  await r.twapExit({ ...exit, sharePct: 50 });
  told.length = 0;
  expect(await r.closeAllByHand()).toEqual(['BTC']);
  await run(5);
  expect(r.state().markets.BTC!.position.size).toBe(0);
  expect(r.plans.views()[0]).toMatchObject({ status: 'done', outcome: 'closed' });
  expect(told).toEqual([]);

  // The market maker works its own position itself; a kill the user pressed is not news to them.
  await r.start();
  told.length = 0;
  await expect(r.twapExit(exit)).rejects.toThrow(/market maker quotes BTC/);
  await r.kill('manual');
  expect(told).toEqual([]);
  r.dispose();
});

it('does not start a plan where an order placed by hand would still open a position', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { driver } = paperWorld();
  const r = runnerOn(driver as never, '0xhandorder');
  await r.connect();
  const begin = (o: Partial<TwapInput> = {}) => r.plans.create({ kind: 'twap', sym: 'BTC', bias: 'long', marginUsd: 100, leverage: 5, durationMin: 5, slices: 5, style: 'aggressive', limitPrice: null, stopLossPct: 2, takeProfitPct: null, ...o }, [], 0);
  begin({ startAt: Date.now() + 5_000 });
  // The market stays open to trading by hand while it waits, and an order may still rest there when its time comes.
  const [order] = await r.manual.place({ sym: 'BTC', side: 'bid', kind: 'limit', price: 99_000, size: 0.02, leverage: 5 }, { freeUsd: r.freeUsd(), taken: r.takenMarkets(), capNotionalUsd: null });
  for (let i = 0; i < 7; i++) {
    vi.setSystemTime(Date.now() + 1_000);
    r.tick();
    await settle();
  }
  expect(r.plans.views()[0]).toMatchObject({ outcome: 'failed', filledSize: 0, note: 'Not started: you had an open BTC order on Trade.' });
  expect(() => begin()).toThrow('You have an open BTC order on Trade. Cancel it first, or pick another market.');
  expect(r.manual.views().orders).toMatchObject([{ key: order.key }]); // the user's order is left alone
  await r.manual.cancel(order.key);
  expect(begin().status).toBe('entering');
  r.dispose();
});

it("another account's Delta Neutral leg held here is not the market maker's", async () => {
  const v = {
    connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: 1_000, canTrade: true }), position: (s: MarketSym) => ({ size: s === 'BTC' ? 0.01 : 0, entryPrice: 100_000 }),
    cancelAll: async () => {}, flatten: async () => {},
  };
  const feed = { specs: () => ({ BTC: { sym: 'BTC', priceTick: 0.1, sizeStep: 0.0001, maxLeverage: 10 } }), snapshot: (s: MarketSym) => (s === 'BTC' ? { mark: 100_000 } : null), candles: async () => [] };
  const make = (wallet: string, hedged?: () => MarketSym[]) =>
    new Runner(upsertUser(wallet), wallet, 1, POLICY, { driver: { kind: 'live', open: () => v, feed } as never, collector: {} as never, k: () => 0, notify: () => {}, hedged, creds: () => ({ wallet, accountId: 1, token: 't', secret: 's' }) });
  const plain = make('0xleg1');
  await plain.connect();
  expect(plain.committed().makerUsd).toBeGreaterThan(0); // a BTC position in the policy's market: the maker's
  const host = make('0xleg2', () => ['BTC']);
  await host.connect();
  expect(host.hedgedMarkets()).toEqual(['BTC']);
  expect(host.committed().makerUsd).toBe(0); // the pair's leg: the maker neither counts nor trades it
});

it('arms the venue dead-man switch only while the market maker quotes alone, re-arms it every 30 s, and clears it on pause', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const calls: (number | null)[] = [];
  const v = {
    connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: 1_000, canTrade: true }), position: () => ({ size: 0, entryPrice: 0 }),
    cancelAll: async () => {}, flatten: async () => {}, deadman: async (at: number | null) => void calls.push(at),
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const policy: Policy = { mode: 'maker', markets: ['BTC'], preset: 'balanced', ...PRESETS.balanced };
  const r = new Runner(upsertUser('0xdead'), '0xdead', 1, policy, { driver, collector: {} as never, k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xdead', accountId: 1, token: 't', secret: 's' }) });
  await r.start();
  r.tick();
  await settle();
  expect(calls).toHaveLength(1);
  expect(calls[0]).toBeGreaterThan(Date.now());
  r.tick();
  await settle();
  expect(calls).toHaveLength(1); // not again within 30 s
  vi.setSystemTime(Date.now() + 31_000);
  r.tick();
  await settle();
  expect(calls).toHaveLength(2);
  await r.pause();
  r.tick();
  await settle();
  expect(calls.at(-1)).toBeNull();
  const n = calls.length;
  r.tick();
  await settle();
  expect(calls).toHaveLength(n); // cleared once, not again
  vi.useRealTimers();
});

it('asks again until a dead-man switch is off, so the venue does not cancel the stop loss placed meanwhile', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const calls: (number | null)[] = [];
  let fail: Error | null = null;
  const v = {
    connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {},
    account: () => ({ accountId: 1, balanceUsd: 1_000, canTrade: true }), position: () => ({ size: 0, entryPrice: 0 }), cancelAll: async () => {}, flatten: async () => {},
    deadman: async (at: number | null) => { calls.push(at); if (fail) throw fail; },
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const start = async (wallet: string) => {
    calls.length = 0;
    const r = runnerOn(driver, wallet);
    await r.start();
    await tick(r, 0);
    return r;
  };
  const tick = async (r: InstanceType<typeof Runner>, ms = 1_000) => {
    vi.setSystemTime(Date.now() + ms);
    r.tick();
    await settle();
  };
  const r = await start('0xdead2');
  expect(calls).toHaveLength(1);
  vi.spyOn(r.manual, 'active').mockReturnValue(true); // a stop loss placed by hand rests now
  fail = new VenueError('disconnected', 'fetch failed');
  for (let i = 0; i < 8; i++) await tick(r);
  expect(calls.slice(1)).toEqual([null, null, null, null]); // at once, then 1, 2 and 4 s apart
  expect(r.state().alerts.filter((a) => /dead-man/.test(a.message))).toHaveLength(1);
  fail = null;
  for (let i = 0; i < 30; i++) await tick(r);
  expect(calls.slice(1)).toEqual([null, null, null, null, null]); // off: not asked again

  // An arm that failed may still stand: cleared too. One the venue refused is not asked for again.
  fail = new VenueError('rejected', 'no switch for this account');
  const s = await start('0xdead3');
  fail = null;
  for (let i = 0; i < 60; i++) await tick(s);
  expect(calls).toEqual([expect.any(Number), null]);
});

it('a deposit Start books itself is in the session\'s start already, not a loss after a restart', async () => {
  vi.useFakeTimers({ toFake: ['Date'] }); // one millisecond for all of Start, as on a fast disk
  const v = {
    balance: 1_000, connect: async () => v.account(), close() {}, on() {}, connected: () => true, quote: () => null, setQuote: async () => {}, cancelAll: async () => {}, flatten: async () => {},
    account: () => ({ accountId: 1, balanceUsd: v.balance, canTrade: true }), position: () => ({ size: 0, entryPrice: 0 }),
  };
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const a = runnerOn(driver, '0xdeposit');
  await a.connect();
  a.tick();
  v.balance = 1_500;
  await a.start({ stopLossUsd: 40, takeProfitUsd: null });
  a.tick();
  expect(a.state().session!.pnlUsd).toBe(0);
  await a.shutdown();
  const b = runnerOn(driver, '0xdeposit');
  await b.connect();
  b.tick();
  await settle();
  expect(b.state().session!.pnlUsd).toBe(0);
  expect(b.status).not.toBe('killed');
});

it('a target position does not make Flume buy where it may only get out: off hours, at a run\'s end, out of the policy, losing', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const steps = async (r: InstanceType<typeof Runner>, n: number, ms = 5_000) => {
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(Date.now() + ms);
      r.tick();
      for (let k = 0; k < 5; k++) await settle();
    }
  };
  const ways: Record<string, (r: InstanceType<typeof Runner>, w: ReturnType<typeof paperWorld>) => void> = {
    hours: () => void vi.setSystemTime(Date.parse('2030-01-02T10:05:00Z')),
    winding: () => void vi.setSystemTime(Date.now() + 30 * 60_000),
    policy: (r) => void ((r as any).policy = { ...(r as any).policy, markets: [] }),
    losing: (_r, w) => void Object.assign(w.book, { mark: 98_000, bestBid: 97_990, bestAsk: 98_010 }),
  };
  for (const [name, turn] of Object.entries(ways)) {
    vi.setSystemTime(Date.parse('2030-01-02T09:20:00Z'));
    const w = paperWorld();
    const policy: Policy = { ...POLICY, targetUsd: 450, maxDailyLossUsd: 10, ...(name === 'hours' && { schedule: { from: '08:00', to: '10:00' } }) };
    const r = runnerOn(w.driver as never, `0xtarget-${name}`, policy);
    await r.start(name === 'winding' ? { stopLossUsd: null, takeProfitUsd: null, runMin: 30, cleanup: 'passive', cleanupMin: 60 } : undefined);
    await steps(r, 3, 1_000);
    const quote = (s: Side) => (r as any).venue.quote('BTC', s);
    // It buys up to the target while it may, with fills as the only thing that moves the position.
    for (let i = 0; i < 4; i++) {
      w.print({ sym: 'BTC', price: quote('bid').price - 1, size: 1, side: 'sell' });
      await steps(r, 2);
    }
    expect(quote('bid'), name).toBeTruthy();
    turn(r, w);
    await steps(r, 6);
    expect([name, quote('bid'), !!quote('ask')]).toEqual([name, null, true]);
    r.dispose();
  }
});

it('off hours, what is left under the venue\'s smallest order is not grown by quoting both sides', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(Date.parse('2030-01-02T09:59:00Z'));
  const w = paperWorld({ minNotionalUsd: 15 });
  const r = runnerOn(w.driver as never, '0xdust', { ...POLICY, schedule: { from: '08:00', to: '10:00' } });
  await r.start();
  for (let i = 0; i < 3; i++) { vi.setSystemTime(Date.now() + 1_000); r.tick(); await settle(); }
  const v = (r as any).venue;
  w.print({ sym: 'BTC', price: v.quote('BTC', 'bid').price - 1, size: 0.0001, side: 'sell' }); // $10 of the $50 bid
  expect(v.position('BTC').size).toBe(0.0001);
  vi.setSystemTime(Date.parse('2030-01-02T10:05:00Z'));
  for (let i = 0; i < 4; i++) { r.tick(); await settle(); vi.setSystemTime(Date.now() + 5_000); }
  expect([v.quote('BTC', 'bid'), v.quote('BTC', 'ask')]).toEqual([null, null]);
  expect(r.state().markets.BTC!.why).toMatch(/smallest order/);
  r.dispose();
});

it('a run with a passive cleanup works its position out first, and closes what is left at market when time is up', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const v = fillVenue();
  const driver = { kind: 'live', open: () => v, feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] } } as never;
  const r = new Runner(upsertUser('0xwind'), '0xwind', 1, POLICY, { driver, collector: new Collector(null), k: () => 0, notify: () => {}, creds: () => ({ wallet: '0xwind', accountId: 1, token: 't', secret: 's' }) });
  await r.start({ stopLossUsd: null, takeProfitUsd: null, runMin: 5, cleanup: 'passive', cleanupMin: 10 });
  v.size = 0.001;
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
  r.tick();
  for (let i = 0; i < 5; i++) await settle();
  expect(v.closes).toHaveLength(0); // winding down: no market close yet
  expect(r.state().status).toBe('quoting');
  vi.setSystemTime(Date.now() + 5 * 60_000);
  r.tick();
  for (let i = 0; i < 5; i++) await settle();
  expect(v.closes).toHaveLength(0); // still inside the 10 minutes
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
  r.tick();
  for (let i = 0; i < 5; i++) await settle();
  expect(v.closes).toHaveLength(1); // what was left closed at market
  expect(r.state().status).toBe('paused');
  expect(r.state().lastRun?.why).toBe('time');

  // Worked out before the time: the run ends as soon as the position is gone.
  await r.start({ stopLossUsd: null, takeProfitUsd: null, runMin: 5, cleanup: 'passive', cleanupMin: 10 });
  v.size = 0.001;
  vi.setSystemTime(Date.now() + 5 * 60_000 + 1_000);
  r.tick();
  for (let i = 0; i < 5; i++) await settle();
  v.size = 0;
  r.tick();
  for (let i = 0; i < 5; i++) await settle();
  expect(r.state().status).toBe('paused');
  vi.useRealTimers();
});
