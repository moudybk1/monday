// The feed against recorded mainnet data (fixtures/, 2026-12-17): specs from metaAndAssetCtxs and userFees, and ETH's
// socket frames (an `l2` snapshot and 30 s of compressed diffs, two full `l2Book` pushes, trades, asset contexts)
// replayed through a stand-in socket.

import { inflateRawSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import candles5m from './fixtures/candles-btc-5m.json';
import metaAndCtxs from './fixtures/meta-and-asset-ctxs.json';
import fees from './fixtures/user-fees.json';
import wsEth from './fixtures/ws-eth.json';

const sock = vi.hoisted(() => ({
  handlers: null as null | { open(): void; frame(m: unknown): void; closed(code: number, reason: string): boolean },
  sent: [] as unknown[],
  bounced: 0,
}));
vi.mock('../../link', () => ({
  openLink: (_url: string, h: typeof sock.handlers) => {
    sock.handlers = h;
    return { send: (f: unknown) => (sock.sent.push(f), true), bounce: () => void sock.bounced++, ok() {}, stop() {} };
  },
}));
const { HyperliquidFeed, applyDiff } = await import('./feed');
const { HL_NETWORKS } = await import('./rest');

type Frame = { channel: string; data: any };
const frames = wsEth as Frame[];
const infoCalls: { type: string; [k: string]: unknown }[] = [];
let infoReply: (body: { type: string; [k: string]: any }) => unknown;

beforeEach(() => {
  sock.handlers = null;
  sock.sent = [];
  sock.bounced = 0;
  infoCalls.length = 0;
  infoReply = (body) => {
    if (body.type === 'metaAndAssetCtxs') return metaAndCtxs;
    if (body.type === 'userFees') return fees;
    throw new Error(`unexpected ${body.type}`);
  };
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const body = JSON.parse(init.body);
    infoCalls.push(body);
    return new Response(JSON.stringify(infoReply(body)), { status: 200 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** A feed whose socket opened and delivered every market's first book and context. */
async function started() {
  const feed = new HyperliquidFeed(HL_NETWORKS.mainnet);
  const start = feed.start();
  await vi.waitFor(() => expect(sock.handlers).not.toBeNull());
  sock.handlers!.open();
  const coins = Object.keys(feed.specs());
  for (const coin of coins) {
    sock.handlers!.frame({ channel: 'l2', data: { s: { coin, time: 1, levels: [[{ px: '10', sz: '1', n: 1 }], [{ px: '11', sz: '1', n: 1 }]] } } });
    sock.handlers!.frame({ channel: 'activeAssetCtx', data: { coin, ctx: { markPx: '10.5', oraclePx: '10.4', funding: '0.0000125', openInterest: '100', midPx: '10.5' } } });
  }
  await start;
  return feed;
}

describe('specs', () => {
  it('maps Flume\'s eleven symbols by coin name on the main dex, with real tick, step, fees and leverage', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    infoReply = (body) => {
      if (body.type === 'l2Book') return { coin: body.coin, time: 1, levels: [[{ px: '1', sz: '1', n: 1 }], [{ px: '2', sz: '1', n: 1 }]] };
      return body.type === 'metaAndAssetCtxs' ? metaAndCtxs : fees;
    };
    const feed = new HyperliquidFeed(HL_NETWORKS.mainnet);
    const start = feed.start();
    await vi.advanceTimersByTimeAsync(1);
    sock.handlers!.open();
    for (const f of frames) sock.handlers!.frame(f); // ETH only: the rest time out into the REST fallback below
    await vi.advanceTimersByTimeAsync(10_000);
    await start;
    vi.useRealTimers();
    const specs = feed.specs();
    expect(Object.keys(specs).sort()).toEqual(['BTC', 'ETH', 'HYPE', 'LIT', 'MON', 'NEAR', 'PUMP', 'SOL', 'UNI', 'VVV', 'ZEC']);
    expect(specs.BTC).toEqual({ sym: 'BTC', marketId: 0, priceTick: 1, sizeStep: 0.00001, makerFeeBps: 1.5, takerFeeBps: 4.5, maxLeverage: 40, maintLeverage: 80, fundingIntervalSec: 3600, minNotionalUsd: 10 });
    expect(specs.ETH).toMatchObject({ marketId: 1, priceTick: 0.1, sizeStep: 0.0001, maxLeverage: 25 });
    expect(specs.PUMP).toMatchObject({ marketId: 200, sizeStep: 1, priceTick: 0.000001 });
    expect(specs.VVV).toMatchObject({ marketId: 178, sizeStep: 0.01, priceTick: 0.001, maxLeverage: 3 });
    // The ten markets the socket never served were loaded over REST before start() resolved.
    expect(infoCalls.filter((c) => c.type === 'l2Book').map((c) => c.coin).sort()).toEqual(Object.keys(specs).filter((s) => s !== 'ETH').sort());
    expect(feed.snapshot('BTC')?.bestBid).toBe(1);
    feed.stop();
  });
});

describe('the ETH book from recorded frames', () => {
  it('applies `l2` diffs to the snapshot and matches the full l2Book pushed 13 s later, level for level', async () => {
    const feed = await started();
    const fulls = frames.filter((f) => f.channel === 'l2Book');
    expect(fulls).toHaveLength(2);
    const lastFull = fulls[1].data;
    // The full push and the diff of the same block arrive in either order: compare once the diff stamped with its time is in.
    const timeOf = (f: Frame) => (f.channel !== 'l2' ? null : f.data.s?.time ?? f.data.u?.t ?? JSON.parse(inflateRawSync(Buffer.from(f.data.c, 'base64')).toString()).t);
    let checked = 0;
    for (const f of frames) {
      sock.handlers!.frame(f);
      if (timeOf(f) === lastFull.time) {
        const snap = feed.snapshot('ETH', 20)!;
        expect(snap.bids).toEqual(lastFull.levels[0].map((l: { px: string; sz: string }) => ({ price: Number(l.px), size: Number(l.sz) })));
        expect(snap.asks).toEqual(lastFull.levels[1].map((l: { px: string; sz: string }) => ({ price: Number(l.px), size: Number(l.sz) })));
        checked++;
      }
    }
    expect(checked).toBe(1);
    const snap = feed.snapshot('ETH')!;
    expect(snap.bids).toHaveLength(15); // the default depth
    expect(snap.bids.every((l, i) => i === 0 || l.price < snap.bids[i - 1].price)).toBe(true);
    expect(snap.asks.every((l, i) => i === 0 || l.price > snap.asks[i - 1].price)).toBe(true);
    expect(snap.bestBid! < snap.bestAsk!).toBe(true);
    expect(snap.mid).toBe((snap.bestBid! + snap.bestAsk!) / 2);
    const ctx = frames.filter((f) => f.channel === 'activeAssetCtx').at(-1)!.data.ctx;
    expect([snap.mark, snap.oracle, snap.fundingRate, snap.openInterest]).toEqual([Number(ctx.markPx), Number(ctx.oraclePx), Number(ctx.funding), Number(ctx.openInterest)]);
    expect(Date.now() - snap.updatedAt).toBeLessThan(1_000);
    feed.stop();
  });

  it('skips the history the trades stream opens with, then reports prints by taker side', async () => {
    const feed = await started();
    const tape: unknown[] = [];
    feed.onTrade((t) => tape.push(t));
    const trades = frames.filter((f) => f.channel === 'trades');
    for (const f of trades) sock.handlers!.frame(f);
    const live = trades.slice(1).flatMap((f) => f.data);
    expect(tape).toEqual(live.map((t: { px: string; sz: string; side: string; time: number }) => ({ sym: 'ETH', price: Number(t.px), size: Number(t.sz), side: t.side === 'B' ? 'buy' : 'sell', ts: t.time })));
    feed.stop();
  });

  it('a crossed book or a mid outside it three times running asks for a fresh snapshot', async () => {
    const feed = await started();
    sock.sent = [];
    sock.handlers!.frame({ channel: 'l2', data: { u: { c: 'BTC', t: 2, l: [[{ p: '12', s: '1' }], []], r: [[], []] } } });
    expect(sock.sent).toEqual([
      { method: 'unsubscribe', subscription: { type: 'l2', c: 'BTC' } },
      { method: 'subscribe', subscription: { type: 'l2', c: 'BTC' } },
    ]);
    sock.sent = [];
    const ctx = (mid: string) => ({ channel: 'activeAssetCtx', data: { coin: 'SOL', ctx: { markPx: '10.5', oraclePx: '10.5', funding: '0', openInterest: '1', midPx: mid } } });
    sock.handlers!.frame(ctx('12'));
    sock.handlers!.frame(ctx('12'));
    sock.handlers!.frame(ctx('10.5')); // back inside: the count starts over
    sock.handlers!.frame(ctx('12'));
    sock.handlers!.frame(ctx('12'));
    expect(sock.sent).toEqual([]);
    sock.handlers!.frame(ctx('12'));
    expect(sock.sent).toHaveLength(2);
    // Until the new snapshot arrives the book is the last one received, aging.
    expect(feed.snapshot('SOL')!.updatedAt).toBeLessThan(Date.now() + 1);
    feed.stop();
  });

  it('a stale mark holds the snapshot\'s age back even while the book streams', async () => {
    const feed = await started();
    vi.useFakeTimers({ now: Date.now() + 15_000, toFake: ['Date'] });
    sock.handlers!.frame({ channel: 'pong' });
    expect(Date.now() - feed.snapshot('BTC')!.updatedAt).toBeGreaterThanOrEqual(5_000);
    feed.stop();
  });
});

describe('diffs and candles', () => {
  it('applyDiff drops by index, then adds or replaces by price, best first, 20 levels at most', () => {
    const bids = [{ price: 10, size: 1 }, { price: 9, size: 2 }, { price: 8, size: 3 }];
    expect(applyDiff(bids, [1], [{ p: '9.5', s: '4' }, { p: '8', s: '5' }], 'bid')).toEqual([{ price: 10, size: 1 }, { price: 9.5, size: 4 }, { price: 8, size: 5 }]);
    const many = Array.from({ length: 20 }, (_, i) => ({ price: 100 + i, size: 1 }));
    expect(applyDiff(many, [], [{ p: '99', s: '1' }], 'ask')).toHaveLength(20);
    expect(applyDiff(many, [], [{ p: '99', s: '1' }], 'ask')[0].price).toBe(99);
  });

  it('asks for the widest interval that divides the resolution, with notional at the typical price', async () => {
    const feed = await started();
    const rows = candles5m as { t: number; o: string; h: string; l: string; c: string; v: string }[];
    infoReply = () => rows;
    const cs = await feed.candles('BTC', rows[1].t, rows.at(-1)!.t, 900);
    const req = infoCalls.at(-1)!.req as { coin: string; interval: string; startTime: number; endTime: number };
    expect([req.coin, req.interval]).toEqual(['BTC', '15m']);
    infoReply = () => rows;
    const five = await feed.candles('BTC', rows[1].t, rows.at(-1)!.t, 300);
    expect((infoCalls.at(-1)!.req as { interval: string }).interval).toBe('5m');
    expect(five.map((c) => c.t)).toEqual(rows.slice(1, -1).map((r) => r.t)); // [from, to)
    const r = rows[1];
    expect(five[0]).toEqual({ t: r.t, o: Number(r.o), h: Number(r.h), l: Number(r.l), c: Number(r.c), v: Number(r.v) * ((Number(r.h) + Number(r.l) + Number(r.c)) / 3) });
    expect(cs.length).toBeGreaterThan(0);
    expect(await feed.candles('BTC', 0, 1)).toEqual([]); // older than the 5,000 Hyperliquid keeps
    feed.stop();
  });
});
