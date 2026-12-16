import { describe, expect, it } from 'vitest';
import { floatToWire, hlPrice, hlSize, msgpack, signL1 } from './hl-sign';

// Vectors from hyperliquid-python-sdk tests/signing_test.py: the same key, action and nonce must give the same signature.
const KEY = '0x0123456789012345678901234567890123456789012345678901234567890123';

describe('Hyperliquid signing', () => {
  it('signs an L1 action like the Python SDK', async () => {
    const action = { type: 'dummy', num: 100_000_000_000 }; // float_to_int_for_hashing(1000)
    expect(await signL1(KEY, action, 0, true)).toEqual({
      r: '0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298',
      s: '0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8',
      v: 27,
    });
    expect(await signL1(KEY, action, 0, false)).toEqual({
      r: '0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510',
      s: '0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613',
      v: 28,
    });
  });

  it('signs an order like the Python SDK', async () => {
    const action = { type: 'order', orders: [{ a: 1, b: true, p: '100', s: '100', r: false, t: { limit: { tif: 'Gtc' } } }], grouping: 'na' };
    expect(await signL1(KEY, action, 0, true)).toEqual({
      r: '0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e',
      s: '0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e',
      v: 28,
    });
  });

  it('packs ints in their smallest form', () => {
    expect([...msgpack(5)]).toEqual([5]);
    expect([...msgpack(200)]).toEqual([0xcc, 200]);
    expect([...msgpack(-1)]).toEqual([0xff]);
    expect([...msgpack(100_000_000_000)].slice(0, 1)).toEqual([0xcf]);
    expect([...msgpack({ a: true })]).toEqual([0x81, 0xa1, 0x61, 0xc3]);
  });

  it('writes numbers and prices the way the exchange accepts them', () => {
    expect(floatToWire(100)).toBe('100');
    expect(floatToWire(0.1 + 0.2)).toBe('0.3');
    expect(floatToWire(1234.5)).toBe('1234.5');
    // BTC (5 size decimals): one price decimal at most, five significant figures.
    expect(hlPrice(97123.456, 5, true)).toBe(97124);
    expect(hlPrice(3456.789, 4, false)).toBe(3456.7);
    expect(hlPrice(0.0123456, 0, true)).toBe(0.012346);
    expect(hlSize(0.123456, 4)).toBe(0.1234);
  });
});
