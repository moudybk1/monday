// Offline checks of the chain side: signing (against the official client's published test key, verified with
// node:crypto over a SignDoc built by hand), order messages, the indexer's order ids (against real ones), the
// authenticator check, and the node's error codes.

import assert from 'node:assert/strict';
import { createHash, createPublicKey, verify } from 'node:crypto';
import { MsgBatchCancel, MsgCancelOrder, MsgPlaceOrder, Order_ConditionType, Order_TimeInForce, tradingKeyUtils } from '@dydxprotocol/v4-client-js';
import { describe, expect, it } from 'vitest';
import { VenueError } from '../types';
import {
  batchCancelMsg, cancelMsg, checkAuthenticator, CONDITIONAL, isGone, LONG_TERM, orderUuid, paramsFrom, placeMsg, serializableInt, SHORT_TERM, signTx, subaccountUuid,
  txError, walletFrom,
} from './chain';
import orders from './fixtures/orders.json';

// Published with the official client (v4-client-js examples/constants.ts): a key with no real funds' meaning here.
const TEST_KEY = 'e92a6595c934c991d3b3e987ea9b3125bf61a076deab3a9cb519787b7b3e8d77';
const TEST_ADDRESS = 'dydx14zzueazeh0hj67cghhf9jypslcf9sh2n5k6art';
const OWNER = 'dydx1fxu2ndxwju2evh28js0cflkxn5wxzvlhw4gec5';
// The signed order below, hashed: a regression vector (its signature is checked independently in the same test).
const GOLDEN_TX_SHA256 = '7b7dc9571b081835db6703ec1232a8f05b48526f2582aa8e15b0ba15487bc2ea';

// ---- a minimal protobuf reader / writer, independent of the client's codecs ----

function fields(buf: Uint8Array): Map<number, (bigint | Uint8Array)[]> {
  const out = new Map<number, (bigint | Uint8Array)[]>();
  let i = 0;
  const varint = () => {
    let x = 0n, s = 0n;
    for (;;) {
      const b = buf[i++];
      x |= BigInt(b & 0x7f) << s;
      if (b < 0x80) return x;
      s += 7n;
    }
  };
  while (i < buf.length) {
    const tag = Number(varint());
    let v: bigint | Uint8Array;
    if ((tag & 7) === 0) v = varint();
    else if ((tag & 7) === 2) {
      const n = Number(varint());
      v = buf.subarray(i, i + n);
      i += n;
    } else throw new Error(`wire type ${tag & 7}`);
    out.set(tag >> 3, [...(out.get(tag >> 3) ?? []), v]);
  }
  return out;
}
const one = (m: Map<number, (bigint | Uint8Array)[]>, f: number) => m.get(f)?.[0] as Uint8Array;
const varintBytes = (n: bigint) => {
  const out: number[] = [];
  do {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if (n) b |= 0x80;
    out.push(b);
  } while (n);
  return Buffer.from(out);
};
const bytesField = (f: number, b: Uint8Array) => Buffer.concat([varintBytes(BigInt((f << 3) | 2)), varintBytes(BigInt(b.length)), b]);
/** cosmos.tx.v1beta1.SignDoc: body_bytes = 1, auth_info_bytes = 2, chain_id = 3, account_number = 4. */
const signDoc = (body: Uint8Array, authInfo: Uint8Array, chainId: string, accountNumber: number) =>
  Buffer.concat([bytesField(1, body), bytesField(2, authInfo), bytesField(3, Buffer.from(chainId)), varintBytes(BigInt(4 << 3)), varintBytes(BigInt(accountNumber))]);

const order = {
  clobPairId: 0, clientId: 123456789, flags: SHORT_TERM as typeof SHORT_TERM, buy: true, quantums: 1_000_000n, subticks: 4_488_300_000n,
  gtb: 118_307_975, tif: 'post' as const, reduceOnly: false, clientMetadata: 0,
};

describe('signing', () => {
  it('derives the official client\'s published address from its test key', async () => {
    const w = await walletFrom(`0x${TEST_KEY.toUpperCase()}`);
    assert.equal(w.address, TEST_ADDRESS);
    await assert.rejects(walletFrom('not a key'), (e) => e instanceof VenueError && e.code === 'bad_signature');
    await assert.rejects(walletFrom('00'.repeat(32)), (e) => e instanceof VenueError && e.code === 'bad_signature'); // off the curve
  });

  it('signs for the owner through the authenticator, deterministically, with a signature node:crypto verifies', async () => {
    const wallet = await walletFrom(TEST_KEY);
    const signer = { wallet, accountNumber: 7, chainId: 'dydx-testnet-4', authenticatorId: '5' };
    const tx = await signTx(signer, [placeMsg(OWNER, 0, order)], 1_700_000_000_000);
    assert.deepEqual(await signTx(signer, [placeMsg(OWNER, 0, order)], 1_700_000_000_000), tx); // RFC 6979

    const raw = fields(tx);
    const [body, authInfo, sig] = [one(raw, 1), one(raw, 2), one(raw, 3)];
    const b = fields(body);
    const msg = fields(one(b, 1));
    assert.equal(Buffer.from(one(msg, 1)).toString(), '/dydxprotocol.clob.MsgPlaceOrder');
    const decoded = MsgPlaceOrder.decode(one(msg, 2)).order!;
    assert.equal(decoded.orderId!.subaccountId!.owner, OWNER); // the owner's order, not the key's address
    assert.equal(decoded.goodTilBlock, order.gtb);
    // non_critical_extension_options (field 2047): TxExtension { selected_authenticators: [5] }, packed.
    const ext = fields(one(b, 2047));
    assert.equal(Buffer.from(one(ext, 1)).toString(), '/dydxprotocol.accountplus.TxExtension');
    assert.deepEqual([...one(fields(one(ext, 2)), 1)], [5]);

    // AuthInfo: the key's public key, the timestamp nonce as sequence, no fee (order messages are free).
    const ai = fields(authInfo);
    const signerInfo = fields(one(ai, 1));
    const pk = fields(one(signerInfo, 1));
    assert.equal(Buffer.from(one(pk, 1)).toString(), '/cosmos.crypto.secp256k1.PubKey');
    const pubkey = one(fields(one(pk, 2)), 1);
    assert.equal(Buffer.from(pubkey).toString('base64'), wallet.pubKey!.value);
    assert.equal(signerInfo.get(3)![0], 1_700_000_000_000n);
    const fee = fields(one(ai, 2));
    assert.equal(fee.get(1), undefined);
    assert.equal(fee.get(2)![0], 1_000_000n);

    const spki = Buffer.concat([Buffer.from('3036301006072a8648ce3d020106052b8104000a032200', 'hex'), pubkey]);
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    const doc = signDoc(body, authInfo, 'dydx-testnet-4', 7);
    assert.ok(verify('sha256', doc, { key, dsaEncoding: 'ieee-p1363' }, sig));
    assert.ok(!verify('sha256', signDoc(body, authInfo, 'dydx-mainnet-1', 7), { key, dsaEncoding: 'ieee-p1363' }, sig)); // bound to the chain
    // Regression vector for these exact inputs.
    assert.equal(createHash('sha256').update(tx).digest('hex'), GOLDEN_TX_SHA256);
  });
});


describe('order messages', () => {
  it('a post-only short-term bid', () => {
    const o = MsgPlaceOrder.fromPartial(placeMsg(OWNER, 3, order).value).order!;
    assert.deepEqual(o.orderId, { subaccountId: { owner: OWNER, number: 3 }, clientId: 123456789, orderFlags: 0, clobPairId: 0 });
    assert.equal(o.side, 1); // SIDE_BUY
    assert.equal(o.quantums.toString(), '1000000');
    assert.equal(o.subticks.toString(), '4488300000');
    assert.equal(o.goodTilBlock, 118_307_975);
    assert.equal(o.goodTilBlockTime, undefined);
    assert.equal(o.timeInForce, Order_TimeInForce.TIME_IN_FORCE_POST_ONLY);
  });

  it('a reduce-only stop-market sell: conditional, IOC, by time, with its trigger', () => {
    const v = placeMsg(OWNER, 0, { ...order, flags: CONDITIONAL, buy: false, gtb: undefined, gtbt: 1_800_000_000, tif: 'ioc', reduceOnly: true, clientMetadata: 1, condition: { kind: 'stop', triggerSubticks: 4_400_000_000n } }).value;
    const o = MsgPlaceOrder.decode(MsgPlaceOrder.encode(v).finish()).order!; // through the wire
    assert.equal(o.orderId!.orderFlags, 32);
    assert.equal(o.side, 2);
    assert.equal(o.goodTilBlock, undefined);
    assert.equal(o.goodTilBlockTime, 1_800_000_000);
    assert.equal(o.timeInForce, Order_TimeInForce.TIME_IN_FORCE_IOC);
    assert.equal(o.reduceOnly, true);
    assert.equal(o.clientMetadata, 1);
    assert.equal(o.conditionType, Order_ConditionType.CONDITION_TYPE_STOP_LOSS);
    assert.equal(o.conditionalOrderTriggerSubticks.toString(), '4400000000');
  });

  it('cancels: short-term by block, stateful by time, many short-term in one batch per market', () => {
    const c = MsgCancelOrder.fromPartial(cancelMsg(OWNER, 0, { clobPairId: 1, clientId: 9, flags: SHORT_TERM }, { gtb: 100 }).value);
    assert.equal(c.goodTilBlock, 100);
    const s = MsgCancelOrder.fromPartial(cancelMsg(OWNER, 0, { clobPairId: 1, clientId: 9, flags: LONG_TERM }, { gtbt: 1_800_000_000 }).value);
    assert.equal(s.goodTilBlockTime, 1_800_000_000);
    assert.equal(s.goodTilBlock, undefined);
    const b = batchCancelMsg(OWNER, 2, [{ clobPairId: 0, clientId: 1, flags: 0 }, { clobPairId: 1, clientId: 2, flags: 0 }, { clobPairId: 0, clientId: 3, flags: 0 }], 150);
    assert.equal(b.typeUrl, '/dydxprotocol.clob.MsgBatchCancel');
    const d = MsgBatchCancel.decode(MsgBatchCancel.encode(b.value).finish());
    assert.deepEqual(d.shortTermCancels, [{ clobPairId: 0, clientIds: [1, 3] }, { clobPairId: 1, clientIds: [2] }]);
    assert.equal(d.goodTilBlock, 150);
    assert.deepEqual(d.subaccountId, { owner: OWNER, number: 2 });
  });
});

it("computes the indexer's order ids exactly (real orders from the public API)", () => {
  const owner = 'dydx1m3uszhqgn5gs740wqwk8charewc0a609dezndt';
  const sub = subaccountUuid(owner, 0);
  for (const o of orders) {
    assert.equal(sub, o.subaccountId);
    assert.equal(orderUuid(sub, { clientId: Number(o.clientId), clobPairId: Number(o.clobPairId), flags: Number(o.orderFlags) }), o.id);
  }
});

describe('authenticator check (the no-withdraw promise)', async () => {
  const wallet = await walletFrom(TEST_KEY);
  const pub = Buffer.from(wallet.pubKey!.value, 'base64');
  const other = Buffer.from((await walletFrom('11'.repeat(32))).pubKey!.value, 'base64');
  const sub = (type: string, config: Uint8Array | string) => ({ type, config: Buffer.from(config).toString('base64') });
  const compose = (type: string, subs: { type: string; config: string }[]) => ({ id: '9', type, config: Buffer.from(JSON.stringify(subs)) });
  const check = (a: { id: string; type: string; config: Uint8Array }, subaccount = 0) => checkAuthenticator([{ id: '1', type: 'SignatureVerification', config: other }, a], '9', OWNER, pub, subaccount);
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as VenueError).code;
    }
    return 'ok';
  };

  it("accepts the dYdX app's API trading key as the official client builds it", () => {
    const { type, data } = tradingKeyUtils.getAuthorizeNewTradingKeyArguments({ generatedWalletPubKey: wallet.pubKey!.value });
    const a = { id: '9', type, config: data };
    assert.deepEqual(check(a), { clobPairs: null });
    assert.equal(code(() => check(a, 1)), 'rejected'); // its SubaccountFilter is "0"
  });

  it('accepts a comma-separated message filter and reads a market filter', () => {
    const a = compose('AllOf', [sub('SignatureVerification', pub), sub('MessageFilter', '/dydxprotocol.clob.MsgPlaceOrder,/dydxprotocol.clob.MsgCancelOrder'), sub('ClobPairIdFilter', '0,1')]);
    assert.deepEqual(check(a), { clobPairs: new Set([0, 1]) });
  });

  it('refuses anything that could sign more than orders and cancels, or another key', () => {
    const place = sub('MessageFilter', '/dydxprotocol.clob.MsgPlaceOrder');
    const cases: [string, ReturnType<typeof compose> | { id: string; type: string; config: Uint8Array }, string][] = [
      ['a bare key', { id: '9', type: 'SignatureVerification', config: pub }, 'rejected'],
      ['no message filter', compose('AllOf', [sub('SignatureVerification', pub), sub('SubaccountFilter', '0')]), 'rejected'],
      ['a transfer allowed', compose('AllOf', [sub('SignatureVerification', pub), sub('MessageFilter', '/dydxprotocol.clob.MsgPlaceOrder,/dydxprotocol.sending.MsgWithdrawFromSubaccount')]), 'rejected'],
      ['an AnyOf around a filter and a subaccount filter', compose('AllOf', [sub('SignatureVerification', pub), sub('AnyOf', JSON.stringify([place, sub('SubaccountFilter', '0')]))]), 'rejected'],
      ['another key accepted too', compose('AllOf', [sub('SignatureVerification', pub), place, sub('AnyOf', JSON.stringify([place, sub('SignatureVerification', other)]))]), 'rejected'],
      ['a top-level AnyOf', compose('AnyOf', [sub('SignatureVerification', pub), place]), 'rejected'],
      ['an unknown type', compose('AllOf', [sub('SignatureVerification', pub), sub('PartitionedAllOf', '[]')]), 'rejected'],
      ['cancel only', compose('AllOf', [sub('SignatureVerification', pub), sub('MessageFilter', '/dydxprotocol.clob.MsgCancelOrder')]), 'read_only_key'],
      ['a different key', compose('AllOf', [sub('SignatureVerification', other), place]), 'bad_signature'],
      ['a removed authenticator', { id: '8', type: 'AllOf', config: Buffer.from('[]') }, 'bad_signature'],
    ];
    for (const [what, a, want] of cases) expect(code(() => check(a as never)), what).toBe(want);
  });
});

it("maps the node's answers", () => {
  const r = (codespace: string, code: number, log = 'x') => ({ codespace, code, log, hash: '' });
  assert.equal(txError(r('', 0)), null);
  assert.equal(txError(r('sdk', 19)), null); // already in the mempool
  assert.equal(txError(r('clob', 2003))!.code, 'crosses_book');
  assert.equal(txError(r('clob', 5002, 'address dydx1x refills 0.0400 orders per block up to 100'))!.code, 'rate_limited');
  assert.equal(txError(r('clob', 5001))!.code, 'rate_limited');
  assert.equal(txError(r('accountplus', 1))!.code, 'bad_signature');
  assert.equal(txError(r('accountplus', 101))!.code, 'rejected'); // a message the key may not sign
  assert.match(txError(r('clob', 10001))!.message, /equity/);
  assert.equal(txError(r('clob', 9003))!.code, 'rejected');
  assert.ok(isGone(r('clob', 9)) && isGone(r('clob', 3006)) && !isGone(r('clob', 2003)));
});

it('reads fees, the first equity tier and the stateful rate from chain responses', () => {
  // usdTncRequired bytes as the node returned them on 2026-12-17: 0, $20, $100, $1,000, ...
  const tier = (hex: string, limit: number) => ({ usdTncRequired: Buffer.from(hex, 'hex'), limit });
  assert.equal(serializableInt(Buffer.from('0201312d00', 'hex')), 20_000_000n);
  assert.equal(serializableInt(Buffer.from('0305', 'hex')), -5n);
  const p = paramsFrom(
    { params: { tiers: [{ absoluteVolumeRequirement: 1_000_000_000_000, makerFeePpm: 100, takerFeePpm: 450 }, { absoluteVolumeRequirement: 0, makerFeePpm: 100, takerFeePpm: 500 }] } } as never,
    { equityTierLimitConfig: { shortTermOrderEquityTiers: [tier('02', 0), tier('0201312d00', 10), tier('0205f5e100', 20)], statefulOrderEquityTiers: [tier('02', 0), tier('0201312d00', 10)] } } as never,
    { blockRateLimitConfig: { maxStatefulOrdersPerNBlocks: [{ numBlocks: 100, limit: 50 }] } } as never,
  );
  assert.deepEqual(p, { makerFeeBps: 1, takerFeeBps: 5, minDepositUsd: 20, statefulLimits: [[100, 50]] });
});
