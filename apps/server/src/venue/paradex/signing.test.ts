// Signing vectors. Three independent checks: the typed data matches what the official JS SDK builds (Request, Order),
// the hashes equal a by-hand SNIP-12 revision 0 computation (Pedersen chains, which also pins revision 0 over
// Poseidon's revision 1), and fixed vectors computed with the SDK's own starknet.js (8.9.2) stay what they were.

import { buildAuthTypedData, buildOrderTypedData } from '@paradex/sdk/dist/session-auth.js';
import { ec, hash, typedData } from 'starknet';
import { describe, expect, it } from 'vitest';
import { VenueError } from '../types';
import { authHeaders, authTypedData, modifyTypedData, orderTypedData, parseStarkKey, publicKeyOf, quantums, sameFelt, shortString, sign } from './signing';

const CHAIN = 'PRIVATE_SN_PARACLEAR_MAINNET';
const ACCOUNT = '0x129f3dc1b8962d8a87abc692424c78fda963ade0e1cd17bf3d1c26f8d41ee7a'; // the account in Paradex's /auth example
const KEY = '0x1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcd'; // a throwaway key
const ORDER = { market: 'BTC-USD-PERP', side: 'BUY' as const, type: 'LIMIT', size: '0.001', price: '45000.5' };
const TS = 1700000000123;

/** SNIP-12 revision 0 by hand: Pedersen hash chains and starknet_keccak type hashes. */
function rev0Hash(primary: string, fields: [string, string][], domainFields: [string, string][], account: string): string {
  const typeHash = (name: string, fs: [string, string][]) => hash.starknetKeccak(`${name}(${fs.map(([n]) => `${n}:felt`).join(',')})`);
  const struct = (name: string, fs: [string, string][]) => hash.computeHashOnElements([typeHash(name, fs), ...fs.map(([, v]) => BigInt(v))]);
  return hash.computeHashOnElements([BigInt(shortString('StarkNet Message')), struct('StarkNetDomain', domainFields), BigInt(account), struct(primary, fields)]);
}
const DOMAIN: [string, string][] = [['name', shortString('Paradex')], ['chainId', shortString(CHAIN)], ['version', '1']];

describe('encodings', () => {
  it('short strings are ASCII bytes as a felt', () => {
    expect(shortString('BTC-USD-PERP')).toBe('0x4254432d5553442d50455250');
    expect(shortString('')).toBe('0x0');
    expect(() => shortString('x'.repeat(32))).toThrow();
  });

  it('quantums scale by 1e8 exactly, never through a float', () => {
    expect(quantums('0.001')).toBe('100000');
    expect(quantums('45000.5')).toBe('4500050000000');
    expect(quantums('0.0000001')).toBe('10');
    expect(quantums('0.3')).toBe('30000000'); // 0.3 * 1e8 is 29999999.999999996 in floating point
    expect(quantums('120000')).toBe('12000000000000');
    expect(() => quantums('0.000000001')).toThrow(/8 decimals/);
    expect(() => quantums('-1')).toThrow();
    expect(() => quantums('1e5')).toThrow();
  });
});

describe('typed data', () => {
  it('the /auth Request matches the SDK and pins revision 0 (Pedersen)', () => {
    const mine = authTypedData(CHAIN, 1700000000, 1700001800);
    const sdk = buildAuthTypedData(CHAIN, 1700000000, 1700001800);
    expect(mine.types).toEqual(sdk.types);
    expect(mine.primaryType).toBe('Request');
    const h = typedData.getMessageHash(mine, ACCOUNT);
    expect(h).toBe(typedData.getMessageHash(sdk, ACCOUNT));
    // Computed with the SDK's own starknet.js 8.9.2 (identical under 11.14.2).
    expect(h).toBe('0x4034ee55731fd8f55e0461a9ca050b86535269cd8a4e8eca4fd20aef5bee85a');
    expect(sameFelt(h, rev0Hash('Request', [['method', shortString('POST')], ['path', shortString('/v1/auth')], ['body', '0'], ['timestamp', '1700000000'], ['expiration', '1700001800']], DOMAIN, ACCOUNT))).toBe(true);
  });

  it('an Order matches the SDK, by hand and the pinned vector', () => {
    const mine = orderTypedData(CHAIN, ORDER, TS);
    const sdk = buildOrderTypedData(CHAIN, { ...ORDER, type: 'LIMIT', instruction: 'POST_ONLY' }, TS);
    expect(mine.message).toEqual(sdk.message);
    const h = typedData.getMessageHash(mine, ACCOUNT);
    expect(h).toBe('0x6d56921445c7541c341f988655ebf8c2c51ec3ca0831819ee96da10a47927f4');
    const fields: [string, string][] = [['timestamp', String(TS)], ['market', shortString('BTC-USD-PERP')], ['side', '1'], ['orderType', shortString('LIMIT')], ['size', '100000'], ['price', '4500050000000']];
    expect(sameFelt(h, rev0Hash('Order', fields, DOMAIN, ACCOUNT))).toBe(true);
  });

  it('a market order signs price 0, as the SDK does', () => {
    const mine = orderTypedData(CHAIN, { market: 'ETH-USD-PERP', side: 'SELL', type: 'MARKET', size: '0.5' }, TS);
    const sdk = buildOrderTypedData(CHAIN, { market: 'ETH-USD-PERP', side: 'SELL', type: 'MARKET', size: '0.5' }, TS);
    expect(mine.message).toEqual(sdk.message);
    expect((mine.message as { price: string }).price).toBe('0');
  });

  it('a trigger type is signed under its own name (paradex-py signs order_type.value)', () => {
    const td = orderTypedData(CHAIN, { market: 'BTC-USD-PERP', side: 'SELL', type: 'STOP_LOSS_MARKET', size: '0.01' }, TS);
    expect((td.message as { orderType: string }).orderType).toBe(shortString('STOP_LOSS_MARKET'));
  });

  it('a ModifyOrder is the Order fields plus the id, by hand (the JS SDK has no builder for it)', () => {
    const id = '1797472137490201709240090005'; // an order id as Paradex issues them: a decimal felt
    const td = modifyTypedData(CHAIN, { ...ORDER, id }, TS);
    expect(td.primaryType).toBe('ModifyOrder');
    const fields: [string, string][] = [['timestamp', String(TS)], ['market', shortString('BTC-USD-PERP')], ['side', '1'], ['orderType', shortString('LIMIT')], ['size', '100000'], ['price', '4500050000000'], ['id', id]];
    expect(sameFelt(typedData.getMessageHash(td, ACCOUNT), rev0Hash('ModifyOrder', fields, DOMAIN, ACCOUNT))).toBe(true);
  });
});

describe('keys and signatures', () => {
  it('derives the public key and signs deterministically (RFC 6979), as the SDK does', () => {
    expect(publicKeyOf(KEY)).toBe('0x4838c4ed86f1c9b4fe1aac884ac79431b0243b79d9e24500eb0f6229f4fe72a');
    const td = orderTypedData(CHAIN, ORDER, TS);
    const sig = JSON.parse(sign(td, ACCOUNT, KEY)) as [string, string];
    // The same signature the SDK's SessionKey.signHash path (starknet.js 8.9.2) gives for this key and order.
    expect(sig).toEqual([
      '3397399092599578130133276648783042380106840567892370964220868079236782754299',
      '972469572706844708350644961191081556764243737974175999132869763891069783065',
    ]);
    const msg = typedData.getMessageHash(td, ACCOUNT);
    expect(ec.starkCurve.verify(new ec.starkCurve.Signature(BigInt(sig[0]), BigInt(sig[1])), msg, ec.starkCurve.getPublicKey(KEY))).toBe(true);
  });

  it('auth headers carry the account, a decimal [r,s] and second timestamps', () => {
    const h = authHeaders(CHAIN, ACCOUNT, KEY, 1700000000, 300);
    expect(Object.keys(h)).toEqual(['PARADEX-STARKNET-ACCOUNT', 'PARADEX-STARKNET-SIGNATURE', 'PARADEX-TIMESTAMP', 'PARADEX-SIGNATURE-EXPIRATION']);
    expect(h['PARADEX-STARKNET-ACCOUNT']).toBe(ACCOUNT);
    expect(h['PARADEX-STARKNET-SIGNATURE']).toMatch(/^\["\d+","\d+"\]$/);
    expect([h['PARADEX-TIMESTAMP'], h['PARADEX-SIGNATURE-EXPIRATION']]).toEqual(['1700000000', '1700000300']);
    expect(h['PARADEX-STARKNET-SIGNATURE']).toBe(sign(authTypedData(CHAIN, 1700000000, 1700000300), ACCOUNT, KEY));
  });

  it('parses a Stark private key in the forms Paradex shows, and nothing else', () => {
    expect(parseStarkKey(KEY)).toBe(KEY);
    expect(parseStarkKey(` ${KEY.slice(2).toUpperCase()} `)).toBe(KEY);
    expect(parseStarkKey('0x00ff')).toBe('0xff');
    for (const bad of ['', '0x', '0x0', 'not-a-key', `0x${'f'.repeat(64)}`, `0x${'1'.repeat(65)}`]) {
      expect(() => parseStarkKey(bad), bad).toThrow(VenueError);
    }
    expect(() => parseStarkKey('nope')).toThrow(/^subkey:/);
  });
});
