// The signer adapter passes every argument in the order Lighter documents for the WASM globals
// (docs: reference/wasm-signer). The order is checked against the TypeScript quickstart's own SignCreateOrder and
// SignCancelOrder calls. Signatures themselves come from Lighter's signer and are not reproduced here.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { loadWasmSigner, ORDER_TYPE, signerFromEnv, TIF, wasmSigner, type WasmGlobals } from './signer';

afterEach(() => vi.unstubAllEnvs());

function fakeGlobals() {
  const calls: [string, unknown[]][] = [];
  const tx = (name: string) => (...args: unknown[]) => (calls.push([name, args]), { txType: 14, txInfo: '{"x":1}', txHash: `h-${name}` });
  const g: WasmGlobals = {
    CreateClient: (...args) => (calls.push(['CreateClient', args]), {}),
    CreateAuthToken: (...args) => (calls.push(['CreateAuthToken', args]), { authToken: 'tok' }),
    SignCreateOrder: tx('SignCreateOrder'),
    SignModifyOrder: tx('SignModifyOrder'),
    SignCancelOrder: tx('SignCancelOrder'),
    SignCancelAllOrders: tx('SignCancelAllOrders'),
  };
  return { g, calls };
}

it('SignCreateOrder gets the quickstart arguments, in order', () => {
  const { g, calls } = fakeGlobals();
  const s = wasmSigner(g);
  // The quickstart's order: 0.01 ETH (size_decimals 4) at $1,000 (price_decimals 2), a GTT limit buy.
  const tx = s.signCreateOrder({
    marketIndex: 0, clientOrderIndex: 1234, baseAmount: 100, price: 100000, isAsk: false, orderType: ORDER_TYPE.LIMIT,
    timeInForce: TIF.GTT, reduceOnly: false, triggerPrice: 0, orderExpiry: 1_800_000_000_000,
  }, 77, 4, 123);
  assert.deepEqual(tx, { txType: 14, txInfo: '{"x":1}', txHash: 'h-SignCreateOrder' });
  assert.deepEqual(calls[0], ['SignCreateOrder', [
    0, 1234, 100, 100000, // marketIndex, clientOrderIndex, baseAmount, price
    0, 0, 1, // isAsk 0 = buy, orderType limit, timeInForce good-till-time
    0, 0, // reduceOnly, triggerPrice
    1_800_000_000_000, // orderExpiry
    0, 0, 0, // integrator fields
    0, 0, // self-trade modes
    0, 77, // skipNonce (strict), nonce
    4, 123, // apiKeyIndex, accountIndex
  ]]);
  s.signCreateOrder({ marketIndex: 1, clientOrderIndex: 5, baseAmount: 7, price: 9, isAsk: true, orderType: ORDER_TYPE.STOP_LOSS, timeInForce: TIF.IOC, reduceOnly: true, triggerPrice: 11, orderExpiry: 13 }, 1, 4, 123);
  assert.deepEqual(calls[1][1].slice(0, 10), [1, 5, 7, 9, 1, 2, 0, 1, 11, 13]);
});

it('modify, cancel and per-market cancel-all follow the documented argument lists', () => {
  const { g, calls } = fakeGlobals();
  const s = wasmSigner(g);
  s.signModifyOrder({ marketIndex: 2, orderIndex: 281476612587355, baseAmount: 50, price: 60, triggerPrice: 0 }, 8, 4, 123);
  // marketIndex, index, baseAmount, price, triggerPrice, integrator x3, self-trade x2, skipNonce, nonce, orderVersion, apiKeyIndex, accountIndex
  assert.deepEqual(calls[0][1], [2, 281476612587355, 50, 60, 0, 0, 0, 0, 0, 0, 0, 8, 0, 4, 123]);
  s.signCancelOrder(2, 281476612587355, 9, 4, 123);
  assert.deepEqual(calls[1][1], [2, 281476612587355, 0, 9, 4, 123]); // the quickstart's SignCancelOrder(market, index, 0, nonce, key, account)
  s.signCancelMarketOrders(2, 10, 4, 123);
  assert.deepEqual(calls[2][1], [0, 0, 2, 0, 10, 4, 123]); // immediate, no time, this market only
  s.createClient('0xkey', 304, 4, 123);
  assert.deepEqual(calls[3], ['CreateClient', ['', '0xkey', 304, 4, 123]]); // empty URL: the signer stays off the network
  assert.equal(s.createAuthToken(1_800_000_000, 4, 123), 'tok');
  assert.deepEqual(calls[4][1], [1_800_000_000, 4, 123]);
});

it("turns the signer's { error } results into exceptions", () => {
  const { g } = fakeGlobals();
  g.SignCreateOrder = () => ({ error: 'invalid price' });
  g.CreateClient = () => ({ error: 'invalid private key' });
  g.CreateAuthToken = () => ({ error: 'no client' });
  const s = wasmSigner(g);
  assert.throws(() => s.signCreateOrder({ marketIndex: 0, clientOrderIndex: 1, baseAmount: 1, price: 0, isAsk: false, orderType: 0, timeInForce: 2, reduceOnly: false, triggerPrice: 0, orderExpiry: 0 }, 1, 4, 1), /invalid price/);
  assert.throws(() => s.createClient('x', 304, 4, 1), /invalid private key/);
  assert.throws(() => s.createAuthToken(0, 4, 1), /no client/);
});

it('without LIGHTER_SIGNER_WASM, or with a wrong path, the signer is refused with the reason', async () => {
  vi.stubEnv('LIGHTER_SIGNER_WASM', '');
  await assert.rejects(signerFromEnv(), /not installed on this server[\s\S]*LIGHTER_SIGNER_WASM[\s\S]*README/);
  vi.stubEnv('LIGHTER_SIGNER_WASM', '/nonexistent/lighter-signer.wasm');
  await assert.rejects(signerFromEnv(), /could not be loaded: LIGHTER_SIGNER_WASM points at \/nonexistent/);
  await assert.rejects(loadWasmSigner(new URL('./fixtures/feeTiers.json', import.meta.url).pathname), /wasm_exec\.js is missing/);
});
