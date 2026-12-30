// Offline checks of the REST layer: signing against reference vectors, query encoding, the market context parsed from
// real exchangeInfo, wire formatting, error mapping, and the signed client's request shape.

import assert from 'node:assert/strict';
import { symId } from '@monday/core';
import { afterEach, it, vi } from 'vitest';
import { recoverTypedDataAddress } from 'viem';
import { EXCHANGE_INFO, FUNDING_INFO } from './fixtures';
import { ASTER, AsterClient, AsterError, AsterSigner, encodeQuery, errorOf, nextNonce, normalizeKey, parseContext, priceStr, qtyStr } from './rest';

// The demo agent of Aster's General Info page (futures-v3/general-info): user, signer and the signer's private key.
const USER = '0x63DD5aCC6b1aa0f563956C0e534DD30B6dcF7C4e';
const SIGNER = '0x21cF8Ae13Bb72632562c6Fff438652Ba1a151bb0';
const KEY = '0x4fd0a42218f3eae43a6ce26d22544e986139a01e5b34a62db53757ffca81bae1';
const ORDER = { symbol: 'BTCUSDT', side: 'BUY', type: 'LIMIT', timeInForce: 'GTX', quantity: '0.001', price: '40000.0' };

afterEach(() => vi.unstubAllGlobals());

it('signs the query string as Aster\'s official JS demo does (ethers v6 signTypedData, same inputs)', async () => {
  const main = new AsterSigner(ASTER.mainnet, USER, KEY);
  assert.equal(main.address, SIGNER); // the documented key really is the documented signer
  const signed = await main.sign(ORDER, 1797472000000000);
  const msg = `symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTX&quantity=0.001&price=40000.0&nonce=1797472000000000&user=${USER}&signer=${SIGNER}`;
  // Reference signatures from ethers 6.17 `Wallet.signTypedData({name:'AsterSignTransaction',version:'1',chainId,
  // verifyingContract:ZeroAddress}, {Message:[{name:'msg',type:'string'}]}, {msg})`, as futures-v3-demo/utils.js calls it.
  assert.equal(signed, `${msg}&signature=0x70701d37f468df0af48b11878d51b96d03847265e19aa3c80039111967e57dde2e21e1e01a56083d2fa2fa8f7219e807c11670c3e55af0878d58c7d0e691f1021c`);
  const test = await new AsterSigner(ASTER.testnet, USER, KEY).sign(ORDER, 1797472000000000);
  assert.equal(test.split('&signature=')[1], '0x253c39c7f018754bfd2ca440df79c84d3552ca8a6eeb4cf96d1cbf93541a21b922f45cceb1565c193c8ec22041ace525338989e15d8b4f318884d4e9b6f56bc91b');
  // A JSON-ish value is signed URL-encoded, as it is sent.
  const list = await main.sign({ symbol: 'BTCUSDT', orderIdList: '[1,2]' }, 1797472000000001);
  assert.ok(list.startsWith('symbol=BTCUSDT&orderIdList=%5B1%2C2%5D&nonce=1797472000000001&'));
  assert.equal(list.split('&signature=')[1], '0x0afb07251eb0f153de5be561a482bd754a7dd4300a4e6486a59268f4615b2bba57620f50fe060787fe5aacda14697074603889a62aca667acacc7d9bd58839aa1b');
  // And the signature recovers to the signer over the EIP-712 domain Aster names.
  const signature = signed.split('&signature=')[1] as `0x${string}`;
  const recovered = await recoverTypedDataAddress({
    domain: { name: 'AsterSignTransaction', version: '1', chainId: 1666, verifyingContract: '0x0000000000000000000000000000000000000000' },
    types: { Message: [{ name: 'msg', type: 'string' }] }, primaryType: 'Message', message: { msg }, signature,
  });
  assert.equal(recovered, SIGNER);
});

it('encodes like Python quote_plus, in insertion order, skipping undefined', () => {
  assert.equal(encodeQuery({ a: 'x y', b: "!'()*~-_.", c: undefined, d: 3, e: true }), "a=x%20y&b=%21%27%28%29%2A~-_.&d=3&e=true");
});

it('nonces are microseconds and strictly increasing, even within one millisecond', () => {
  const a = nextNonce(1_800_000_000_000);
  const b = nextNonce(1_800_000_000_000);
  assert.ok(b > a && String(a).length === 16);
});

it('accepts the agent key with or without 0x, nothing else', () => {
  assert.equal(normalizeKey(KEY.slice(2).toUpperCase()), KEY);
  assert.equal(normalizeKey(` ${KEY} `), KEY);
  assert.equal(normalizeKey('0x1234'), null);
  assert.equal(normalizeKey(USER), null);
});

it('reads every trading USDT perpetual from real exchangeInfo and fundingInfo, core or not', () => {
  const ctx = parseContext(EXCHANGE_INFO, FUNDING_INFO);
  assert.deepEqual([...ctx.bySymbol.keys()].sort(), ['BTCUSDT', 'DOGEUSDT', 'MONUSDT', 'PUMPUSDT']); // not BTCUSD1: BTC is BTCUSDT
  assert.deepEqual(Object.keys(ctx.markets).sort(), ['BTC', 'DOGE', 'MON', 'PUMP']);
  assert.deepEqual([...ctx.stable].sort(), ['USD1', 'USDC', 'USDT']);
  const btc = ctx.markets.BTC!;
  assert.deepEqual(btc.spec, { sym: 'BTC', marketId: symId('BTC'), priceTick: 0.1, sizeStep: 0.001, makerFeeBps: 0, takerFeeBps: 4, maxLeverage: 20, maintLeverage: 40, fundingIntervalSec: 28_800, minNotionalUsd: 5 });
  assert.deepEqual([btc.priceDp, btc.qtyDp, btc.minQty, btc.marketMaxQty, btc.minNotional, btc.pctUp, btc.pctDown], [1, 3, 0.001, 120, 5, 1.02, 0.98]);
  const mon = ctx.markets.MON!;
  assert.deepEqual([mon.spec.priceTick, mon.priceDp, mon.spec.sizeStep, mon.qtyDp, mon.spec.fundingIntervalSec, mon.spec.maxLeverage], [0.00001, 5, 1, 0, 14_400, 5]);
  assert.deepEqual([ctx.markets.PUMP!.priceDp, ctx.markets.PUMP!.spec.maxLeverage], [6, 2]);
  // DOGE is no core market: listed all the same, with an id of its own.
  const doge = ctx.markets.DOGE!;
  assert.deepEqual([doge.symbol, doge.spec.marketId, doge.spec.priceTick, doge.priceDp, doge.spec.sizeStep, doge.qtyDp, doge.spec.fundingIntervalSec, doge.spec.maxLeverage], ['DOGEUSDT', symId('DOGE'), 0.00001, 5, 1, 0, 28_800, 20]);
  assert.equal(new Set(Object.values(ctx.markets).map((m) => m!.spec.marketId)).size, 4);
  // Not trading, not a perpetual, or not named `${base}USDT`: left out.
  const row = EXCHANGE_INFO.symbols.find((x) => x.symbol === 'DOGEUSDT')!;
  const other = parseContext({ ...EXCHANGE_INFO, symbols: [
    { ...row, symbol: 'AUSDT', baseAsset: 'A', status: 'SETTLING' },
    { ...row, symbol: 'BUSDT_260327', baseAsset: 'B', contractType: 'CURRENT_QUARTER' },
    { ...row, symbol: 'CUSDTX', baseAsset: 'C' },
    { ...row, symbol: '1000SHIBUSDT', baseAsset: '1000SHIB' },
  ] }, FUNDING_INFO);
  assert.deepEqual(Object.keys(other.markets), ['1000SHIB']);
  // A row Aster fills oddly is skipped, not the list: testnet lists some funding intervals as 0.
  const odd = parseContext({ ...EXCHANGE_INFO, symbols: [...EXCHANGE_INFO.symbols, { symbol: 'ETHUSDT' }] }, [...FUNDING_INFO.filter((f) => f.symbol !== 'MONUSDT'), { symbol: 'MONUSDT', fundingIntervalHours: 0 }]);
  assert.deepEqual([odd.bySymbol.size, odd.markets.MON!.spec.fundingIntervalSec], [4, 28_800]); // the 8 h default
});

it('formats prices and sizes on the tick and step', () => {
  const ctx = parseContext(EXCHANGE_INFO, FUNDING_INFO);
  const btc = ctx.markets.BTC!, pump = ctx.markets.PUMP!, doge = ctx.markets.DOGE!;
  assert.equal(priceStr(btc, 45099.149), '45099.1');
  assert.equal(priceStr(btc, 45099.15, 'down'), '45099.1');
  assert.equal(priceStr(btc, 45099.11, 'up'), '45099.2');
  assert.equal(priceStr(btc, 45099.1, 'up'), '45099.1'); // already on the tick
  assert.equal(priceStr(pump, 0.0021234567), '0.002123');
  assert.equal(qtyStr(btc, 0.30000000000000004), '0.300');
  assert.equal(qtyStr(btc, 0.0019, 'down'), '0.001');
  assert.equal(qtyStr(pump, 2_000.6), '2001');
  assert.equal(qtyStr(btc, -0.25), '-0.250');
  // A market beyond the core, from its own filters.
  assert.equal(priceStr(doge, 0.132546), '0.13255');
  assert.equal(priceStr(doge, 0.132546, 'down'), '0.13254');
  assert.equal(qtyStr(doge, 1234.7, 'down'), '1234');
});

it('maps Aster errors to Flume\'s codes', () => {
  const code = (status: number, body: object | null) => errorOf(status, body, 'POST /fapi/v3/order').code;
  assert.equal(code(400, { code: -5050, msg: 'This function can only be used after deposit' }), 'no_account');
  assert.equal(code(400, { code: -1000, msg: 'No agent found' }), 'bad_signature'); // seen live for an unapproved signer
  assert.equal(code(400, { code: -1022, msg: 'Signature for this request is not valid.' }), 'bad_signature');
  assert.equal(code(400, { code: -1011, msg: 'This IP cannot access this route.' }), 'bad_signature');
  assert.equal(code(429, { code: -1003, msg: 'Too many requests' }), 'rate_limited');
  assert.equal(code(418, null), 'rate_limited');
  assert.equal(code(403, null), 'rate_limited'); // the WAF
  assert.equal(code(400, { code: -5022, msg: 'Post Only order will be rejected' }), 'crosses_book');
  assert.equal(code(503, null), 'disconnected');
  assert.equal(code(400, { code: -1007, msg: 'Timeout waiting for response from backend server.' }), 'disconnected');
  assert.equal(code(400, { code: -2019, msg: 'Margin is insufficient.' }), 'rejected');
  assert.equal(code(400, { code: -1000, msg: 'An unknown error occured while processing the request.' }), 'rejected');
  const gone = errorOf(400, { code: -2011, msg: 'Unknown order sent.' }, 'DELETE /fapi/v3/order');
  assert.ok(gone instanceof AsterError && gone.code === 'rejected' && gone.apiCode === -2011 && gone.message.includes('Unknown order sent.'));
});

it('signed client: GET in the URL, POST as a form body, a refused nonce signed again once, {code:<0} at 200 is an error', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const replies = [
    new Response('[]', { status: 200 }),
    new Response(JSON.stringify({ code: -4225, msg: 'Nonce Expired' }), { status: 400 }),
    new Response(JSON.stringify({ orderId: 7, status: 'NEW' }), { status: 200 }),
    new Response(JSON.stringify({ code: -2019, msg: 'Margin is insufficient.' }), { status: 200 }),
  ];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => (calls.push({ url, init }), replies.shift()!)));
  const c = new AsterClient(ASTER.testnet, new AsterSigner(ASTER.testnet, USER, KEY));
  assert.deepEqual(await c.call('GET', '/fapi/v3/openOrders', { symbol: 'BTCUSDT' }), []);
  assert.match(calls[0].url, /^https:\/\/fapi\.asterdex-testnet\.com\/fapi\/v3\/openOrders\?symbol=BTCUSDT&nonce=\d{16}&user=0x63DD.*&signer=0x21cF.*&signature=0x[0-9a-f]{130}$/);
  assert.equal(calls[0].init.body, undefined);
  assert.deepEqual(await c.call('POST', '/fapi/v3/order', ORDER), { orderId: 7, status: 'NEW' });
  assert.equal(calls[1].url, 'https://fapi.asterdex-testnet.com/fapi/v3/order');
  assert.equal((calls[1].init.headers as Record<string, string>)['content-type'], 'application/x-www-form-urlencoded');
  const nonce = (i: number) => String(calls[i].init.body).match(/nonce=(\d+)/)![1];
  assert.ok(BigInt(nonce(2)) > BigInt(nonce(1))); // the retry carries a fresh nonce
  await assert.rejects(c.call('POST', '/fapi/v3/order', ORDER), (e) => e instanceof AsterError && e.code === 'rejected' && e.apiCode === -2019);
  assert.equal(c.sent, 4);
});
