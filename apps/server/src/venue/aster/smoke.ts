// Live smoke test of the Aster adapter against the real public API (the offline replays are the *.test.ts files). Run:
//   cd apps/server && npx tsx src/venue/aster/smoke.ts             # mainnet market data
//   cd apps/server && TESTNET=1 npx tsx src/venue/aster/smoke.ts   # testnet market data
// With TESTNET=1 and a testnet API wallet in ASTER_TEST_USER (the main wallet address) and ASTER_TEST_AGENT_KEY (the
// API wallet's private key), it also places one post-only BTC bid far from the market, amends it, cancels it, and
// checks working() and quote() along the way. Orders are never placed on mainnet. Exits non-zero if a check fails.

import assert from 'node:assert/strict';
import { CORE_MARKETS } from '@monday/core';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { VenueError, type TapeTrade } from '../types';
import { createAsterDriver } from './index';

const TESTNET = process.env.TESTNET === '1';
const network = TESTNET ? 'testnet' : 'mainnet';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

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

/** This host's network drops connections now and then: a few tries before a check counts as failed. */
async function retry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      console.log(`        (attempt ${i} failed: ${e instanceof Error ? e.message : e}; retrying)`);
      await sleep(2_000 * i);
    }
  }
}

// ---- 1. market data ----
console.log(`market data (${network})`);
const driver = await createAsterDriver({ network });
const tape: TapeTrade[] = [];
driver.feed.onTrade!((t) => tape.push(t));
await check('feed starts (exchangeInfo, fundingInfo, marks, books)', () => retry(() => driver.feed.start()));
if (failures) {
  console.log('\nAster is unreachable from here: nothing else can be checked');
  process.exit(1);
}
for (let i = 0; i < 40 && !(driver.feed.snapshot('BTC') && driver.feed.snapshot('ETH')); i++) await sleep(500);
await sleep(5_000); // let the books run on the diff stream for a while

const specs = driver.feed.specs();
const listed = Object.keys(specs);
console.log(`  ${listed.length} USDT perpetuals listed (${listed.filter((s) => !(CORE_MARKETS as readonly string[]).includes(s)).length} beyond the core); min deposit: $${driver.minDepositUsd()}`);
for (const sym of CORE_MARKETS) console.log(`  spec ${sym}: ${specs[sym] ? JSON.stringify(specs[sym]) : '(not listed on this network)'}`);
await check('specs: BTC and ETH listed, ticks, steps and funding intervals sane', () => {
  for (const sym of ['BTC', 'ETH'] as const) {
    const s = specs[sym];
    assert.ok(s, `${sym} missing`);
    assert.ok(s.priceTick > 0 && s.priceTick < 1 && s.sizeStep > 0 && s.sizeStep < 1, `${sym} tick/step`);
    assert.ok(s.maxLeverage >= 1 && [14_400, 28_800].includes(s.fundingIntervalSec!), `${sym} leverage/funding`);
  }
});

for (const sym of CORE_MARKETS.filter((m) => specs[m])) {
  const must = sym === 'BTC' || sym === 'ETH';
  const s = driver.feed.snapshot(sym);
  const show = () => {
    if (!s) return console.log(`        ${sym}: no snapshot`);
    console.log(`        ${sym} bid ${s.bestBid} / ask ${s.bestAsk}  mark ${s.mark}  index ${s.oracle}  levels ${s.bids.length}/${s.asks.length} (all: ${driver.feed.snapshot(sym, Infinity)!.bids.length}/${driver.feed.snapshot(sym, Infinity)!.asks.length})  funding ${s.fundingRate}  OI ${s.openInterest}  age ${Date.now() - s.updatedAt} ms`);
  };
  if (!must) {
    show();
    continue;
  }
  await check(`${sym} snapshot`, () => {
    show();
    assert.ok(s, 'no snapshot');
    const age = Date.now() - s.updatedAt;
    assert.ok(s.bestBid !== null && s.bestAsk !== null && s.mid !== null, 'empty side');
    assert.ok(s.bestBid < s.bestAsk, 'crossed book');
    assert.ok(s.bids.every((l, i) => i === 0 || l.price < s.bids[i - 1].price), 'bids not best-first');
    assert.ok(s.asks.every((l, i) => i === 0 || l.price > s.asks[i - 1].price), 'asks not best-first');
    assert.ok([...s.bids, ...s.asks].every((l) => l.size > 0), 'zero-size level');
    assert.ok(s.bids.length <= 15 && s.asks.length <= 15, 'more than 15 levels by default');
    assert.ok(driver.feed.snapshot(sym, Infinity)!.bids.length >= s.bids.length, 'full depth smaller than the top');
    assert.ok(Math.abs(s.mark / s.mid - 1) < 0.02 && Math.abs(s.oracle / s.mid - 1) < 0.02, 'mark/index far from mid');
    assert.ok(Number.isFinite(s.fundingRate) && Math.abs(s.fundingRate) < 0.05, 'funding rate');
    assert.ok(s.openInterest > 0, 'no open interest');
    assert.ok(age < 5_000, `stale: ${age} ms`);
  });
}
await check('books stay fresh on the stream (BTC, 5 s later)', async () => {
  await sleep(5_000);
  const age = Date.now() - driver.feed.snapshot('BTC')!.updatedAt;
  console.log(`        BTC age ${age} ms; ${tape.length} prints on the tape so far (${tape.filter((t) => t.sym === 'BTC').length} BTC)`);
  assert.ok(age < 3_000, `stale: ${age} ms`);
});

// A market beyond the core: mark and funding from the all-market stream at once, its book only once watched.
const extra = ['DOGE', 'XRP', 'BNB', 'ASTER'].find((s) => specs[s] && !(CORE_MARKETS as readonly string[]).includes(s));
if (extra) {
  await check(`${extra} (not core): mark and funding without a book until watched`, async () => {
    const s = driver.feed.snapshot(extra);
    console.log(`        ${extra} unwatched: mark ${s?.mark} index ${s?.oracle} funding ${s?.fundingRate} levels ${s?.bids.length}/${s?.asks.length} age ${s ? Date.now() - s.updatedAt : '-'} ms`);
    assert.ok(s && s.mark > 0 && Number.isFinite(s.fundingRate), 'no mark');
    assert.ok(s.bestBid === null && s.bestAsk === null && !s.bids.length, 'a book before any watch');
    assert.ok(Date.now() - s.updatedAt < 5_000, 'mark stale');
  });
  await check(`${extra} watched: its book comes up on the same socket`, async () => {
    driver.feed.watch!(extra);
    for (let i = 0; i < 30 && driver.feed.snapshot(extra)?.bestBid == null; i++) await sleep(500);
    await sleep(2_000);
    const s = driver.feed.snapshot(extra)!;
    console.log(`        ${extra} watched: bid ${s.bestBid} / ask ${s.bestAsk} mark ${s.mark} levels ${s.bids.length}/${s.asks.length} age ${Date.now() - s.updatedAt} ms`);
    assert.ok(s.bestBid !== null && s.bestAsk !== null && s.bestBid < s.bestAsk, 'no book');
    assert.ok(Date.now() - s.updatedAt < 3_000, 'book stale');
  });
}

console.log('candles (REST)');
await check('last 30 one-minute BTC candles', () => retry(async () => {
  const now = Date.now();
  const cs = await driver.feed.candles('BTC', now - 30 * 60_000, now);
  console.log(`        ${cs.length} candles, ${new Date(cs[0]?.t).toISOString()} .. ${new Date(cs.at(-1)!.t).toISOString()}, last close ${cs.at(-1)!.c}, notional ${cs.at(-1)!.v}`);
  // Aster prints a minute's candle with its first trade, and its REST klines have been seen a minute or so behind.
  assert.ok(cs.length >= 25 && cs.length <= 31, `expected about 30, got ${cs.length}`);
  assert.ok(now - cs.at(-1)!.t < 4 * 60_000, 'last candle more than 3 minutes old');
  assert.ok(cs.every((c) => c.l <= c.o && c.l <= c.c && c.h >= c.o && c.h >= c.c), 'OHLC inconsistent');
  const mid = driver.feed.snapshot('BTC')?.mid;
  assert.ok(mid && Math.abs(cs.at(-1)!.c / mid - 1) < 0.02, 'last close far from mid');
}));
await check('paging past 1,000 candles (3,000 minutes) and hourly candles', () => retry(async () => {
  const to = Math.floor(Date.now() / 60_000) * 60_000;
  const cs = await driver.feed.candles('BTC', to - 3000 * 60_000, to);
  const hours = await driver.feed.candles('ETH', to - 48 * 3_600_000, to, 3600);
  console.log(`        ${cs.length} one-minute candles over 3 requests; ${hours.length} hourly ETH candles`);
  assert.ok(cs.length > 2_900 && cs.length <= 3_000, `got ${cs.length}`);
  assert.ok(cs.every((c, i) => i === 0 || c.t - cs[i - 1].t === 60_000), 'gaps, duplicates or disorder');
  assert.ok(hours.length >= 47 && hours.every((c, i) => i === 0 || c.t - hours[i - 1].t === 3_600_000), 'hourly candles');
}));

// ---- 2. accounts and keys, without a real key ----
console.log('accounts and keys');
if (!TESTNET) {
  await check('a wallet with nothing on Aster -> null (public JSON-RPC)', () => retry(async () => assert.equal(await driver.detectAccount(privateKeyToAccount(generatePrivateKey()).address), null)));
}
await check('an API wallet nobody approved is refused as bad_signature (a throwaway key, signed for real)', () => retry(async () => {
  const user = privateKeyToAccount(generatePrivateKey()).address;
  const v = driver.open(driver.credentialsFrom!({ user, agentKey: generatePrivateKey() }, user));
  try {
    await v.connect();
    assert.fail('connected');
  } catch (e) {
    if (e instanceof VenueError && e.code === 'disconnected') throw e; // the network, not the answer: try again
    assert.ok(e instanceof VenueError && e.code === 'bad_signature', `got ${e instanceof VenueError ? e.code : e}`);
    console.log(`        ${e.message}`);
  } finally {
    v.close();
  }
}));

// ---- 3. one far-from-market order, testnet only ----
const user = process.env.ASTER_TEST_USER;
const agentKey = process.env.ASTER_TEST_AGENT_KEY;
if (!TESTNET || !user || !agentKey) {
  console.log(`order round trip skipped: ${TESTNET ? 'set ASTER_TEST_USER and ASTER_TEST_AGENT_KEY' : 'orders run only with TESTNET=1'}`);
} else {
  console.log('order round trip (testnet, BTC, post-only, far below the market)');
  const saved: string[][] = [];
  const v = driver.open(driver.credentialsFrom!({ user, agentKey }, user), { load: () => [], save: (k) => void saved.push(k) });
  v.on('error', (e) => console.log(`        venue error: ${e.code} ${e.message}`));
  try {
    const acct = await v.connect();
    console.log(`        account: $${acct.balanceUsd.toFixed(2)} in dollar assets, canTrade ${acct.canTrade}; BTC position ${JSON.stringify(v.position('BTC'))}`);
    const spec = driver.feed.specs().BTC!;
    const bid = driver.feed.snapshot('BTC')!.bestBid!;
    const price = Math.floor((bid * 0.95) / spec.priceTick) * spec.priceTick; // 5% under the touch: never fills
    const size = Math.max(spec.sizeStep, Math.ceil(10 / price / spec.sizeStep) * spec.sizeStep); // about $10, over the $5 minimum
    await check('placeOrder post-only rests and is working', async () => {
      const key = await v.placeOrder({ sym: 'BTC', side: 'bid', size, leverage: 2, price, postOnly: true });
      console.log(`        ${key}: ${size} BTC @ ${price}`);
      assert.ok(v.working(key), 'not working');
      await v.cancelOrder(key);
      assert.ok(!v.working(key), 'still working after cancel');
    });
    const near = (a: number | undefined, b: number, unit: number) => a !== undefined && Math.abs(a - b) < unit / 2;
    await check('setQuote places, amends in place, and cancels a quote', async () => {
      await v.setQuote('BTC', 'bid', { price, size }, 2);
      const q = v.quote('BTC', 'bid');
      assert.ok(near(q?.price, price, spec.priceTick) && near(q?.size, size, spec.sizeStep), `quote ${JSON.stringify(q)}`);
      const lower = price - 10 * spec.priceTick;
      const before = v.requests!();
      await v.setQuote('BTC', 'bid', { price: lower, size }, 2);
      assert.equal(v.requests!() - before, 1, 'the amend took more than one request');
      assert.ok(near(v.quote('BTC', 'bid')?.price, lower, spec.priceTick), 'amended price');
      await sleep(1_000); // the stream's account of the amend
      assert.ok(near(v.quote('BTC', 'bid')?.price, lower, spec.priceTick), 'amended price after the stream');
      await v.setQuote('BTC', 'bid', null, 2);
      assert.equal(v.quote('BTC', 'bid'), null);
      assert.deepEqual(saved.at(-1), []);
    });
  } catch (e) {
    failures++;
    console.log(`  FAIL  connect: ${e instanceof VenueError ? `${e.code} ` : ''}${e instanceof Error ? e.message : e}`);
  } finally {
    await v.cancelAll(true).catch(() => {}); // never leave a quote behind
    v.close();
  }
}

driver.feed.stop();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
