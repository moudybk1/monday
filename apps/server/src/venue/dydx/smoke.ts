// Live smoke test of the dYdX adapter. Public half (always): market data, candles, chain parameters, account lookup,
// against mainnet (TESTNET=1: testnet). Trading half: only with TESTNET=1 and a testnet permissioned key in
//   DYDX_TEST_ADDRESS          the dydx1… address the key trades for
//   DYDX_TEST_AUTHENTICATOR_ID the authenticator's id
//   DYDX_TEST_KEY              the key's private key (hex)
//   DYDX_TEST_SUBACCOUNT       optional, 0 by default
// it rests one post-only bid far below the market, amends it, cancels it, and does the same with a plan's resting order.
// It never places an order on mainnet. Run:
//   cd apps/server && npx tsx src/venue/dydx/smoke.ts
// Exits non-zero if any check fails.

import assert from 'node:assert/strict';
import { CORE_MARKETS } from '@monday/core';
import { WATCH_TTL_MS } from '../types';
import { configFor, dydxDriver } from './index';
import { getJson, parseMarkets } from './rest';

const network = process.env.TESTNET === '1' ? 'testnet' : 'mainnet';
const cfg = configFor(network);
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

console.log(`market data (${network}: ${cfg.wsUrl})`);
const driver = dydxDriver(cfg);
const t0 = Date.now();
await driver.feed.start();
console.log(`  feed started in ${Date.now() - t0} ms`);
await sleep(5_000);
console.log(`  min deposit: $${driver.minDepositUsd()}`);
const specs = driver.feed.specs();
const listed = Object.keys(specs);
const core = CORE_MARKETS.filter((s) => specs[s]);
const all = (await getJson(`${cfg.indexerUrl}/perpetualMarkets`)) as { markets: Record<string, { status: string; marketType?: string }> };
const isolated = parseMarkets(all).filter((m) => m.isolated).length;
const statuses: Record<string, number> = {};
for (const m of Object.values(all.markets)) statuses[`${m.status}/${m.marketType ?? 'CROSS'}`] = (statuses[`${m.status}/${m.marketType ?? 'CROSS'}`] ?? 0) + 1;
console.log(`  ${listed.length} active markets (${listed.length - isolated} cross, ${isolated} isolated) of ${Object.keys(all.markets).length} the indexer lists ${JSON.stringify(statuses)}`);
console.log(`  core: ${core.join(' ')}`);
for (const sym of core) console.log(`  spec ${JSON.stringify(specs[sym])}`);
await check('specs for BTC and ETH, in human units', () => {
  for (const sym of ['BTC', 'ETH'] as const) {
    const s = specs[sym];
    assert.ok(s, `no ${sym} spec`);
    assert.ok(s.priceTick > 0 && s.sizeStep > 0 && s.maxLeverage >= 1 && s.maintLeverage! > s.maxLeverage, `${sym} spec looks wrong`);
    assert.equal(s.fundingIntervalSec, 3600);
  }
});

for (const sym of core) {
  const s = driver.feed.snapshot(sym);
  const must = sym === 'BTC' || sym === 'ETH';
  await check(`${sym} snapshot${must ? '' : ' (informational)'}`, () => {
    assert.ok(s, 'no snapshot');
    const age = Date.now() - s.updatedAt;
    console.log(`        ${sym} bid ${s.bestBid} / ask ${s.bestAsk}  mid ${s.mid}  oracle ${s.oracle}  levels ${s.bids.length}/${s.asks.length}  funding/h ${s.fundingRate}  OI ${s.openInterest}  age ${age} ms`);
    if (!must) return;
    assert.ok(s.bestBid !== null && s.bestAsk !== null && s.mid !== null, 'empty side');
    assert.ok(s.bestBid < s.bestAsk, 'crossed book');
    assert.ok(s.bids.every((l, i) => i === 0 || l.price < s.bids[i - 1].price), 'bids not sorted best-first');
    assert.ok(s.asks.every((l, i) => i === 0 || l.price > s.asks[i - 1].price), 'asks not sorted best-first');
    assert.ok(s.bids.length <= 15 && s.asks.length <= 15, 'more than 15 levels by default');
    assert.ok(Math.abs(s.oracle / s.mid - 1) < 0.02, 'oracle far from mid');
    assert.ok(age < 5_000, `stale: ${age} ms`);
  });
}

let prints = 0;
driver.feed.onTrade?.(() => prints++);

// A market outside the core list: oracle and funding without a book until watched, then a live book.
const other = listed.filter((s) => !core.includes(s as never)).sort((a, b) => (driver.feed.snapshot(b)?.openInterest ?? 0) * (driver.feed.snapshot(b)?.oracle ?? 0) - (driver.feed.snapshot(a)?.openInterest ?? 0) * (driver.feed.snapshot(a)?.oracle ?? 0))[0];
if (other) {
  await check(`${other} (not core): oracle and funding without a book`, () => {
    const s = driver.feed.snapshot(other);
    assert.ok(s && s.oracle > 0, 'no oracle');
    assert.ok(s.bestBid === null && s.bids.length === 0, 'a book before any watch');
    console.log(`        ${other} oracle ${s.oracle}  funding/h ${s.fundingRate}  OI ${s.openInterest}`);
  });
  await check(`${other} watched: a live book within 5 s (kept ${WATCH_TTL_MS / 60_000} min after the last watch)`, async () => {
    driver.feed.watch!(other);
    for (let i = 0; i < 50 && driver.feed.snapshot(other)?.bestBid == null; i++) await sleep(100);
    const s = driver.feed.snapshot(other)!;
    console.log(`        ${other} bid ${s.bestBid} / ask ${s.bestAsk}  levels ${s.bids.length}/${s.asks.length}`);
    assert.ok(s.bestBid !== null && s.bestAsk !== null && s.bestBid < s.bestAsk, 'no book, or a crossed one');
  });
}

console.log('candles (REST)');
await check('last 30 one-minute BTC candles', async () => {
  const now = Date.now();
  const cs = await driver.feed.candles('BTC', now - 30 * 60_000, now);
  console.log(`        ${cs.length} candles, ${new Date(cs[0]?.t).toISOString()} .. ${new Date(cs.at(-1)!.t).toISOString()}, last close ${cs.at(-1)!.c}`);
  assert.ok(cs.length >= 25 && cs.length <= 31, `expected about 30, got ${cs.length}`);
  assert.ok(cs.every((c, i) => i === 0 || c.t > cs[i - 1].t), 'not oldest-first');
  assert.ok(cs.every((c) => c.l <= c.o && c.l <= c.c && c.h >= c.o && c.h >= c.c), 'OHLC inconsistent');
  const mid = driver.feed.snapshot('BTC')?.mid;
  assert.ok(mid && Math.abs(cs.at(-1)!.c / mid - 1) < 0.02, 'last close far from mid');
});
await check('paging across the 1,000-candle limit (1,500 minutes)', async () => {
  const to = Math.floor(Date.now() / 60_000) * 60_000;
  const cs = await driver.feed.candles('BTC', to - 1500 * 60_000, to);
  console.log(`        ${cs.length} candles over 2 requests`);
  assert.ok(cs.length > 1000 && cs.length <= 1500, `got ${cs.length}`);
  assert.ok(cs.every((c, i) => i === 0 || c.t > cs[i - 1].t), 'duplicates or disorder across pages');
});
await check('hourly candles (resSec 3600)', async () => {
  const now = Date.now();
  const cs = await driver.feed.candles('ETH', now - 24 * 3_600_000, now, 3600);
  assert.ok(cs.length >= 23 && cs.every((c) => c.t % 3_600_000 === 0), `got ${cs.length}`);
});

console.log('account lookup');
await check('an address with no dYdX subaccount -> null', async () => assert.equal(await driver.detectAccount('dydx10d07y265gmmuvt4z0w9aw880jnsr700jnmapky'), null));
await check('a non-dYdX wallet -> null', async () => assert.equal(await driver.detectAccount('0x0000000000000000000000000000000000000000'), null));
if (process.env.SMOKE_ADDRESS) {
  await check(`${process.env.SMOKE_ADDRESS} is decoded`, async () => {
    const a = await driver.detectAccount(process.env.SMOKE_ADDRESS!);
    console.log(`        -> ${JSON.stringify(a)}`);
    assert.ok(a && Number.isFinite(a.balanceUsd));
  });
}

await sleep(Math.max(0, 15_000 - (Date.now() - t0)));
console.log(`  ${prints} trades printed on the tape meanwhile`);
await check('BTC still fresh after 15 s (block-height heartbeat)', () => {
  const s = driver.feed.snapshot('BTC')!;
  assert.ok(Date.now() - s.updatedAt < 5_000, `stale: ${Date.now() - s.updatedAt} ms`);
});

const { DYDX_TEST_ADDRESS: address, DYDX_TEST_AUTHENTICATOR_ID: authId, DYDX_TEST_KEY: key } = process.env;
if (network === 'testnet' && address && authId && key) {
  console.log('trading (testnet, far-from-market post-only orders only)');
  const creds = driver.credentialsFrom!({ address, authenticatorId: authId, key, subaccount: process.env.DYDX_TEST_SUBACCOUNT ?? '' }, '');
  const v = driver.open(creds);
  v.on('error', (e) => console.log(`        venue error: ${e.code} ${e.message}`));
  await check('connect: authenticator verified, subaccount loaded', async () => {
    const a = await v.connect();
    console.log(`        ${JSON.stringify(a)}`);
    assert.ok(a.canTrade);
  });
  const snap = driver.feed.snapshot('BTC')!;
  const tick = specs.BTC!.priceTick;
  const far = Math.floor((snap.bestBid! * 0.7) / tick) * tick;
  const size = specs.BTC!.sizeStep;
  await check(`quote: post-only bid ${size} BTC @ ${far}`, async () => {
    await v.setQuote('BTC', 'bid', { price: far, size }, 1);
    assert.deepEqual(v.quote('BTC', 'bid'), { price: far, size });
  });
  await check('amend in place (same order id, later block)', async () => {
    await v.setQuote('BTC', 'bid', { price: far - tick, size }, 1);
    assert.deepEqual(v.quote('BTC', 'bid'), { price: far - tick, size });
  });
  await check('kept alive past its first goodTilBlock (~25 s)', async () => {
    await sleep(30_000);
    assert.ok(v.quote('BTC', 'bid'), 'the quote lapsed');
  });
  await check('cancel', async () => {
    await v.setQuote('BTC', 'bid', null, 1);
    assert.equal(v.quote('BTC', 'bid'), null);
  });
  await check("a plan's resting post-only order: working, then cancelled", async () => {
    const k = await v.placeOrder({ sym: 'BTC', side: 'bid', size, leverage: 1, price: far, postOnly: true });
    assert.ok(v.working(k), 'not working after placement');
    await v.cancelOrder(k);
    for (let i = 0; i < 20 && v.working(k); i++) await sleep(500);
    assert.ok(!v.working(k), 'still working after the cancel');
  });
  await check('cancelAll(onlyOwn) leaves nothing of Flume resting', async () => {
    await v.cancelAll(true);
    assert.equal(v.quote('BTC', 'bid'), null);
  });
  v.close();
} else if (network === 'testnet') {
  console.log('trading skipped: set DYDX_TEST_ADDRESS, DYDX_TEST_AUTHENTICATOR_ID and DYDX_TEST_KEY (a testnet permissioned key)');
} else {
  console.log('trading skipped: orders are only ever placed with TESTNET=1');
}

driver.feed.stop();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
