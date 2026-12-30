// Live smoke test of the Lighter adapter against Lighter's real API. Run:
//   cd apps/server && npx tsx src/venue/lighter/smoke.ts             (mainnet public data)
//   cd apps/server && TESTNET=1 npx tsx src/venue/lighter/smoke.ts   (testnet public data)
// With TESTNET=1 and a testnet key (LIGHTER_TEST_ACCOUNT_INDEX, LIGHTER_TEST_API_KEY_INDEX, LIGHTER_TEST_API_KEY) plus
// LIGHTER_SIGNER_WASM, it also places one far-from-market post-only quote, amends it and cancels it, then one plan
// order by key. It never places an order on mainnet. Exits non-zero if any check fails.

import assert from 'node:assert/strict';
import { CORE_MARKETS, type MarketSym } from '@monday/core';
import { VenueError } from '../types';
import { createLighterDriver, credentialsFrom, NETWORKS } from './index';
import { getJson, loadContext } from './rest';

const testnet = process.env.TESTNET === '1';
const cfg = testnet ? NETWORKS.testnet : NETWORKS.mainnet;
let failures = 0;

async function check(name: string, fn: () => unknown, tries = 2): Promise<void> {
  for (let i = 1; ; i++) {
    try {
      await fn();
      return console.log(`  ok    ${name}`);
    } catch (e) {
      // This machine's network drops connections now and then: a transport error gets one more go.
      const transient = !(e instanceof assert.AssertionError) && !(e instanceof VenueError) && i < tries;
      if (transient) continue;
      failures++;
      return console.log(`  FAIL  ${name}: ${e instanceof Error ? e.message : e}`);
    }
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- 1. without a signer, live trading refuses clearly (offline) ----
console.log('signer');
const driver = await createLighterDriver({ network: testnet ? 'testnet' : 'mainnet' });
if (!process.env.LIGHTER_SIGNER_WASM) {
  await check('connect() without LIGHTER_SIGNER_WASM fails with a fatal VenueError naming it', async () => {
    const v = driver.open({ wallet: '0x0000000000000000000000000000000000000001', accountId: 1, token: '4', secret: '00'.repeat(32) });
    await assert.rejects(v.connect(), (e) => e instanceof VenueError && e.code === 'fatal' && /LIGHTER_SIGNER_WASM/.test(e.message));
  });
} else console.log('  (LIGHTER_SIGNER_WASM is set: the live trading section runs if the test key is set too)');

// ---- 2. market data ----
console.log(`market data (${cfg.wsUrl})`);
for (let i = 1; ; i++) {
  try {
    await driver.feed.start();
    break;
  } catch (e) {
    if (i === 3) {
      console.log(`  FAIL  feed did not start: ${e instanceof Error ? e.message : e}`);
      process.exit(1);
    }
    console.log(`  (feed start attempt ${i} failed: ${e instanceof Error ? e.message : e}; retrying)`);
    await sleep(3_000);
  }
}
const tape = new Map<MarketSym, number>();
driver.feed.onTrade?.((t) => tape.set(t.sym, (tape.get(t.sym) ?? 0) + 1));
await sleep(8_000);

const specs = driver.feed.specs();
console.log(`  min deposit: $${driver.minDepositUsd()}`);
const others = Object.keys(specs).filter((s) => !(CORE_MARKETS as readonly string[]).includes(s));
console.log(`  ${Object.keys(specs).length} perp markets listed: the core ones Lighter has, and ${others.length} others (${others.slice(0, 12).join(', ')}${others.length > 12 ? ', ...' : ''})`);
for (const sym of CORE_MARKETS) console.log(`  spec ${sym}: ${specs[sym] ? JSON.stringify(specs[sym]) : '(not listed)'}`);
await check('BTC and ETH specs, in human units', () => {
  for (const sym of ['BTC', 'ETH'] as const) {
    const s = specs[sym];
    assert.ok(s, `${sym} missing`);
    assert.ok(s.priceTick > 0 && s.priceTick < 1 && s.sizeStep > 0 && s.sizeStep < 1, 'tick or step');
    assert.ok(s.maxLeverage >= 2 && s.maxLeverage <= 100 && (s.maintLeverage ?? 0) > s.maxLeverage, 'leverage');
    assert.equal(s.fundingIntervalSec, 3600);
  }
});

for (const sym of CORE_MARKETS.filter((s) => specs[s])) {
  const must = sym === 'BTC' || sym === 'ETH';
  const run = async () => {
    const s = driver.feed.snapshot(sym);
    assert.ok(s, 'no snapshot');
    const age = Date.now() - s.updatedAt;
    console.log(`        ${sym} bid ${s.bestBid} / ask ${s.bestAsk}  mid ${s.mid}  mark ${s.mark}  oracle ${s.oracle}  levels ${s.bids.length}/${s.asks.length}  funding/h ${s.fundingRate}  OI ${s.openInterest.toFixed(2)}  age ${age} ms`);
    assert.ok(s.bestBid !== null && s.bestAsk !== null && s.mid !== null, 'empty side');
    assert.ok(s.bestBid < s.bestAsk, 'crossed book');
    assert.ok(s.bids.every((l, i) => i === 0 || l.price < s.bids[i - 1].price), 'bids not sorted best-first');
    assert.ok(s.asks.every((l, i) => i === 0 || l.price > s.asks[i - 1].price), 'asks not sorted best-first');
    assert.ok([...s.bids, ...s.asks].every((l) => l.size > 0), 'zero-size level left in the book');
    assert.ok(s.bids.length <= 15 && s.asks.length <= 15, 'more than 15 levels by default');
    // Testnet books are thin and drift a few percent from the index; mainnet's sit on it.
    const band = testnet ? 0.1 : 0.02;
    assert.ok(Math.abs(s.mark / s.mid - 1) < band && Math.abs(s.oracle / s.mid - 1) < band, 'mark/oracle far from mid');
    assert.ok(Number.isFinite(s.fundingRate) && Math.abs(s.fundingRate) < 0.005, 'funding rate out of range (Lighter caps it at 0.5% an hour)');
    assert.ok(s.openInterest >= 0, 'open interest');
    assert.ok(age < 5_000, `stale: ${age} ms`);
  };
  if (must) await check(`${sym} snapshot`, run, 1);
  else await run().catch((e) => console.log(`  note  ${sym}: ${e instanceof Error ? e.message : e}`));
}
console.log(`  tape over 8 s: ${[...tape].map(([s, n]) => `${s} ${n}`).join(', ') || 'no prints'}`);
await check('trade tape is flowing', () => assert.ok(testnet || tape.size > 0, 'no prints at all in 8 s'));

// The other markets: stats for all of them from market_stats/all, a book only once watched.
const unwatched = others.map((s) => driver.feed.snapshot(s)).filter((s) => s && s.mark > 0);
console.log(`  stats without a book for ${unwatched.length} of ${others.length} other markets`);
await check('other markets: stats from market_stats/all, no book until watched', () => {
  assert.ok(others.length > 0, 'Lighter lists no market beyond the core ones');
  assert.ok(unwatched.length >= others.length * 0.9, `stats for only ${unwatched.length} of ${others.length}`);
  assert.ok(unwatched.every((s) => s!.bestBid === null && s!.bestAsk === null && !s!.bids.length), 'an unwatched market has a book');
});
const oiUsd = (sym: MarketSym) => (driver.feed.snapshot(sym)?.openInterest ?? 0) * (driver.feed.snapshot(sym)?.mark ?? 0);
const busiest = [...others].sort((a, b) => oiUsd(b) - oiUsd(a))[0];
if (busiest) {
  await check(`watch(${busiest}): its book goes live`, async () => {
    driver.feed.watch!(busiest);
    for (let i = 0; i < 30 && driver.feed.snapshot(busiest)?.bestBid == null; i++) await sleep(200);
    const s = driver.feed.snapshot(busiest)!;
    console.log(`        ${busiest} bid ${s.bestBid} / ask ${s.bestAsk}  mark ${s.mark}  levels ${s.bids.length}/${s.asks.length}  funding/h ${s.fundingRate}  age ${Date.now() - s.updatedAt} ms`);
    assert.ok(s.bestBid !== null && s.bestAsk !== null && s.bestBid < s.bestAsk, 'no book or crossed');
    assert.ok(Math.abs(s.mark / s.mid! - 1) < (testnet ? 0.1 : 0.02), 'mark far from mid');
  });
}

console.log('candles (REST)');
await check('last 30 one-minute BTC candles', async () => {
  const now = Date.now();
  const cs = await driver.feed.candles('BTC', now - 30 * 60_000, now);
  console.log(`        ${cs.length} candles, ${new Date(cs[0]?.t).toISOString()} .. ${new Date(cs.at(-1)!.t).toISOString()}, last close ${cs.at(-1)!.c}, last volume $${cs.at(-1)!.v?.toFixed(0)}`);
  assert.ok(cs.length >= (testnet ? 1 : 25) && cs.length <= 31, `expected about 30, got ${cs.length}`);
  assert.ok(cs.every((c, i) => i === 0 || c.t > cs[i - 1].t), 'not oldest-first');
  assert.ok(cs.every((c) => c.l <= c.o && c.l <= c.c && c.h >= c.o && c.h >= c.c), 'OHLC inconsistent');
  const mid = driver.feed.snapshot('BTC')?.mid;
  assert.ok(mid && Math.abs(cs.at(-1)!.c / mid - 1) < (testnet ? 0.1 : 0.02), 'last close far from mid');
});
await check('paging past 500 candles (1,200 ETH minutes)', async () => {
  const to = Math.floor(Date.now() / 60_000) * 60_000;
  const cs = await driver.feed.candles('ETH', to - 1200 * 60_000, to);
  console.log(`        ${cs.length} candles over 3 requests`);
  assert.ok(testnet ? cs.length > 0 : cs.length > 1000, `got ${cs.length}`);
  assert.ok(cs.every((c, i) => i === 0 || c.t > cs[i - 1].t), 'duplicates or disorder across pages');
});
await check('5-minute and hourly candles', async () => {
  const now = Date.now();
  const five = await driver.feed.candles('BTC', now - 6 * 3_600_000, now, 300);
  const hours = await driver.feed.candles('BTC', now - 24 * 3_600_000, now, 3600);
  console.log(`        ${five.length} five-minute, ${hours.length} hourly`);
  assert.ok(five.every((c) => c.t % 300_000 === 0) && hours.every((c) => c.t % 3_600_000 === 0), 'misaligned');
  assert.ok(testnet || (five.length >= 60 && hours.length >= 20));
});

console.log('account detection');
await check('an address with no Lighter account -> null', async () => assert.equal(await driver.detectAccount('0x00000000000000000000000000000000000000ab'), null));

// ---- 3. live trading, testnet only ----
const acct = process.env.LIGHTER_TEST_ACCOUNT_INDEX;
const keyIndex = process.env.LIGHTER_TEST_API_KEY_INDEX;
const key = process.env.LIGHTER_TEST_API_KEY;
if (testnet && acct && keyIndex && key && process.env.LIGHTER_SIGNER_WASM) {
  // Never anything but testnet: the chain id is the signer's and the URL is the API's.
  assert.equal(cfg.chainId, 300);
  assert.ok(cfg.apiUrl.includes('testnet'));
  console.log(`live trading (testnet account ${acct}, key ${keyIndex})`);
  const owner = (await getJson(`${cfg.apiUrl}/api/v1/account?by=index&value=${acct}`)).accounts?.[0]?.l1_address as string;
  const creds = credentialsFrom({ accountIndex: acct, apiKeyIndex: keyIndex, apiKeyPrivateKey: key }, owner);
  const ctx = await loadContext(cfg);
  const venue = driver.open(creds, { load: () => [], save() {} });
  venue.on('error', (e) => console.log(`        venue error: ${e.code} ${e.message}`));
  venue.on('fill', (f) => console.log(`        fill: ${JSON.stringify(f)}`));
  let ok = false;
  await check('connect: key checked (market whitelist), channels subscribed', async () => {
    const a = await venue.connect();
    console.log(`        account ${a.accountId}: $${a.balanceUsd}, canTrade ${a.canTrade}`);
    assert.ok(a.canTrade && venue.connected());
    ok = true;
  }, 1);
  if (ok) {
    for (const sym of (['ETH', 'BTC', 'SOL'] as const).filter((s) => ctx.markets[s])) {
      const m = ctx.markets[sym]!;
      const snap = driver.feed.snapshot(sym);
      if (!snap?.bestBid) continue;
      // 15% under the best bid: far from any fill, inside Lighter's band around the mark. The smallest size it takes.
      const step = m.spec.sizeStep;
      const tick = m.spec.priceTick;
      const price = Math.floor((snap.bestBid * 0.85) / tick) * tick;
      const size = Math.ceil(Math.max(m.minBase, (m.minQuote * 1.05) / price) / step) * step;
      let placed = false;
      await check(`${sym}: post-only quote placed, amended in place, cancelled`, async () => {
        await venue.setQuote(sym, 'bid', { price, size }, 2);
        placed = true;
        assert.deepEqual(venue.quote(sym, 'bid'), { price: +price.toFixed(10), size: +size.toFixed(10) });
        const lower = Math.floor((snap.bestBid! * 0.84) / tick) * tick;
        await venue.setQuote(sym, 'bid', { price: lower, size }, 2);
        assert.equal(venue.quote(sym, 'bid')?.price.toFixed(8), lower.toFixed(8));
        await venue.setQuote(sym, 'bid', null, 2);
        assert.equal(venue.quote(sym, 'bid'), null);
      }, 1);
      if (!placed) continue; // not in this key's whitelist, most likely: try the next market
      await check(`${sym}: a plan's post-only order by key: working, then cancelled`, async () => {
        const k = await venue.placeOrder({ sym, side: 'bid', size, leverage: 2, price, postOnly: true });
        assert.ok(k && venue.working(k), `not working: ${k}`);
        await venue.cancelOrder(k);
        for (let i = 0; i < 20 && venue.working(k); i++) await sleep(100);
        assert.equal(venue.working(k), false);
      }, 1);
      break;
    }
    console.log(`        requests sent: ${venue.requests?.()}`);
    await venue.cancelAll(true).catch(() => {});
  }
  venue.close();
} else {
  console.log('live trading: skipped (needs TESTNET=1, LIGHTER_TEST_ACCOUNT_INDEX, LIGHTER_TEST_API_KEY_INDEX, LIGHTER_TEST_API_KEY and LIGHTER_SIGNER_WASM)');
}

driver.feed.stop();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0); // the signer's Go runtime would keep the process alive
