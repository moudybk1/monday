// Live smoke test of the Paradex adapter. Public half (mainnet by default, TESTNET=1 for testnet): the market list
// (every perpetual), the socket's books for the core markets, every market's summary off one stream, a watched market's
// book, candles. Trading half, only with TESTNET=1 and a testnet subkey in
// PARADEX_TEST_ACCOUNT / PARADEX_TEST_SUBKEY: sign in, rest one post-only bid far under the market, change it, cancel
// it, the same for a gtc plan order (changed with amendOrder), the dead-man switch, and an RFQ asked but not taken. Never places an order on mainnet. Run:
//   cd apps/server && npx tsx src/venue/paradex/smoke.ts
//   cd apps/server && TESTNET=1 PARADEX_TEST_ACCOUNT=0x… PARADEX_TEST_SUBKEY=0x… npx tsx src/venue/paradex/smoke.ts
// Exits non-zero if any check fails.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { CORE_MARKETS, type MarketSym } from '@monday/core';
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
// REST summary reads, to tell the socket's summaries from the poll's.
let summaryPolls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  if (String(input).includes('/markets/summary')) summaryPolls++;
  return realFetch(input, init);
};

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
const all = Object.keys(specs).sort();
const core = CORE_MARKETS.filter((s) => specs[s]);
const others = all.filter((s) => !(CORE_MARKETS as readonly string[]).includes(s));
await check('specs for every perpetual Paradex lists', () => {
  console.log(`        ${all.length} perpetuals; core ${core.length}/${CORE_MARKETS.length}, missing: ${CORE_MARKETS.filter((s) => !specs[s]).join(' ') || 'none'}`);
  console.log(`        others: ${others.join(' ')}`);
  for (const s of core) console.log(`        ${JSON.stringify(specs[s])}`);
  const minNotional = new Map<number, number>();
  for (const s of all) minNotional.set(specs[s]!.minNotionalUsd ?? 0, (minNotional.get(specs[s]!.minNotionalUsd ?? 0) ?? 0) + 1);
  console.log(`        min notional: ${[...minNotional].map(([usd, n]) => `$${usd} x${n}`).join(', ')}`);
  assert.ok(specs.BTC && specs.ETH, 'BTC or ETH missing');
  assert.equal(new Set(all.map((s) => specs[s]!.marketId)).size, all.length, 'market ids collide');
  for (const s of all) {
    const sp = specs[s]!;
    assert.ok(sp.sym === s && sp.priceTick > 0 && sp.sizeStep > 0 && sp.maxLeverage >= 1, `${s} spec`);
  }
  for (const s of core) {
    const sp = specs[s]!;
    assert.ok(sp.fundingIntervalSec === 28_800, `${s} funding interval`);
    assert.ok(sp.takerFeeBps >= sp.makerFeeBps && sp.takerFeeBps < 20, `${s} fees`);
  }
});

for (const sym of core) {
  const s = driver.feed.snapshot(sym);
  const main = sym === 'BTC' || sym === 'ETH';
  await check(`${sym} snapshot${main ? '' : ' (logged only)'}`, () => {
    assert.ok(s, 'no snapshot');
    const age = Date.now() - s.updatedAt;
    console.log(`        bid ${s.bestBid} / ask ${s.bestAsk}  mid ${s.mid}  mark ${s.mark}  oracle ${s.oracle}  levels ${s.bids.length}/${s.asks.length}  funding/8h ${s.fundingRate}  OI ${s.openInterest}  age ${age} ms`);
    if (!main) return;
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

await check('every other perpetual: mark and funding off the summary stream, no book until watched (30 s)', async () => {
  const polls = summaryPolls;
  // The oldest each market's summary got while sampled: how far apart Paradex sends them for quiet markets.
  const oldest = new Map<string, number>();
  for (let t = 0; t < 60; t++) {
    await sleep(500);
    for (const s of others) {
      const x = driver.feed.snapshot(s);
      if (x) oldest.set(s, Math.max(oldest.get(s) ?? 0, Date.now() - x.updatedAt));
    }
  }
  const snaps = others.map((s) => [s, driver.feed.snapshot(s)] as const);
  const missing = snaps.filter(([, x]) => !x).map(([s]) => s);
  const gaps = [...oldest].sort((a, b) => b[1] - a[1]);
  console.log(`        ${snaps.length - missing.length}/${snaps.length} with a summary; REST summary reads in 30 s: ${summaryPolls - polls}; no summary: ${missing.join(' ') || 'none'}`);
  console.log(`        longest summary gaps: ${gaps.slice(0, 12).map(([s, ms]) => `${s} ${(ms / 1000).toFixed(1)} s`).join(', ')}; median ${((gaps[gaps.length >> 1]?.[1] ?? 0) / 1000).toFixed(1)} s`);
  const x = snaps.find(([, x]) => x)?.[1];
  if (x) console.log(`        e.g. ${x.sym}: mark ${x.mark} oracle ${x.oracle} funding ${x.fundingRate} OI ${x.openInterest} book ${x.bids.length}/${x.asks.length}`);
  assert.ok(!missing.length, 'markets without a summary');
  assert.ok(snaps.every(([, x]) => !x || (x.bestBid === null && x.bestAsk === null && !x.bids.length)), 'a book without a watch');
  // The feed's own once-a-minute sweep may fall in the window; more means the stream went quiet.
  assert.ok(summaryPolls - polls <= 1, 'the summary stream went quiet: REST polled');
});

const watched = others.find((s) => s === 'kPEPE') ?? others[0];
if (watched) {
  await check(`watch(${watched}): its book comes live${network === 'mainnet' ? '' : ' (logged only: testnet books are often empty)'}`, async () => {
    driver.feed.watch?.(watched);
    let s = driver.feed.snapshot(watched);
    for (let i = 0; i < 30 && !(s?.bids.length && s.asks.length); i++) {
      await sleep(200);
      s = driver.feed.snapshot(watched);
    }
    assert.ok(s, 'no snapshot');
    console.log(`        bid ${s.bestBid} / ask ${s.bestAsk}  mark ${s.mark}  levels ${s.bids.length}/${s.asks.length}  age ${Date.now() - s.updatedAt} ms`);
    if (network !== 'mainnet') return;
    assert.ok(s.bestBid !== null && s.bestAsk !== null && s.bestBid < s.bestAsk, 'no book, or crossed');
  });
}

await check('the core markets stay fresh while their books are quiet (20 s; BTC asserted, the rest logged)', async () => {
  // A live book is as fresh as the socket only while its market is heard from; one quiet past 15 s falls back to its
  // last book, and a stream gone quiet bounces the socket. An age over 5 s anywhere here says one of those happened.
  const oldest = new Map<string, number>();
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    for (const s of core) oldest.set(s, Math.max(oldest.get(s) ?? 0, Date.now() - (driver.feed.snapshot(s)?.updatedAt ?? 0)));
  }
  console.log(`        oldest: ${[...oldest].map(([s, ms]) => `${s} ${ms}`).join(' ')} ms`);
  assert.ok((oldest.get('BTC') ?? Infinity) < 5_000, 'BTC older than the runner pulls quotes at');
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
    await check('plan order: placed gtc, amended in place (one tick lower, one step larger), working, cancelled', async () => {
      const key = await venue.placeOrder({ sym, side: 'bid', size, leverage: 1, price: far, tif: 'gtc' });
      console.log(`        key ${key}`);
      assert.ok(venue.working(key), 'not working after placement');
      // Paradex's docs do not say whether a modify's size is the total or what is left: this one has nothing filled.
      assert.equal(await venue.amendOrder!(key, { price: far - spec.priceTick, size: size + spec.sizeStep }), key);
      assert.ok(venue.working(key), 'not working after the change');
      await venue.cancelOrder(key);
      assert.ok(!venue.working(key), 'still working after the cancel');
    });
    await check('dead-man switch: cancel-on-disconnect armed and cleared on the socket', async () => {
      await venue.deadman!(Date.now() + 60_000, [sym]);
      await venue.deadman!(null, []);
    });
    await check('RFQ: quotes for the size of the bid, none taken (logged only: needs RFQ enabled on the account)', async () => {
      try {
        const quotes = await venue.requestQuotes!({ sym, side: 'bid', size, timeoutMs: 5_000 });
        console.log(`        ${quotes.length} quote(s): ${quotes.map((q) => `${q.size}@${q.price}`).join(', ') || 'none'}`);
      } catch (e) {
        console.log(`        ${e instanceof Error ? e.message : e}`);
      }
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
