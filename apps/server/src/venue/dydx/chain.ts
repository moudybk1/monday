// The dYdX chain side: a validator node (CometBFT RPC) for queries and broadcasts, order messages, signing with a
// permissioned key, the check that the key can only trade, and the node's error codes as VenueErrors.
// Protocol references: dydxprotocol/v4-chain at protocol/v9.10.0 (x/clob/types/errors.go, x/accountplus/authenticator)
// and the official client @dydxprotocol/v4-client-js, which does the protobuf encoding and the signing here.

import { createHash } from 'node:crypto';
import {
  ClobModule, LocalWallet, MsgBatchCancel, MsgCancelOrder, MsgPlaceOrder, Network, Order_ConditionType, Order_Side, Order_TimeInForce,
  TYPE_URL_BATCH_CANCEL, TYPE_URL_MSG_CANCEL_ORDER, TYPE_URL_MSG_PLACE_ORDER, ValidatorClient, ValidatorConfig,
} from '@dydxprotocol/v4-client-js';
// The Long class the official client's types are written against (a dependency of @dydxprotocol/v4-client-js).
import Long from 'long';
import { VenueError } from '../types';

// ---- the node ----

export interface TxResult { code: number; codespace: string; log: string; hash: string }
export interface RawAuthenticator { id: string; type: string; config: Uint8Array }
/** Live chain parameters the adapter reads once: fees, the equity a subaccount needs to place orders, the stateful rate. */
export interface ChainParams {
  makerFeeBps: number;
  takerFeeBps: number;
  minDepositUsd: number;
  /** max_stateful_orders_per_n_blocks: [blocks, orders] windows. */
  statefulLimits: [number, number][];
}

export interface Node {
  height(): Promise<number>;
  account(address: string): Promise<{ accountNumber: number; sequence: number } | null>;
  authenticators(address: string): Promise<RawAuthenticator[]>;
  broadcast(tx: Uint8Array): Promise<TxResult>;
  params(): Promise<ChainParams>;
}

const CALL_TIMEOUT_MS = 8_000;

function withTimeout<T>(p: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} timed out`)), CALL_TIMEOUT_MS)))]).finally(() => clearTimeout(timer));
}

/**
 * A validator node over CometBFT RPC, through the official client. Several public endpoints are configured: a call that
 * fails in transport drops the connection, and the next call connects to the next endpoint. Answers from the chain
 * ("Query failed with (22): ... not found") are answers, not transport failures.
 */
export function connectNode(urls: string[], chainId: string): Node {
  // Denominations only matter for fees, and order messages pay none; the official network definitions carry them.
  const denoms = (chainId === 'dydx-mainnet-1' ? Network.mainnet() : Network.testnet()).validatorConfig.denoms;
  let client: Promise<ValidatorClient> | null = null;
  let next = 0;
  const connect = () => {
    const url = urls[next++ % urls.length];
    return withTimeout(ValidatorClient.connect(new ValidatorConfig(url, chainId, denoms)), `dYdX node ${url}`);
  };
  const call = async <T>(what: string, fn: (c: ValidatorClient) => Promise<T>): Promise<T> => {
    const c = (client ??= connect());
    try {
      return await withTimeout(fn(await c), what);
    } catch (e) {
      if (!(e instanceof Error && e.message.startsWith('Query failed'))) client = null;
      throw e;
    }
  };

  return {
    height: () => call('dYdX height', (c) => c.get.latestBlockHeight()),
    account: (address) => call('dYdX account', async (c) => {
      try {
        const a = await c.get.getAccount(address);
        return { accountNumber: a.accountNumber, sequence: a.sequence };
      } catch (e) {
        if (e instanceof Error && /not found/i.test(e.message)) return null;
        throw e;
      }
    }),
    authenticators: (address) => call('dYdX authenticators', async (c) =>
      (await c.get.getAuthenticators(address)).accountAuthenticators.map((a) => ({ id: a.id.toString(), type: a.type, config: a.config }))),
    broadcast: (tx) => call('dYdX broadcast', async (c) => {
      const r = await c.get.tendermintClient.baseClient.broadcastTxSync({ tx });
      return { code: r.code, codespace: r.codespace ?? '', log: r.log ?? '', hash: Buffer.from(r.hash).toString('hex').toUpperCase() };
    }),
    params: () => call('dYdX params', async (c) => {
      const [fees, equity, rate] = await Promise.all([
        c.get.getFeeTiers(),
        c.get.getEquityTierLimitConfiguration(),
        c.get.stargateQueryClient.queryAbci('/dydxprotocol.clob.Query/BlockRateLimitConfiguration', ClobModule.QueryBlockRateLimitConfigurationRequest.encode({}).finish()),
      ]);
      return paramsFrom(fees, equity, ClobModule.QueryBlockRateLimitConfigurationResponse.decode(rate.value));
    }),
  };
}

type FeeTiers = Awaited<ReturnType<ValidatorClient['get']['getFeeTiers']>>;
type EquityTiers = Awaited<ReturnType<ValidatorClient['get']['getEquityTierLimitConfiguration']>>;

/**
 * Fees: the tier with no volume requirement, which is where an API key starts (100 / 500 ppm on 2026-12-17). Deposit:
 * the equity (TNC) at which a subaccount may hold its first order of each kind; below it every order is refused.
 */
export function paramsFrom(fees: FeeTiers, equity: EquityTiers, rate: ClobModule.QueryBlockRateLimitConfigurationResponse): ChainParams {
  const base = [...(fees.params?.tiers ?? [])].sort((a, b) => Number(a.absoluteVolumeRequirement) - Number(b.absoluteVolumeRequirement))[0];
  if (!base) throw new Error('dYdX has no fee tiers');
  const firstOrderUsd = (tiers: { usdTncRequired: Uint8Array; limit: number }[]) =>
    Math.min(...tiers.filter((t) => t.limit > 0).map((t) => Number(serializableInt(t.usdTncRequired)) / 1e6));
  const cfg = equity.equityTierLimitConfig;
  return {
    makerFeeBps: base.makerFeePpm / 100,
    takerFeeBps: base.takerFeePpm / 100,
    minDepositUsd: Math.max(firstOrderUsd(cfg?.shortTermOrderEquityTiers ?? []), firstOrderUsd(cfg?.statefulOrderEquityTiers ?? [])),
    statefulLimits: (rate.blockRateLimitConfig?.maxStatefulOrdersPerNBlocks ?? []).map((w) => [w.numBlocks, w.limit]),
  };
}

/** dYdX's SerializableInt: a sign byte (2 positive, 3 negative) then the magnitude, big-endian. */
export function serializableInt(b: Uint8Array): bigint {
  let v = 0n;
  for (const x of b.subarray(1)) v = (v << 8n) | BigInt(x);
  return b[0] === 3 ? -v : v;
}

// ---- orders ----

export const SHORT_TERM = 0, CONDITIONAL = 32, LONG_TERM = 64;

export interface OrderParams {
  clobPairId: number;
  clientId: number;
  flags: typeof SHORT_TERM | typeof CONDITIONAL | typeof LONG_TERM;
  buy: boolean;
  quantums: bigint;
  subticks: bigint;
  /** Short-term orders: the last block they may match in. */
  gtb?: number;
  /** Stateful orders: unix seconds. */
  gtbt?: number;
  tif: 'gtt' | 'ioc' | 'post';
  reduceOnly: boolean;
  /** Read by dYdX's own app: 1 shows the order as a market order. */
  clientMetadata: number;
  condition?: { kind: 'stop' | 'tp'; triggerSubticks: bigint };
}

export interface OrderRef { clobPairId: number; clientId: number; flags: number }

const TIF = { gtt: Order_TimeInForce.TIME_IN_FORCE_UNSPECIFIED, ioc: Order_TimeInForce.TIME_IN_FORCE_IOC, post: Order_TimeInForce.TIME_IN_FORCE_POST_ONLY };
const orderId = (owner: string, subaccount: number, o: OrderRef) => ({ subaccountId: { owner, number: subaccount }, clientId: o.clientId, orderFlags: o.flags, clobPairId: o.clobPairId });

export function placeMsg(owner: string, subaccount: number, o: OrderParams) {
  return {
    typeUrl: TYPE_URL_MSG_PLACE_ORDER,
    value: MsgPlaceOrder.fromPartial({
      order: {
        orderId: orderId(owner, subaccount, o),
        side: o.buy ? Order_Side.SIDE_BUY : Order_Side.SIDE_SELL,
        quantums: o.quantums.toString(),
        subticks: o.subticks.toString(),
        // A oneof on chain: short-term orders expire by block, stateful ones by time.
        ...(o.flags === SHORT_TERM ? { goodTilBlock: o.gtb } : { goodTilBlockTime: o.gtbt }),
        timeInForce: TIF[o.tif],
        reduceOnly: o.reduceOnly,
        clientMetadata: o.clientMetadata,
        conditionType: !o.condition ? Order_ConditionType.CONDITION_TYPE_UNSPECIFIED
          : o.condition.kind === 'stop' ? Order_ConditionType.CONDITION_TYPE_STOP_LOSS : Order_ConditionType.CONDITION_TYPE_TAKE_PROFIT,
        conditionalOrderTriggerSubticks: (o.condition?.triggerSubticks ?? 0n).toString(),
      },
    }),
  };
}

/** A short-term cancel names the last block it holds for (gtb); a stateful one the time it expires (gtbt, unix s). */
export function cancelMsg(owner: string, subaccount: number, o: OrderRef, until: { gtb: number } | { gtbt: number }) {
  const expiry = 'gtb' in until ? { goodTilBlock: until.gtb } : { goodTilBlockTime: until.gtbt };
  return { typeUrl: TYPE_URL_MSG_CANCEL_ORDER, value: MsgCancelOrder.fromPartial({ orderId: orderId(owner, subaccount, o), ...expiry }) };
}

/** Short-term orders only, in one message: the kill path's sweep. */
export function batchCancelMsg(owner: string, subaccount: number, orders: OrderRef[], gtb: number) {
  const byPair = new Map<number, number[]>();
  for (const o of orders) byPair.set(o.clobPairId, [...(byPair.get(o.clobPairId) ?? []), o.clientId]);
  return {
    typeUrl: TYPE_URL_BATCH_CANCEL,
    value: MsgBatchCancel.fromPartial({
      subaccountId: { owner, number: subaccount },
      shortTermCancels: [...byPair].map(([clobPairId, clientIds]) => ({ clobPairId, clientIds })),
      goodTilBlock: gtb,
    }),
  };
}

// ---- signing ----

export interface Signer {
  wallet: LocalWallet;
  /** The account the key trades for, whose number signs every transaction. */
  accountNumber: number;
  chainId: string;
  authenticatorId: string;
}

// Order messages pay no fee; the official client sends them with this gas limit and an empty fee.
const ORDER_FEE = { amount: [], gas: '1000000' };

/** The private key in hex (with or without 0x). Any other form, or a value off the curve, is bad_signature. */
export async function walletFrom(secret: string): Promise<LocalWallet> {
  const hex = secret.trim().replace(/^0x/i, '');
  try {
    if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error('length');
    return await LocalWallet.fromPrivateKey(hex, 'dydx');
  } catch {
    throw new VenueError('bad_signature', 'The API key private key is not a secp256k1 private key (expected 64 hex characters).');
  }
}

/** Signed by the permissioned key, for the owner's account, through the named authenticator (TxExtension). */
export function signTx(s: Signer, msgs: { typeUrl: string; value: unknown }[], sequence: number): Promise<Uint8Array> {
  return s.wallet.signTransaction(msgs, { sequence, accountNumber: s.accountNumber, chainId: s.chainId, authenticators: [Long.fromString(s.authenticatorId, true)] }, ORDER_FEE, '');
}

// ---- the indexer's order ids ----

// The indexer names subaccounts and orders by UUIDv5 under this namespace (indexer/packages/postgres/src/helpers/uuid.ts).
// Computing them here lets a fill be matched to its order before the order's own update arrives.
const NAMESPACE = Buffer.from('0f9da948a6fb4c459edc4685c3f3317d', 'hex');

function uuidv5(name: string): string {
  const h = createHash('sha1').update(NAMESPACE).update(name, 'utf8').digest().subarray(0, 16);
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export const subaccountUuid = (owner: string, subaccount: number) => uuidv5(`${owner}-${subaccount}`);
export const orderUuid = (subaccount: string, o: OrderRef) => uuidv5(`${subaccount}-${o.clientId}-${o.clobPairId}-${o.flags}`);

// ---- the key's permissions ----

export const ORDER_MESSAGES = [TYPE_URL_MSG_PLACE_ORDER, TYPE_URL_MSG_CANCEL_ORDER, TYPE_URL_BATCH_CANCEL];

interface AuthNode { type: string; config: Uint8Array }
/** What a key may do through one authenticator, as far as Flume relies on it. */
export interface KeyScope {
  /** Markets the authenticator lets the key trade (ClobPairIdFilter), or null for every market. */
  clobPairs: Set<number> | null;
}

/**
 * Accepts the authenticator only if every transaction it can authenticate is order placement or cancellation, signed by
 * this key. The messages it lets through are worked out over the whole tree (AllOf intersects, AnyOf unites, a
 * MessageFilter lists its comma-separated type URLs); the subaccount and market filters narrow which orders, never which
 * messages, so they are not counted on for safety. Unknown or partitioned types fail closed. The id is the one dYdX
 * shows for the key (More > API Trading Keys) or that the owner's add_authenticator returned.
 */
export function checkAuthenticator(auths: RawAuthenticator[], id: string, owner: string, pubkey: Uint8Array, subaccount: number): KeyScope {
  const a = auths.find((x) => x.id === id);
  if (!a) throw new VenueError('bad_signature', `dYdX account ${owner} has no authenticator ${id}. Check the authenticator ID, or add the API trading key again.`);
  const tooMuch = (what: string) => new VenueError('rejected', `Authenticator ${id} ${what}. Flume only takes a key that can place and cancel orders and nothing else, so it can never move funds.`);
  if (a.type !== 'AllOf') throw tooMuch(a.type === 'SignatureVerification' ? 'lets this key sign anything, withdrawals included' : `is a ${a.type}, not an AllOf of the key and a message filter`);

  const keys: Uint8Array[] = [];
  const allowed = (n: AuthNode): Set<string> | 'all' => {
    switch (n.type) {
      case 'SignatureVerification':
        keys.push(n.config);
        return 'all';
      case 'MessageFilter':
        return new Set(Buffer.from(n.config).toString('utf8').split(','));
      case 'SubaccountFilter':
      case 'ClobPairIdFilter':
        return 'all';
      case 'AllOf':
      case 'AnyOf': {
        const subs = children(n).map(allowed);
        if (n.type === 'AnyOf') return subs.includes('all') ? 'all' : new Set(subs.flatMap((s) => [...(s as Set<string>)]));
        const sets = subs.filter((s): s is Set<string> => s !== 'all');
        return sets.length ? new Set([...sets[0]].filter((t) => sets.every((s) => s.has(t)))) : 'all';
      }
      default:
        throw tooMuch(`contains a ${n.type} authenticator, which Flume cannot check`);
    }
  };
  const msgs = allowed(a);

  const top = children(a);
  if (!top.some((c) => c.type === 'SignatureVerification' && Buffer.from(c.config).equals(Buffer.from(pubkey)))) {
    throw new VenueError('bad_signature', `Authenticator ${id} does not verify this private key. Check that the key and the authenticator ID belong together.`);
  }
  if (keys.some((k) => !Buffer.from(k).equals(Buffer.from(pubkey)))) throw tooMuch('also needs or accepts another key');
  if (msgs === 'all') throw tooMuch('has no message filter, so the key could sign withdrawals and transfers');
  const extra = [...msgs].filter((t) => !ORDER_MESSAGES.includes(t));
  if (extra.length) throw tooMuch(`also allows ${extra.join(', ')}`);
  if (!msgs.has(TYPE_URL_MSG_PLACE_ORDER)) throw new VenueError('read_only_key', `Authenticator ${id} does not allow placing orders (${TYPE_URL_MSG_PLACE_ORDER}).`);

  const list = (type: string) => top.filter((c) => c.type === type).map((c) => Buffer.from(c.config).toString('utf8').split(',').map(Number));
  const subs = list('SubaccountFilter');
  if (subs.some((l) => !l.includes(subaccount))) throw new VenueError('rejected', `Authenticator ${id} may not trade subaccount ${subaccount}. Use the subaccount it was made for.`);
  const pairs = list('ClobPairIdFilter');
  return { clobPairs: pairs.length ? new Set(pairs.reduce((acc, l) => acc.filter((x) => l.includes(x)))) : null };
}

/** AllOf / AnyOf config: JSON of [{type, config}] with each config base64 (Go's []byte). */
function children(n: AuthNode): AuthNode[] {
  try {
    const subs = JSON.parse(Buffer.from(n.config).toString('utf8')) as { type?: string; Type?: string; config?: string; Config?: string }[];
    return subs.map((s) => ({ type: s.type ?? s.Type ?? '', config: Buffer.from(s.config ?? s.Config ?? '', 'base64') }));
  } catch {
    throw new VenueError('rejected', `A ${n.type} authenticator's configuration could not be read.`);
  }
}

// ---- the node's answers ----

/** The order or cancel was already settled: the order is gone, or an equal cancel is already in. A cancel's job is done. */
export const isGone = (r: TxResult) =>
  r.codespace === 'clob' && [
    2, // not in the memclob
    9, // a short-term cancel with an equal or later block is already in
    32, // a stateful cancel is already pending
    46, // every cancel in a batch failed: none of those orders rest
    3006, 3008, 3009, 3010, // the stateful order does not exist, or was already cancelled or removed
  ].includes(r.code);

/** The goodTilBlock was outside the node's window: the indexer's block height and the node's disagree. */
export const isHeightError = (r: TxResult) => r.codespace === 'clob' && (r.code === 10 || r.code === 11);

/** CheckTx's verdict as a VenueError, or null when the node took the transaction. */
export function txError(r: TxResult): VenueError | null {
  if (r.code === 0 || (r.codespace === 'sdk' && r.code === 19)) return null; // 19: the same transaction is already in the mempool
  const why = `dYdX refused it (${r.codespace} ${r.code}): ${r.log.slice(0, 300)}`;
  if (r.codespace === 'clob') {
    if (r.code === 2003) return new VenueError('crosses_book', why);
    if (r.code === 5001 || r.code === 5002) return new VenueError('rate_limited', why);
    if (r.code === 10001) return new VenueError('rejected', `${why}. The account's equity allows no more open orders; deposit more or quote fewer markets.`);
  }
  if (r.codespace === 'accountplus') {
    // 1: the authenticator was removed. 100: the signature does not match the key it verifies.
    if (r.code === 1 || r.code === 100) return new VenueError('bad_signature', why);
  }
  if (r.codespace === 'sdk' && r.code === 4) return new VenueError('bad_signature', why);
  return new VenueError('rejected', why);
}
