import { afterEach, expect, it, vi } from 'vitest';
import type { MarketSym, Policy } from '@monday/core';

// A simulated account behind the real runner, the real paper venue and the SQLite store: what a restart, a crash, a
// thin book or a delisted market leaves of it.
// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_PROVIDER: 'anthropic', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '' });
const { Runner } = await import('./runner');
const { db, simStore, upsertUser } = await import('./db');
const { createPaperDriver } = await import('./venue/paper');
const { Collector } = await import('./collector');

const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((ok) => setImmediate(ok));
};
afterEach(() => void vi.useRealTimers());

type Book = { mark: number; bestBid: number | null; bestAsk: number | null };
function world() {
  vi.useFakeTimers({ toFake: ['Date'] });
  const mk = (sym: string, marketId: number) => ({ sym, marketId, priceTick: 0.1, sizeStep: 0.0001, makerFeeBps: 1.5, takerFeeBps: 4.5, maxLeverage: 10 });
  const specs: Record<string, ReturnType<typeof mk>> = { BTC: mk('BTC', 1), ETH: mk('ETH', 2) };
  const books: Record<string, Book | null> = { BTC: { mark: 100_000, bestBid: 99_990, bestAsk: 100_010 }, ETH: { mark: 4_000, bestBid: 3_999.5, bestAsk: 4_000.5 } };
  const feed = {
    start: async () => {}, stop() {}, candles: async () => [], specs: () => specs, onTrade: () => {},
    snapshot: (sym: MarketSym) => {
      const b = books[sym];
      if (!b || !specs[sym]) return null;
      return { sym, ...b, oracle: b.mark, mid: b.mark, fundingRate: 0, openInterest: 0, updatedAt: Date.now(), bids: b.bestBid ? [{ price: b.bestBid, size: 100 }] : [], asks: b.bestAsk ? [{ price: b.bestAsk, size: 100 }] : [] };
    },
  };
  return { driver: createPaperDriver({ kind: 'live', feed } as never, simStore), specs, books };
}
const POLICY: Policy = { mode: 'maker', markets: ['BTC'], preset: 'custom', quoteSizeUsd: 50, maxInventoryUsd: 500, minHalfSpreadBps: 4, maxDailyLossUsd: 50, maxLeverage: 3 };
/** The account as the server opens it, connected: again for the same wallet is a restart. */
async function open(w: ReturnType<typeof world>, wallet: string, o: { slot?: number; policy?: Policy } = {}) {
  const alerts: string[] = [];
  const deps = { driver: w.driver, collector: new Collector(null), k: () => 0, notify: () => {}, tell: (_s: string, m: string) => void alerts.push(m), creds: () => ({ wallet, accountId: 0, token: 't', secret: 's', slot: o.slot }) };
  const r = new Runner(upsertUser(`${wallet}:${o.slot ?? 0}`), wallet, 0, o.policy ?? POLICY, deps as never);
  await r.connect();
  const tick = async (n = 1, ms = 1_000) => {
    for (let i = 0; i < n; i++) {
      vi.setSystemTime(Date.now() + ms);
      r.tick();
      await settle();
    }
  };
  await tick();
  const v = r.sessionNow() as any;
  const ctx = () => ({ freeUsd: r.freeUsd(), taken: r.takenMarkets(), capNotionalUsd: null });
  const buy = (sym: MarketSym, size: number, slPrice?: number) => r.manual.place({ sym, side: 'bid', kind: 'market', size, leverage: 5, slPrice }, ctx());
  const booked = () => db.prepare("select kind, amount from journal where user_id = ? and kind in ('deposit', 'withdrawal', 'funding')").all(r.userId);
  return { r, v, alerts, tick, ctx, buy, booked, size: (sym: MarketSym) => v.position(sym).size as number, orders: () => r.manual.views().orders };
}
const drop = { mark: 90_000, bestBid: 89_990, bestAsk: 90_010 };

it('a restart keeps the stop loss and the limits of a simulated account, and they still work', async () => {
  const w = world(), wallet = '0xa1';
  const a = await open(w, wallet);
  await a.buy('BTC', 0.01, 98_000);
  await a.r.manual.place({ sym: 'ETH', side: 'bid', kind: 'limit', size: 0.1, leverage: 5, price: 3_900 }, a.ctx());
  await a.r.manual.place({ sym: 'ETH', side: 'bid', kind: 'limit', size: 0.1, leverage: 5, price: 3_800 }, a.ctx());
  await a.r.manual.cancel(a.orders().find((o) => o.price === 3_800)!.key); // one cancelled does not come back
  a.r.dispose(); // or a crash: nothing is written on the way out
  const b = await open(w, wallet);
  await b.tick(3);
  expect(b.orders().map((o) => [o.sym, o.triggerPrice ?? o.price]).sort()).toEqual([['BTC', 98_000], ['ETH', 3_900]]);
  w.books.BTC = drop;
  w.books.ETH = { mark: 3_890, bestBid: 3_889.5, bestAsk: 3_890.5 };
  b.v.sweep();
  await b.tick(3);
  expect([b.size('BTC'), b.size('ETH'), b.orders()]).toEqual([0, 0.1, []]);
  b.r.dispose();
  const c = await open(w, wallet); // what filled is not there a second time
  c.v.sweep();
  expect([c.size('BTC'), c.size('ETH')]).toEqual([0, 0.1]);
  c.r.dispose();
});

it('a Kill sweeps the kept orders for good', async () => {
  const w = world(), a = await open(w, '0xa2');
  await a.r.manual.place({ sym: 'ETH', side: 'bid', kind: 'limit', size: 0.1, leverage: 5, price: 3_900 }, a.ctx());
  await a.r.kill('manual');
  a.r.dispose();
  const b = await open(w, '0xa2');
  w.books.ETH = { mark: 3_890, bestBid: 3_889.5, bestAsk: 3_890.5 };
  b.v.sweep();
  expect(b.size('ETH')).toBe(0);
  b.r.dispose();
});

for (const [how, book] of [['an empty book', { mark: 97_900, bestBid: null, bestAsk: null }], ['a book too far from the mark', { mark: 97_900, bestBid: 95_000, bestAsk: 98_000 }]] as [string, Book][]) {
  it(`a stop loss reached with ${how} goes on trying until it has closed, across a restart too`, async () => {
    const w = world(), wallet = how === 'an empty book' ? '0xa3' : '0xa4';
    const a = await open(w, wallet);
    await a.buy('BTC', 0.01, 98_000);
    w.books.BTC = book;
    a.v.sweep();
    await a.tick(2);
    expect([a.size('BTC'), a.orders().length]).toEqual([0.01, 1]); // still guarded, still shown
    a.r.dispose();
    const b = await open(w, wallet);
    w.books.BTC = { mark: 98_500, bestBid: 98_490, bestAsk: 98_510 }; // back above the trigger: a stop that has fired is a market order
    b.v.sweep();
    await b.tick(2);
    expect([b.size('BTC'), b.orders().length]).toEqual([0, 0]);
    b.r.dispose();
  });
}

it('two simulated accounts of one wallet on a venue have their own money, positions and orders', async () => {
  const w = world(), a = await open(w, '0xa5'), b = await open(w, '0xa5', { slot: 1 });
  await a.buy('BTC', 0.01, 98_000);
  b.r.dispose();
  const again = await open(w, '0xa5', { slot: 1 });
  expect([a.size('BTC'), again.size('BTC'), again.v.account().balanceUsd]).toEqual([0.01, 0, 1_000]);
  await again.buy('ETH', 0.1);
  expect([a.size('ETH'), again.size('ETH')]).toEqual([0, 0.1]);
  // The balance the forms read is that account's too; the first one keeps the bare wallet it was stored under before.
  expect((await w.driver.detectAccount('0xa5', 0, 1))!.balanceUsd).toBe(again.v.account().balanceUsd);
  expect((await w.driver.detectAccount('0xa5'))!.balanceUsd).toBe(a.v.account().balanceUsd);
  expect(simStore.load('0xa5')!.positions).toEqual({ BTC: { size: 0.01, entryPrice: 100_010 } });
  a.r.dispose();
  again.r.dispose();
});

it('a Kill closes the other positions when one market was delisted, and settles that one', async () => {
  const w = world(), a = await open(w, '0xa6');
  await a.buy('BTC', 0.001);
  await a.buy('ETH', 0.02);
  delete w.specs.BTC;
  await a.r.kill('manual');
  expect([a.size('BTC'), a.size('ETH'), a.r.owes]).toEqual([0, 0, null]);
  a.r.dispose();
});

it('a Kill never closes at a price of nothing: a market without one waits, the others are closed', async () => {
  const w = world(), a = await open(w, '0xa7');
  await a.buy('BTC', 0.001);
  await a.buy('ETH', 0.02);
  const btc = w.books.BTC;
  w.books.BTC = null; // its data is late, the market is still listed
  await a.r.kill('manual');
  expect([a.size('BTC'), a.size('ETH'), a.r.owes]).toEqual([0.001, 0, 'flatten']);
  w.books.BTC = btc!;
  await a.tick(1, 11_000);
  expect([a.size('BTC'), a.r.owes]).toEqual([0, null]);
  expect(a.v.account().balanceUsd).toBeGreaterThan(999);
  a.r.dispose();
});

it('after a crash the fills since the last record are not booked as money moved in or out', async () => {
  const w = world(), a = await open(w, '0xa8');
  await a.tick(2); // the last record before the crash
  await a.buy('BTC', 0.005);
  w.books.BTC = { mark: 98_000, bestBid: 97_990, bestAsk: 98_010 };
  await a.r.manual.close('BTC', []); // about $10 lost, all of it from fills
  const equity = a.v.account().balanceUsd as number;
  expect(equity).toBeLessThan(990);
  a.r.dispose();
  const b = await open(w, '0xa8');
  await b.tick(20);
  expect(b.booked()).toEqual([]);
  expect(b.r.state().pnl.todayUsd).toBeCloseTo(equity - 1_000);
  // A deposit booked after the last record, then a crash: it is not booked again.
  b.v.balance += 500;
  await b.tick(20);
  expect(b.booked()).toHaveLength(1);
  b.v.persist();
  db.prepare('delete from pnl_snapshots where user_id = ? and balance > 1000').run(b.r.userId);
  b.r.dispose();
  const c = await open(w, '0xa8');
  await c.tick(20);
  expect(c.booked()).toHaveLength(1);
  expect(c.r.state().pnl.todayUsd).toBeCloseTo(equity - 1_000);
  c.r.dispose();
});

it('a fill after 0.1 + 0.2 - 0.3 opens a position: what the fractions leave is not one', async () => {
  const w = world(), a = await open(w, '0xa9');
  const fill = (side: 'bid' | 'ask', size: number) => a.v.fill('ETH', side, 4_000, size, true);
  fill('bid', 0.1);
  fill('bid', 0.2);
  fill('ask', 0.3);
  expect(a.r.state().fills[0]!.realizedUsd).not.toBeNull(); // that one closed it
  fill('ask', 0.1);
  expect(a.r.state().fills[0]!.realizedUsd).toBeNull(); // no trade that could be won or lost
  a.r.dispose();
});
