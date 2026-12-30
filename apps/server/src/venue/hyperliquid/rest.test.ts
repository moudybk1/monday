// Signing, the order wire and error mapping, offline. Signature vectors are hyperliquid-python-sdk's
// tests/signing_test.py: same key, action, nonce and vault must give the same r, s, v.

import { describe, expect, it } from 'vitest';
import { aggressivePx, cloidKind, errorCode, newCloid, nextNonce, orderGone, orderWire, passivePx, signAction, tickAt, type Action } from './rest';

const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123';
const order = (wire: Action): Action => ({ type: 'order', orders: [wire], grouping: 'na' });

describe('signAction matches the Python SDK', () => {
  it('a plain L1 action, mainnet and testnet', async () => {
    const action = { type: 'dummy', num: 100_000_000_000 }; // float_to_int_for_hashing(1000)
    expect(await signAction(KEY, action, 0, true, null)).toEqual({
      r: '0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298',
      s: '0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8',
      v: 27,
    });
    expect(await signAction(KEY, action, 0, false, null)).toEqual({
      r: '0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510',
      s: '0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613',
      v: 28,
    });
  });

  it('with a vault (a sub-account traded through vaultAddress)', async () => {
    const action = { type: 'dummy', num: 100_000_000_000 };
    const vault = '0x1719884eb866cb12b2287399b15f7db5e7d775ea';
    expect(await signAction(KEY, action, 0, true, vault)).toEqual({
      r: '0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239',
      s: '0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c',
      v: 28,
    });
    expect(await signAction(KEY, action, 0, false, vault)).toEqual({
      r: '0xe281d2fb5c6e25ca01601f878e4d69c965bb598b88fac58e475dd1f5e56c362b',
      s: '0x7ddad27e9a238d045c035bc606349d075d5c5cd00a6cd1da23ab5c39d4ef0f60',
      v: 27,
    });
  });

  it('an order built by orderWire, with a cloid', async () => {
    const wire = orderWire(1, true, 100, 100, false, { limit: { tif: 'Gtc' } }, '0x00000000000000000000000000000001');
    expect(Object.keys(wire)).toEqual(['a', 'b', 'p', 's', 'r', 't', 'c']); // key order is part of the hash
    expect(await signAction(KEY, order(wire), 0, true, null)).toEqual({
      r: '0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3',
      s: '0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da',
      v: 27,
    });
    expect(await signAction(KEY, order(wire), 0, false, null)).toEqual({
      r: '0xeba0664bed2676fc4e5a743bf89e5c7501aa6d870bdb9446e122c9466c5cd16d',
      s: '0x7f3e74825c9114bc59086f1eebea2928c190fdfbfde144827cb02b85bbe90988',
      v: 28,
    });
  });

  it('a stop (trigger) order without a cloid: no `c` key at all, as the SDK sends it', async () => {
    const wire = orderWire(1, true, 100, 100, false, { trigger: { isMarket: true, triggerPx: '103', tpsl: 'sl' } }, null);
    expect(Object.keys(wire)).toEqual(['a', 'b', 'p', 's', 'r', 't']);
    expect(await signAction(KEY, order(wire), 0, true, null)).toEqual({
      r: '0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9',
      s: '0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405',
      v: 27,
    });
  });

  it('scheduleCancel', async () => {
    expect(await signAction(KEY, { type: 'scheduleCancel' }, 0, true, null)).toEqual({
      r: '0x6cdfb286702f5917e76cd9b3b8bf678fcc49aec194c02a73e6d4f16891195df9',
      s: '0x6557ac307fa05d25b8d61f21fb8a938e703b3d9bf575f6717ba21ec61261b2a0',
      v: 27,
    });
  });
});

describe('order wire and prices', () => {
  it('nonces never repeat for a signer, even within one millisecond', () => {
    const a = nextNonce('0xabc', 1_000), b = nextNonce('0xabc', 1_000), c = nextNonce('0xdef', 1_000);
    expect([a, b, c]).toEqual([1_000, 1_001, 1_000]);
    expect(nextNonce('0xabc', 5_000)).toBe(5_000); // fast-forwards to the clock
  });

  it('cloids carry Flume\'s tag and the order\'s kind', () => {
    const q = newCloid('quote'), p = newCloid('plan');
    expect(q).toMatch(/^0xf10e01[0-9a-f]{26}$/);
    expect(p).toMatch(/^0xf10e02[0-9a-f]{26}$/);
    expect([cloidKind(q), cloidKind(p), cloidKind('0x00000000000000000000000000000001'), cloidKind(null)]).toEqual(['quote', 'plan', null, null]);
    expect(cloidKind(q.toUpperCase().replace('0X', '0x'))).toBe('quote');
  });

  it('the tick follows five significant figures and 6 - szDecimals decimals', () => {
    expect(tickAt(44_918, 5)).toBe(1); // BTC
    expect(tickAt(123_456, 5)).toBe(1); // integers are always allowed
    expect(tickAt(1_389.6, 4)).toBe(0.1); // ETH
    expect(tickAt(999.5, 4)).toBe(0.01); // ETH under 1,000: capped by 6 - 4 decimals
    expect(tickAt(25.27, 2)).toBe(0.001); // VVV
    expect(tickAt(0.003, 0)).toBe(0.000001); // PUMP
    expect(tickAt(2.43, 0)).toBe(0.0001); // LIT: exactly, no float residue
  });

  it('a resting quote rounds away from the touch, a taking limit towards it', () => {
    expect(passivePx(1389.66, 4, true)).toBe(1389.6); // bid down
    expect(passivePx(1389.61, 4, false)).toBe(1389.7); // ask up
    expect(aggressivePx(1389.61, 4, true)).toBe(1389.7); // buy limit up
    expect(aggressivePx(1389.69, 4, false)).toBe(1389.6); // sell limit down
  });
});

describe('error mapping', () => {
  it('reads Hyperliquid\'s prose', () => {
    expect(errorCode('Post only order would have immediately matched, bbo was 44918.0@44919.0')).toBe('crosses_book');
    expect(errorCode('User or API Wallet 0x0123456789abcdef0123456789abcdef01234567 does not exist.')).toBe('revoked');
    expect(errorCode('Must deposit before performing actions. User: 0xabc')).toBe('no_account');
    expect(errorCode('Too many cumulative requests sent (10001 > 10000) for cumulative volume traded $0.00.')).toBe('rate_limited');
    expect(errorCode('Insufficient margin to place order.')).toBe('rejected');
    expect(errorCode('Order must have minimum value of $10.')).toBe('rejected');
    expect(orderGone('Order was never placed, already canceled, or filled.')).toBe(true);
    expect(orderGone('Cannot modify canceled or filled order')).toBe(true);
    expect(orderGone('Insufficient margin to place order.')).toBe(false);
  });
});
