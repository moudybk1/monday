// Every venue writes its funding history its own way (per hour, per interval, per second, as an index, in percent, without
// a sign). Each feed must hand it over in one unit and sign, or a pair would pick the wrong side: these are the shapes the
// venues answered with on 2026-12-22, with round numbers in them.

import { afterEach, expect, it, vi } from 'vitest';

Object.assign(process.env, { VENUE: 'sim', DATABASE_PATH: ':memory:' });
const { fundingDay } = await import('./venue');
const { HyperliquidFeed } = await import('../venue/hyperliquid/feed');
const { ParadexFeed } = await import('../venue/paradex/feed');
const { AsterFeed } = await import('../venue/aster/feed');
const { DydxFeed } = await import('../venue/dydx/feed');
const { LighterFeed } = await import('../venue/lighter/feed');
const { GmxFeed } = await import('../venue/gmx/feed');

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const HOUR = 3_600_000;
const none = async () => { throw new Error('not started'); };
/** What the venue answers, by URL. */
const answers = (reply: (url: URL) => unknown) => vi.stubGlobal('fetch', vi.fn(async (u: string) => new Response(JSON.stringify(reply(new URL(u))))));
/** A feed holding what start() would have given it. */
const holding = <F>(feed: F, state: Record<string, unknown>) => Object.assign(feed as object, state) as F;

const gmxRates = [{ marketAddress: '0xM', ratesSnapshots: [{ netRateLong: '-1000000000000000000000' }, { netRateLong: '-3000000000000000000000' }] }]; // -1e-9 and -3e-9 a second

it.each([
  ['Hyperliquid, an hourly rate', () => {
    answers(() => [{ coin: 'SOL', fundingRate: '0.0000125' }, { coin: 'SOL', fundingRate: '-0.0000025' }]);
    return holding(new HyperliquidFeed({ apiUrl: 'https://x', wsUrl: 'wss://x', mainnet: true }), { markets: { SOL: { sym: 'SOL', coin: 'SOL' } } });
  }, 0.000005],
  ['Paradex, a rising index in USD', () => {
    answers((u) => ({ results: [u.searchParams.has('end_at') ? { funding_index: '38.00', created_at: 24 * HOUR } : { funding_index: '38.24', created_at: 48 * HOUR }] }));
    return holding(new ParadexFeed({ network: 'mainnet', apiUrl: 'https://x/v1', wsUrl: 'wss://x' }, none), { ctx: { markets: { SOL: { symbol: 'SOL-USD-PERP' } } }, states: new Map([['SOL-USD-PERP', { mark: 100 }]]) });
  }, 0.0001],
  ['Aster, a rate every 8 hours', () => {
    answers(() => [{ symbol: 'SOLUSDT', fundingRate: '0.00080000' }, { symbol: 'SOLUSDT', fundingRate: '0.00080000' }, { symbol: 'SOLUSDT', fundingRate: '-0.00040000' }]);
    return holding(new AsterFeed({ restUrl: 'https://x', wsUrl: 'wss://x' } as never, none), { ctx: { markets: { SOL: { symbol: 'SOLUSDT', spec: { fundingIntervalSec: 28_800 } } } } });
  }, 0.00005],
  ['dYdX, an hourly rate', () => {
    answers(() => ({ historicalFunding: [{ ticker: 'SOL-USD', rate: '0.00001' }, { ticker: 'SOL-USD', rate: '-0.00003' }] }));
    return holding(new DydxFeed({ indexerUrl: 'https://x/v4', wsUrl: 'wss://x' }, none), { ctx: { markets: { SOL: { sym: 'SOL', ticker: 'SOL-USD' } } } });
  }, -0.00001],
  ['Lighter, a percentage and the side that paid it', () => {
    answers(() => ({ code: 200, fundings: [{ rate: '0.0012', direction: 'long' }, { rate: '0.0032', direction: 'short' }] }));
    return holding(new LighterFeed({ apiUrl: 'https://x', wsUrl: 'wss://x' } as never, none), { ctx: { markets: { SOL: { id: 2 } } } });
  }, -0.00001],
  ['GMX, what a long earns a second', () => {
    return holding(new GmxFeed({ wsUrl: null }, { fetchJson: async () => gmxRates } as never, none), { ctx: { markets: { SOL: { address: '0xM' } } } });
  }, 0.0000072],
] as [string, () => Parameters<typeof fundingDay>[0], number][])('%s, reads as longs paying per hour', async (_name, feedOf, hourly) => {
  const feed = feedOf();
  const day = fundingDay(feed, 'SOL');
  expect(day.hourly).toBeNull(); // asked, not answered yet
  await day.read;
  expect(day.hourly).toBeCloseTo(hourly, 12);
  expect(fundingDay(feed, 'SOL')).toBe(day); // kept, not asked for again
  expect(await feed.fundingDay('BTC')).toEqual([]); // not listed there
});
