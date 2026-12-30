// Live smoke test of the Hyperliquid adapter. The public half always runs (mainnet by default, TESTNET=1 for testnet);
// the trading half only on testnet with a test key. It never places an order on mainnet. Run:
//   cd apps/server && npx tsx src/venue/hyperliquid/smoke.ts
//   TESTNET=1 HL_TEST_MASTER=0x… HL_TEST_AGENT_KEY=0x… npx tsx src/venue/hyperliquid/smoke.ts
// HL_TEST_MASTER is the testnet account (or sub-account) address, HL_TEST_AGENT_KEY an API wallet key it authorized on
// app.hyperliquid-testnet.xyz (More > API). Exits non-zero if any check fails.

import assert from 'node:assert/strict';
import { CORE_MARKETS, type MarketSpec, type MarketSym } from '@monday/core';
import { hlSize } from '../../hedge/hl-sign';
import type { MarketSnapshot, TapeTrade } from '../types';
import { createHyperliquidDriver } from './index';

const testnet = process.env.TESTNET === '1';
const network = testnet ? 'testnet' : 'mainnet';

let failures = 0;
async function check(name: string, fn: () => unknown): Promise<void> {
  try {
    await fn();
    console.log(`  ok    ${name}`);
  } catch (e) {
    failures++;
    console.log(`  FAIL  ${name}: ${e instanceof Error ? e.message : e}`);
  }
}

/** This machine's network drops connections now and then: a few tries before calling it down. */
async function retry<T>(what: string, fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      console.log(`        (${what} failed, retrying: ${e instanceof Error ? e.message : e})`);
      await new Promise((r) => setTimeout(r, 2_000 * i));
    }
  }
}

console.log(`market data (Hyperliquid ${network})`);
const driver = await createHyperliquidDriver({ network });
const feed = driver.feed;
const tape: TapeTrade[] = [];
feed.onTrade?.((t) => tape.push(t));
await retry('feed start', () => feed.start());
await new Promise((r) => setTimeout(r, 5_000));

const specs = feed.specs();
const listed = Object.values(specs).filter((s): s is MarketSpec => s !== undefined);
await check('specs for every active perp of the main dex, the core markets among them', () => {
  console.log(`        ${listed.length} markets`);
  for (const sym of ['BTC', 'ETH', 'kPEPE']) console.log(`        spec ${JSON.stringify(specs[sym])}`);
  assert.ok(specs.BTC && specs.ETH, 'BTC or ETH missing');
  if (!testnet) assert.deepEqual(CORE_MARKETS.filter((s) => !specs[s]), [], 'core markets missing');
  assert.ok(listed.length > CORE_MARKETS.length, `only ${listed.length} markets`);
  assert.ok(listed.every((s) => !s.sym.includes(':')), 'a HIP-3 market slipped in');
  for (const s of listed) {
    assert.ok(s.priceTick > 0 && s.sizeStep > 0 && s.maxLeverage >= 1, `${s.sym}: bad grid`);
    assert.ok(s.makerFeeBps >= 0 && s.takerFeeBps > s.makerFeeBps, `${s.sym}: fees ${s.makerFeeBps}/${s.takerFeeBps}`);
    assert.equal(s.fundingIntervalSec, 3600);
  }
});

for (const sym of ['BTC', 'ETH'] as MarketSym[]) {
  await check(`${sym} snapshot`, () => {
    const s = feed.snapshot(sym);
    assert.ok(s, 'no snapshot');
    const age = Date.now() - s.updatedAt;
    console.log(`        ${sym} bid ${s.bestBid} / ask ${s.bestAsk}  mid ${s.mid}  mark ${s.mark}  oracle ${s.oracle}  levels ${s.bids.length}/${s.asks.length}  funding/h ${s.fundingRate}  OI ${s.openInterest}  age ${age} ms`);
    assert.ok(s.bestBid !== null && s.bestAsk !== null && s.mid !== null, 'empty side');
    assert.ok(s.bestBid < s.bestAsk, 'crossed book');
    assert.ok(s.bids.every((l, i) => i === 0 || l.price < s.bids[i - 1].price), 'bids not sorted best-first');
    assert.ok(s.asks.every((l, i) => i === 0 || l.price > s.asks[i - 1].price), 'asks not sorted best-first');
    assert.ok([...s.bids, ...s.asks].every((l) => l.size > 0), 'zero-size level');
    assert.ok(s.bids.length <= 15 && s.asks.length <= 15, 'more than 15 levels by default');
    assert.ok(Math.abs(s.mark / s.mid - 1) < 0.02 && Math.abs(s.oracle / s.mid - 1) < 0.02, 'mark/oracle far from mid');
    assert.ok(Math.abs(s.fundingRate) < 0.005, 'funding beyond the 0.5%/h cap');
    assert.ok(age < 5_000, `stale: ${age} ms`);
  });
}

// The non-core market with the most open interest: its context comes from the poll, its book only once watched.
const core = new Set<MarketSym>(CORE_MARKETS);
const other = listed
  .filter((s) => !core.has(s.sym))
  .map((s) => feed.snapshot(s.sym))
  .filter((s): s is MarketSnapshot => s !== null)
  .sort((a, b) => b.openInterest * b.mark - a.openInterest * a.mark)[0];
await check(`${other?.sym} unwatched: mark and funding, no book`, () => {
  assert.ok(other, 'no non-core market has a context');
  console.log(`        ${other.sym} mark ${other.mark}  funding/h ${other.fundingRate}  OI ${other.openInterest}  age ${Date.now() - other.updatedAt} ms`);
  assert.ok(other.mark > 0 && other.bestBid === null && other.bestAsk === null && other.bids.length === 0);
  assert.ok(Date.now() - other.updatedAt < 30_000, 'context stale');
});
await check(`${other?.sym} watched: its book streams`, async () => {
  assert.ok(other && feed.watch);
  feed.watch(other.sym);
  const until = Date.now() + 8_000;
  while (feed.snapshot(other.sym)?.bestBid == null && Date.now() < until) await new Promise((r) => setTimeout(r, 250));
  const s = feed.snapshot(other.sym);
  console.log(`        ${other.sym} bid ${s?.bestBid} / ask ${s?.bestAsk}  levels ${s?.bids.length}/${s?.asks.length}  age ${s ? Date.now() - s.updatedAt : '-'} ms`);
  assert.ok(s && s.bestBid !== null && s.bestAsk !== null && s.bestBid < s.bestAsk, 'no book 8 s after watch()');
  assert.ok(Date.now() - s.updatedAt < 5_000, 'stale');
});

await check('the books keep streaming (diffs applied, not a frozen snapshot)', async () => {
  const before = feed.snapshot('BTC', 20);
  await new Promise((r) => setTimeout(r, 4_000));
  const after = feed.snapshot('BTC', 20);
  assert.ok(before && after);
  assert.ok(JSON.stringify(before.bids) !== JSON.stringify(after.bids) || JSON.stringify(before.asks) !== JSON.stringify(after.asks), 'BTC book did not change in 4 s');
  assert.ok(Date.now() - after.updatedAt < 5_000, 'stale');
});

await check('trade tape', () => {
  console.log(`        ${tape.length} prints, last ${JSON.stringify(tape.at(-1))}`);
  if (!testnet) assert.ok(tape.length > 0, 'no prints on mainnet in 9 s');
  assert.ok(tape.every((t) => t.price > 0 && t.size > 0 && (t.side === 'buy' || t.side === 'sell')));
});

console.log('candles (REST)');
await check('last 30 one-minute BTC candles', async () => {
  const now = Date.now();
  const cs = await retry('candles', () => feed.candles('BTC', now - 30 * 60_000, now));
  console.log(`        ${cs.length} candles, ${new Date(cs[0]?.t).toISOString()} .. ${new Date(cs.at(-1)!.t).toISOString()}, last close ${cs.at(-1)!.c}, last notional $${Math.round(cs.at(-1)!.v ?? 0)}`);
  assert.ok(cs.length >= 29 && cs.length <= 31, `expected about 30, got ${cs.length}`);
  assert.ok(cs.every((c, i) => i === 0 || c.t - cs[i - 1].t === 60_000), 'not one minute apart, oldest first');
  assert.ok(cs.every((c) => c.l <= c.o && c.l <= c.c && c.h >= c.o && c.h >= c.c && (c.v ?? 0) >= 0), 'OHLC inconsistent');
  const mid = feed.snapshot('BTC')?.mid;
  assert.ok(mid && Math.abs(cs.at(-1)!.c / mid - 1) < 0.02, 'last close far from mid');
});
await check('a day of 15-minute ETH candles', async () => {
  const now = Date.now();
  const cs = await retry('candles', () => feed.candles('ETH', now - 86_400_000, now, 900));
  assert.ok(cs.length >= 95 && cs.length <= 97, `got ${cs.length}`);
  assert.ok(cs.every((c, i) => i === 0 || c.t - cs[i - 1].t === 900_000));
});

console.log('account detection');
await check('an address that never deposited has no account', async () => {
  assert.equal(await retry('detect', () => driver.detectAccount('0x00000000000000000000000000000000000000ab')), null);
});
await check('a funded address is read', async () => {
  // People have sent USDC to the zero address on mainnet; on testnet it may be empty.
  const a = await retry('detect', () => driver.detectAccount('0x0000000000000000000000000000000000000000'));
  console.log(`        0x000…000 -> ${JSON.stringify(a)}`);
  if (!testnet) assert.ok(a && a.balanceUsd >= 0);
});

const master = process.env.HL_TEST_MASTER;
const agentKey = process.env.HL_TEST_AGENT_KEY;
if (!testnet || !master || !agentKey) {
  console.log(testnet ? '\ntrading: skipped (set HL_TEST_MASTER and HL_TEST_AGENT_KEY)' : '\ntrading: skipped (orders only ever go to testnet: TESTNET=1)');
} else {
  console.log('trading (testnet, one far-from-market post-only order)');
  const saved: string[][] = [];
  const venue = driver.open(driver.credentialsFrom!({ master, agentKey }, master), { load: () => [], save: (k) => void saved.push(k) });
  const fills: unknown[] = [];
  venue.on('fill', (f) => fills.push(f));
  venue.on('error', (e) => console.log(`        venue error: ${e.code} ${e.message}`));
  try {
    await check('connect: the key is an API wallet of the account', async () => {
      const a = await venue.connect();
      console.log(`        account ${JSON.stringify(a)}  BTC position ${JSON.stringify(venue.position('BTC'))}`);
      assert.ok(a.canTrade && Number.isFinite(a.balanceUsd));
    });
    const mid = feed.snapshot('BTC')!.mid!;
    const step = specs.BTC!.sizeStep;
    // Half the market price: it can never fill. Hyperliquid's minimum order is $10 of notional.
    const price = mid * 0.5;
    const size = hlSize(Math.ceil(12 / price / step) * step, 5);
    await check('a post-only quote rests far from the market', async () => {
      await venue.setQuote('BTC', 'bid', { price, size }, 1);
      const q = venue.quote('BTC', 'bid');
      console.log(`        quote ${JSON.stringify(q)}`);
      assert.ok(q && Math.abs(q.price / price - 1) < 0.001 && q.size === size);
    });
    await check('it is amended in place', async () => {
      await venue.setQuote('BTC', 'bid', { price: price * 0.98, size }, 1);
      const q = venue.quote('BTC', 'bid');
      console.log(`        quote ${JSON.stringify(q)}  saved ${JSON.stringify(saved.at(-1))}`);
      assert.ok(q && Math.abs(q.price / (price * 0.98) - 1) < 0.001);
    });
    await check('a plan\'s post-only order works until cancelled', async () => {
      const key = await venue.placeOrder({ sym: 'BTC', side: 'bid', size, leverage: 1, price: price * 0.97, postOnly: true });
      console.log(`        order ${key}`);
      assert.ok(venue.working(key), 'not working after placing');
      await venue.cancelOrder(key);
      assert.ok(!venue.working(key), 'still working after cancel');
    });
    await check('a resting GTC order is amended (price, then size), and cancelled under the key it works under', async () => {
      let key = await venue.placeOrder({ sym: 'BTC', side: 'bid', size, leverage: 1, price: price * 0.97, tif: 'gtc' });
      try {
        assert.ok(venue.working(key), 'not working after placing');
        const was = key;
        key = await venue.amendOrder!(key, { price: price * 0.96 });
        console.log(`        order ${was} -> ${key} (price)`);
        assert.ok(venue.working(key) && (key === was || !venue.working(was)), 'the amended order is not the one working');
        key = await venue.amendOrder!(key, { size: hlSize(size * 2, 5) });
        console.log(`        -> ${key} (size)`);
        assert.ok(venue.working(key));
      } finally {
        await venue.cancelOrder(key);
      }
      assert.ok(!venue.working(key), 'still working after cancel');
    });
    await check('the quote is cancelled', async () => {
      await venue.setQuote('BTC', 'bid', null, 1);
      assert.equal(venue.quote('BTC', 'bid'), null);
      assert.equal(fills.length, 0, 'something filled');
    });
  } finally {
    // Whatever failed above, nothing of Flume's stays on the testnet book.
    if (venue.connected()) await venue.cancelAll(true).catch((e) => console.log(`        cleanup failed: ${e instanceof Error ? e.message : e}`));
    venue.close();
  }
}

feed.stop();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
