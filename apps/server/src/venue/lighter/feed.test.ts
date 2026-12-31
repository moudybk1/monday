// Offline replay of real market-data frames (fixtures/, mainnet 2026-12-17) into a feed whose socket is a fake.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { WATCH_TTL_MS, type TapeTrade } from '../types';
import candles from './fixtures/candles.json';
import details from './fixtures/orderBookDetails.json';
import feeTiers from './fixtures/feeTiers.json';
import market from './fixtures/ws-market.json';
import trade from './fixtures/ws-trade.json';
import { LighterFeed } from './feed';
import { NETWORKS } from './index';
import { parseMarkets, parseTiers, type LighterContext } from './rest';
import type { LinkHandlers } from './socket';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// The market frames are ZEC (90), which the details fixture lacks: graft it on under BTC's scaling class.
const tiers = parseTiers(feeTiers);
const base = parseMarkets(details, tiers);
const zec = { ...base.markets.BTC!, id: 90, px: 1000, sz: 1000, spec: { ...base.markets.BTC!.spec, sym: 'ZEC' as const, marketId: 90 } };
const ctx: LighterContext = { markets: { ...base.markets, ZEC: zec }, byId: new Map([...base.byId, [90, zec]]), tiers };
const lite = base.markets.LITE!; // 178: listed, active, not a core market
// ZEC (core) and LITE (not): the core one's book is always live, LITE's only while watched.
const two: LighterContext = { markets: { ZEC: zec, LITE: lite }, byId: new Map([[90, zec], [178, lite]]), tiers };

/** market_stats/all: every market's stats keyed by market id (an update carries the markets that changed). */
const zecStats = market.stats.market_stats;
const liteStats = { ...zecStats, symbol: 'LITE', market_id: 178, mark_price: '637.24', index_price: '637.46', current_funding_rate: '-0.0034', open_interest: '113825.6' };
const statsAll = (type: string, ...list: (typeof zecStats)[]) => ({ channel: 'market_stats:all', type, market_stats: Object.fromEntries(list.map((s) => [s.market_id, s])) });
/** One of the ZEC book frames, as LITE's. */
const asLite = <T extends { channel: string }>(f: T): T => ({ ...f, channel: 'order_book:178' });
const sub = (channel: string) => ({ type: 'subscribe', channel });
const unsub = (channel: string) => ({ type: 'unsubscribe', channel });

async function feedWith(c: LighterContext) {
  const socket = { h: null as LinkHandlers | null, sent: [] as any[], bounced: 0 };
  const f = new LighterFeed(NETWORKS.mainnet, async () => c, (_url, h) => {
    socket.h = h;
    return { send: (m) => (socket.sent.push(m), true), bounce: () => void socket.bounced++, ok() {}, stop() {} };
  });
  const started = f.start();
  await Promise.resolve();
  return { f, socket, started };
}

it('subscribes every market\'s stats and each core book, builds the book from snapshot and deltas, and reads stats in Flume units', async () => {
  vi.useFakeTimers({ now: 1_797_472_090_000 });
  const only: LighterContext = { markets: { ZEC: zec }, byId: new Map([[90, zec]]), tiers };
  const { f, socket, started } = await feedWith(only);
  socket.h!.open();
  assert.deepEqual(socket.sent.map((m) => m.channel), ['market_stats/all', 'order_book/90', 'trade/90', 'height']);

  socket.h!.frame(market.snapshot);
  socket.h!.frame(statsAll('subscribed/market_stats', zecStats));
  await started; // every market has a book and stats
  for (const u of market.updates) socket.h!.frame(u);

  const s = f.snapshot('ZEC')!;
  // Rebuild the expected top of book by applying the same frames by hand.
  const side = (k: 'bids' | 'asks') => {
    const m = new Map<number, number>();
    for (const fr of [market.snapshot, ...market.updates]) for (const l of fr.order_book[k]) Number(l.size) ? m.set(Number(l.price), Number(l.size)) : m.delete(Number(l.price));
    return [...m].sort((a, b) => (k === 'bids' ? b[0] - a[0] : a[0] - b[0])).slice(0, 15).map(([price, size]) => ({ price, size }));
  };
  assert.deepEqual(s.bids, side('bids'));
  assert.deepEqual(s.asks, side('asks'));
  assert.ok(s.bestBid! < s.bestAsk!);
  assert.equal(s.mid, (s.bestBid! + s.bestAsk!) / 2);
  const st = market.stats.market_stats;
  assert.equal(s.mark, Number(st.mark_price));
  assert.equal(s.oracle, Number(st.index_price));
  assert.equal(s.fundingRate, Number(st.current_funding_rate) / 100); // "0.0012" is 0.0012% per hour
  assert.equal(s.openInterest, Number(st.open_interest) / Number(st.mark_price)); // USD -> ZEC
  assert.equal(s.updatedAt, Date.now());
  for (const mark_price of ['', '0', undefined]) socket.h!.frame({ ...market.stats, market_stats: { ...st, mark_price } }); // no price: the last good one stands
  assert.equal(f.snapshot('ZEC')!.mark, Number(st.mark_price));
  assert.equal(f.snapshot('ZEC', 3)!.bids.length, 3);
  assert.deepEqual(f.specs(), { ZEC: zec.spec });
  socket.h!.frame(market.stats); // a single market's stats channel reads the same
  assert.equal(f.snapshot('ZEC')!.mark, Number(st.mark_price));
  f.stop();
});

it('specs list every active perp, the markets beyond the core ones included', async () => {
  const { f, socket } = await feedWith(ctx);
  socket.h!.open();
  await Promise.resolve();
  const specs = f.specs();
  assert.deepEqual(Object.keys(specs).sort(), ['BTC', 'ETH', 'LITE', 'NEAR', 'PUMP', 'ZEC']);
  assert.deepEqual([specs.LITE!.sym, specs.LITE!.marketId], ['LITE', 178]);
  // Books and tapes only for the core markets: LITE's stats come on market_stats/all.
  assert.ok(!socket.sent.some((m) => m.channel.endsWith('/178')));
  f.stop();
});

it("an unwatched market's snapshot has its mark, index, funding and open interest, and no book", async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { f, socket, started } = await feedWith(two);
  socket.h!.open();
  socket.h!.frame(market.snapshot);
  socket.h!.frame(statsAll('subscribed/market_stats', zecStats, liteStats));
  await started; // LITE's book is not waited for
  vi.advanceTimersByTime(2_000);
  socket.h!.frame(statsAll('update/market_stats', { ...liteStats, mark_price: '638.00' })); // an update: LITE alone
  vi.advanceTimersByTime(3_000);
  socket.h!.frame(market.height);

  const s = f.snapshot('LITE')!;
  assert.deepEqual([s.bestBid, s.bestAsk, s.mid, s.bids, s.asks], [null, null, null, [], []]);
  assert.equal(s.mark, 638);
  assert.equal(s.oracle, 637.46);
  assert.equal(s.fundingRate, -0.0034 / 100);
  assert.equal(s.openInterest, 113825.6 / 638);
  assert.equal(s.updatedAt, 1_002_000); // as fresh as its stats, not the socket's heartbeat
  assert.equal(f.snapshot('ZEC')!.mark, Number(zecStats.mark_price)); // untouched by LITE's update
  assert.equal(f.snapshot('DOGE'), null); // not listed
  f.stop();
});

it('watch() keeps a market\'s book and tape live until WATCH_TTL_MS after the last watch, then unsubscribes them', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const { f, socket, started } = await feedWith(two);
  socket.h!.open();
  socket.h!.frame(market.snapshot);
  socket.h!.frame(statsAll('subscribed/market_stats', zecStats, liteStats));
  await started;
  vi.advanceTimersByTime(11_000); // past the reconnect check
  socket.sent.length = 0;

  f.watch('LITE');
  f.watch('ZEC'); // a core market is live already
  f.watch('DOGE'); // not listed
  assert.deepEqual(socket.sent, [sub('order_book/178'), sub('trade/178')]);
  assert.equal(f.snapshot('LITE')!.bestBid, null); // not in yet
  // A watched book that does not arrive is asked for again, without bouncing the socket for the others.
  vi.advanceTimersByTime(10_000);
  assert.deepEqual(socket.sent.slice(2), [unsub('order_book/178'), sub('order_book/178')]);
  assert.equal(socket.bounced, 0);
  socket.h!.frame(asLite(market.snapshot));
  for (const u of market.updates) socket.h!.frame(asLite(u));
  const live = f.snapshot('LITE')!;
  assert.ok(live.bestBid! < live.bestAsk! && live.bids.length === 15);
  assert.equal(live.mark, 637.24); // stats still from market_stats/all
  assert.equal(live.updatedAt, Date.now());
  socket.sent.length = 0;

  vi.advanceTimersByTime(WATCH_TTL_MS / 2);
  f.watch('LITE'); // still in use: nothing sent, and the TTL counts from now
  vi.advanceTimersByTime(WATCH_TTL_MS / 2 + 20_000); // past the first watch's TTL
  assert.equal(socket.sent.length, 0);
  assert.ok(f.snapshot('LITE')!.bestBid);
  vi.advanceTimersByTime(WATCH_TTL_MS / 2 - 20_001);
  assert.equal(socket.sent.length, 0);
  vi.advanceTimersByTime(1); // WATCH_TTL_MS without a watch
  assert.deepEqual(socket.sent, [unsub('order_book/178'), unsub('trade/178')]);

  // Back to stats only; a frame already in flight does not bring the book back.
  socket.h!.frame(asLite(market.snapshot));
  const after = f.snapshot('LITE')!;
  assert.deepEqual([after.bestBid, after.bids.length, after.mark], [null, 0, 637.24]);
  assert.ok(f.snapshot('ZEC')!.bestBid); // the core book never goes

  // Watched again: subscribed again, and a reconnect restates it with the core ones.
  f.watch('LITE');
  socket.h!.open();
  assert.deepEqual(socket.sent.slice(2).map((m) => m.channel), ['order_book/178', 'trade/178', 'market_stats/all', 'order_book/90', 'trade/90', 'order_book/178', 'trade/178', 'height']);
  f.stop();
});

it('watches at most 40 other markets: the one watched longest ago gives way, unless it is still in use', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const many = Array.from({ length: 41 }, (_, i) => ({ ...lite, id: 1000 + i, spec: { ...lite.spec, sym: `X${i}`, marketId: 1000 + i } }));
  const c: LighterContext = { markets: { ZEC: zec, ...Object.fromEntries(many.map((m) => [m.spec.sym, m])) }, byId: new Map([[90, zec], ...many.map((m) => [m.id, m] as const)]), tiers };
  const { f, socket, started } = await feedWith(c);
  socket.h!.open();
  socket.h!.frame(market.snapshot);
  socket.h!.frame(statsAll('subscribed/market_stats', zecStats, ...many.map((m) => ({ ...liteStats, market_id: m.id }))));
  await started;
  socket.sent.length = 0;
  for (let i = 0; i < 40; i++) f.watch(`X${i}`);
  assert.equal(socket.sent.length, 80);
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  f.watch('X40'); // every one watched within the minute: refused
  assert.equal(socket.sent.length, 80);
  assert.equal(warn.mock.calls.length, 1);
  warn.mockRestore();

  // Books that never come are asked for again a few at a time, not all 40 at once.
  vi.advanceTimersByTime(10_000);
  assert.deepEqual(socket.sent.slice(80).map((m) => `${m.type} ${m.channel}`), [1000, 1001, 1002, 1003, 1004].flatMap((id) => [`unsubscribe order_book/${id}`, `subscribe order_book/${id}`]));
  vi.advanceTimersByTime(10_000);
  assert.equal(socket.sent[90].channel, 'order_book/1005'); // the next five
  for (const m of many.slice(0, 40)) socket.h!.frame({ ...market.snapshot, channel: `order_book:${m.id}` });

  vi.advanceTimersByTime(60_000);
  f.watch('X0'); // still in use: now the most recent
  socket.sent.length = 0;
  f.watch('X40'); // X1 was watched longest ago
  assert.deepEqual(socket.sent.map((m) => `${m.type} ${m.channel}`), ['unsubscribe order_book/1001', 'unsubscribe trade/1001', 'subscribe order_book/1040', 'subscribe trade/1040']);
  assert.equal(f.snapshot('X1')!.bestBid, null);
  assert.ok(f.snapshot('X0')!.bestBid);
  f.stop();
});

it('a delta that does not chain on the last nonce makes the book stale and asks for a fresh snapshot', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const only: LighterContext = { markets: { ZEC: zec }, byId: new Map([[90, zec]]), tiers };
  const { f, socket, started } = await feedWith(only);
  socket.h!.open();
  socket.h!.frame(market.snapshot);
  socket.h!.frame(statsAll('subscribed/market_stats', zecStats));
  await started;
  socket.h!.frame(market.updates[0]);
  const goodAt = Date.now();
  socket.sent.length = 0;

  vi.advanceTimersByTime(3_000);
  socket.h!.frame(market.updates[2]); // updates[1] went missing
  assert.deepEqual(socket.sent, [{ type: 'unsubscribe', channel: 'order_book/90' }, { type: 'subscribe', channel: 'order_book/90' }]);
  socket.h!.frame(market.height); // heartbeats keep coming, but cannot vouch for a broken book
  vi.advanceTimersByTime(4_000);
  socket.h!.frame(market.height);
  assert.equal(f.snapshot('ZEC')!.updatedAt, goodAt);
  socket.h!.frame(market.updates[1]); // late deltas are ignored until the snapshot

  socket.h!.frame(market.snapshot); // restated: fresh again
  assert.equal(f.snapshot('ZEC')!.updatedAt, Date.now());

  // A reconnect makes every book stale until it is restated; if one never is, the socket is bounced after 10 s.
  socket.h!.open();
  assert.equal(f.snapshot('ZEC')!.updatedAt, Date.now());
  vi.advanceTimersByTime(6_000);
  socket.h!.frame(market.height);
  assert.ok(Date.now() - f.snapshot('ZEC')!.updatedAt >= 6_000);
  vi.advanceTimersByTime(5_000);
  assert.equal(socket.bounced, 1);
  f.stop();
});

it('start() throws when no market data arrives at all', async () => {
  vi.useFakeTimers();
  const { started } = await feedWith(ctx);
  const failed = assert.rejects(started, /did not arrive/);
  await vi.advanceTimersByTimeAsync(10_000);
  await failed;
});

it('emits each print once, by taker side, liquidations included', async () => {
  vi.useFakeTimers();
  const { f, socket } = await feedWith(ctx);
  const tape: TapeTrade[] = [];
  f.onTrade((t) => tape.push(t));
  socket.h!.open();
  socket.h!.frame({ ...trade, type: 'subscribed/trade' }); // history: skipped
  socket.h!.frame(trade);
  socket.h!.frame(trade); // delivered twice
  const t0 = trade.trades[0];
  assert.equal(tape.length, trade.trades.length);
  assert.deepEqual(tape[0], { sym: 'ETH', price: Number(t0.price), size: Number(t0.size), side: t0.is_maker_ask ? 'buy' : 'sell', ts: t0.timestamp });
  socket.h!.frame({ ...trade, trades: [], liquidation_trades: [{ ...t0, trade_id: 1, is_maker_ask: false, type: 'liquidation' }] });
  assert.equal(tape.at(-1)!.side, 'sell'); // the maker was the bid: the taker sold
  f.stop();
});

it('candles: resolution mapping, paging by 500, and USD volume', async () => {
  vi.useFakeTimers();
  const { f } = await feedWith(ctx);
  const urls: URL[] = [];
  vi.stubGlobal('fetch', async (u: string) => {
    urls.push(new URL(u));
    return new Response(JSON.stringify(urls.length === 1 ? candles : { code: 200, r: '1m', c: [] }));
  });
  const t0 = candles.c[0].t;
  const cs = await f.candles('BTC', t0, t0 + 3 * 60_000);
  assert.deepEqual(cs[0], { t: t0, o: candles.c[0].o, h: candles.c[0].h, l: candles.c[0].l, c: candles.c[0].c, v: candles.c[0].V });
  assert.equal(cs.length, 3);
  assert.deepEqual(Object.fromEntries(urls[0].searchParams), { market_id: '1', resolution: '1m', start_timestamp: String(t0), end_timestamp: String(t0 + 3 * 60_000), count_back: '0' });

  urls.length = 0;
  await f.candles('BTC', t0, t0 + 1200 * 60_000); // 1,200 minutes: three pages
  assert.deepEqual(urls.map((u) => Number(u.searchParams.get('start_timestamp'))), [t0, t0 + 500 * 60_000, t0 + 1000 * 60_000]);

  urls.length = 0;
  await f.candles('BTC', t0, t0 + 3_600_000, 300);
  await f.candles('BTC', t0, t0 + 3_600_000, 7200); // no 2h candles: hourly ones, which the API aggregates
  await f.candles('BTC', t0, t0 + 3_600_000, 120);
  assert.deepEqual(urls.map((u) => u.searchParams.get('resolution')), ['5m', '1h', '1m']);
  assert.deepEqual(await f.candles('MON', t0, t0 + 60_000), []); // not in this context
  f.stop();
});
