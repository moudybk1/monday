// Stark signing for Paradex: the JWT request and orders are SNIP-12 revision 0 typed data (the `StarkNetDomain` type,
// so Pedersen hashing, not revision 1's Poseidon) in the "Paradex" domain, signed with the Stark curve. Field lists
// follow the official SDKs: @paradex/sdk session-auth.js (Request, Order) and paradex-py message/order.py (ModifyOrder,
// which the JS SDK does not build). signing.test.ts pins the hashes and checks them against the SDK.

import { ec, typedData, type TypedData } from 'starknet';
import { VenueError } from '../types';

const DOMAIN_TYPE = [
  { name: 'name', type: 'felt' },
  { name: 'chainId', type: 'felt' },
  { name: 'version', type: 'felt' },
];
const ORDER_FIELDS = [
  { name: 'timestamp', type: 'felt' }, // ms; doubles as the nonce
  { name: 'market', type: 'felt' }, // short string: BTC-USD-PERP
  { name: 'side', type: 'felt' }, // 1 buy, 2 sell
  { name: 'orderType', type: 'felt' }, // short string: LIMIT, MARKET, STOP_MARKET, ...
  { name: 'size', type: 'felt' }, // 8-decimal quantums
  { name: 'price', type: 'felt' }, // 8-decimal quantums; 0 for a market order
];

/** A Cairo short string (ASCII, at most 31 characters) as a felt. */
export function shortString(s: string): string {
  if (s.length > 31 || !/^[\x00-\x7f]*$/.test(s)) throw new Error(`not a short string: ${s}`);
  return s ? `0x${Buffer.from(s, 'ascii').toString('hex')}` : '0x0';
}

/** A decimal string scaled to the 8-decimal integer Paradex signs ("0.001" -> "100000"). Exact: never through a float. */
export function quantums(value: string): string {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(value);
  if (!m) throw new Error(`not a non-negative decimal: ${value}`);
  const frac = (m[2] ?? '').replace(/0+$/, '');
  if (frac.length > 8) throw new Error(`more than 8 decimals: ${value}`);
  return (BigInt(m[1]) * 10n ** 8n + BigInt(frac.padEnd(8, '0') || '0')).toString();
}

const domain = (chainId: string) => ({ name: 'Paradex', chainId: shortString(chainId), version: '1' });

/** The message POST /auth signs. The path is /v1/auth even when the request goes to /v1/auth/{public_key} (a subkey). */
export function authTypedData(chainId: string, timestampSec: number, expirationSec: number): TypedData {
  return {
    domain: domain(chainId),
    primaryType: 'Request',
    types: {
      StarkNetDomain: DOMAIN_TYPE,
      Request: [
        { name: 'method', type: 'felt' },
        { name: 'path', type: 'felt' },
        { name: 'body', type: 'felt' },
        { name: 'timestamp', type: 'felt' },
        { name: 'expiration', type: 'felt' },
      ],
    },
    message: { method: shortString('POST'), path: shortString('/v1/auth'), body: shortString(''), timestamp: timestampSec, expiration: expirationSec },
  };
}

export interface SignedOrderFields {
  market: string;
  side: 'BUY' | 'SELL';
  type: string;
  size: string;
  /** Absent for a market type: it signs 0 and the request carries no price. */
  price?: string;
}

const orderMessage = (o: SignedOrderFields, timestampMs: number) => ({
  timestamp: String(timestampMs),
  market: shortString(o.market),
  side: o.side === 'BUY' ? '1' : '2',
  orderType: shortString(o.type),
  size: quantums(o.size),
  price: o.price === undefined ? '0' : quantums(o.price),
});

export function orderTypedData(chainId: string, o: SignedOrderFields, timestampMs: number): TypedData {
  return { domain: domain(chainId), primaryType: 'Order', types: { StarkNetDomain: DOMAIN_TYPE, Order: ORDER_FIELDS }, message: orderMessage(o, timestampMs) };
}

/** PUT /orders/{id}: the order's fields as they will be, plus its id (a decimal felt). */
export function modifyTypedData(chainId: string, o: SignedOrderFields & { id: string }, timestampMs: number): TypedData {
  return {
    domain: domain(chainId),
    primaryType: 'ModifyOrder',
    types: { StarkNetDomain: DOMAIN_TYPE, ModifyOrder: [...ORDER_FIELDS, { name: 'id', type: 'felt' }] },
    message: { ...orderMessage(o, timestampMs), id: o.id },
  };
}

/** `["r","s"]` in decimal, the form every signature header and field takes. */
export function sign(td: TypedData, account: string, privateKey: string): string {
  const s = ec.starkCurve.sign(typedData.getMessageHash(td, account), privateKey);
  return JSON.stringify([s.r.toString(), s.s.toString()]);
}

const ORDER_N = BigInt('0x800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2f'); // the Stark curve's order

/** A Stark private key as 0x-hex, or VenueError naming the field. Paradex shows keys as 0x-hex; bare hex is accepted. */
export function parseStarkKey(secret: string, field = 'subkey'): string {
  const hex = secret.trim().replace(/^0x/i, '');
  const k = /^[0-9a-f]{1,64}$/i.test(hex) ? BigInt(`0x${hex}`) : 0n;
  if (!(k > 0n && k < ORDER_N)) throw new VenueError('rejected', `${field}: not a Stark private key (expected 0x followed by up to 64 hex digits)`);
  return `0x${k.toString(16)}`;
}

/** The public key (x coordinate) of a Stark private key, as Paradex lists subkeys. */
export const publicKeyOf = (privateKey: string) => ec.starkCurve.getStarkKey(privateKey);

/** Two felts written differently (padding, case) are the same number. */
export const sameFelt = (a: string, b: string) => {
  try {
    return BigInt(a) === BigInt(b);
  } catch {
    return false;
  }
};

/** Headers for POST /auth/{public_key}: the subkey signs for the main account it was registered to. */
export function authHeaders(chainId: string, account: string, privateKey: string, nowSec: number, ttlSec: number): Record<string, string> {
  const expiration = nowSec + ttlSec;
  return {
    'PARADEX-STARKNET-ACCOUNT': account,
    'PARADEX-STARKNET-SIGNATURE': sign(authTypedData(chainId, nowSec, expiration), account, privateKey),
    'PARADEX-TIMESTAMP': String(nowSec),
    'PARADEX-SIGNATURE-EXPIRATION': String(expiration),
  };
}
