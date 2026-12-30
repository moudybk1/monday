// Offline replay of market-data frames into a feed whose socket is a fake and whose REST answers are canned.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { WATCH_TTL_MS, type TapeTrade } from '../types';
import { EXCHANGE_INFO, FUNDING_INFO, KLINES } from './fixtures';
import { ASTER, parseContext } from './rest';
import type { LinkHandlers } from './socket';

const links: { url: string; h: LinkHandlers; bounced: number; sent: any[] }[] = [];
vi.mock('./socket', () => ({
  openLink: (url: string, h: LinkHandlers) => {
    const l = { url, h, bounced: 0, sent: [] as any[] };
    links.push(l);
    return { bounce: () => void l.bounced++, send: (m: unknown) => (l.sent.push(m), true), stop() {} };
  },
}));
const { AsterFeed, MAX_WATCHED } = await import('./feed');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  links.length = 0;
});

const btcOnly = parseContext({ ...EXCHANGE_INFO, symbols: EXCHANGE_INFO.symbols.filter((s) => s.symbol === 'BTCUSDT') }, FUNDING_INFO);
const full = parseContext(EXCHANGE_INFO, FUNDING_INFO); // BTC, MON and PUMP (core) and DOGE (not)
let snapshotId = 100;
const requests: string[] = [];

function stubRest() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = new URL(url);
    requests.push(`${u.pathname}?${u.searchParams}`);
    const q = Object.fromEntries(u.searchParams);
    const body = u.pathname.endsWith('/premiumIndex') ? [
      { symbol: 'BTCUSDT', markPrice: '45100.5', indexPrice: '45101.2', lastFundingRate: '0.00004425' },
      { symbol: 'DOGEUSDT', markPrice: '0.13254', indexPrice: '0.13260', lastFundingRate: '0.00010000' },
      { symbol: 'ETHUSDT', markPrice: '3000', indexPrice: '3000', lastFundingRate: '0' }, // not in the context
    ]
      : u.pathname.endsWith('/openInterest') ? { symbol: 'BTCUSDT', openInterest: '5613.192', time: 1 }
      : u.pathname.endsWith('/depth') ? { lastUpdateId: snapshotId, bids: [['45099.1', '0.921'], ['45098.9', '0.266']], asks: [['45099.2', '2.214'], ['45100.0', '0.266']] }
      : u.pathname.endsWith('/klines') ? klines(Number(q.startTime), Number(q.endTime), Number(q.limit), q.interval)
      : null;
    return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
  }));
}

/** Synthetic 1m klines in Aster's row shape (the fixture's first row, shifted). */
function klines(from: number, to: number, limit: number, interval: string) {
  const step = interval === '5m' ? 300_000 : 60_000;
  const rows = [];
  for (let t = from; t <= to && rows.length < limit; t += step) rows.push([t, ...KLINES[0].slice(1)]);
  return rows;
}

const depth = (U: number, u: number, pu: number, b: [string, string][] = [], a: [string, string][] = [], s = 'BTCUSDT') =>
  ({ stream: `${s.toLowerCase()}@depth@100ms`, data: { e: 'depthUpdate', E: 1, T: 1, s, U, u, pu, b, a } });
const markOf = (s: string, p: string, i: string, r: string) => ({ e: 'markPriceUpdate', E: 1, s, p, i, P: '0', r, T: 2 });
// The all-market stream: every market's mark in one frame.
const marks = (...data: object[]) => ({ stream: '!markPrice@arr@1s', data });
const mark = marks(markOf('BTCUSDT', '45100.00000000', '45099.50000000', '0.00010000'));

/** A diff that bridges onto the canned snapshot, whatever its id is by now. */
const bridge = (s: string, b: [string, string][] = [], a: [string, string][] = []) => depth(snapshotId - 1, snapshotId + 1, snapshotId - 2, b, a, s);

async function started(ctx = btcOnly) {
  vi.useFakeTimers({ now: 1_000_000 });
  stubRest();
  const feed = new AsterFeed(ASTER.mainnet, async () => ctx);
  const start = feed.start();
  await vi.advanceTimersByTimeAsync(0);
  return { feed, start, link: links[0] };
}

it('subscribes by URL, bridges the diff stream onto a REST snapshot, and serves a sorted book', async () => {
  const { feed, start, link } = await started();
  assert.equal(link.url, 'wss://fstream.asterdex.com/stream?streams=btcusdt@depth@100ms/btcusdt@aggTrade/!markPrice@arr@1s');
  // No book yet: the mark seeded over REST, no levels, as old as the book's request.
  const s0 = feed.snapshot('BTC')!;
  assert.deepEqual([s0.mark, s0.oracle, s0.fundingRate, s0.mid, s0.bestBid, s0.bestAsk, s0.bids.length, s0.asks.length, s0.updatedAt], [45100.5, 45101.2, 0.00004425, null, null, null, 0, 0, 1_000_000]);
  link.h.open();
  link.h.frame(depth(95, 98, 90, [['45000.0', '1']])); // older than the snapshot: dropped
  link.h.frame(depth(99, 101, 98, [['45099.1', '0'], ['45099.0', '3']], [['45099.2', '1.5']])); // straddles id 100
  await vi.advanceTimersByTimeAsync(0); // the snapshot lands
  assert.equal(requests.filter((r) => r.startsWith('/fapi/v3/depth')).length, 1);
  assert.match(requests.find((r) => r.startsWith('/fapi/v3/depth'))!, /symbol=BTCUSDT&limit=1000/);
  link.h.frame(mark);
  await start; // every book bridged and every mark in
  vi.setSystemTime(1_000_500);
  link.h.frame(depth(102, 103, 101, [], [['45099.5', '0.1']]));
  const s = feed.snapshot('BTC')!;
  assert.deepEqual(s.bids, [{ price: 45099, size: 3 }, { price: 45098.9, size: 0.266 }]); // 45099.1 removed, 45000 never applied
  assert.deepEqual(s.asks, [{ price: 45099.2, size: 1.5 }, { price: 45099.5, size: 0.1 }, { price: 45100, size: 0.266 }]);
  assert.deepEqual([s.bestBid, s.bestAsk, s.mid, s.mark, s.oracle, s.fundingRate, s.openInterest, s.updatedAt], [45099, 45099.2, 45099.1, 45100, 45099.5, 0.0001, 5613.192, 1_000_500]);
  for (const p of ['', '0', 'x']) link.h.frame({ ...mark, data: { ...mark.data, p } }); // no price: the last good one stands
  assert.equal(feed.snapshot('BTC')!.mark, 45100);
  assert.equal(feed.snapshot('BTC', 1)!.bids.length, 1);
  assert.equal(feed.snapshot('ETH'), null); // not in this context
  assert.deepEqual(feed.specs().BTC?.priceTick, 0.1);
  feed.stop();
});

it('a missed diff makes the book stale until a new snapshot is bridged; a reconnect does the same', async () => {
  const { feed, start, link } = await started();
  link.h.open();
  link.h.frame(depth(99, 101, 98));
  await vi.advanceTimersByTimeAsync(0);
  link.h.frame(mark);
  await start;
  vi.setSystemTime(1_002_000);
  link.h.frame(mark); // last good frame at 1,002,000
  vi.setSystemTime(1_003_000);
  link.h.frame(depth(105, 106, 104)); // pu 104 != last u 101: a gap
  assert.equal(feed.snapshot('BTC')!.updatedAt, 1_003_000); // the frame that showed the gap was the last good moment
  vi.setSystemTime(1_010_000);
  link.h.frame(mark);
  assert.equal(feed.snapshot('BTC')!.updatedAt, 1_003_000); // marks keep coming, the book does not get younger
  snapshotId = 110;
  link.h.frame(depth(107, 108, 106)); // buffered while the resync backs off
  await vi.advanceTimersByTimeAsync(1_000); // backoff, then the snapshot (id 110) lands
  link.h.frame(depth(109, 111, 108)); // straddles 110: bridged
  const lastGood = Date.now();
  assert.equal(feed.snapshot('BTC')!.updatedAt, lastGood);
  // A new socket: every book is as old as its last frame on the old one until it is bridged on the new one.
  vi.setSystemTime(1_020_000);
  link.h.open();
  vi.setSystemTime(1_025_000);
  link.h.frame(mark);
  assert.equal(feed.snapshot('BTC')!.updatedAt, lastGood);
  feed.stop();
});

it('aggregate trades feed the tape by taker side', async () => {
  const { feed, link } = await started();
  const tape: TapeTrade[] = [];
  feed.onTrade((t) => tape.push(t));
  link.h.frame({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', E: 5, a: 1, s: 'BTCUSDT', p: '45078.1', q: '0.333', f: 1, l: 1, T: 1797471723150, m: false } });
  link.h.frame({ stream: 'btcusdt@aggTrade', data: { e: 'aggTrade', E: 6, a: 2, s: 'BTCUSDT', p: '45082.4', q: '0.147', f: 2, l: 2, T: 1797471724000, m: true } });
  link.h.frame({ stream: 'ethusdt@aggTrade', data: { e: 'aggTrade', E: 7, a: 3, s: 'ETHUSDT', p: '1', q: '1', T: 1, m: true } }); // not tracked
  assert.deepEqual(tape, [
    { sym: 'BTC', price: 45078.1, size: 0.333, side: 'buy', ts: 1797471723150 },
    { sym: 'BTC', price: 45082.4, size: 0.147, side: 'sell', ts: 1797471724000 }, // the buyer was the maker: a taker sell
  ]);
  feed.stop();
});

it('candles page 1,000 at a time, carry the USD notional, and fall back to minutes for widths Aster lacks', async () => {
  const { feed } = await started();
  vi.useRealTimers();
  requests.length = 0;
  const from = 1797484560000;
  const cs = await feed.candles('BTC', from, from + 1500 * 60_000);
  assert.equal(cs.length, 1500);
  assert.equal(requests.filter((r) => r.startsWith('/fapi/v3/klines')).length, 2);
  assert.ok(cs.every((c, i) => i === 0 || c.t - cs[i - 1].t === 60_000));
  assert.deepEqual(cs[0], { t: from, o: 45120.8, h: 45139, l: 45100, c: 45132.2, v: 573955.3217 });
  const five = await feed.candles('BTC', from, from + 3_600_000, 300);
  assert.equal(five.length, 12);
  assert.match(requests.at(-1)!, /interval=5m/);
  await feed.candles('BTC', from, from + 600_000, 120);
  assert.match(requests.at(-1)!, /interval=1m/);
  assert.deepEqual(await feed.candles('ETH', from, from + 60_000), []);
  feed.stop();
});

/** Bridges the core books and sends their marks: start() resolves. */
async function ready(link: (typeof links)[number], start: Promise<void>) {
  link.h.open();
  for (const s of ['BTCUSDT', 'MONUSDT', 'PUMPUSDT']) link.h.frame(bridge(s));
  await vi.advanceTimersByTimeAsync(0);
  link.h.frame(marks(markOf('MONUSDT', '0.02', '0.02', '0'), markOf('PUMPUSDT', '0.002', '0.002', '0')));
  await start;
}

it('lists every USDT perpetual; a market beyond the core has its mark and funding from the all-market stream, no book', async () => {
  requests.length = 0;
  const { feed, start, link } = await started(full);
  // The core markets' streams in the URL, nobody else's: DOGE is listed, not streamed.
  assert.equal(link.url, 'wss://fstream.asterdex.com/stream?streams=btcusdt@depth@100ms/btcusdt@aggTrade/monusdt@depth@100ms/monusdt@aggTrade/pumpusdt@depth@100ms/pumpusdt@aggTrade/!markPrice@arr@1s');
  assert.deepEqual(Object.keys(feed.specs()).sort(), ['BTC', 'DOGE', 'MON', 'PUMP']);
  assert.deepEqual([feed.specs().DOGE?.priceTick, feed.specs().DOGE?.sizeStep], [0.00001, 1]);
  link.h.open();
  vi.setSystemTime(1_001_000);
  link.h.frame(marks(
    markOf('BTCUSDT', '45100.0', '45099.5', '0.0001'),
    markOf('DOGEUSDT', '0.13301', '0.13299', '-0.00002'),
    markOf('BTCUSD1', '45000.0', '45000.0', '0'), // not a Flume market
  ));
  const doge = feed.snapshot('DOGE')!;
  assert.deepEqual(doge, { sym: 'DOGE', mark: 0.13301, oracle: 0.13299, mid: null, bestBid: null, bestAsk: null, bids: [], asks: [], fundingRate: -0.00002, openInterest: 0, updatedAt: 1_001_000 });
  // Its diffs are not subscribed; a stray one builds nothing and asks for no snapshot.
  link.h.frame(depth(1, 2, 0, [['0.1325', '100']], [], 'DOGEUSDT'));
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(feed.snapshot('DOGE')!.bids.length, 0);
  assert.ok(!requests.some((r) => r.startsWith('/fapi/v3/depth?symbol=DOGEUSDT')));
  assert.equal(link.sent.length, 0);
  await ready(link, start); // start() waits for the core books only
  assert.equal(feed.snapshot('DOGE')!.bestBid, null);
  feed.stop();
});

it('watch: subscribes a market\'s depth and trades on the same socket, and unsubscribes WATCH_TTL_MS after the last watch', async () => {
  const { feed, start, link } = await started(full);
  await ready(link, start);
  feed.watch('BTC'); // core: always live, nothing to send
  feed.watch('XYZ'); // not listed here
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(link.sent.length, 0);
  requests.length = 0;
  feed.watch('DOGE');
  feed.watch('DOGE'); // again: cheap, one subscription
  await vi.advanceTimersByTimeAsync(0);
  assert.deepEqual(link.sent, [{ method: 'SUBSCRIBE', params: ['dogeusdt@depth@100ms', 'dogeusdt@aggTrade'], id: 1 }]);
  assert.ok(requests.some((r) => r === '/fapi/v3/openInterest?symbol=DOGEUSDT'));
  link.h.frame({ result: null, id: 1 });
  // Its book syncs like a core one.
  link.h.frame(bridge('DOGEUSDT', [['45099.1', '0'], ['45099.0', '1']]));
  await vi.advanceTimersByTimeAsync(0);
  assert.ok(requests.some((r) => r.startsWith('/fapi/v3/depth?symbol=DOGEUSDT')));
  link.h.frame(marks(markOf('DOGEUSDT', '0.13255', '0.13254', '0.0001')));
  const s = feed.snapshot('DOGE')!;
  assert.deepEqual([s.bestBid, s.bestAsk, s.mark, s.updatedAt], [45099, 45099.2, 0.13255, Date.now()]); // the canned snapshot, bridged
  const tape: TapeTrade[] = [];
  feed.onTrade((t) => tape.push(t));
  link.h.frame({ stream: 'dogeusdt@aggTrade', data: { e: 'aggTrade', E: 5, s: 'DOGEUSDT', p: '0.1326', q: '1000', T: 7, m: false } });
  assert.deepEqual(tape, [{ sym: 'DOGE', price: 0.1326, size: 1000, side: 'buy', ts: 7 }]);
  // Watched again before the TTL runs out: it stays.
  await vi.advanceTimersByTimeAsync(WATCH_TTL_MS - 60_000);
  feed.watch('DOGE');
  await vi.advanceTimersByTimeAsync(WATCH_TTL_MS - 31_000);
  assert.equal(link.sent.length, 1);
  assert.notEqual(feed.snapshot('DOGE')!.bestBid, null);
  // A reconnect subscribes it again on the new socket.
  link.h.open();
  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(link.sent[1], { method: 'SUBSCRIBE', params: ['dogeusdt@depth@100ms', 'dogeusdt@aggTrade'], id: 2 });
  // No watch for WATCH_TTL_MS: unsubscribed within a sweep, and the snapshot is the mark alone again.
  await vi.advanceTimersByTimeAsync(61_000);
  assert.deepEqual(link.sent[2], { method: 'UNSUBSCRIBE', params: ['dogeusdt@depth@100ms', 'dogeusdt@aggTrade'], id: 3 });
  const after = feed.snapshot('DOGE')!;
  assert.deepEqual([after.bestBid, after.bestAsk, after.bids.length, after.mark, after.fundingRate], [null, null, 0, 0.13255, 0.0001]);
  link.h.frame(depth(102, 103, 101, [['0.1', '1']], [], 'DOGEUSDT')); // one still in flight: ignored
  assert.equal(feed.snapshot('DOGE')!.bids.length, 0);
  // The core books are never unsubscribed.
  assert.ok(link.sent.every((m) => m.params.every((p: string) => p.startsWith('doge'))));
  // Watched again: subscribed again.
  feed.watch('DOGE');
  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(link.sent[3], { method: 'SUBSCRIBE', params: ['dogeusdt@depth@100ms', 'dogeusdt@aggTrade'], id: 4 });
  feed.stop();
});

it('watch: changes go out batched, and past MAX_WATCHED markets the least recently watched one goes', async () => {
  const doge = EXCHANGE_INFO.symbols.find((s) => s.symbol === 'DOGEUSDT')!;
  const many = Array.from({ length: MAX_WATCHED + 1 }, (_, i) => ({ ...doge, symbol: `X${i}USDT`, baseAsset: `X${i}` }));
  const { feed, link } = await started(parseContext({ ...EXCHANGE_INFO, symbols: [...EXCHANGE_INFO.symbols, ...many] }, FUNDING_INFO));
  link.h.open();
  for (let i = 0; i < MAX_WATCHED; i++) feed.watch(`X${i}`);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(link.sent.length, 1); // one message for them all
  assert.equal(link.sent[0].params.length, 2 * MAX_WATCHED);
  feed.watch('X0'); // X1 is now the least recently watched
  feed.watch(`X${MAX_WATCHED}`);
  await vi.advanceTimersByTimeAsync(0);
  assert.equal(link.sent.length, 1); // within SEND_MS of the last message: held
  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(link.sent.slice(1), [
    { method: 'UNSUBSCRIBE', params: ['x1usdt@depth@100ms', 'x1usdt@aggTrade'], id: 2 },
    { method: 'SUBSCRIBE', params: [`x${MAX_WATCHED}usdt@depth@100ms`, `x${MAX_WATCHED}usdt@aggTrade`], id: 3 },
  ]);
  // X1 back in pushes X2 out; X2 back in before that was sent cancels its unsubscribe (and pushes X3 out).
  feed.watch('X1');
  feed.watch('X2');
  await vi.advanceTimersByTimeAsync(500);
  assert.deepEqual(link.sent.slice(3), [
    { method: 'UNSUBSCRIBE', params: ['x3usdt@depth@100ms', 'x3usdt@aggTrade'], id: 4 },
    { method: 'SUBSCRIBE', params: ['x1usdt@depth@100ms', 'x1usdt@aggTrade'], id: 5 },
  ]);
  feed.stop();
});
