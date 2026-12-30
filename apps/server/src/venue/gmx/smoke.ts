// Live smoke test for the GMX adapter against the real public API. Run from apps/server:
//   npx tsx src/venue/gmx/smoke.ts             Arbitrum One market data: every market's spec, snapshots (a watched
//                                              non-core market's too), candles, the tape, lookups
//   TESTNET=1 npx tsx src/venue/gmx/smoke.ts   the same on Arbitrum Sepolia (six markets, REST, no stream)
// With TESTNET=1 and GMX_TEST_ACCOUNT (main wallet) and GMX_TEST_SUBACCOUNT_KEY (an approved subaccount's key) set, it
// also places one post-only ETH limit far under the market, moves it, cancels it, and checks working() and quote().
// GMX_TEST_MAIN_KEY (testnet only, optional) first approves the subaccount on chain from the main wallet: 20 more
// actions, one day, and USDC.SG for GMX's router. Orders are never placed on mainnet. Exits non-zero on any failure.

import assert from 'node:assert/strict';
import { CORE_MARKETS, type MarketSym } from '@monday/core';
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, parseAbi, type Address, type Hex } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { arbitrumSepolia } from 'viem/chains';
import { VenueError, type TapeTrade } from '../types';
import { viemChain } from './chain';
import { createGmxDriver, GMX_NETWORKS } from './index';
import { GmxHttp, loadContext } from './rest';
import { getContract, SUBACCOUNT_ORDER_ACTION } from './sdk';
import type { GmxVenue } from './trading';

const testnet = process.env.TESTNET === '1';
const network = testnet ? 'testnet' : 'mainnet';
const cfg = { ...GMX_NETWORKS[network], rpcUrl: process.env.GMX_RPC_URL ?? GMX_NETWORKS[network].rpcUrl };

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
/** This machine's network drops connections now and then: a few tries before a failure counts. */
async function retry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      console.log(`        (retrying after: ${e instanceof Error ? e.message : e})`);
      await sleep(3_000 * i);
    }
  }
}

console.log(`GMX ${network}: ${cfg.apiUrl}${cfg.wsUrl ? ` + ${cfg.wsUrl}` : ' (REST only)'}`);
const driver = await createGmxDriver({ network });

// ---- 1. the key form, offline ----
console.log('key form');
await check('a throwaway subaccount key is accepted for another wallet, and refused as that wallet\'s own key', () => {
  const key = generatePrivateKey();
  const sub = privateKeyToAccount(key).address;
  const c = driver.credentialsFrom!({ subaccountKey: key }, '0x000000000000000000000000000000000000dEaD');
  assert.deepEqual([c.wallet, c.token, c.accountId], ['0x000000000000000000000000000000000000dEaD', sub, 0]);
  assert.throws(() => driver.credentialsFrom!({ subaccountKey: key }, sub), (e) => e instanceof VenueError && e.code === 'rejected');
});

// ---- 2. market data ----
console.log('market data');
const tape: TapeTrade[] = [];
driver.feed.onTrade?.((t) => tape.push(t));
await check('feed starts', () => retry(() => driver.feed.start()));
const specs = driver.feed.specs();
// A market outside the core list: its impact curve and tape stream only once watched.
const extra = specs.DOGE ? 'DOGE' : Object.keys(specs).sort().find((s) => !(CORE_MARKETS as readonly string[]).includes(s))!;
driver.feed.watch?.(extra);
await sleep(8_000);

const ctx = await retry(() => loadContext(cfg, new GmxHttp(cfg.apiUrl)));
console.log(`  ${Object.keys(specs).length} markets, ${ctx.byAddress.size} pools; the core ones and ${extra}:`);
for (const sym of [...CORE_MARKETS, extra]) if (specs[sym]) console.log(`  spec ${sym.padEnd(4)} ${ctx.markets[sym]!.name}: ${JSON.stringify(specs[sym])}`);
await check(`specs for every listed market (${Object.keys(specs).length})`, () => {
  assert.deepEqual(Object.keys(specs).sort(), Object.keys(ctx.markets).sort());
  for (const sym of testnet ? ['BTC', 'ETH'] : CORE_MARKETS) assert.ok(specs[sym], `no ${sym}`);
  for (const [sym, s] of Object.entries(specs)) {
    assert.ok(s!.priceTick > 0 && s!.sizeStep > 0 && s!.maxLeverage > 1 && s!.maintLeverage! >= s!.maxLeverage / 2, `${sym}: ${JSON.stringify(s)}`);
    assert.ok(s!.takerFeeBps >= 1 && s!.takerFeeBps <= 20 && s!.makerFeeBps === s!.takerFeeBps, `${sym} fee ${s!.takerFeeBps}`);
    assert.equal(s!.fundingIntervalSec, 3600);
    assert.equal(ctx.markets[sym]!.collateral.symbol.startsWith('USD'), true, `${sym} trades in ${ctx.markets[sym]!.name}`);
  }
});

const snapshotCheck = (sym: MarketSym) => () => {
  const s = driver.feed.snapshot(sym);
  assert.ok(s, 'no snapshot');
  const age = Date.now() - s.updatedAt;
  console.log(`        ${sym} bid ${s.bestBid} / ask ${s.bestAsk}  mark ${s.mark}  levels ${s.bids.length}/${s.asks.length}  funding ${(s.fundingRate * 100).toFixed(5)}%/h  OI ${s.openInterest.toFixed(3)}  age ${age} ms`);
  if (s.bids.length) console.log(`        impact curve: bids ${s.bids.slice(0, 3).map((l) => `${l.size}@${l.price}`).join(', ')} | asks ${s.asks.slice(0, 3).map((l) => `${l.size}@${l.price}`).join(', ')}`);
  assert.ok(s.bestBid !== null && s.bestAsk !== null && s.mid !== null);
  assert.ok(s.bestBid <= s.bestAsk, 'crossed');
  assert.ok(s.bids.every((l, i) => l.size > 0 && (i === 0 || l.price < s.bids[i - 1].price)), 'bids not best-first');
  assert.ok(s.asks.every((l, i) => l.size > 0 && (i === 0 || l.price > s.asks[i - 1].price)), 'asks not best-first');
  assert.ok(s.bids.length <= 15 && s.asks.length <= 15);
  if (cfg.wsUrl) assert.ok(s.bids.length > 0 && s.asks.length > 0, 'no impact curve from the stream');
  assert.ok(Math.abs(s.mark / s.mid - 1) < 0.02 && s.oracle === s.mark);
  // A sanity bound only: a lopsided pool pays its small side a lot (Sepolia's ETH longs earned 5%/h on 2026-12-17).
  assert.ok(Number.isFinite(s.fundingRate) && Math.abs(s.fundingRate) < 0.1 && s.openInterest > 0);
  assert.ok(age < 5_000, `stale: ${age} ms`);
};
await check('BTC snapshot', snapshotCheck('BTC'));
await check('ETH snapshot', snapshotCheck('ETH'));
await check(`${extra} snapshot (watched)`, snapshotCheck(extra));
await sleep(7_000);
await check('still fresh 7 s later (the runner pulls orders at 5 s)', () => {
  for (const sym of ['BTC', 'ETH'] as const) assert.ok(Date.now() - driver.feed.snapshot(sym)!.updatedAt < 5_000, `${sym} stale`);
});
if (cfg.wsUrl) console.log(`  tape: ${tape.length} trade(s) printed in ~15 s${tape[0] ? `, e.g. ${JSON.stringify(tape[0])}` : ''}`);

console.log('candles (REST)');
await check('last 30 one-minute BTC candles', async () => {
  const now = Date.now();
  const cs = await retry(() => driver.feed.candles('BTC', now - 30 * 60_000, now));
  console.log(`        ${cs.length} candles, ${new Date(cs[0]?.t).toISOString()} .. ${new Date(cs.at(-1)!.t).toISOString()}, last close ${cs.at(-1)!.c}`);
  assert.ok(cs.length >= 25 && cs.length <= 31, `expected about 30, got ${cs.length}`);
  assert.ok(cs.every((c, i) => i === 0 || c.t > cs[i - 1].t), 'not oldest-first');
  assert.ok(cs.every((c) => c.l <= c.o && c.l <= c.c && c.h >= c.o && c.h >= c.c), 'OHLC inconsistent');
  assert.ok(Math.abs(cs.at(-1)!.c / driver.feed.snapshot('BTC')!.mark - 1) < 0.02, 'last close far from mark');
});
await check('two days of hourly ETH candles', async () => {
  const now = Date.now();
  const cs = await retry(() => driver.feed.candles('ETH', now - 48 * 3_600_000, now, 3600));
  assert.ok(cs.length >= 47 && cs.length <= 49, `got ${cs.length}`);
  assert.ok(cs.every((c, i) => i === 0 || c.t - cs[i - 1].t === 3_600_000), 'not hourly');
});

// ---- 3. account lookups (public: the chain and the API) ----
console.log(`account lookups (${cfg.rpcUrl})`);
const nobody = privateKeyToAccount(generatePrivateKey()).address;
await check('a fresh address holds nothing', async () => assert.deepEqual(await retry(() => driver.detectAccount(nobody)), { accountId: 0, balanceUsd: 0 }));
await check('an unapproved subaccount is refused at connect, from the chain\'s own record', async () => {
  const v = driver.open(driver.credentialsFrom!({ account: nobody, subaccountKey: generatePrivateKey() }, nobody));
  await assert.rejects(v.connect(), (e) => e instanceof VenueError && e.code === 'read_only_key' && /not approved/.test(e.message));
  v.close();
});

// ---- 4. one resting order, testnet only ----
const account = process.env.GMX_TEST_ACCOUNT;
const subKey = process.env.GMX_TEST_SUBACCOUNT_KEY;
if (account && subKey && !testnet) console.log('\norder test skipped: it only runs with TESTNET=1, never on mainnet');
if (account && subKey && testnet) {
  console.log(`orders (Arbitrum Sepolia, ${account})`);
  const creds = driver.credentialsFrom!({ account, subaccountKey: subKey }, account);
  if (process.env.GMX_TEST_MAIN_KEY) await check('approve the subaccount from the main wallet', () => approve(process.env.GMX_TEST_MAIN_KEY as Hex, creds.wallet, creds.token));
  const v = driver.open(creds) as GmxVenue;
  let key = '';
  await check('connect', async () => {
    const a = await retry(() => v.connect());
    console.log(`        balance $${a.balanceUsd.toFixed(2)}, canTrade ${a.canTrade}, ${v.actionsLeft()} subaccount actions left`);
    assert.ok(a.canTrade);
  });
  const mark = driver.feed.snapshot('ETH')!.mark;
  const price = Number((mark * 0.5).toFixed(2));
  const size = Number((20 / price).toFixed(6)); // $20 at 2x: $10 of USDC.SG locked in the order until it is cancelled
  await check(`post-only ETH bid ${size} @ ${price} (half the oracle price)`, async () => {
    key = await v.placeOrder({ sym: 'ETH', side: 'bid', size, leverage: 2, price, postOnly: true });
    console.log(`        order ${key}`);
    assert.ok(key.startsWith('0x') && v.working(key));
    assert.equal(v.quote(), null);
  });
  await check('amend it to 45% of the oracle price', async () => {
    await v.amendOrder(key, { price: Number((mark * 0.45).toFixed(2)) });
    assert.ok(v.working(key));
  });
  await check('cancel it', async () => {
    await v.cancelOrder(key);
    assert.equal(v.working(key), false);
    await sleep(5_000);
    assert.equal(v.working(key), false, 'listed again after the cancel');
  });
  await check('setQuote is refused', () => assert.rejects(v.setQuote(), (e) => e instanceof VenueError && e.code === 'rejected'));
  console.log(`        ${v.actionsLeft()} subaccount actions left`);
  v.close();
}

driver.feed.stop();
console.log(failures ? `\n${failures} check(s) FAILED` : '\nall checks passed');
process.exit(failures ? 1 : 0);

/**
 * Testnet setup through GMX's classic SubaccountRouter, sent by the main wallet itself: add the subaccount, allow 20
 * more order actions, valid one day; and approve USDC.SG to GMX's router for collateral and relay fees.
 */
async function approve(mainKey: Hex, mainAccount: string, sub: string): Promise<void> {
  const main = privateKeyToAccount(mainKey);
  assert.equal(main.address.toLowerCase(), mainAccount.toLowerCase(), 'GMX_TEST_MAIN_KEY is not GMX_TEST_ACCOUNT\'s key');
  const transport = http(cfg.rpcUrl);
  const pub = createPublicClient({ chain: arbitrumSepolia, transport });
  const wallet = createWalletClient({ account: main, chain: arbitrumSepolia, transport });
  const abi = parseAbi([
    'function multicall(bytes[] data) payable returns (bytes[] results)',
    'function addSubaccount(address subaccount) payable',
    'function setMaxAllowedSubaccountActionCount(address subaccount, bytes32 actionType, uint256 maxAllowedCount) payable',
    'function setSubaccountExpiresAt(address subaccount, bytes32 actionType, uint256 expiresAt) payable',
  ]);
  const state = await viemChain(cfg.chainId, cfg.rpcUrl).subaccount(main.address, sub);
  const action = SUBACCOUNT_ORDER_ACTION as Hex;
  const calls = [
    ...(state.listed ? [] : [encodeFunctionData({ abi, functionName: 'addSubaccount', args: [sub as Address] })]),
    encodeFunctionData({ abi, functionName: 'setMaxAllowedSubaccountActionCount', args: [sub as Address, action, state.used + 20n] }),
    encodeFunctionData({ abi, functionName: 'setSubaccountExpiresAt', args: [sub as Address, action, BigInt(Math.floor(Date.now() / 1000) + 86_400)] }),
  ];
  const tx = await wallet.writeContract({ address: getContract(cfg.chainId as never, 'SubaccountRouter') as Address, abi, functionName: 'multicall', args: [calls] });
  assert.equal((await pub.waitForTransactionReceipt({ hash: tx })).status, 'success');
  const usdc = '0x3253a335E7bFfB4790Aa4C25C4250d206E9b9773'; // USDC.SG, GMX's Arbitrum Sepolia collateral
  const router = getContract(cfg.chainId as never, 'SyntheticsRouter') as Address;
  if ((await pub.readContract({ address: usdc, abi: erc20Abi, functionName: 'allowance', args: [main.address, router] })) === 0n) {
    const ok = await wallet.writeContract({ address: usdc, abi: erc20Abi, functionName: 'approve', args: [router, 2n ** 256n - 1n] });
    assert.equal((await pub.waitForTransactionReceipt({ hash: ok })).status, 'success');
  }
}
