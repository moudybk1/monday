// Offline replay of real market-data frames (fixtures/, mainnet 2026-12-17) into a feed whose socket is a fake.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import type { TapeTrade } from '../types';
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

it('subscribes each market, builds the book from snapshot and deltas, and reads stats in Flume units', async () => {
  vi.useFakeTimers({ now: 1_797_472_090_000 });
  const only: LighterContext = { markets: { ZEC: zec }, byId: new Map([[90, zec]]), tiers };
  const { f, socket, started } = await feedWith(only);
  socket.h!.open();
  assert.deepEqual(socket.sent.map((m) => m.channel), ['order_book/90', 'market_stats/90', 'trade/90', 'height']);

  socket.h!.frame(market.snapshot);
  socket.h!.frame(market.stats);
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
  f.stop();
});

it('a delta that does not chain on the last nonce makes the book stale and asks for a fresh snapshot', async () => {
  vi.useFakeTimers({ now: 1_000_000 });
  const only: LighterContext = { markets: { ZEC: zec }, byId: new Map([[90, zec]]), tiers };
  const { f, socket, started } = await feedWith(only);
  socket.h!.open();
  socket.h!.frame(market.snapshot);
  socket.h!.frame(market.stats);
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
