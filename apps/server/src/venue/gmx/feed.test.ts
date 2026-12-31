// Offline replay of real GMX market data (fixtures.json: REST tickers and WebSocket frames captured on Arbitrum One)
// into a feed whose socket and HTTP client are fakes.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { WATCH_TTL_MS, type TapeTrade } from '../types';
import { GmxFeed, type StreamHandlers } from './feed';
import fx from './fixtures.json';
import { GMX_NETWORKS } from './index';
import { parseContext } from './rest';
import type { IHttp } from './sdk';

afterEach(() => vi.useRealTimers());

const ctx = () => parseContext(GMX_NETWORKS.mainnet, { markets: fx.markets, tokens: fx.tokens, info: fx.info, tickers: fx.tickers });

function harness(wsUrl: string | null = 'wss://arbitrum.gmxapi.io/v1/stream') {
  const calls: { path: string; query: any }[] = [];
  let tickers: any[] = fx.tickers;
  const http: IHttp = {
    url: 'https://arbitrum.gmxapi.io',
    fetchJson: async (path: string, opts?: { query?: any }) => {
      calls.push({ path, query: opts?.query });
      if (path === '/v1/markets/tickers') return tickers as never;
      if (path === '/v1/prices/ohlcv') return fx.ohlcv as never;
      throw new Error(`unexpected ${path}`);
    },
    postJson: () => Promise.reject(new Error('no posts')),
  };
  const sock = { h: null as StreamHandlers | null, sent: [] as any[], stopped: false };
  const feed = new GmxFeed({ wsUrl }, http, async () => ctx(), (_url, h) => {
    sock.h = h;
    return { send: (f) => (sock.sent.push(f), true), stop: () => void (sock.stopped = true) };
  });
  return { feed, calls, sock, setTickers: (t: any[]) => void (tickers = t) };
}

const btcTicker = fx.tickers.find((t) => t.symbol.startsWith('BTC'))!;
const pepeTicker = fx.tickers.find((t) => t.symbol === 'kPEPE/USD [WETH-USDC]')!; // the pool Flume trades PEPE in
const address = (name: string) => fx.markets.find((m) => m.symbol === name)!.marketTokenAddress;
const channels = (...names: string[]) => names.flatMap((n) => [`book:${address(n)}`, `trades:${address(n)}`]);
const CORE = ['BTC/USD [BTC-USDC]', 'ETH/USD [WETH-USDC]', 'ZEC/USD [USDG-USDG]'];

it('starts on REST: oracle prices, the long\'s hourly cost as funding, open interest in tokens', async () => {
  vi.useFakeTimers({ now: 1_797_484_700_000 });
  const { feed, calls } = harness();
  await feed.start();
  assert.deepEqual(calls[0], { path: '/v1/markets/tickers', query: undefined }); // every market's, in one call
  assert.deepEqual(Object.keys(feed.specs()).sort(), ['BTC', 'ETH', 'GMX', 'PEPE', 'ZEC']);
  const s = feed.snapshot('BTC')!;
  const mid = (Number(BigInt(btcTicker.minPrice) / 10n ** 18n) + Number(BigInt(btcTicker.maxPrice) / 10n ** 18n)) / 2e12;
  assert.ok(Math.abs(s.mark - mid) < 1e-6);
  assert.equal(s.oracle, s.mark);
  // No impact curve yet: the oracle's min and max stand in as the best bid and ask, with no levels.
  assert.deepEqual([s.bids, s.asks], [[], []]);
  assert.equal(s.bestBid, s.mark - 0); // BTC's min and max were equal in this tick
  assert.equal(s.mid, s.mark);
  // netRateLong was -0.00000374/h: a long pays that much per hour, so the rate is positive.
  assert.equal(s.fundingRate, 0.000003744438653321120529324);
  assert.equal(feed.specs().BTC!.fundingIntervalSec, 3600);
  assert.equal(s.openInterest, (10368400473 + 7615946380) / 1e8);
  assert.equal(s.updatedAt, Date.now());
  // ZEC's oracle has a spread: min bids, max asks.
  const z = feed.snapshot('ZEC')!;
  assert.ok(z.bestBid! < z.bestAsk! && z.mark === (z.bestBid! + z.bestAsk!) / 2);
  assert.equal(feed.snapshot('SOL'), null);
  // A market outside the core list has its price, funding and interest from the same call: those of the pool Flume
  // trades it in, not of its other pools.
  const p = feed.snapshot('PEPE')!;
  assert.ok(Math.abs(p.mark - (Number(pepeTicker.minPrice) + Number(pepeTicker.maxPrice)) / 2e30) < 1e-15);
  assert.equal(p.fundingRate, -Number(pepeTicker.netRateLong) / 1e30);
  assert.equal(p.openInterest, Number(BigInt(pepeTicker.longInterestInTokens) + BigInt(pepeTicker.shortInterestInTokens)) / 1e18);
  assert.deepEqual([p.bids, p.bestBid, p.bestAsk], [[], Number(pepeTicker.minPrice) / 1e30, Number(pepeTicker.maxPrice) / 1e30]);
  feed.stop();
});

it('subscribes once, then takes prices and the impact curve from the stream', async () => {
  vi.useFakeTimers({ now: 1_797_484_734_600 });
  const { feed, sock } = harness();
  await feed.start();
  sock.h!.open();
  assert.equal(sock.sent.length, 1);
  assert.equal(sock.sent[0].op, 'subscribe');
  // Prices for every market; the impact curve and tape for the core ones only.
  assert.deepEqual(sock.sent[0].channels.sort(), ['prices', ...channels(...CORE)].sort());

  sock.h!.frame({ op: 'ack', channels: sock.sent[0].channels });
  sock.h!.frame(fx.frames.prices);
  sock.h!.frame(fx.frames.book);
  const s = feed.snapshot('BTC')!;
  assert.equal(s.mark, 45035.5842879889935);
  assert.equal(s.bids.length, 15); // 16 levels on the wire, 15 by default
  assert.equal(feed.snapshot('BTC', 99)!.bids.length, 16);
  assert.deepEqual(s.bids[0], { price: 45050.561, size: 0.00002221 });
  assert.deepEqual(s.asks[0], { price: 45053.551, size: 0.00002219 });
  assert.ok(s.bids.every((l, i) => i === 0 || l.price < s.bids[i - 1].price));
  assert.ok(s.asks.every((l, i) => i === 0 || l.price > s.asks[i - 1].price));
  assert.equal(s.bestBid, 45050.561);
  assert.equal(s.mid, (45050.561 + 45053.551) / 2);
  const ethMark = feed.snapshot('ETH')!.mark;
  assert.equal(ethMark, 1397.27940822722345);

  // A curve older than 10 s is dropped: the oracle takes over the best prices; fresh prices keep the snapshot current.
  vi.advanceTimersByTime(11_000);
  sock.h!.frame(fx.frames.prices);
  const later = feed.snapshot('BTC')!;
  assert.deepEqual([later.bids, later.bestBid], [[], later.mark]);
  assert.equal(later.updatedAt, Date.now());

  // A frame whose data is a minute older than its send time (a stuck oracle) moves nothing and vouches for nothing.
  const stale = { ...fx.frames.prices, originTs: fx.frames.prices.serverTs - 61_000, data: { '0x47904963fc8b2340414262125aF798B9655E58Cd': { minPrice: '1', maxPrice: '1' } } };
  vi.advanceTimersByTime(2_000);
  sock.h!.frame(stale);
  assert.equal(feed.snapshot('BTC')!.mark, 45035.5842879889935);
  assert.equal(feed.snapshot('BTC')!.updatedAt, Date.now() - 2_000);
  feed.stop();
  assert.equal(sock.stopped, true);
});

it('prints only new trades: a snapshot replays history, a repeated id is dropped', async () => {
  vi.useFakeTimers({ now: 1_797_484_734_600 });
  const { feed, sock } = harness();
  const tape: TapeTrade[] = [];
  feed.onTrade((t) => tape.push(t));
  await feed.start();
  sock.h!.open();
  sock.h!.frame(fx.frames.trades);
  assert.equal(tape.length, 0);
  const [old] = fx.frames.trades.data.trades;
  const fresh = { ...old, id: '0xfeed', price: '45100.5', size: '0.25', side: 'buy', ts: 1_797_484_800_000 };
  const update = { ...fx.frames.trades, type: 'update', data: { trades: [old, fresh] } };
  sock.h!.frame(update);
  sock.h!.frame(update);
  assert.deepEqual(tape, [{ sym: 'BTC', price: 45100.5, size: 0.25, side: 'buy', ts: 1_797_484_800_000 }]);
  feed.stop();
});

it('watch(): a market outside the core list streams its curve and tape while watched, and lets go after the TTL', async () => {
  vi.useFakeTimers({ now: 1_797_484_734_600 });
  const { feed, sock } = harness();
  const tape: TapeTrade[] = [];
  feed.onTrade((t) => tape.push(t));
  await feed.start();
  sock.h!.open();
  const pepe = address('kPEPE/USD [WETH-USDC]');
  const book = { ...fx.frames.book, ch: `book:${pepe}`, data: { bids: [['0.0000039', '1000000']], asks: [['0.0000040', '2000000']] } };
  const trade = { ch: `trades:${pepe}`, type: 'update', data: { trades: [{ id: '0xp1', price: '0.0000039', size: '5000000', side: 'sell', ts: 1_797_484_735_000 }] } };
  sock.h!.frame(book); // not subscribed: ignored
  assert.deepEqual(feed.snapshot('PEPE')!.bids, []);

  // A burst of calls goes out as one subscribe, a second later. The core markets, unknown ones and repeats add nothing.
  feed.watch('PEPE');
  feed.watch('PEPE');
  feed.watch('BTC');
  feed.watch('NOPE');
  assert.equal(sock.sent.length, 1);
  await vi.advanceTimersByTimeAsync(1_000);
  assert.deepEqual(sock.sent.slice(1), [{ op: 'subscribe', channels: channels('kPEPE/USD [WETH-USDC]') }]);
  sock.h!.frame(fx.frames.prices);
  sock.h!.frame(book);
  sock.h!.frame(trade);
  assert.deepEqual(feed.snapshot('PEPE')!.bids, [{ price: 0.0000039, size: 1_000_000 }]);
  assert.equal(feed.snapshot('PEPE')!.bestAsk, 0.000004);
  assert.deepEqual(tape, [{ sym: 'PEPE', price: 0.0000039, size: 5_000_000, side: 'sell', ts: 1_797_484_735_000 }]);
  feed.watch('PEPE'); // already live: nothing to send
  await vi.advanceTimersByTimeAsync(1_000);
  assert.equal(sock.sent.length, 2);

  // A reconnect subscribes everything live again, in one message.
  sock.h!.closed();
  sock.h!.open();
  assert.deepEqual(sock.sent.at(-1).channels.sort(), ['prices', ...channels(...CORE, 'kPEPE/USD [WETH-USDC]')].sort());

  // Watched again just before the TTL, it stays; unwatched for WATCH_TTL_MS, the next poll unsubscribes it.
  const sent = sock.sent.length;
  await vi.advanceTimersByTimeAsync(WATCH_TTL_MS - 5_000);
  feed.watch('PEPE');
  await vi.advanceTimersByTimeAsync(10_000);
  assert.equal(sock.sent.length, sent);
  await vi.advanceTimersByTimeAsync(WATCH_TTL_MS);
  assert.deepEqual(sock.sent.slice(sent), [{ op: 'unsubscribe', channels: channels('kPEPE/USD [WETH-USDC]') }]);
  sock.h!.frame(book); // a frame sent before the unsubscribe landed: ignored
  const p = feed.snapshot('PEPE')!;
  assert.deepEqual([p.bids, p.bestBid], [[], Number(pepeTicker.minPrice) / 1e30]); // the oracle again, still priced
  feed.stop();
});

it('REST stands in for the stream: polled every 2 s while it is down, its prices ignored while it is up', async () => {
  vi.useFakeTimers({ now: 1_797_484_734_600 });
  const { feed, sock, calls, setTickers } = harness();
  await feed.start();
  sock.h!.frame(fx.frames.prices);
  const live = feed.snapshot('BTC')!.mark;
  // While the stream is live, REST (cached, older) prices do not overwrite it; funding still refreshes.
  setTickers(fx.tickers.map((t) => (t === btcTicker ? { ...t, minPrice: '1000000000000000000000000000000000', maxPrice: '1000000000000000000000000000000000', netRateLong: '0' } : t)));
  for (let i = 0; i < 15; i++) {
    await vi.advanceTimersByTimeAsync(1_000);
    sock.h!.frame(fx.frames.prices); // a frame a second keeps the stream live
  }
  assert.ok(calls.length >= 2);
  assert.equal(feed.snapshot('BTC')!.mark, live);
  assert.equal(feed.snapshot('BTC')!.fundingRate, 0);
  // The socket drops: REST is read at once, and its prices now count.
  const before = calls.length;
  sock.h!.closed();
  await vi.advanceTimersByTimeAsync(100);
  assert.ok(calls.length > before);
  assert.equal(feed.snapshot('BTC')!.mark, 1000);
  feed.stop();
});

it('testnet has no stream: REST every 2 s keeps the snapshot fresh', async () => {
  vi.useFakeTimers({ now: 1_797_484_734_600 });
  const { feed, sock, calls } = harness(null);
  await feed.start();
  assert.equal(sock.h, null);
  await vi.advanceTimersByTimeAsync(6_100);
  assert.equal(calls.length, 4); // start + 3 polls
  assert.equal(Date.now() - feed.snapshot('BTC')!.updatedAt, 100);
  feed.stop();
});

it('candles: oracle OHLC, oldest first, inside the window; widths GMX lacks come as minutes', async () => {
  vi.useFakeTimers({ now: 1_797_484_700_000 });
  const { feed, calls } = harness();
  await feed.start();
  const to = 1_797_484_680_000;
  const cs = await feed.candles('BTC', 1_797_484_470_000, to);
  assert.deepEqual(calls.at(-1), { path: '/v1/prices/ohlcv', query: { symbol: 'BTC', timeframe: '1m', since: 1_797_484_440_000, limit: 5 } });
  assert.deepEqual(cs.map((c) => c.t), [1_797_484_440_000, 1_797_484_500_000, 1_797_484_560_000, 1_797_484_620_000]); // the bar at `to` is out
  const last = fx.ohlcv.find((k) => k.timestamp === 1_797_484_620_000)!;
  assert.deepEqual(cs[3], { t: last.timestamp, o: Number(last.open), h: Number(last.high), l: Number(last.low), c: Number(last.close) });
  await feed.candles('BTC', 0, to, 3600);
  assert.equal(calls.at(-1)!.query.timeframe, '1h');
  assert.equal(calls.at(-1)!.query.limit, 10_000); // capped: GMX serves at most 10,000 bars a call
  await feed.candles('BTC', to - 3_600_000, to, 1800);
  assert.equal(calls.at(-1)!.query.timeframe, '1m');
  assert.deepEqual(await feed.candles('SOL', 0, to), []);
  feed.stop();
});
