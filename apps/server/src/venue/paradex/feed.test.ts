// Offline: the market list, the SBE frames and the REST answers are real ones fetched from Paradex mainnet on
// 2026-12-17 (fixtures/). The socket is replaced by a fake that hands frames to the feed; fetch is stubbed.

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TapeTrade } from '../types';
import { ParadexFeed, fillGaps } from './feed';
import { decimalsOf, NETWORKS, parseMarkets, toStep, type ParadexContext } from './rest';
import { parseFrame, type ChannelMessage, type LinkHandlers } from './socket';

const fx = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const frames = fx('sbe-frames.json') as Record<string, string>;
const frame = (name: string) => parseFrame(Buffer.from(frames[name], 'base64'), true) as ChannelMessage;

const link = vi.hoisted(() => ({ h: null as LinkHandlers | null, url: '', sent: [] as { method: string; params: any }[], last: 0, bounced: 0 }));
vi.mock('./socket', async (orig) => ({
  ...(await orig<typeof import('./socket')>()),
  openLink: (url: string, h: LinkHandlers) => {
    Object.assign(link, { h, url, sent: [], last: Date.now() });
    queueMicrotask(() => h.open());
    return { send: (method: string, params: any) => (link.sent.push({ method, params }), true), bounce: () => link.bounced++, ok() {}, stop() {}, lastFrameAt: () => link.last };
  },
}));

const ctxOf = (markets: unknown): ParadexContext => {
  const m = parseMarkets(markets);
  return { chainId: 'PRIVATE_SN_PARACLEAR_MAINNET', markets: m, bySymbol: new Map(Object.values(m).map((x) => [x.symbol, x])) };
};

describe('markets', () => {
  it('maps every Flume symbol Paradex lists, with specs in human units and the API fee schedule', () => {
    const ctx = ctxOf(fx('markets-perp.json'));
    expect(Object.keys(ctx.markets).sort()).toEqual(['BTC', 'ETH', 'HYPE', 'LIT', 'MON', 'NEAR', 'PUMP', 'SOL', 'UNI', 'VVV', 'ZEC']);
    expect(ctx.markets.BTC).toEqual({
      symbol: 'BTC-USD-PERP', priceDp: 1, sizeDp: 5, minNotional: 10,
      spec: { sym: 'BTC', marketId: 0, priceTick: 0.1, sizeStep: 0.00001, makerFeeBps: 0, takerFeeBps: 2, maxLeverage: 50, maintLeverage: 100, fundingIntervalSec: 28_800, minNotionalUsd: 10 },
    });
    expect(ctx.markets.PUMP!.spec).toMatchObject({ priceTick: 0.0000001, sizeStep: 1, maxLeverage: 5, maintLeverage: 10 });
    expect(ctx.markets.PUMP!.priceDp).toBe(7);
    expect(ctx.bySymbol.has('kPEPE-USD-PERP') || ctx.bySymbol.has('AAPL-USD-PERP')).toBe(false);
  });

  it('testnet lists only some of them', () => {
    expect(Object.keys(ctxOf(fx('markets-perp-testnet.json')).markets).sort()).toEqual(['BTC', 'ETH', 'HYPE', 'NEAR', 'ZEC']);
  });

  it('a row it cannot read is skipped, not fatal', () => {
    const rows = fx('markets-perp.json').results;
    const broken = { results: [{ ...rows.find((r: any) => r.symbol === 'ETH-USD-PERP'), fee_config: undefined }, rows.find((r: any) => r.symbol === 'BTC-USD-PERP')] };
    expect(Object.keys(parseMarkets(broken))).toEqual(['BTC']);
  });

  it('formats exact decimals on the step', () => {
    expect(decimalsOf('0.00001')).toBe(5);
    expect(decimalsOf('1')).toBe(0);
    expect(toStep(45000.54, 0.1, 1)).toBe('45000.5');
    expect(toStep(0.3, 0.1, 1)).toBe('0.3');
    expect(toStep(0.0024718, 0.0000001, 7)).toBe('0.0024718');
    expect(toStep(1234.6, 1, 0)).toBe('1235');
    expect(toStep(45000.59, 0.1, 1, 'floor')).toBe('45000.5');
    expect(toStep(45000.51, 0.1, 1, 'ceil')).toBe('45000.6');
    expect(toStep(0.3, 0.1, 1, 'floor')).toBe('0.3'); // 0.3 / 0.1 is 2.9999999999999996
  });
});

describe('SBE frames', () => {
  it('decode a real book snapshot, trade and summary', () => {
    expect(frame('order_book')).toMatchObject({ channel: 'order_book', market: 'BTC-USD-PERP', data: { update_type: 's' } });
    expect(frame('trades')).toMatchObject({ channel: 'trades', market: 'BTC-USD-PERP', data: { side: 'BUY', trade_type: 'RPI' } });
    expect(frame('markets_summary')).toMatchObject({ channel: 'markets_summary', market: 'PUMP-USD-PERP' });
  });

  it('text frames: subscription data and RPC answers', () => {
    const text = (o: unknown) => parseFrame(Buffer.from(JSON.stringify(o)), false);
    expect(text({ jsonrpc: '2.0', method: 'subscription', params: { channel: 'orders.ALL', data: { id: '1', market: 'BTC-USD-PERP' } } })).toEqual({ channel: 'orders', market: 'BTC-USD-PERP', data: { id: '1', market: 'BTC-USD-PERP' } });
    expect(text({ jsonrpc: '2.0', id: 3, error: { code: 40111, message: 'invalid bearer token' } })).toEqual({ id: 3, result: undefined, error: { code: 40111, message: 'invalid bearer token' } });
  });
});

describe('feed', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchMock = vi.fn(async (url: string) => {
      const u = new URL(url);
      const body = u.pathname.endsWith('/orderbook/BTC-USD-PERP') ? fx('orderbook-btc.json')
        : u.pathname.endsWith('/markets/summary') ? { results: fx('summary.json').results.filter((r: any) => r.symbol === u.searchParams.get('market')) }
        : u.pathname.endsWith('/markets/klines') ? fx('klines-btc-1m.json')
        : u.pathname.includes('/orderbook/') ? { bids: [], asks: [] }
        : null;
      return new Response(JSON.stringify(body), { status: body ? 200 : 404 });
    });
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => vi.unstubAllGlobals());

  const started = async (markets = fx('markets-perp.json')) => {
    const feed = new ParadexFeed(NETWORKS.mainnet, async () => ctxOf(markets));
    const start = feed.start();
    await new Promise((r) => setTimeout(r, 0));
    return { feed, start };
  };

  it('subscribes book, tape and summary per market on the SBE endpoint, and builds snapshots from the frames', async () => {
    const { feed, start } = await started();
    expect(link.url).toBe('wss://ws.api.prod.paradex.trade/v1?sbeSchemaId=1&sbeSchemaVersion=1');
    expect(link.sent.length).toBe(33);
    expect(link.sent.slice(0, 3).map((s) => s.params.channel)).toEqual(['order_book.BTC-USD-PERP.snapshot@15@100ms', 'trades.BTC-USD-PERP', 'markets_summary.BTC-USD-PERP']);

    const book = frame('order_book');
    link.h!.message(book);
    expect(feed.snapshot('BTC')).toBeNull(); // no summary yet: no mark
    link.h!.message({ channel: 'markets_summary', market: 'BTC-USD-PERP', data: fx('summary.json').results[0] });
    const s = feed.snapshot('BTC')!;
    expect(s.bids.length).toBe(15);
    expect(s.asks.length).toBe(15);
    expect(s.bids.every((l, i) => i === 0 || l.price < s.bids[i - 1].price)).toBe(true);
    expect(s.asks.every((l, i) => i === 0 || l.price > s.asks[i - 1].price)).toBe(true);
    const sum = fx('summary.json').results[0];
    expect(s).toMatchObject({ mark: Number(sum.mark_price), oracle: Number(sum.underlying_price), fundingRate: Number(sum.funding_rate), openInterest: Number(sum.open_interest) });
    expect(s.bestBid).toBe(s.bids[0].price);
    expect(s.mid).toBe((s.bestBid! + s.bestAsk!) / 2);
    expect(feed.snapshot('BTC', 3)!.bids.length).toBe(3);
    // A live market is as fresh as the socket, which pings: no change in the book is no staleness.
    link.last = Date.now() + 1_000;
    expect(feed.snapshot('BTC')!.updatedAt).toBe(link.last);
    feed.stop();
    await start.catch(() => {});
  });

  it('prints book trades to the tape and skips transfers off the book', async () => {
    const { feed, start } = await started();
    const tape: TapeTrade[] = [];
    feed.onTrade((t) => tape.push(t));
    const t = frame('trades');
    link.h!.message(t);
    link.h!.message({ ...t, data: { ...t.data, trade_type: 'LIQUIDATION' } });
    expect(tape).toEqual([{ sym: 'BTC', price: Number(t.data.price), size: Number(t.data.size), side: 'buy', ts: t.data.created_at }]);
    feed.stop();
    await start.catch(() => {});
  });

  it('start() resolves once every market has a book and a summary; the rest comes over REST', async () => {
    const { feed, start } = await started({ results: fx('markets-perp.json').results.filter((r: any) => ['BTC-USD-PERP', 'PUMP-USD-PERP'].includes(r.symbol)) });
    link.h!.message(frame('order_book'));
    link.h!.message({ channel: 'markets_summary', market: 'BTC-USD-PERP', data: fx('summary.json').results[0] });
    link.h!.message(frame('markets_summary')); // PUMP: a summary, but no book on the socket
    link.h!.message({ channel: 'order_book', market: 'PUMP-USD-PERP', data: { update_type: 's', inserts: [{ side: 'BUY', price: '0.0025', size: '100' }, { side: 'SELL', price: '0.0026', size: '0' }] } });
    await start;
    const pump = feed.snapshot('PUMP')!;
    expect(pump.bids).toEqual([{ price: 0.0025, size: 100 }]);
    expect(pump.asks).toEqual([]); // a zero-size level is no level
    expect(fetchMock).not.toHaveBeenCalled(); // the socket carried both
    feed.stop();
  });

  it('polls REST for a market the socket does not carry', async () => {
    const { feed, start } = await started({ results: fx('markets-perp.json').results.filter((r: any) => r.symbol === 'BTC-USD-PERP') });
    link.last = 0; // the socket is down
    await (feed as any).poll();
    const s = feed.snapshot('BTC')!;
    const rest = fx('orderbook-btc.json');
    expect(s.bestBid).toBe(Number(rest.bids[0][0]));
    expect(s.bestAsk).toBe(Number(rest.asks[0][0]));
    expect(s.mark).toBe(Number(fx('summary.json').results[0].mark_price));
    expect(Date.now() - s.updatedAt).toBeLessThan(1_000);
    feed.stop();
    await start.catch(() => {});
  });

  it('candles: the last price, ranges widened to include the open, empty minutes filled flat, notional volume', async () => {
    const { feed, start } = await started();
    const rows = fx('klines-btc-1m.json').results as number[][];
    const from = rows[0][0], to = rows[rows.length - 1][0] + 60_000;
    const cs = await feed.candles('BTC', from, to);
    expect(cs.length).toBe((to - from) / 60_000);
    expect(cs.every((c, i) => i === 0 || c.t === cs[i - 1].t + 60_000)).toBe(true);
    expect(cs.every((c) => c.l <= Math.min(c.o, c.c) && c.h >= Math.max(c.o, c.c))).toBe(true);
    // The first real bar opens at the previous close, under its own low: the low is widened to it.
    expect(cs[0]).toEqual({ t: rows[0][0], o: rows[0][1], h: rows[0][2], l: Math.min(rows[0][3], rows[0][1]), c: rows[0][4], v: rows[0][5] });
    const filled = cs.find((c) => !rows.some((r) => r[0] === c.t))!;
    expect(filled.v).toBe(0);
    expect(filled.o === filled.c && filled.h === filled.c).toBe(true);
    const url = new URL(fetchMock.mock.calls.at(-1)![0] as string);
    expect(Object.fromEntries(url.searchParams)).toMatchObject({ symbol: 'BTC-USD-PERP', resolution: '1' });
    // A day of 5-minute bars is one request at resolution 5; 4-hour bars come as hours for the caller to roll up.
    await feed.candles('BTC', to - 86_400_000, to, 300);
    expect(new URL(fetchMock.mock.calls.at(-1)![0] as string).searchParams.get('resolution')).toBe('5');
    await feed.candles('BTC', to - 86_400_000, to, 14_400);
    expect(new URL(fetchMock.mock.calls.at(-1)![0] as string).searchParams.get('resolution')).toBe('60');
    // Paging: 3,000 minutes take three requests of at most 1,000 bars.
    fetchMock.mockClear();
    await feed.candles('BTC', to - 3000 * 60_000, to);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    feed.stop();
    await start.catch(() => {});
  });

  it('fillGaps stops before the bar in progress', () => {
    const c = (t: number, p: number) => ({ t, o: p, h: p, l: p, c: p, v: 1 });
    expect(fillGaps([c(0, 1), c(180_000, 2)], 60_000, 300_000).map((x) => [x.t, x.c, x.v])).toEqual([[0, 1, 1], [60_000, 1, 0], [120_000, 1, 0], [180_000, 2, 1], [240_000, 2, 0]]);
    expect(fillGaps([], 60_000, 300_000)).toEqual([]);
  });
});
