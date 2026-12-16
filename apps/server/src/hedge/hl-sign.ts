// Hyperliquid's L1 action signing, as its Python SDK does it: msgpack the action, append the nonce (and the vault
// flag), keccak the bytes, and sign that hash as a "phantom agent" with EIP-712. The order of an action's keys is part
// of the hash, so every action is built with its keys in the SDK's order.

import { concat, keccak256, numberToHex, toBytes, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

type Packable = null | boolean | number | bigint | string | Packable[] | { [k: string]: Packable };

/** msgpack, the subset Hyperliquid's actions use, encoded the way msgpack-python does (smallest form of each int). */
export function msgpack(v: Packable): Uint8Array {
  const out: number[] = [];
  const be = (n: bigint, bytes: number) => {
    for (let i = bytes - 1; i >= 0; i--) out.push(Number((n >> BigInt(i * 8)) & 0xffn));
  };
  const enc = (x: Packable) => {
    if (x === null) return void out.push(0xc0);
    if (x === true) return void out.push(0xc3);
    if (x === false) return void out.push(0xc2);
    if (typeof x === 'number' || typeof x === 'bigint') {
      if (typeof x === 'number' && !Number.isInteger(x)) throw new Error(`msgpack: floats are sent as strings on Hyperliquid (${x})`);
      const n = BigInt(x);
      if (n >= 0n) {
        if (n < 128n) out.push(Number(n));
        else if (n <= 0xffn) out.push(0xcc), be(n, 1);
        else if (n <= 0xffffn) out.push(0xcd), be(n, 2);
        else if (n <= 0xffffffffn) out.push(0xce), be(n, 4);
        else out.push(0xcf), be(n, 8);
      } else {
        const u = (bits: number) => (n + (1n << BigInt(bits))) & ((1n << BigInt(bits)) - 1n);
        if (n >= -32n) out.push(Number(u(8)));
        else if (n >= -128n) out.push(0xd0), be(u(8), 1);
        else if (n >= -32768n) out.push(0xd1), be(u(16), 2);
        else if (n >= -2147483648n) out.push(0xd2), be(u(32), 4);
        else out.push(0xd3), be(u(64), 8);
      }
      return;
    }
    if (typeof x === 'string') {
      const b = new TextEncoder().encode(x);
      if (b.length < 32) out.push(0xa0 | b.length);
      else if (b.length <= 0xff) out.push(0xd9, b.length);
      else if (b.length <= 0xffff) out.push(0xda), be(BigInt(b.length), 2);
      else out.push(0xdb), be(BigInt(b.length), 4);
      for (const c of b) out.push(c);
      return;
    }
    if (Array.isArray(x)) {
      if (x.length < 16) out.push(0x90 | x.length);
      else if (x.length <= 0xffff) out.push(0xdc), be(BigInt(x.length), 2);
      else out.push(0xdd), be(BigInt(x.length), 4);
      for (const i of x) enc(i);
      return;
    }
    const keys = Object.keys(x).filter((k) => x[k] !== undefined);
    if (keys.length < 16) out.push(0x80 | keys.length);
    else if (keys.length <= 0xffff) out.push(0xde), be(BigInt(keys.length), 2);
    else out.push(0xdf), be(BigInt(keys.length), 4);
    for (const k of keys) enc(k), enc(x[k]);
  };
  enc(v);
  return Uint8Array.from(out);
}

/** The hash a phantom agent signs: msgpack(action) + nonce (8 bytes) + vault flag (+ vault address). */
export function actionHash(action: Packable, nonce: number, vault: Hex | null = null): Hex {
  const parts: Uint8Array[] = [msgpack(action), toBytes(numberToHex(BigInt(nonce), { size: 8 }))];
  parts.push(vault ? concat([Uint8Array.of(1), toBytes(vault)]) : Uint8Array.of(0));
  return keccak256(concat(parts));
}

export interface HlSignature {
  r: Hex;
  s: Hex;
  v: number;
}

/** Sign an L1 action (order, cancel, updateLeverage) with an API wallet's key. */
export async function signL1(key: Hex, action: Packable, nonce: number, mainnet: boolean): Promise<HlSignature> {
  const account = privateKeyToAccount(key);
  const sig = await account.signTypedData({
    domain: { chainId: 1337, name: 'Exchange', verifyingContract: '0x0000000000000000000000000000000000000000', version: '1' },
    types: { Agent: [{ name: 'source', type: 'string' }, { name: 'connectionId', type: 'bytes32' }] },
    primaryType: 'Agent',
    message: { source: mainnet ? 'a' : 'b', connectionId: actionHash(action, nonce) },
  });
  // As the SDK sends them: hex of the integer, no leading zeros.
  const bare = (h: string) => `0x${BigInt(`0x${h}`).toString(16)}` as Hex;
  return { r: bare(sig.slice(2, 66)), s: bare(sig.slice(66, 130)), v: parseInt(sig.slice(130, 132), 16) };
}

/** A number as Hyperliquid wants it on the wire: at most 8 decimals, no trailing zeros, never exponent notation. */
export function floatToWire(x: number): string {
  const rounded = x.toFixed(8);
  if (Math.abs(Number(rounded) - x) >= 1e-12) throw new Error(`floatToWire: ${x} needs more than 8 decimals`);
  let s = rounded.replace(/0+$/, '').replace(/\.$/, '');
  if (s === '-0') s = '0';
  return s;
}

/**
 * A perp price Hyperliquid accepts: at most five significant figures and `6 - szDecimals` decimals. Integers always pass.
 * `up` rounds away from the book side the order must stay behind (a buy's limit rounds up, a sell's down).
 */
export function hlPrice(px: number, szDecimals: number, up: boolean): number {
  if (!(px > 0)) return px;
  const maxDec = Math.max(0, 6 - szDecimals);
  const sig = Math.max(0, 5 - Math.floor(Math.log10(px)) - 1);
  const dec = Math.min(maxDec, sig);
  const f = 10 ** dec;
  const v = (up ? Math.ceil(px * f - 1e-9) : Math.floor(px * f + 1e-9)) / f;
  return Number(v.toFixed(dec));
}

/** A size on the market's grid, rounded down. */
export const hlSize = (sz: number, szDecimals: number) => Number((Math.floor(sz * 10 ** szDecimals + 1e-9) / 10 ** szDecimals).toFixed(szDecimals));
