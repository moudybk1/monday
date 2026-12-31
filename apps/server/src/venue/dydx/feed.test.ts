// Offline: market parsing and unit conversion (against the official client's own test vectors), candles, and a replay
// of real indexer frames (captured from wss://indexer.dydx.trade on 2026-12-17) into a feed whose socket is a fake.

import assert from 'node:assert/strict';
import { afterEach, describe, it, vi } from 'vitest';
import { WATCH_TTL_MS } from '../types';
import wsPublic from './fixtures/ws-public.json';
import candlesHype from './fixtures/candles-hype.json';
import marketsJson from './fixtures/markets.json';
import type { LinkHandlers } from './socket';
import { fetchCandles, parseMarkets, resolutionFor, toCandle, toQuantums, toSubticks, type DydxContext, type DydxMarket } from './rest';

const sockets: { h: LinkHandlers; sent: any[]; bounced: number }[] = [];
vi.mock('./socket', () => ({
  openLink: (_url: string, h: LinkHandlers) => {
    const s = { h, sent: [] as any[], bounced: 0 };
    sockets.push(s);
    return { send: (f: unknown) => (s.sent.push(f), true), bounce: () => void s.bounced++, ok() {}, stop() {} };
  },
}));
const { DydxFeed, MAX_WATCHED, uncross } = await import('./feed');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  sockets.length = 0;
});

const markets = parseMarkets(marketsJson);
const ctx: DydxContext = {
  markets: Object.fromEntries(markets.map((m) => [m.sym, m])), byTicker: new Map(markets.map((m) => [m.ticker, m])), byClob: new Map(markets.map((m) => [m.clobPairId, m])),
  params: { makerFeeBps: 1, takerFeeBps: 5, minDepositUsd: 20, statefulLimits: [[100, 50]] },
};

describe('markets', () => {
  it('maps every active market by its base asset and leaves out the rest', () => {
    // The fixture holds BTC, ETH, SOL, HYPE, NEAR, DOGE (active), WIF (active, isolated), MON (final settlement) and
    // VVV (final settlement, isolated). DOGE and WIF are not core markets.
    assert.deepEqual(markets.map((m) => m.sym), ['BTC', 'ETH', 'SOL', 'HYPE', 'NEAR', 'DOGE', 'WIF']);
    const btc = markets[0];
    assert.deepEqual([btc.ticker, btc.clobPairId, btc.tick, btc.step, btc.imf, btc.mmf, btc.isolated], ['BTC-USD', 0, 1, 0.0001, 0.02, 0.012, false]);
    assert.deepEqual(markets.filter((m) => m.isolated).map((m) => m.sym), ['WIF']);
  });

  it('leaves out, and names, a market whose tick or step disagrees with its integers or whose entry is malformed', () => {
    const bad = structuredClone(marketsJson) as any;
    bad.markets['BTC-USD'].tickSize = '0.5';
    delete bad.markets['DOGE-USD'].stepBaseQuantums;
    bad.markets['ODD-EUR'] = { ...bad.markets['ETH-USD'], ticker: 'ODD-EUR' };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    assert.deepEqual(parseMarkets(bad).map((m) => m.sym), ['ETH', 'SOL', 'HYPE', 'NEAR', 'WIF']);
    assert.deepEqual(warn.mock.calls.map((c) => String(c[0]).split(' left out')[0]), ['[dydx] BTC-USD', '[dydx] DOGE-USD', '[dydx] ODD-EUR']);
    assert.match(String(warn.mock.calls[0][0]), /tickSize/);
    warn.mockRestore();
  });

  it('prices and sizes to subticks and quantums as the official client does', () => {
    const m = (atomicResolution: number, quantumConversionExponent: number, subticksPerTick: number, stepBaseQuantums: number, tick: number, step: number) =>
      ({ atomicResolution, quantumConversionExponent, subticksPerTick, stepBaseQuantums, tick, step }) as DydxMarket;
    // v4-client-js __tests__/lib/helpers.test.ts: calculateSubticks(8.45, -7, -9, 1000000) = 845000000, calculateQuantums(0.0003, -10, 1000000) = 3000000.
    assert.equal(toSubticks(m(-7, -9, 1_000_000, 1_000_000, 0.01, 0.1), 8.45), 845_000_000n);
    assert.equal(toQuantums(m(-10, -9, 100_000, 1_000_000, 1, 0.0001), 0.0003), 3_000_000n);
    const [btc, eth] = markets;
    assert.equal(toSubticks(btc, 45093), 4_509_300_000n);
    assert.equal(toSubticks(eth, 1398.9), 1_398_900_000n); // 13989 ticks, despite 1398.9 / 0.1 = 13988.999...
    assert.equal(toSubticks(btc, 45093.7, 'floor'), 4_509_300_000n);
    assert.equal(toSubticks(btc, 45093.2, 'ceil'), 4_509_400_000n);
    assert.equal(toQuantums(eth, 0.0004), 0n); // below one step: the caller refuses it
    const doge = markets.find((m) => m.sym === 'DOGE')!; // atomic resolution -5: a 10-coin step, a 0.00001 tick
    assert.equal(toQuantums(doge, 1_230), 123_000_000n);
    assert.equal(toSubticks(doge, 0.08123), 812_300_000n);
    // A tick count past 1e8, where float noise exceeds 1e-9: still on the grid, so floor and ceil keep it.
    const fine = { ...doge, tick: 1e-9, subticksPerTick: 1 };
    assert.equal(toSubticks(fine, 0.712345678, 'floor'), 712_345_678n);
    assert.equal(toSubticks(fine, 0.712345678, 'ceil'), 712_345_678n);
  });
});

describe('candles', () => {
  it('maps widths onto the indexer resolutions', () => {
    assert.deepEqual([60, 300, 900, 3600, 7200, 86_400, 30].map(resolutionFor), ['1MIN', '5MINS', '15MINS', '1HOUR', '1HOUR', '1DAY', '1MIN']);
  });

  it("uses the book's mid for a minute without trades", () => {
    const [quiet] = candlesHype.candles.filter((c) => c.trades === 0);
    const c = toCandle(quiet);
    assert.equal(c.o, Number(quiet.orderbookMidPriceOpen));
    assert.equal(c.c, Number(quiet.orderbookMidPriceClose));
    assert.equal(c.v, 0);
    assert.notEqual(c.c, Number(quiet.close)); // the stale last trade (HYPE traded far below its book)
  });

  it('pages newest-first responses into one oldest-first series', async () => {
    const calls: URL[] = [];
    const minute = 60_000;
    const to = 1_800_000_000_000 - (1_800_000_000_000 % minute);
    vi.stubGlobal('fetch', async (u: string) => {
      const url = new URL(u);
      calls.push(url);
      const hi = Date.parse(url.searchParams.get('toISO')!);
      const lo = Date.parse(url.searchParams.get('fromISO')!);
      const candles = [];
      for (let t = hi - (hi % minute); t >= lo && candles.length < 1000; t -= minute) candles.push({ startedAt: new Date(t).toISOString(), open: '1', high: '2', low: '0.5', close: '1.5', usdVolume: '10', trades: 3 });
      return new Response(JSON.stringify({ candles }));
    });
    const cs = await fetchCandles('https://x/v4', 'BTC-USD', to - 1500 * minute, to, 60);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].pathname, '/v4/candles/perpetualMarkets/BTC-USD');
    assert.equal(cs.length, 1500);
    assert.ok(cs.every((c, i) => c.t === to - (1500 - i) * minute));
  });
});

async function started() {
  const f = new DydxFeed({ indexerUrl: 'https://x', wsUrl: 'wss://x' }, async () => ctx);
  const s = f.start().catch((e: Error) => e); // these tests stop the feed before every market has a book
  await Promise.resolve();
  await Promise.resolve();
  return { f, s, sock: sockets[0] };
}

describe('feed', () => {
  it('subscribes heights, markets and a batched book and tape per core market; snapshots follow real frames', async () => {
    const { f, s, sock } = await started();
    sock.h.open();
    assert.deepEqual(sock.sent.slice(0, 2), [{ type: 'subscribe', channel: 'v4_block_height' }, { type: 'subscribe', channel: 'v4_markets', batched: true }]);
    const core = ['BTC-USD', 'ETH-USD', 'SOL-USD', 'HYPE-USD', 'NEAR-USD']; // DOGE and WIF wait for a watch
    assert.deepEqual(sock.sent.filter((x) => x.channel === 'v4_orderbook' && x.batched).map((x) => x.id), core);
    assert.deepEqual(sock.sent.filter((x) => x.channel === 'v4_trades' && x.batched).map((x) => x.id), core);

    // A plain replay of the same frames, to compare against.
    const ref = { bid: new Map<number, number>(), ask: new Map<number, number>() };
    for (const m of wsPublic as any[]) {
      sock.h.frame(structuredClone(m));
      if (m.channel !== 'v4_orderbook') continue;
      for (const c of m.type === 'subscribed' ? [{ bids: m.contents.bids.map((l: any) => [l.price, l.size]), asks: m.contents.asks.map((l: any) => [l.price, l.size]) }] : m.contents) {
        for (const [side, k] of [['bids', 'bid'], ['asks', 'ask']] as const) {
          for (const [p, z] of c[side] ?? []) (Number(z) > 0 ? ref[k].set(Number(p), Number(z)) : ref[k].delete(Number(p)));
        }
      }
    }
    const snap = f.snapshot('BTC')!;
    const best = (side: Map<number, number>, dir: 1 | -1) => [...side].sort((a, b) => dir * (a[0] - b[0]))[0];
    assert.deepEqual([snap.bestBid, snap.bids[0].size], best(ref.bid, -1));
    assert.deepEqual([snap.bestAsk, snap.asks[0].size], best(ref.ask, 1));
    assert.ok(snap.bestBid! < snap.bestAsk!);
    assert.ok(snap.bids.every((l, i) => i === 0 || l.price < snap.bids[i - 1].price) && snap.bids.length <= 15);
    const btc = (wsPublic as any[]).find((m) => m.channel === 'v4_markets').contents.markets['BTC-USD'];
    assert.equal(snap.oracle, Number(btc.oraclePrice));
    assert.equal(snap.mark, snap.oracle);
    assert.equal(snap.fundingRate, Number(btc.nextFundingRate));
    assert.equal(snap.openInterest, Number(btc.openInterest));
    const eth = f.snapshot('ETH')!; // no book captured for ETH: its oracle, and an empty book
    assert.deepEqual([eth.bestBid, eth.bestAsk, eth.mid, eth.bids.length, eth.asks.length], [null, null, null, 0, 0]);
    assert.equal(eth.oracle, 1398.3);
    assert.deepEqual(f.specs().BTC, { sym: 'BTC', marketId: 0, priceTick: 1, sizeStep: 0.0001, makerFeeBps: 1, takerFeeBps: 5, maxLeverage: 50, maintLeverage: 1 / 0.012, fundingIntervalSec: 3600 });
    f.stop();
    await s;
  });

  it('prints new trades on the tape by taker side, skips history and deleveraging, and moves the oracle', async () => {
    const { f, sock } = await started();
    const tape: any[] = [];
    f.onTrade((t) => tape.push(t));
    sock.h.open();
    for (const m of wsPublic as any[]) sock.h.frame(structuredClone(m)); // includes the trades snapshots: history
    // A real batched trades frame (2026-12-17T01:53:27Z) and an oracle update, as the indexer sends them.
    sock.h.frame({ type: 'channel_batch_data', connection_id: 'c', message_id: 2269, id: 'BTC-USD', channel: 'v4_trades', version: '2.1.0', contents: [{ trades: [{ id: '070d3c7b0000000200000002', size: '0.0001', price: '44908', side: 'BUY', createdAt: '2026-12-17T01:53:27.778Z', type: 'LIMIT' }, { id: 'x', size: '1', price: '44000', side: 'SELL', createdAt: '2026-12-17T01:53:27.778Z', type: 'DELEVERAGED' }] }] });
    sock.h.frame({ type: 'channel_batch_data', connection_id: 'c', message_id: 2270, channel: 'v4_markets', version: '1.0.0', contents: [{ oraclePrices: { 'BTC-USD': { oraclePrice: '44990.5', effectiveAt: '2026-12-17T01:53:15.849Z', effectiveAtHeight: '118307943', marketId: 0 } } }, { trading: { 'BTC-USD': { nextFundingRate: '0.00001' } } }] });
    assert.deepEqual(tape, [{ sym: 'BTC', price: 44908, size: 0.0001, side: 'buy', ts: Date.parse('2026-12-17T01:53:27.778Z') }]);
    assert.equal(f.snapshot('BTC')!.oracle, 44990.5);
    assert.equal(f.snapshot('BTC')!.fundingRate, 0.00001);
    f.stop();
  });

  it('a book is stale after a reconnect until restated, block heights or not, and is asked for again', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const f = new DydxFeed({ indexerUrl: 'https://x', wsUrl: 'wss://x' }, async () => ({ ...ctx, markets: { BTC: ctx.markets.BTC }, byTicker: new Map([['BTC-USD', ctx.markets.BTC!]]) }));
    const s = f.start();
    await vi.advanceTimersByTimeAsync(0);
    const sock = sockets[0];
    let id = 0;
    const heights = (ms: number) => {
      for (let t = 0; t < ms; t += 600) {
        vi.advanceTimersByTime(600);
        sock.h.frame({ type: 'channel_data', channel: 'v4_block_height', message_id: ++id, contents: { blockHeight: String(id) } });
      }
    };
    const book = { type: 'subscribed', channel: 'v4_orderbook', id: 'BTC-USD', contents: { bids: [{ price: '100', size: '1' }], asks: [{ price: '101', size: '1' }] } };
    sock.h.open();
    sock.h.frame({ type: 'subscribed', channel: 'v4_markets', message_id: ++id, contents: { markets: { 'BTC-USD': { oraclePrice: '100.5' } } } });
    sock.h.frame({ ...book, message_id: ++id });
    await s; // ready: every market has a book and an oracle
    heights(12_000);
    const age = () => Date.now() - f.snapshot('BTC')!.updatedAt;
    assert.ok(age() < 1_000);

    const lastGood = Date.now();
    sock.h.open(); // reconnected; the book subscription never answers
    heights(6_000);
    assert.equal(f.snapshot('BTC')!.updatedAt, lastGood);
    assert.ok(age() > 5_000); // past the runner's 5 s cancel
    heights(5_000);
    assert.equal(sock.bounced, 1); // asked for again 10 s after the reconnect

    sock.h.open();
    sock.h.frame({ ...book, message_id: ++id });
    heights(2_000);
    assert.ok(age() < 1_000);
    f.stop();
  });

  it('lists every active market; one not watched has its oracle, funding and open interest but no book', async () => {
    const { f, sock } = await started();
    sock.h.open();
    for (const m of wsPublic as any[]) sock.h.frame(structuredClone(m));
    assert.deepEqual(Object.keys(f.specs()), ['BTC', 'ETH', 'SOL', 'HYPE', 'NEAR', 'DOGE', 'WIF']);
    assert.deepEqual(f.specs().DOGE, { sym: 'DOGE', marketId: 10, priceTick: 0.00001, sizeStep: 10, makerFeeBps: 1, takerFeeBps: 5, maxLeverage: 10, maintLeverage: 20, fundingIntervalSec: 3600 });
    assert.ok(!sock.sent.some((x) => x.id === 'DOGE-USD' || x.id === 'WIF-USD'));
    const doge = f.snapshot('DOGE')!;
    assert.deepEqual({ ...doge, updatedAt: 0 }, {
      sym: 'DOGE', mark: 0.081234, oracle: 0.081234, mid: null, bestBid: null, bestAsk: null, bids: [], asks: [], fundingRate: 0.0000125, openInterest: 12_345_670, updatedAt: 0,
    });
    assert.ok(Date.now() - doge.updatedAt < 1_000); // as fresh as the markets channel
    assert.equal(f.snapshot('WIF')!.fundingRate, -0.00002);
    assert.equal(f.snapshot('MON'), null); // in final settlement: not listed
    f.stop();
  });

  it("watch() keeps a market's book and tape live until WATCH_TTL_MS after the last watch, then lets them go", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const f = new DydxFeed({ indexerUrl: 'https://x', wsUrl: 'wss://x' }, async () => ctx);
    void f.start().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const sock = sockets[0];
    sock.h.open();
    for (const m of wsPublic as any[]) sock.h.frame(structuredClone(m));
    const tape: string[] = [];
    f.onTrade((t) => tape.push(t.sym));
    const ofDoge = () => sock.sent.filter((x) => x.id === 'DOGE-USD').map((x) => `${x.type} ${x.channel}`);
    let id = 5_000;
    const book = () => sock.h.frame({ type: 'subscribed', channel: 'v4_orderbook', id: 'DOGE-USD', message_id: ++id, contents: { bids: [{ price: '0.08120', size: '5000' }], asks: [{ price: '0.08125', size: '3000' }] } });
    const trade = () => sock.h.frame({ type: 'channel_batch_data', channel: 'v4_trades', id: 'DOGE-USD', message_id: ++id, contents: [{ trades: [{ size: '100', price: '0.08125', side: 'BUY', createdAt: '2026-12-17T01:53:27.778Z', type: 'LIMIT' }] }] });

    f.watch('BTC'); // a core market is live anyway
    f.watch('MON'); // not listed
    f.watch('DOGE');
    f.watch('DOGE'); // again: nothing more sent
    assert.deepEqual(ofDoge(), ['subscribe v4_orderbook', 'subscribe v4_trades']);
    assert.equal(sock.sent.filter((x) => x.id === 'BTC-USD' || x.id === 'MON-USD').length, 2); // BTC's book and tape, from the open
    book();
    trade();
    const live = f.snapshot('DOGE')!;
    assert.deepEqual([live.bestBid, live.bestAsk, live.oracle], [0.0812, 0.08125, 0.081234]);
    assert.deepEqual(tape, ['DOGE']);

    await vi.advanceTimersByTimeAsync(WATCH_TTL_MS - 60_000);
    f.watch('DOGE'); // still wanted: another WATCH_TTL_MS from now
    await vi.advanceTimersByTimeAsync(WATCH_TTL_MS - 1);
    assert.equal(ofDoge().length, 2);
    assert.ok(f.snapshot('DOGE')!.bestBid);

    await vi.advanceTimersByTimeAsync(1);
    assert.deepEqual(ofDoge().slice(2), ['unsubscribe v4_orderbook', 'unsubscribe v4_trades']);
    const gone = f.snapshot('DOGE')!;
    assert.deepEqual([gone.bestBid, gone.bids.length, gone.oracle, gone.fundingRate], [null, 0, 0.081234, 0.0000125]);
    // Frames sent before the unsubscribe landed change nothing.
    sock.h.frame({ type: 'channel_batch_data', channel: 'v4_orderbook', id: 'DOGE-USD', message_id: ++id, contents: [{ bids: [['0.08121', '10']] }] });
    trade();
    sock.h.frame({ type: 'unsubscribed', channel: 'v4_orderbook', id: 'DOGE-USD', message_id: ++id });
    assert.equal(f.snapshot('DOGE')!.bestBid, null);
    assert.deepEqual(tape, ['DOGE']);

    sock.h.open(); // a reconnect asks again for the core books only
    assert.equal(ofDoge().length, 4);
    f.watch('DOGE'); // and a new watch for DOGE's
    assert.deepEqual(ofDoge().slice(4), ['subscribe v4_orderbook', 'subscribe v4_trades']);
    f.stop();
  });

  it('watches only as many markets as one socket takes: the one left alone longest makes room, one still in use does not', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const alts = Array.from({ length: MAX_WATCHED + 3 }, (_, i) => ({ ...ctx.markets.DOGE!, sym: `ALT${i}`, ticker: `ALT${i}-USD`, clobPairId: 1_000 + i }));
    const all = [ctx.markets.BTC!, ...alts];
    const f = new DydxFeed({ indexerUrl: 'https://x', wsUrl: 'wss://x' }, async () => ({ ...ctx, markets: Object.fromEntries(all.map((m) => [m.sym, m])), byTicker: new Map(all.map((m) => [m.ticker, m])) }));
    void f.start().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const sock = sockets[0];
    sock.h.open();
    const books = () => {
      const on = new Set<string>();
      for (const x of sock.sent) if (x.channel === 'v4_orderbook') x.type === 'subscribe' ? on.add(x.id!) : on.delete(x.id!);
      return on;
    };
    for (const m of alts) f.watch(m.sym);
    assert.equal(books().size, MAX_WATCHED + 1); // and BTC
    assert.ok(!books().has(`ALT${MAX_WATCHED}-USD`)); // all the others were asked for just now
    vi.setSystemTime(1_000_000 + 61_000);
    f.watch('ALT0'); // still in use
    f.watch(`ALT${MAX_WATCHED}`);
    assert.equal(books().size, MAX_WATCHED + 1);
    assert.deepEqual([books().has('ALT0-USD'), books().has('ALT1-USD'), books().has(`ALT${MAX_WATCHED}-USD`)], [true, false, true]);
    f.stop();
  });

  it('a watched book that never arrives is asked for again, like a core one', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const f = new DydxFeed({ indexerUrl: 'https://x', wsUrl: 'wss://x' }, async () => ({ ...ctx, markets: { BTC: ctx.markets.BTC, DOGE: ctx.markets.DOGE } }));
    void f.start().catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const sock = sockets[0];
    sock.h.open();
    sock.h.frame({ type: 'subscribed', channel: 'v4_markets', message_id: 1, contents: { markets: { 'BTC-USD': { oraclePrice: '100.5' }, 'DOGE-USD': { oraclePrice: '0.08' } } } });
    sock.h.frame({ type: 'subscribed', channel: 'v4_orderbook', id: 'BTC-USD', message_id: 2, contents: { bids: [{ price: '100', size: '1' }], asks: [{ price: '101', size: '1' }] } });
    await vi.advanceTimersByTimeAsync(5_000);
    f.watch('DOGE');
    await vi.advanceTimersByTimeAsync(9_999);
    assert.equal(sock.bounced, 0);
    await vi.advanceTimersByTimeAsync(1);
    assert.equal(sock.bounced, 1);
    f.stop();
  });

  it('asks for the book again when an update has no number to age its levels by', async () => {
    const f = new DydxFeed({ indexerUrl: 'https://x', wsUrl: 'wss://x' }, async () => ({ ...ctx, markets: { BTC: ctx.markets.BTC }, byTicker: new Map([['BTC-USD', ctx.markets.BTC!]]) }));
    const s = f.start();
    await vi.waitFor(() => assert.equal(sockets.length, 1));
    const sock = sockets[0];
    sock.h.open();
    sock.h.frame({ type: 'subscribed', channel: 'v4_markets', message_id: 1, contents: { markets: { 'BTC-USD': { oraclePrice: '103.5' } } } });
    sock.h.frame({ type: 'subscribed', channel: 'v4_orderbook', id: 'BTC-USD', message_id: 2, contents: { bids: [{ price: '103', size: '1' }], asks: [{ price: '104', size: '1' }] } });
    await s;
    sock.h.frame({ type: 'channel_batch_data', channel: 'v4_orderbook', id: 'BTC-USD', contents: [{ bids: [['102', '1']] }] });
    assert.equal(sock.bounced, 1);
    assert.deepEqual(f.snapshot('BTC')!.bids.map((l) => l.price), [103]); // and is not applied
    f.stop();
  });

  it('start fails when the indexer sends no book at all', async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const f = new DydxFeed({ indexerUrl: 'https://x', wsUrl: 'wss://x' }, async () => ctx);
    const s = f.start();
    const caught = s.catch((e: Error) => e);
    await vi.advanceTimersByTimeAsync(15_000);
    assert.match(String(await caught), /no order book/);
  });
});

it('uncrosses by dropping the level the match consumed (the older one)', () => {
  const lv = (entries: [number, number, number][]) => new Map(entries.map(([p, size, seq]) => [p, { size, seq }]));
  const book = { bid: lv([[101, 1, 50], [99, 1, 1]]), ask: lv([[100, 1, 10], [102, 1, 2]]) };
  uncross(book); // the ask at 100 (seq 10) is older than the bid at 101 (seq 50): it was taken
  assert.deepEqual([[...book.bid.keys()], [...book.ask.keys()]], [[101, 99], [102]]);
  const tie = { bid: lv([[101, 1, 7]]), ask: lv([[100, 1, 7], [103, 1, 1]]) };
  uncross(tie);
  assert.deepEqual([[...tie.bid.keys()], [...tie.ask.keys()]], [[], [103]]);
});

it('uncrosses a book whose ages cannot be compared, and comes back', () => {
  // A size of the map that throws in the end, so that a loop which removes nothing fails here instead of hanging.
  let looks = 0;
  const side = (price: number) => {
    const m = new Map([[price, { size: 1, seq: NaN }]]);
    const each = m[Symbol.iterator].bind(m);
    m[Symbol.iterator] = () => { if (++looks > 100) throw new Error('no progress'); return each(); };
    return m;
  };
  const book = { bid: side(101), ask: side(100) };
  uncross(book);
  assert.deepEqual([book.bid.size, book.ask.size], [0, 0]);
});
