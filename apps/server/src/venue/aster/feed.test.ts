// Offline replay of market-data frames into a feed whose socket is a fake and whose REST answers are canned.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import type { TapeTrade } from '../types';
import { EXCHANGE_INFO, FUNDING_INFO, KLINES } from './fixtures';
import { ASTER, parseContext } from './rest';
import type { LinkHandlers } from './socket';

const links: { url: string; h: LinkHandlers; bounced: number }[] = [];
vi.mock('./socket', () => ({
  openLink: (url: string, h: LinkHandlers) => {
    const l = { url, h, bounced: 0 };
    links.push(l);
    return { bounce: () => void l.bounced++, stop() {} };
  },
}));
const { AsterFeed } = await import('./feed');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  links.length = 0;
});

const btcOnly = parseContext({ ...EXCHANGE_INFO, symbols: EXCHANGE_INFO.symbols.filter((s) => s.symbol === 'BTCUSDT') }, FUNDING_INFO);
let snapshotId = 100;
const requests: string[] = [];

function stubRest() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = new URL(url);
    requests.push(`${u.pathname}?${u.searchParams}`);
    const q = Object.fromEntries(u.searchParams);
    const body = u.pathname.endsWith('/premiumIndex') ? [{ symbol: 'BTCUSDT', markPrice: '45100.5', indexPrice: '45101.2', lastFundingRate: '0.00004425' }]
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

const depth = (U: number, u: number, pu: number, b: [string, string][] = [], a: [string, string][] = []) =>
  ({ stream: 'btcusdt@depth@100ms', data: { e: 'depthUpdate', E: 1, T: 1, s: 'BTCUSDT', U, u, pu, b, a } });
const mark = { stream: 'btcusdt@markPrice@1s', data: { e: 'markPriceUpdate', E: 1, s: 'BTCUSDT', p: '45100.00000000', i: '45099.50000000', P: '0', r: '0.00010000', T: 2 } };

async function started() {
  vi.useFakeTimers({ now: 1_000_000 });
  stubRest();
  const feed = new AsterFeed(ASTER.mainnet, async () => btcOnly);
  const start = feed.start();
  await vi.advanceTimersByTimeAsync(0);
  return { feed, start, link: links[0] };
}

it('subscribes by URL, bridges the diff stream onto a REST snapshot, and serves a sorted book', async () => {
  const { feed, start, link } = await started();
  assert.equal(link.url, 'wss://fstream.asterdex.com/stream?streams=btcusdt@depth@100ms/btcusdt@aggTrade/btcusdt@markPrice@1s');
  assert.equal(feed.snapshot('BTC'), null); // no book yet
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
