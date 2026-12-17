// Live smoke test of the Paradex adapter. Public half (mainnet by default, TESTNET=1 for testnet): the market list,
// the socket's books and summaries for BTC and ETH, candles. Trading half, only with TESTNET=1 and a testnet subkey in
// PARADEX_TEST_ACCOUNT / PARADEX_TEST_SUBKEY: sign in, rest one post-only bid far under the market, change it, cancel
// it, and the same for a plan order. Never places an order on mainnet. Run:
//   cd apps/server && npx tsx src/venue/paradex/smoke.ts
//   cd apps/server && TESTNET=1 PARADEX_TEST_ACCOUNT=0x… PARADEX_TEST_SUBKEY=0x… npx tsx src/venue/paradex/smoke.ts
// Exits non-zero if any check fails.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MARKETS, type MarketSym } from '@monday/core';
import { VenueError } from '../types';
import { createParadexDriver, credentialsFrom } from './index';

const network = process.env.TESTNET === '1' ? 'testnet' : 'mainnet';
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

console.log(`Paradex ${network}: market data`);
const driver = await createParadexDriver({ network });
const t0 = Date.now();
try {
  await driver.feed.start();
} catch (e) {
  console.log(`  FAIL  feed.start: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}
console.log(`  feed started in ${Date.now() - t0} ms; min deposit $${driver.minDepositUsd()}`);
await sleep(3_000);

const specs = driver.feed.specs();
await check('specs for the Flume markets Paradex lists', () => {
  const found = MARKETS.filter((s) => specs[s]);
  console.log(`        ${found.length}/${MARKETS.length}: ${found.join(' ')}; missing: ${MARKETS.filter((s) => !specs[s]).join(' ') || 'none'}`);
  for (const s of found) console.log(`        ${JSON.stringify(specs[s])}`);
  assert.ok(specs.BTC && specs.ETH, 'BTC or ETH missing');
  for (const s of found) {
    const sp = specs[s]!;
    assert.ok(sp.priceTick > 0 && sp.sizeStep > 0 && sp.maxLeverage >= 1 && sp.fundingIntervalSec === 28_800, `${s} spec`);
    assert.ok(sp.takerFeeBps >= sp.makerFeeBps && sp.takerFeeBps < 20, `${s} fees`);
  }
});

for (const sym of MARKETS.filter((s) => specs[s])) {
  const s = driver.feed.snapshot(sym);
  const core = sym === 'BTC' || sym === 'ETH';
  await check(`${sym} snapshot${core ? '' : ' (logged only)'}`, () => {
    assert.ok(s, 'no snapshot');
    const age = Date.now() - s.updatedAt;
    console.log(`        bid ${s.bestBid} / ask ${s.bestAsk}  mid ${s.mid}  mark ${s.mark}  oracle ${s.oracle}  levels ${s.bids.length}/${s.asks.length}  funding/8h ${s.fundingRate}  OI ${s.openInterest}  age ${age} ms`);
    if (!core) return;
    assert.ok(s.bestBid !== null && s.bestAsk !== null && s.mid !== null, 'empty side');
    assert.ok(s.bestBid < s.bestAsk, 'crossed book');
    assert.ok(s.bids.every((l, i) => i === 0 || l.price < s.bids[i - 1].price), 'bids not best-first');
    assert.ok(s.asks.every((l, i) => i === 0 || l.price > s.asks[i - 1].price), 'asks not best-first');
    assert.ok([...s.bids, ...s.asks].every((l) => l.size > 0), 'zero-size level');
    assert.ok(s.bids.length <= 15 && s.asks.length <= 15, 'more than 15 levels');
    // Testnet books are a few stray orders far from any price: only mainnet's must agree with the mark.
    if (network === 'mainnet') assert.ok(Math.abs(s.mark / s.mid - 1) < 0.03 && Math.abs(s.oracle / s.mid - 1) < 0.03, 'mark or oracle far from mid');
    assert.ok(Math.abs(s.fundingRate) < 0.05 && s.openInterest >= 0, 'funding or OI out of range');
    assert.ok(age < 5_000, `stale: ${age} ms`);
  });
}

await check('BTC stays fresh while the book is quiet (10 s)', async () => {
  const ages: number[] = [];
  for (let i = 0; i < 10; i++) {
    await sleep(1_000);
    ages.push(Date.now() - (driver.feed.snapshot('BTC')?.updatedAt ?? 0));
  }
  console.log(`        ages ${ages.join(' ')} ms`);
  assert.ok(Math.max(...ages) < 5_000, 'older than the runner pulls quotes at');
});

const tape: string[] = [];
driver.feed.onTrade?.((t) => tape.push(`${t.sym} ${t.side} ${t.size}@${t.price}`));

console.log('candles (REST)');
await check('6 hours of 1-minute BTC candles, contiguous, oldest first', async () => {
  const now = Date.now();
  const cs = await driver.feed.candles('BTC', now - 6 * 3_600_000, now);
  console.log(`        ${cs.length} candles, ${new Date(cs[0]?.t).toISOString()} .. ${new Date(cs.at(-1)!.t).toISOString()}, last close ${cs.at(-1)!.c}, ${cs.filter((c) => c.v).length} with trades, notional $${cs.reduce((a, c) => a + (c.v ?? 0), 0).toFixed(0)}`);
  assert.ok(cs.length > 0, 'no candles');
  assert.ok(cs.every((c, i) => i === 0 || c.t === cs[i - 1].t + 60_000), 'gaps or disorder');
  assert.ok(cs.every((c) => c.l <= Math.min(c.o, c.c) && c.h >= Math.max(c.o, c.c)), 'OHLC inconsistent');
  assert.ok(now - cs.at(-1)!.t < 120_000, 'does not reach the present');
  const mark = driver.feed.snapshot('BTC')?.mark;
  if (network === 'mainnet') assert.ok(mark && Math.abs(cs.at(-1)!.c / mark - 1) < 0.05, 'last close far from the mark');
});
await check('paging: 3,000 minutes of ETH', async () => {
  const to = Math.floor(Date.now() / 60_000) * 60_000;
  const cs = await driver.feed.candles('ETH', to - 3000 * 60_000, to);
  console.log(`        ${cs.length} candles`);
  assert.ok(cs.every((c, i) => i === 0 || c.t === cs[i - 1].t + 60_000), 'duplicates or disorder across pages');
});
await check('5-minute and 4-hour resolutions', async () => {
  const now = Date.now();
  const five = await driver.feed.candles('BTC', now - 86_400_000, now, 300);
  const hours = await driver.feed.candles('BTC', now - 7 * 86_400_000, now, 14_400);
  console.log(`        ${five.length} five-minute bars, ${hours.length} hourly bars for the 4-hour chart`);
  assert.ok(five.every((c) => c.t % 300_000 === 0) && hours.every((c) => c.t % 3_600_000 === 0), 'misaligned');
});
await check('detectAccount needs a signed-in key: unknown accounts are null', async () => {
  assert.equal(await driver.detectAccount('0x1'), null);
});
await check('sign-in path: a throwaway subkey for an account that does not exist is no_account', async () => {
  // The signed /auth request reaches Paradex's account lookup (it parsed the headers); nothing exists to sign in to.
  const throwaway = `0x${randomBytes(31).toString('hex')}`;
  const v = driver.open(credentialsFrom({ account: `0x${randomBytes(31).toString('hex')}`, subkey: throwaway }));
  await assert.rejects(v.connect(), (e) => e instanceof VenueError && e.code === 'no_account' && (console.log(`        ${e.message}`), true));
});

const account = process.env.PARADEX_TEST_ACCOUNT;
const subkey = process.env.PARADEX_TEST_SUBKEY;
if (network !== 'testnet' || !account || !subkey) {
  console.log(`trading: skipped (${network !== 'testnet' ? 'never on mainnet' : 'set PARADEX_TEST_ACCOUNT and PARADEX_TEST_SUBKEY'})`);
} else {
  console.log('trading (testnet subkey)');
  const venue = driver.open(credentialsFrom({ account, subkey }));
  venue.on('error', (e) => console.log(`        venue error: ${e.code} ${e.message}`));
  venue.on('fill', (f) => console.log(`        fill: ${JSON.stringify(f)}`));
  let up = false;
  await check('sign in with the subkey (the main key is refused)', async () => {
    const a = await venue.connect();
    console.log(`        account ${JSON.stringify(a)}`);
    assert.ok(a.canTrade, 'account cannot trade (no deposit yet?)');
    up = true;
  });
  const sym: MarketSym = 'BTC';
  const s = driver.feed.snapshot(sym)!;
  const spec = specs[sym]!;
  const ref = Math.min(s.mark, s.bestAsk ?? s.mark);
  // Half the price, under any ask, sized to clear the $10 minimum: never fills.
  const far = Math.round((ref * 0.5) / spec.priceTick) * spec.priceTick;
  const size = Math.ceil(12 / far / spec.sizeStep) * spec.sizeStep;
  if (up) {
    await check(`quote: a post-only bid of ${size} ${sym} at ${far}`, async () => {
      await venue.setQuote(sym, 'bid', { price: far, size }, 1);
      const q = venue.quote(sym, 'bid');
      console.log(`        resting: ${JSON.stringify(q)}`);
      assert.ok(q && Math.abs(q.price - far) < spec.priceTick / 2 && Math.abs(q.size - size) < spec.sizeStep / 2);
    });
    await check('quote: changed in place, one tick lower and one step larger', async () => {
      await venue.setQuote(sym, 'bid', { price: far - spec.priceTick, size: size + spec.sizeStep }, 1);
      const q = venue.quote(sym, 'bid');
      console.log(`        resting: ${JSON.stringify(q)}`);
      assert.ok(q && Math.abs(q.price - (far - spec.priceTick)) < spec.priceTick / 2);
    });
    await check('quote: cancelled', async () => {
      await venue.setQuote(sym, 'bid', null, 1);
      assert.equal(venue.quote(sym, 'bid'), null);
    });
    await check('plan order: placed post-only, working, cancelled', async () => {
      const key = await venue.placeOrder({ sym, side: 'bid', size, leverage: 1, price: far, postOnly: true });
      console.log(`        key ${key}`);
      assert.ok(venue.working(key), 'not working after placement');
      await venue.cancelOrder(key);
      assert.ok(!venue.working(key), 'still working after the cancel');
    });
    await check('Flume left nothing resting', async () => {
      await venue.cancelAll(true);
      assert.equal(venue.quote(sym, 'bid'), null);
    });
    console.log(`        requests sent: ${venue.requests?.()}, balance $${venue.account().balanceUsd}, BTC position ${JSON.stringify(venue.position(sym))}`);
  }
  venue.close();
}

console.log(`tape: ${tape.length} prints while the checks ran${tape.length ? `, e.g. ${tape.slice(0, 3).join(', ')}` : ''}`);
driver.feed.stop();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);
