// Lighter signs transactions with its own scheme (not EIP-712). Flume never implements it: the official signer is
// Lighter's Go code (elliottech/lighter-go) compiled to WebAssembly, which the operator builds and points
// LIGHTER_SIGNER_WASM at (README.md in this directory). Everything else talks to the small interface below, so the
// trading code is tested with a fake and the market data and paper trading need no signer at all.
// Function reference: https://docs.lighter.xyz/developers/reference/wasm-signer

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export interface SignedTx {
  txType: number; // tx_type for sendTx
  txInfo: string; // tx_info for sendTx, a JSON string
  txHash: string;
}

/** Integers on the wire: prices and sizes scaled by the market's decimals. */
export interface CreateOrderArgs {
  marketIndex: number;
  clientOrderIndex: number; // Flume's id for the order, unique across markets (uint48)
  baseAmount: number;
  price: number; // a limit price, or the worst acceptable price of a market or triggered order
  isAsk: boolean;
  orderType: number; // ORDER_TYPE
  timeInForce: number; // TIF
  reduceOnly: boolean;
  triggerPrice: number; // 0 unless a stop-loss or take-profit
  orderExpiry: number; // ms epoch; 0 for IOC
}

export interface ModifyOrderArgs {
  marketIndex: number;
  orderIndex: number; // the exchange's order index
  baseAmount: number;
  price: number;
  triggerPrice: number;
}

/** What the trading code signs with. `nonce` is always explicit: the WASM build cannot fetch one itself. */
export interface LighterSigner {
  /** Registers a key with the signer. Throws when the private key is malformed. */
  createClient(privateKey: string, chainId: number, apiKeyIndex: number, accountIndex: number): void;
  /** An auth token for private reads and account channels, valid until `deadlineSec` (at most 8 h ahead). */
  createAuthToken(deadlineSec: number, apiKeyIndex: number, accountIndex: number): string;
  signCreateOrder(o: CreateOrderArgs, nonce: number, apiKeyIndex: number, accountIndex: number): SignedTx;
  signModifyOrder(o: ModifyOrderArgs, nonce: number, apiKeyIndex: number, accountIndex: number): SignedTx;
  signCancelOrder(marketIndex: number, orderIndex: number, nonce: number, apiKeyIndex: number, accountIndex: number): SignedTx;
  /** Cancels every order in one market, now. A key with a market whitelist may send it only for a listed market. */
  signCancelMarketOrders(marketIndex: number, nonce: number, apiKeyIndex: number, accountIndex: number): SignedTx;
}

// Enums (docs: signing-transactions)
export const ORDER_TYPE = { LIMIT: 0, MARKET: 1, STOP_LOSS: 2, STOP_LOSS_LIMIT: 3, TAKE_PROFIT: 4, TAKE_PROFIT_LIMIT: 5 } as const;
export const TIF = { IOC: 0, GTT: 1, POST_ONLY: 2 } as const;
const CANCEL_ALL_NOW = 0;
// skipNonce 0: the strict rule, nonce = previous + 1. Flume never skips nonces.
const STRICT_NONCE = 0;

/** The globals the WASM signer defines. Every argument is positional and required; 0 for unused ones. */
export interface WasmGlobals {
  CreateClient(url: string, privateKey: string, chainId: number, apiKeyIndex: number, accountIndex: number): { error?: string };
  CreateAuthToken(deadline: number, apiKeyIndex: number, accountIndex: number): { authToken?: string; error?: string };
  SignCreateOrder(...args: number[]): WasmTx;
  SignModifyOrder(...args: number[]): WasmTx;
  SignCancelOrder(...args: number[]): WasmTx;
  SignCancelAllOrders(...args: number[]): WasmTx;
}
type WasmTx = { txType?: number; txInfo?: string; txHash?: string; error?: string };

function tx(r: WasmTx, what: string): SignedTx {
  if (r?.error || typeof r?.txInfo !== 'string' || typeof r.txType !== 'number') throw new Error(`Lighter signer ${what}: ${r?.error ?? 'no transaction returned'}`);
  return { txType: r.txType, txInfo: r.txInfo, txHash: r.txHash ?? '' };
}

/** The interface over the WASM globals, argument by argument in the documented order. */
export function wasmSigner(g: WasmGlobals): LighterSigner {
  return {
    createClient(privateKey, chainId, apiKeyIndex, accountIndex) {
      // An empty URL keeps the signer off the network: Go's HTTP client cannot connect from WebAssembly.
      const r = g.CreateClient('', privateKey, chainId, apiKeyIndex, accountIndex);
      if (r?.error) throw new Error(`Lighter signer CreateClient: ${r.error}`);
    },
    createAuthToken(deadlineSec, apiKeyIndex, accountIndex) {
      const r = g.CreateAuthToken(deadlineSec, apiKeyIndex, accountIndex);
      if (r?.error || !r?.authToken) throw new Error(`Lighter signer CreateAuthToken: ${r?.error ?? 'no token returned'}`);
      return r.authToken;
    },
    signCreateOrder(o, nonce, apiKeyIndex, accountIndex) {
      return tx(g.SignCreateOrder(
        o.marketIndex, o.clientOrderIndex, o.baseAmount, o.price, o.isAsk ? 1 : 0, o.orderType, o.timeInForce, o.reduceOnly ? 1 : 0, o.triggerPrice, o.orderExpiry,
        0, 0, 0, // integrator account, taker fee, maker fee: Flume charges no partner fee
        0, 0, // self-trade: expire the resting order when it would match the same account (the default)
        STRICT_NONCE, nonce, apiKeyIndex, accountIndex,
      ), 'SignCreateOrder');
    },
    signModifyOrder(o, nonce, apiKeyIndex, accountIndex) {
      return tx(g.SignModifyOrder(
        o.marketIndex, o.orderIndex, o.baseAmount, o.price, o.triggerPrice,
        0, 0, 0, // integrator fields, as on the original order
        0, 0, // self-trade modes
        STRICT_NONCE, nonce,
        0, // orderVersion: unset
        apiKeyIndex, accountIndex,
      ), 'SignModifyOrder');
    },
    signCancelOrder(marketIndex, orderIndex, nonce, apiKeyIndex, accountIndex) {
      return tx(g.SignCancelOrder(marketIndex, orderIndex, STRICT_NONCE, nonce, apiKeyIndex, accountIndex), 'SignCancelOrder');
    },
    signCancelMarketOrders(marketIndex, nonce, apiKeyIndex, accountIndex) {
      return tx(g.SignCancelAllOrders(CANCEL_ALL_NOW, 0, marketIndex, STRICT_NONCE, nonce, apiKeyIndex, accountIndex), 'SignCancelAllOrders');
    },
  };
}

/**
 * Loads the official signer: `lighter-signer.wasm` at `wasmPath`, with the `wasm_exec.js` of the same Go release
 * beside it. Go's runtime stays alive after `run` (the exported functions live on it), so this is done once per process.
 */
export async function loadWasmSigner(wasmPath: string): Promise<LighterSigner> {
  const glue = join(dirname(wasmPath), 'wasm_exec.js');
  if (!existsSync(wasmPath)) throw new Error(`LIGHTER_SIGNER_WASM points at ${wasmPath}, which does not exist`);
  if (!existsSync(glue)) throw new Error(`wasm_exec.js is missing next to ${wasmPath}: copy it from the Go release that built the signer`);
  // The server's TypeScript lib has no WebAssembly types; Node has the runtime. Only these two calls are used.
  type Instance = object;
  const g = globalThis as unknown as WasmGlobals & {
    Go?: new () => { importObject: object; run(i: Instance): Promise<void> };
    WebAssembly: { instantiate(bytes: Uint8Array, imports: object): Promise<{ instance: Instance }> };
  };
  if (!g.Go) await import(pathToFileURL(glue).href); // defines globalThis.Go
  if (!g.Go) throw new Error(`${glue} did not define Go: is it Go's wasm_exec.js?`);
  const go = new g.Go();
  const { instance } = await g.WebAssembly.instantiate(readFileSync(wasmPath), go.importObject);
  void go.run(instance); // never resolves while the signer is in use
  if (typeof g.SignCreateOrder !== 'function' || typeof g.CreateClient !== 'function') throw new Error(`${wasmPath} is not Lighter's signer: SignCreateOrder is missing`);
  return wasmSigner(g);
}

let loading: Promise<LighterSigner> | null = null;

/** The signer LIGHTER_SIGNER_WASM names, loaded once. A failure is not kept, so fixing the file needs no restart. */
export function signerFromEnv(): Promise<LighterSigner> {
  const path = process.env.LIGHTER_SIGNER_WASM;
  if (!path) {
    return Promise.reject(new Error("Lighter's transaction signer is not installed on this server, so live Lighter trading is off. The operator builds it from Lighter's official source and sets LIGHTER_SIGNER_WASM (see apps/server/src/venue/lighter/README.md). Market data and paper trading work without it."));
  }
  return (loading ??= loadWasmSigner(path).catch((e) => {
    loading = null;
    throw new Error(`Lighter's transaction signer could not be loaded: ${e instanceof Error ? e.message : e}`);
  }));
}
