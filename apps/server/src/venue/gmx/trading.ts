// Trading for one GMX account through a subaccount (GMX's One-Click Trading) and express orders: each action is
// prepared by GMX's API, signed here with the subaccount key (EIP-712, checked by the SDK before signing), and relayed
// on chain with the fee paid from the account's USDC. There is no private stream: open orders, positions, the
// wallet and the account's executed trades are polled, and fills are emitted from the trades.
//
// Why a subaccount cannot withdraw: GMX's subaccount routers only let it create, change and cancel orders for the main
// account. The contracts force every order's receiver to the main account and refuse external calls, and the SDK
// refuses to sign typed data that names any other receiver. The main wallet can remove the subaccount at any time.

import type { MarketSym, QuoteTarget, Side } from '@monday/core';
import { getAddress } from 'viem';
import { privateKeyToAddress } from 'viem/accounts';
import { pull, VenueError, type MarketSnapshot, type OrderChange, type OrderSpec, type Venue, type VenueAccount, type VenueCredentials, type VenueEvents, type VenuePosition } from '../types';
import type { ChainReader, SubaccountState, WalletState } from './chain';
import type { GmxConfig } from './index';
import { contractPrice, fromE30, rawUp, toE30, tokens, type GmxContext, type GmxMarket, type GmxToken } from './rest';
import { GmxApiSdk, HttpError, parsePrepareOrderError, type IAbstractSigner, type IHttp, type OrderStatusResponse, type PrepareOrderRequest, type PrepareOrderResponse } from './sdk';

// GMX order types (Order.OrderType in the contracts)
export const MARKET_INCREASE = 2, LIMIT_INCREASE = 3, MARKET_DECREASE = 4, LIMIT_DECREASE = 5, STOP_LOSS = 6, LIQUIDATION = 7, STOP_INCREASE = 8;
const INCREASES = new Set([MARKET_INCREASE, LIMIT_INCREASE, STOP_INCREASE]);
const DECREASES = new Set([MARKET_DECREASE, LIMIT_DECREASE, STOP_LOSS, LIQUIDATION]);
// GMX's contracts take a cancel of a market order only this long after it was created (docs: SDK v2 examples).
const MARKET_CANCEL_AFTER_MS = 5 * 60_000;

const DEFAULT_SLIPPAGE_BPS = 100;
// Increases stop while this few actions are left: the rest are kept for closing positions and cancelling orders.
export const RESERVED_ACTIONS = 5n;
// The account's trades read again on every poll overlap the last one by this much: the indexer can deliver a trade
// with an earlier timestamp after a later one. Ids make the overlap harmless.
const TRADES_OVERLAP_S = 120;
// On (re)connect, trades this far back are replayed: fills that landed while Flume was down are recorded late, not
// lost (the runner keeps each fill id once).
const TRADES_LOOKBACK_S = 15 * 60;
// A fill whose position change was never seen (or the reverse) stops counting as settling after this long.
const SETTLE_TIMEOUT_MS = 60_000;

export const PACE = {
  statusMs: 1_000, // order status polls while an action lands
  marketWaitMs: 45_000, // how long a market order may take to execute before it is reported as still working
  restingWaitMs: 60_000, // how long a limit or trigger order, an edit or a cancel may take to land
  pollFastMs: 2_000, // account polls with an action in flight, a fresh order or something settling
  pollSlowMs: 5_000,
  confirmMs: 1_500, // a changed position is read again this soon before it is believed
  chainMs: 60_000, // the subaccount's approval is read from the chain this often
  freshMs: 30_000, // a new order counts as working this long before the API lists it
};

const STATUS_DONE = new Set(['executed', 'cancelled', 'relay_failed', 'relay_reverted']);
const STATUS_PLACED = new Set([...STATUS_DONE, 'created']);

// Cancellation and revert reasons the user can act on, in words.
const REASONS: Record<string, string> = {
  OrderNotFulfillableAtAcceptablePrice: 'the price moved past the order\'s slippage limit',
  InsufficientCollateralUsd: 'too little collateral left after fees',
  InsufficientCollateralAmount: 'too little collateral left after fees',
  MaxOpenInterestExceeded: 'the market\'s open interest cap is reached',
  InsufficientReserve: 'the pool has not enough liquidity reserved for this size',
  InsufficientReserveForOpenInterest: 'the pool has not enough liquidity reserved for this size',
  LiquidatablePosition: 'the position would be liquidatable',
  MinPositionSize: 'the position would be under GMX\'s minimum size',
  EmptyPosition: 'there is no position to reduce',
};

interface RawPosition { key: string; marketAddress: string; collateralTokenAddress: string; isLong: boolean; sizeInUsd: string; sizeInTokens: string; collateralAmount: string; collateralUsd: string; entryPrice?: string }
interface RawOrder { key: string; marketAddress: string; initialCollateralTokenAddress: string; orderType: number; isLong: boolean; sizeDeltaUsd: string; initialCollateralDeltaAmount: string; triggerPrice: string; acceptablePrice?: string; updatedAtTime?: string; isFrozen: boolean; requestId?: string | null }
export interface RawTrade {
  id: string; marketAddress?: string; orderType: number; orderKey: string; isLong?: boolean; sizeDeltaInTokens?: string; executionPrice?: string; pnlUsd?: string;
  positionFeeAmount?: string; traderDiscountAmount?: string; borrowingFeeAmount?: string; fundingFeeAmount?: string; liquidationFeeAmount?: string; swapFeeUsd?: string;
  collateralTokenPriceMin?: string; timestamp: number;
}

/** `market`: the pool it is held in, which may be another than the one Flume opens `sym` in (GmxContext.byAddress). */
interface Position { key: string; sym: MarketSym; market: GmxMarket; isLong: boolean; sizeUsd: bigint; sizeTokens: bigint; collateral: string; collateralAmount: bigint; collateralUsd: number; entryPrice: number }
/** `limit`: its acceptable price as a multiple of its trigger, null without a price limit. `at`: when it was last changed. */
interface Order { key: string; sym: MarketSym; type: number; isLong: boolean; sizeUsd: bigint; triggerPrice: number; limit: number | null; frozen: boolean; collateral: string; collateralAmount: bigint; at: number }

/** An OrderSpec as GMX takes it, plus what the checks around it need. Null: an IOC that cannot fill now. */
export interface Translated {
  req: PrepareOrderRequest;
  resting: boolean;
  increase: boolean;
}

const FLAT: VenuePosition = { size: 0, entryPrice: 0 };
const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const scale = (v: bigint, f: number) => (v * BigInt(Math.round(f * 1e9))) / 1_000_000_000n;
const isIncrease = (type: number) => INCREASES.has(type);
const isMarket = (type: number) => type === MARKET_INCREASE || type === MARKET_DECREASE;

/**
 * What became of the orders an edit or a cancel named (`applied`, `cancelled`, or `executed` before the change), or null
 * while GMX has not said. It changes a resting order only some seconds after the request lands, which is all that `created`
 * means (docs: SDK v2 examples, "Delayed edits and cancels"). The installed SDK's types may not have the field.
 */
function outcomesOf(st: OrderStatusResponse): string[] | null {
  const orders = (st as { orderChange?: { orders?: { outcome?: string | null }[] } }).orderChange?.orders;
  return orders?.length && orders.every((o) => o.outcome) ? orders.map((o) => o.outcome!) : null;
}

/**
 * A close's size in the position's own USD (its entry value): a share of sizeInUsd closes that share of its tokens. A
 * resting close meant for the whole position is sent 10% over it, so a position that grows at a worse price stays
 * covered: GMX trims take-profit and stop-loss orders to the position when they execute.
 */
function closeUsd(p: Position, size: number, resting: boolean): bigint {
  const held = tokens(p.sizeTokens, p.market.index.decimals);
  if (size < held - p.market.spec.sizeStep / 2) return scale(p.sizeUsd, size / held);
  return resting ? scale(p.sizeUsd, (Math.max(size, held) / held) * 1.1) : p.sizeUsd;
}

export interface GmxDeps {
  http: IHttp;
  chain: ChainReader;
  context: () => Promise<GmxContext>;
  /** The feed's snapshot: oracle prices for sizing and the post-only check. */
  snapshot: (sym: MarketSym) => MarketSnapshot | null;
  pace?: Partial<typeof PACE>;
}

/** The balance a wallet holds for trading on GMX: stablecoins in the wallet, in Flume's positions, and locked in its orders. */
export function balanceUsd(ctx: GmxContext, wallet: Map<string, bigint>, positions: Position[], orders: Order[]): number {
  const stable = stableTokens(ctx);
  // Stablecoins count one for one: at the oracle's price (0.9998 one second, 1.0001 the next) the balance would drift
  // with no flow at all, and the runner would book that drift as funding.
  let usd = 0;
  for (const t of stable) usd += tokens(wallet.get(t.address.toLowerCase()) ?? 0n, t.decimals);
  for (const p of positions) {
    const t = stable.find((s) => s.address.toLowerCase() === p.collateral);
    usd += t ? tokens(p.collateralAmount, t.decimals) : p.collateralUsd;
  }
  // A resting increase holds its collateral in GMX's order vault until it fills (into the position) or is cancelled
  // (back to the wallet): still the account's money.
  for (const o of orders) {
    const t = stable.find((s) => s.address.toLowerCase() === o.collateral);
    if (t && isIncrease(o.type)) usd += tokens(o.collateralAmount, t.decimals);
  }
  return Math.round(usd * 1e6) / 1e6; // to the micro-dollar: float noise must not read as a cash move
}

/** USDC plus every stablecoin a pool Flume opens positions in takes as collateral (USDG on several). */
export function stableTokens(ctx: GmxContext): GmxToken[] {
  const out = new Map<string, GmxToken>([[ctx.cash.address.toLowerCase(), ctx.cash]]);
  for (const m of Object.values(ctx.markets)) out.set(m!.collateral.address.toLowerCase(), m!.collateral);
  return [...out.values()];
}

export function parsePosition(ctx: GmxContext, p: RawPosition): Position | null {
  const m = ctx.byAddress.get(p.marketAddress.toLowerCase());
  if (!m) return null; // not a market GMX lists for trading now
  const sizeTokens = BigInt(p.sizeInTokens);
  const sizeUsd = BigInt(p.sizeInUsd);
  if (sizeTokens <= 0n) return null;
  return {
    key: p.key, sym: m.sym, market: m, isLong: p.isLong, sizeUsd, sizeTokens,
    collateral: p.collateralTokenAddress.toLowerCase(), collateralAmount: BigInt(p.collateralAmount), collateralUsd: fromE30(p.collateralUsd),
    // The API's entryPrice is USD per whole token; size in USD over size in tokens is the same thing when it is missing.
    entryPrice: p.entryPrice ? fromE30(p.entryPrice) : fromE30(sizeUsd) / tokens(sizeTokens, m.index.decimals),
  };
}

export function parseOrder(ctx: GmxContext, o: RawOrder): Order | null {
  const m = ctx.byAddress.get(o.marketAddress.toLowerCase());
  if (!m || !(INCREASES.has(o.orderType) || DECREASES.has(o.orderType))) return null; // swaps, and other markets
  const triggerPrice = contractPrice(o.triggerPrice, m.index.decimals);
  // Without a price limit GMX stores 0 or a number past any price.
  const limit = triggerPrice > 0 ? contractPrice(o.acceptablePrice ?? '0', m.index.decimals) / triggerPrice : 0;
  return {
    key: o.key, sym: m.sym, type: o.orderType, isLong: o.isLong, sizeUsd: BigInt(o.sizeDeltaUsd), triggerPrice, limit: limit > 0 && limit < 100 ? limit : null, frozen: o.isFrozen,
    collateral: o.initialCollateralTokenAddress.toLowerCase(), collateralAmount: BigInt(o.initialCollateralDeltaAmount), at: Number(o.updatedAtTime ?? 0) * 1000,
  };
}

export class GmxVenue implements Venue {
  private ctx: GmxContext | null = null;
  private sdk: GmxApiSdk;
  private pace: typeof PACE;
  private account_: string;
  private sub: string;
  private ready = false;
  private closed = false;
  private loop?: ReturnType<typeof setTimeout>;
  private syncing: Promise<void> | null = null;
  private failures = 0;
  private lastActionAt = 0;
  private chainAt = 0;

  private subState: SubaccountState | null = null;
  private usedSince = 0n; // actions submitted since the last chain read
  private dead = false; // the chain said the subaccount can no longer trade, and the runner was told

  // What working() and cancels see: every open order in Flume's markets, at once.
  private orders = new Map<string, Order>();
  private fresh = new Map<string, number>(); // orders Flume created that the listing may not show yet -> until
  private gone = new Map<string, number>(); // orders Flume cancelled that a cached listing may still show -> until
  // What position(), account() and the balance see: positions, order collateral and the wallet as one reading,
  // published only once a changed position has been read twice (the API reads them at slightly different moments).
  private positions: Position[] = [];
  private lockedOrders: Order[] = [];
  private wallet: WalletState = { balances: new Map(), allowances: new Map() };
  private publishedSig: string | null = null;
  private candidateSig: string | null = null;
  // Per market: base units filled but not yet seen in the positions, or the reverse. Non-zero means settling.
  private pending = new Map<MarketSym, { raw: bigint; since: number }>();

  private tradesSince = 0; // unix seconds
  private seenFills = new Set<string>();
  private mine = new Set<string>(); // order keys Flume placed; fills of any other order are external
  private myRequests = new Set<string>();
  /** Requests whose order GMX has not named yet, until when to wait for the name: a fill of an unknown order may be theirs. */
  private unnamed = new Map<string, number>();
  private gaveUp = new Set<string>(); // requests of resting orders reported failed unconfirmed: theirs may still land
  private handlers: { [E in keyof VenueEvents]: VenueEvents[E][] } = { fill: [], error: [] };
  /** The main account as the SDK's "signer": it signs nothing (Flume never holds that key); the subaccount signs. */
  private owner: IAbstractSigner;

  constructor(cfg: Pick<GmxConfig, 'chainId'>, private deps: GmxDeps, private creds: VenueCredentials) {
    this.pace = { ...PACE, ...deps.pace };
    this.account_ = creds.wallet;
    this.sub = creds.token;
    this.sdk = new GmxApiSdk({ chainId: cfg.chainId as never, api: deps.http });
    const refuse = () => Promise.reject(new Error('Flume never holds the main wallet key'));
    this.owner = { address: creds.wallet, signTypedData: refuse, signMessage: refuse };
  }

  // ---- Venue ----

  async connect(): Promise<VenueAccount> {
    if (this.ready) return this.account();
    this.closed = false;
    let sub: string;
    try {
      sub = privateKeyToAddress(this.creds.secret as `0x${string}`);
    } catch {
      throw new VenueError('bad_signature', 'The subaccount private key is not a valid key.');
    }
    if (sub.toLowerCase() !== this.sub.toLowerCase()) throw new VenueError('bad_signature', 'The stored subaccount address does not match its key.');
    if (sub.toLowerCase() === this.account_.toLowerCase()) throw new VenueError('rejected', 'This is the main wallet\'s own key, which can withdraw. Use a GMX subaccount key.');
    try {
      this.ctx = await this.deps.context();
    } catch (e) {
      throw new VenueError('disconnected', `GMX markets unavailable: ${e instanceof Error ? e.message : e}`);
    }
    const s = await this.readSubaccount();
    const why = this.unusable(s);
    if (why) throw why;
    this.sdk.importSubaccount({ address: sub, privateKey: this.creds.secret as `0x${string}`, account: this.account_ });
    this.tradesSince = Math.floor(Date.now() / 1000) - TRADES_LOOKBACK_S;
    try {
      await this.sync(true);
    } catch (e) {
      throw this.toVenueError(e);
    }
    // Express orders pull collateral and the relay fee through GMX's router: with no allowance at all nothing can trade.
    if (stableTokens(this.ctx).every((t) => !this.wallet.allowances.get(t.address.toLowerCase()))) {
      throw new VenueError('rejected', `${short(this.account_)} has not approved ${this.ctx.cash.symbol} for GMX trading. Approve it in the GMX app (placing any trade there does it), then add the key again.`);
    }
    this.ready = true;
    console.log(JSON.stringify({ service: 'gmx', event: 'connected', account: short(this.account_), subaccount: short(sub), actionsLeft: Number(this.actionsLeft()), expiresAt: new Date(s.expiresAt * 1000).toISOString() }));
    this.schedule();
    return this.account();
  }

  close(): void {
    this.closed = true;
    this.ready = false;
    clearTimeout(this.loop);
    this.loop = undefined;
  }

  connected(): boolean {
    return this.ready;
  }

  account(): VenueAccount {
    return {
      accountId: 0,
      balanceUsd: this.ctx ? balanceUsd(this.ctx, this.wallet.balances, this.positions, this.lockedOrders) : 0,
      canTrade: !this.dead && this.subState !== null && !this.unusable(this.subState),
    };
  }

  position(sym: MarketSym): VenuePosition {
    const ps = this.positions.filter((p) => p.sym === sym);
    if (!ps.length) return { ...FLAT };
    const dec = ps[0].market.index.decimals; // every pool of a symbol shares its index token
    const net = ps.reduce((a, p) => a + (p.isLong ? p.sizeTokens : -p.sizeTokens), 0n);
    if (net === 0n) return { ...FLAT };
    // GMX keeps a long and a short apart, in each of a token's pools; Flume sees their net, at the entry of the side it
    // nets to.
    const side = ps.filter((p) => p.isLong === net > 0n);
    const held = side.reduce((a, p) => a + tokens(p.sizeTokens, dec), 0);
    return {
      size: tokens(net, dec),
      entryPrice: side.reduce((a, p) => a + p.entryPrice * tokens(p.sizeTokens, dec), 0) / held,
      marginUsd: ps.reduce((a, p) => a + p.collateralUsd, 0),
    };
  }

  /** GMX has no order book, so there is never a quote. */
  quote(): QuoteTarget | null {
    return null;
  }

  setQuote(): Promise<void> {
    return Promise.reject(new VenueError('rejected', 'GMX has no order book: there is nothing to quote on.'));
  }

  /**
   * `onlyOwn` (a Stop or a restart) cancels Flume's quotes, and Flume never quotes on GMX: nothing. A kill cancels
   * every order in Flume's markets in one action batch, increases first if the subaccount is short of actions, so the
   * reserve stays for the flatten that follows (GMX cancels a closed position's stop loss and take profit itself).
   * Throws while an order that could still open a position rests, so the kill keeps trying.
   * A market order goes in a batch of its own, or GMX refuses the whole sweep (ORDER_CHANGE_MIXED_BATCH), and only once
   * its contracts would take the cancel: a younger one is about to execute, and counts as still there until it has.
   */
  async cancelAll(onlyOwn = false): Promise<void> {
    this.requireReady();
    if (onlyOwn) return;
    let targets = [...this.orders.values()].filter((o) => !isMarket(o.type) || Date.now() - o.at > MARKET_CANCEL_AFTER_MS).sort((a, b) => Number(isIncrease(b.type)) - Number(isIncrease(a.type)));
    const room = this.actionsLeft() - BigInt(this.positions.length) - 1n;
    const short = BigInt(targets.length) > room;
    if (short) targets = targets.filter((o) => isIncrease(o.type)).slice(0, Math.max(0, Number(room)));
    const batches = [targets.filter((o) => isMarket(o.type)), targets.filter((o) => !isMarket(o.type))].filter((b) => b.length);
    await allOrThrow(batches.map((b) => this.cancelKeys(b.map((o) => o.key))));
    // One that was on its way when the sweep was sent. A reading begun before it does not count.
    await this.syncing?.catch(() => {});
    await this.sync().catch(() => {});
    const left = [...this.orders.values()].filter((o) => !short || isIncrease(o.type)).length;
    if (left) throw new VenueError('rejected', `${left} GMX order(s) still resting${short ? ': the subaccount is short of actions. Cancel them in GMX, or re-approve it with more actions' : ''}`);
  }

  /** Cancel these in one batch. They count as gone only once GMX says the request is done, not when the wait runs out. */
  private async cancelKeys(keys: string[]): Promise<void> {
    const st = await this.run(() => this.sdk.prepareCancelOrder({ orderIds: keys, mode: 'express', from: this.account_ }), keys.length, STATUS_PLACED, this.pace.restingWaitMs);
    if (!st.done) throw new VenueError('rejected', 'GMX has not confirmed the cancel yet.');
    for (const k of keys) this.drop(k);
  }

  /** Market-decrease every position, whole, each in its own pool, then wait to see them gone. */
  async flatten(): Promise<void> {
    this.requireReady();
    const open = [...this.positions];
    await allOrThrow(open.map(async (p) => {
      const req: PrepareOrderRequest = {
        kind: 'decrease', symbol: p.market.name, direction: p.isLong ? 'long' : 'short', orderType: 'market', size: p.sizeUsd, slippage: DEFAULT_SLIPPAGE_BPS,
        collateralToken: this.token(p.collateral).symbol, receiveToken: this.ctx!.cash.symbol, mode: 'express', from: this.account_,
      };
      const st = await this.run(() => this.sdk.prepareOrder(req), 1, STATUS_DONE, this.pace.marketWaitMs);
      this.outcome(st, false);
    }));
    for (let i = 0; i < 10 && this.positions.length; i++) {
      await new Promise((r) => setTimeout(r, this.pace.confirmMs));
      await this.sync().catch(() => {});
    }
    if (this.positions.length) throw new VenueError('rejected', `${this.positions.length} position(s) still open after the market close`);
    if (this.settling()) throw new VenueError('rejected', 'a fill is still settling on GMX; closing again in a moment');
  }

  on<E extends keyof VenueEvents>(event: E, cb: VenueEvents[E]): void {
    this.handlers[event].push(cb);
  }

  /**
   * A plan's order. GMX fills at the oracle price through keepers, all or nothing:
   *   market                  MarketIncrease / MarketDecrease, acceptable price `slippageBps` from the oracle
   *   limit, postOnly         LimitIncrease (or a take-profit LimitDecrease for a close): it waits for the oracle to
   *                           reach the price. Refused as crosses_book when the oracle is already there (it would fill
   *                           at once, as a taker), which is what PostOnly promises
   *   limit, IOC              a market order whose acceptable price is the limit (and within `slippageBps`); '' without
   *                           sending when the impact curve's touch is already past it: an IOC that cannot fill does nothing
   *   trigger, close          StopLossDecrease or LimitDecrease (take profit) by which side of the market it is on
   *   trigger, open           StopIncrease (a stop entry), or LimitIncrease for a trigger on the limit side
   * An order against an open position reduces it, in the pool it is held in (GMX holds longs and shorts apart, so it
   * never flips one). Anything else opens in the symbol's chosen pool (GmxContext.markets), any market GMX lists.
   * Resolves with GMX's order key; it stays working() while it rests.
   */
  async placeOrder(o: OrderSpec): Promise<string> {
    this.requireReady();
    const m = this.ctx!.markets[o.sym];
    if (!m) throw new VenueError('rejected', `${o.sym} is not tradable on GMX`);
    const t = this.translate(o, m);
    if (!t) return '';
    if (t.increase && this.actionsLeft() <= RESERVED_ACTIONS) {
      throw new VenueError('rejected', `The GMX subaccount has ${this.actionsLeft()} actions left, which Flume keeps for closing. Re-approve it in GMX with more actions.`);
    }
    const st = await this.run(() => this.sdk.prepareOrder(t.req), 1, t.resting ? STATUS_PLACED : STATUS_DONE, t.resting ? this.pace.restingWaitMs : this.pace.marketWaitMs, t.resting);
    const key = this.outcome(st, t.resting);
    if (key && st.status === 'created') {
      this.fresh.set(key, Date.now() + this.pace.freshMs);
      const req = t.req;
      // GMX gives a stop loss no price limit, whatever it is asked.
      const allowed = 'acceptablePriceImpactBps' in req && req.acceptablePriceImpactBps != null && req.orderType !== 'stop-loss' ? Number(req.acceptablePriceImpactBps) / 1e4 : null;
      this.orders.set(key, {
        key, sym: o.sym, isLong: req.direction === 'long', frozen: false, triggerPrice: o.trigger?.price ?? o.price ?? 0, at: Date.now(),
        sizeUsd: req.size ?? 0n, limit: allowed == null ? null : 1 + (o.side === 'bid' ? allowed : -allowed),
        type: t.increase ? (req.orderType === 'stop-market' ? STOP_INCREASE : req.orderType === 'limit' ? LIMIT_INCREASE : MARKET_INCREASE)
          : req.orderType === 'stop-loss' ? STOP_LOSS : req.orderType === 'take-profit' ? LIMIT_DECREASE : MARKET_DECREASE,
        collateral: (req.collateralToPay?.token === m.collateral.symbol ? m.collateral : this.ctx!.cash).address.toLowerCase(), collateralAmount: req.collateralToPay?.amount ?? 0n,
      });
    }
    return key;
  }

  async cancelOrder(key: string): Promise<void> {
    this.requireReady();
    if (!this.orders.has(key)) return;
    try {
      await this.cancelKeys([key]);
    } catch (e) {
      // Filled or cancelled under us: the order is gone, which is what the cancel wanted.
      if (!(e instanceof VenueError && /not found|does not exist|no order/i.test(e.message))) throw e;
      this.drop(key);
    }
  }

  /**
   * Move a resting order's price and/or size (base units) in place: one action, GMX's UpdateOrder, under the same key.
   * A GMX order has one price, its trigger (a limit's too): `triggerPrice` or `price`, whichever is given. Its size is in
   * USD, as when it was placed: an entry's at its own price, so a new price alone changes that too or the entry would
   * change size; a close's as a share of the position. Its acceptable price moves along with the trigger: with the old one
   * GMX freezes the order at the new trigger instead of filling it (docs: SDK v2 examples, "Edit orders").
   * Resolves once the change is in force. Otherwise the order works on as it was, and stays on record that way.
   */
  async amendOrder(key: string, change: OrderChange): Promise<string> {
    this.requireReady();
    const o = this.orders.get(key);
    if (!o) throw new VenueError('rejected', 'No such working order.');
    const moved = change.triggerPrice ?? change.price;
    const price = moved ?? o.triggerPrice;
    let newSize: bigint | undefined;
    if (isIncrease(o.type)) {
      if (change.size != null) newSize = toE30(change.size * price);
      else if (moved != null && o.triggerPrice > 0) newSize = (o.sizeUsd * toE30(price)) / toE30(o.triggerPrice);
    } else if (change.size != null) {
      const held = this.largest(o.sym, o.isLong);
      if (!held) throw new VenueError('rejected', `No ${o.sym} position for this order to close.`);
      newSize = closeUsd(held, change.size, true);
    }
    const st = await this.run(() => this.sdk.prepareEditOrder({
      orderIds: [key], mode: 'express', from: this.account_,
      ...(moved != null && { newTriggerPrice: toE30(moved) }),
      ...(moved != null && o.limit != null && { newAcceptablePrice: toE30(moved * o.limit) }),
      ...(newSize != null && { newSize }),
    }), 1, STATUS_PLACED, this.pace.restingWaitMs);
    if (!st.done) throw new VenueError('unconfirmed', 'GMX has not confirmed the change yet. The order still works on its old terms and may yet take the new ones: check it in GMX before changing it again.');
    const outcome = outcomesOf(st)?.[0];
    if (st.status === 'cancelled' || (outcome && outcome !== 'applied') || !this.orders.has(key)) {
      throw new VenueError('rejected', `GMX did not make the change: ${outcome === 'executed' ? 'the order executed first' : st.cancellationReason ?? 'the order is gone or was left as it was'}.`);
    }
    // Frozen orders unfreeze when edited (GMX), and the new terms are what the listing will say next.
    this.orders.set(key, { ...o, triggerPrice: price, sizeUsd: newSize ?? o.sizeUsd, frozen: false });
    return key;
  }

  working(key: string): boolean {
    // A frozen order is one a keeper could not execute: it never will until edited, so it is not protecting anything.
    const o = this.orders.get(key);
    return !!o && !o.frozen;
  }

  settling(): boolean {
    if (this.candidateSig !== null) return true;
    const now = Date.now();
    for (const [sym, p] of this.pending) {
      if (now - p.since < SETTLE_TIMEOUT_MS) return true;
      console.warn(JSON.stringify({ service: 'gmx', event: 'settle_timeout', sym, raw: String(p.raw) }));
      this.pending.delete(sym);
    }
    return false;
  }

  /** Order actions the subaccount may still send: its on-chain allowance less what was sent since it was read. */
  actionsLeft(): bigint {
    const s = this.subState;
    if (!s) return 0n;
    const left = s.maxAllowed - s.used - this.usedSince;
    return left > 0n ? left : 0n;
  }

  // ---- orders ----

  /** OrderSpec to GMX's prepare request. Exported through the class for the tests; throws VenueError on what cannot be sent. */
  translate(o: OrderSpec, m: GmxMarket): Translated | null {
    if (!(o.size > 0) || !Number.isFinite(o.size)) throw new VenueError('rejected', `invalid size ${o.size} ${o.sym}`);
    const snap = this.deps.snapshot(o.sym);
    if (!snap?.bestBid || !snap.bestAsk) throw new VenueError('rejected', `No GMX price for ${o.sym} yet.`);
    const buy = o.side === 'bid';
    const step = m.spec.sizeStep;
    const against = this.largest(o.sym, !buy);
    if (o.close && !against) throw new VenueError('rejected', `No ${o.sym} position for this order to close.`);
    const touch = buy ? snap.bestAsk : snap.bestBid;
    // An IOC limit is a market order whose acceptable price is the limit. Already past it: nothing can fill.
    const iocSlip = o.price != null && !o.postOnly && !o.trigger ? (buy ? o.price - touch : touch - o.price) / touch : null;
    if (iocSlip !== null && iocSlip < 0) return null;
    const cap = Math.round(o.slippageBps ?? DEFAULT_SLIPPAGE_BPS);
    const slippage = iocSlip !== null ? Math.min(Math.floor(iocSlip * 1e4), cap) : cap;
    // GMX fires a limit when the oracle reaches it (the impact curve only prices the fill): one already there is a taker.
    const crosses = o.price != null && o.postOnly && !o.trigger && (buy ? o.price >= snap.oracle : o.price <= snap.oracle);
    if (crosses) throw new VenueError('crosses_book', `PostOnly order would fill at once: the oracle price is ${snap.oracle}.`);
    const base = { symbol: m.name, mode: 'express' as const, from: this.account_ };
    // Limit and trigger orders take their acceptable price as an impact allowance around the trigger.
    const allowance = o.slippageBps != null ? { acceptablePriceImpactBps: BigInt(Math.round(o.slippageBps)) } : {};

    if (against) {
      const held = tokens(against.sizeTokens, against.market.index.decimals);
      if (!o.close && o.size > held + step / 2) {
        throw new VenueError('rejected', `This order would turn the ${o.sym} ${against.isLong ? 'long' : 'short'} into a ${against.isLong ? 'short' : 'long'}. GMX keeps longs and shorts apart: close it first, then open the other side.`);
      }
      const resting = !!o.trigger || (o.price != null && !!o.postOnly);
      const size = closeUsd(against, o.size, resting);
      const direction = against.isLong ? 'long' : 'short';
      const closing = {
        kind: 'decrease' as const, symbol: against.market.name, direction: direction as 'long' | 'short', size,
        collateralToken: this.token(against.collateral).symbol, receiveToken: this.ctx!.cash.symbol, keepLeverage: true,
      };
      if (o.trigger) {
        // A long's stop loss fires at or below its price, its take profit at or above; a short's the other way round.
        const stop = against.isLong ? o.trigger.when === 'lte' : o.trigger.when === 'gte';
        return { resting, increase: false, req: { ...base, ...closing, orderType: stop ? 'stop-loss' : 'take-profit', triggerPrice: toE30(o.trigger.price), ...allowance } };
      }
      if (resting) return { resting, increase: false, req: { ...base, ...closing, orderType: 'take-profit', triggerPrice: toE30(o.price!), ...allowance } };
      return { resting, increase: false, req: { ...base, ...closing, orderType: 'market', slippage } };
    }

    // Opening or adding: the order's own price (limit or trigger) sizes it, else the side it buys or sells at.
    const lev = o.leverage;
    if (!(lev > 0)) throw new VenueError('rejected', `invalid leverage ${o.leverage}`);
    if (lev > m.spec.maxLeverage) throw new VenueError('rejected', `GMX allows at most ${m.spec.maxLeverage}x on ${o.sym}.`);
    const px = o.trigger?.price ?? o.price ?? touch;
    const notional = o.size * px;
    const collateralUsd = notional / lev;
    const minUsd = m.minCollateralUsd + (notional * m.spec.takerFeeBps) / 1e4;
    if (collateralUsd < minUsd * 1.05) throw new VenueError('rejected', `GMX needs at least $${(minUsd * 1.05).toFixed(2)} of collateral for this order: raise the size or lower the leverage.`);
    // Pay in the market's own collateral when the wallet holds enough (no swap), else in USDC, which GMX swaps.
    const own = rawUp(collateralUsd, m.collateral.decimals);
    const pay = (this.wallet.balances.get(m.collateral.address.toLowerCase()) ?? 0n) >= own ? m.collateral : this.ctx!.cash;
    const amount = rawUp(collateralUsd, pay.decimals);
    const have = this.wallet.balances.get(pay.address.toLowerCase()) ?? 0n;
    if (have < amount) throw new VenueError('rejected', `Not enough ${pay.symbol} in ${short(this.account_)}: this order needs ${tokens(amount, pay.decimals).toFixed(2)}, the wallet holds ${tokens(have, pay.decimals).toFixed(2)}.`);
    if ((this.wallet.allowances.get(pay.address.toLowerCase()) ?? 0n) < amount) {
      throw new VenueError('rejected', `${pay.symbol} is not approved for GMX trading (or not enough of it). Approve it in the GMX app, then try again.`);
    }
    const opening = { kind: 'increase' as const, direction: buy ? ('long' as const) : ('short' as const), size: toE30(notional), collateralToken: m.collateral.symbol, collateralToPay: { amount, token: pay.symbol } };
    if (o.trigger) {
      // A stop entry buys strength (at or above) or sells weakness (at or below); the other way round is a limit.
      const stop = buy ? o.trigger.when === 'gte' : o.trigger.when === 'lte';
      return { resting: true, increase: true, req: { ...base, ...opening, orderType: stop ? 'stop-market' : 'limit', triggerPrice: toE30(o.trigger.price), ...allowance } };
    }
    if (o.price != null && o.postOnly) return { resting: true, increase: true, req: { ...base, ...opening, orderType: 'limit', triggerPrice: toE30(o.price), ...allowance } };
    return { resting: false, increase: true, req: { ...base, ...opening, orderType: 'market', slippage } };
  }

  /**
   * Prepare, sign, submit, then follow the request's status until it reaches one of `until` (or the wait runs out,
   * when it returns the last status it saw). Each order in the batch spends one of the subaccount's actions.
   * `done`: it reached one, and a change GMX applies after a delay has taken effect.
   * `resting`: a new order that will rest. One that lands after the wait is cancelled, since its caller was told it failed.
   */
  private async run(prepare: () => Promise<PrepareOrderResponse>, actions: number, until: Set<string>, waitMs: number, resting = false): Promise<OrderStatusResponse & { done: boolean }> {
    let prepared: PrepareOrderResponse;
    try {
      prepared = await prepare();
    } catch (e) {
      throw this.toVenueError(e);
    }
    for (const w of prepared.validationWarnings ?? []) console.warn(JSON.stringify({ service: 'gmx', event: 'order_warning', code: w.code, message: w.message }));
    let signature: string;
    try {
      // The SDK checks the typed data before signing: GMX's relay router on this chain, and no receiver but the account.
      signature = await this.sdk.signOrder(prepared, this.owner);
    } catch (e) {
      const err = new VenueError('fatal', `Refused to sign a GMX order: ${e instanceof Error ? e.message : e}`);
      this.emit('error', err);
      throw err;
    }
    this.lastActionAt = Date.now();
    this.myRequests.add(prepared.requestId);
    let status: OrderStatusResponse | null = null;
    try {
      const sent = await this.sdk.submitOrder({
        mode: prepared.mode, requestId: prepared.requestId, signature, from: this.account_,
        eip712Data: { batchParams: prepared.payload.batchParams, relayParams: prepared.payload.relayParams },
      });
      status = sent;
    } catch (e) {
      // A refusal is final. A timeout or a 5xx may still have landed: its status says, so it is not sent again.
      if (e instanceof HttpError && e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 429) throw this.toVenueError(e);
    }
    if (status && (status.error || status.status === 'relay_failed' || status.status === 'relay_reverted')) throw this.statusError(status);
    this.usedSince += BigInt(actions);
    const delayed = (prepared as { delayedOrderChange?: { delaySeconds?: number } }).delayedOrderChange;
    const deadline = Date.now() + waitMs + (delayed?.delaySeconds ?? 0) * 1000;
    this.unnamed.set(prepared.requestId, deadline);
    const done = (s: OrderStatusResponse) => until.has(s.status) && (s.status !== 'created' || !(delayed || 'orderChange' in s) || outcomesOf(s) !== null);
    while (!status || !done(status)) {
      if (this.closed) throw new VenueError('disconnected', 'venue closed');
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, this.pace.statusMs));
      status = await this.sdk.fetchOrderStatus({ requestId: prepared.requestId }).catch(() => status);
      if (status?.orderKeys?.length) {
        for (const k of status.orderKeys) this.mine.add(k); // its fill can be listed before its status says executed
        this.unnamed.delete(prepared.requestId);
      }
    }
    this.unnamed.delete(prepared.requestId);
    if (resting && !until.has(status?.status ?? '')) this.gaveUp.add(prepared.requestId);
    if (!status) throw new VenueError('disconnected', `GMX did not confirm the order. If it still lands, Flume ${resting ? 'cancels it' : 'will see it in the account'}.`);
    if (status.status === 'relay_failed' || status.status === 'relay_reverted') throw this.statusError(status);
    for (const k of status.orderKeys ?? []) this.mine.add(k);
    this.schedule(0); // read the account now: a fill or a new order is waiting there
    return { ...status, done: done(status) };
  }

  /** An order request's final word: its key, or why GMX dropped it. */
  private outcome(st: OrderStatusResponse, resting: boolean): string {
    const key = st.orderKeys?.[0] ?? '';
    if (st.status === 'cancelled') {
      const reason = st.cancellationReason ?? st.error?.message ?? '';
      throw new VenueError('rejected', `GMX cancelled the order${reason ? `: ${REASONS[reason] ?? reason}` : ''}.`);
    }
    if (st.status === 'executed' || st.status === 'created') return key;
    // Still on its way when the wait ran out.
    if (resting) throw new VenueError('rejected', 'GMX has not confirmed the order yet. If it still lands, Flume cancels it.');
    if (!key) throw new VenueError('unconfirmed', 'GMX had not executed the market order yet. It may still fill; Flume will see it in the account.');
    return key;
  }

  private drop(key: string): void {
    this.orders.delete(key);
    this.fresh.delete(key);
    this.gone.set(key, Date.now() + this.pace.freshMs);
  }

  /** The symbol's position on this side; the largest when it is held in several pools. */
  private largest(sym: MarketSym, isLong: boolean): Position | undefined {
    return this.positions.filter((p) => p.sym === sym && p.isLong === isLong).sort((a, b) => Number(b.sizeTokens - a.sizeTokens))[0];
  }

  private token(address: string): GmxToken {
    return this.ctx!.tokens.get(address.toLowerCase()) ?? this.ctx!.cash;
  }

  private requireReady(): void {
    if (!this.ready) throw new VenueError('disconnected', 'GMX account is not connected');
  }

  // ---- the subaccount ----

  private async readSubaccount(): Promise<SubaccountState> {
    let s: SubaccountState;
    try {
      s = await this.deps.chain.subaccount(this.account_, this.sub);
    } catch (chainErr) {
      // The RPC is down: GMX's API reads the same DataStore.
      try {
        const r = await this.sdk.fetchSubaccountStatus({ account: this.account_, subaccountAddress: this.sub });
        s = { listed: r.active, expiresAt: Number(r.expiresAt), maxAllowed: BigInt(r.maxAllowedCount), used: BigInt(r.currentActionsCount) };
      } catch {
        throw new VenueError('disconnected', `Could not read the GMX subaccount approval: ${chainErr instanceof Error ? chainErr.message : chainErr}`);
      }
    }
    this.subState = s;
    this.usedSince = 0n;
    this.chainAt = Date.now();
    return s;
  }

  /** Why the subaccount cannot trade (as the error connect throws), or null. */
  private unusable(s: SubaccountState): VenueError | null {
    const who = `GMX subaccount ${short(this.sub)} of ${short(this.account_)}`;
    if (!s.listed) return new VenueError('read_only_key', `${who} is not approved. Approve it with your main wallet in GMX (One-Click Trading), then add the key again.`);
    if (s.expiresAt * 1000 <= Date.now()) return new VenueError('revoked', `The approval of ${who} expired on ${new Date(s.expiresAt * 1000).toISOString().slice(0, 10)}. Re-approve it in GMX with your main wallet, then add the key again.`);
    if (s.maxAllowed - s.used - this.usedSince <= 0n) return new VenueError('revoked', `${who} has used all ${s.maxAllowed} actions it was approved for. Re-approve it in GMX with more actions, then add the key again.`);
    return null;
  }

  // ---- polling ----

  private schedule(ms?: number): void {
    if (this.closed) return;
    clearTimeout(this.loop);
    const busy = Date.now() - this.lastActionAt < 30_000 || this.fresh.size > 0 || this.settling();
    this.loop = setTimeout(() => void this.tick(), ms ?? (busy ? this.pace.pollFastMs : this.pace.pollSlowMs));
    this.loop.unref();
  }

  private async tick(): Promise<void> {
    try {
      if (Date.now() - this.chainAt > this.pace.chainMs) {
        const why = this.unusable(await this.readSubaccount());
        if (why && !this.dead) {
          this.dead = true;
          this.emit('error', why);
        }
      }
      await this.sync();
      if (this.failures >= 3 && !this.closed) {
        this.ready = true; // back: the runner reconciles positions on the next tick
        console.log(JSON.stringify({ service: 'gmx', event: 'reconnected', account: short(this.account_) }));
      }
      this.failures = 0;
    } catch (e) {
      if (++this.failures === 3) {
        this.ready = false;
        this.emit('error', new VenueError('disconnected', `GMX account reads failing: ${e instanceof Error ? e.message : e}`));
      }
    }
    this.schedule(this.candidateSig !== null ? this.pace.confirmMs : undefined);
  }

  /** One reading of the account: open orders, positions, the wallet and new fills. */
  private sync(first = false): Promise<void> {
    this.syncing ??= this.read(first).finally(() => (this.syncing = null));
    return this.syncing;
  }

  private async read(first: boolean): Promise<void> {
    const ctx = this.ctx!;
    const address = this.account_;
    const [orders, positions, wallet, trades] = await Promise.all([
      this.deps.http.fetchJson<RawOrder[]>('/v1/orders', { query: { address } }),
      this.deps.http.fetchJson<RawPosition[]>('/v1/positions', { query: { address } }),
      this.deps.chain.wallet(address, stableTokens(ctx).map((t) => t.address)),
      this.fetchTrades(),
    ]);
    const now = Date.now();
    for (const [k, until] of this.gone) if (now > until) this.gone.delete(k);
    const listed = new Map<string, Order>();
    for (const raw of orders) {
      const o = parseOrder(ctx, raw);
      if (!o || this.gone.has(o.key)) continue;
      if (raw.requestId && this.myRequests.has(raw.requestId)) this.mine.add(o.key); // landed after its status wait ran out
      listed.set(o.key, o);
    }
    for (const t of trades) this.onTrade(t);
    for (const [key, until] of this.fresh) {
      const known = this.orders.get(key);
      if (listed.has(key) || now > until || !known) this.fresh.delete(key);
      else listed.set(key, known); // created moments ago, not listed yet
    }
    this.orders = listed;
    for (const raw of orders) if (raw.requestId && listed.has(raw.key) && this.gaveUp.delete(raw.requestId)) pull(this, raw.key);
    this.publish(positions.map((p) => parsePosition(ctx, p)).filter((p): p is Position => !!p), [...listed.values()].filter((o) => !this.fresh.has(o.key)), wallet, first);
  }

  /**
   * Positions, order collateral and the wallet come from separate reads that can straddle the block that changed them
   * (collateral out of a position, into the wallet). A change is believed only when the next reading repeats it, and
   * the three are published together, so the balance never counts the same dollars twice or not at all.
   */
  private publish(positions: Position[], orders: Order[], wallet: WalletState, first: boolean): void {
    const sig = [...positions.map((p) => `${p.key}:${p.sizeTokens}:${p.collateralAmount}`), ...orders.filter((o) => isIncrease(o.type)).map((o) => `${o.key}:${o.collateralAmount}`)].sort().join('|');
    if (!first && sig !== this.publishedSig && sig !== this.candidateSig) {
      this.candidateSig = sig;
      return;
    }
    const before = new Map<MarketSym, bigint>();
    for (const p of this.positions) before.set(p.sym, (before.get(p.sym) ?? 0n) + (p.isLong ? p.sizeTokens : -p.sizeTokens));
    const after = new Map<MarketSym, bigint>();
    for (const p of positions) after.set(p.sym, (after.get(p.sym) ?? 0n) + (p.isLong ? p.sizeTokens : -p.sizeTokens));
    if (first) this.pending.clear(); // a fresh reading is the whole truth, fills replayed before it included
    else for (const sym of new Set([...before.keys(), ...after.keys()])) this.settle(sym, (after.get(sym) ?? 0n) - (before.get(sym) ?? 0n), true);
    this.positions = positions;
    this.lockedOrders = orders;
    this.wallet = wallet;
    this.publishedSig = sig;
    this.candidateSig = null;
  }

  /** Fills and position changes each move a market's pending count; it is settled when they meet. */
  private settle(sym: MarketSym, raw: bigint, fromPositions: boolean): void {
    if (raw === 0n) return;
    const p = this.pending.get(sym);
    const next = (p?.raw ?? 0n) + (fromPositions ? -raw : raw);
    if (next === 0n) this.pending.delete(sym);
    else this.pending.set(sym, { raw: next, since: p?.since ?? Date.now() });
  }

  async readFills(since: number): Promise<void> {
    try {
      for (const t of await this.fetchTrades(Math.floor(since / 1000))) this.onTrade(t, true);
    } catch (e) {
      throw this.toVenueError(e);
    }
  }

  private async fetchTrades(since = this.tradesSince): Promise<RawTrade[]> {
    const out: RawTrade[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 5; page++) {
      const r = await this.deps.http.fetchJson<{ trades: RawTrade[]; nextCursor: string | null; hasMore: boolean }>('/v1/trades', {
        query: { address: this.account_, actions: 'OrderExecuted', since, limit: 100, cursor },
      });
      out.push(...r.trades);
      if (!r.hasMore || !r.nextCursor) break;
      cursor = r.nextCursor;
    }
    // Newest first on the wire; fills go out oldest first.
    out.sort((a, b) => a.timestamp - b.timestamp);
    if (out.length) this.tradesSince = Math.max(this.tradesSince, out[out.length - 1].timestamp - TRADES_OVERLAP_S);
    return out;
  }

  /**
   * One executed order as a fill. GMX reports the order's PnL after its costs (pnlUsd); the costs are the position
   * fee less any referral discount, plus the borrowing and funding settled by this change, in the collateral token,
   * plus a decrease's own collateral swap. realizedUsd is pnlUsd with those added back, so realised minus fee is
   * exactly what the account gained or lost. All GMX orders fill whole, so a fill ends its order.
   */
  private onTrade(t: RawTrade, history = false): void {
    const m = t.marketAddress && this.ctx!.byAddress.get(t.marketAddress.toLowerCase());
    const raw = BigInt(t.sizeDeltaInTokens ?? 0);
    if (!m || raw === 0n || !(INCREASES.has(t.orderType) || DECREASES.has(t.orderType))) return; // swaps, collateral-only edits
    const id = `gmx:${t.id}`;
    if (this.seenFills.has(id)) return;
    // Perhaps the order Flume has just sent, which GMX has not named yet: read again at the next look, within the overlap.
    if (!history && !this.mine.has(t.orderKey) && [...this.unnamed.values()].some((until) => Date.now() < until)) return;
    if (this.seenFills.size > 10_000) this.seenFills = new Set([...this.seenFills].slice(-2_000));
    this.seenFills.add(id);
    this.orders.delete(t.orderKey);
    this.fresh.delete(t.orderKey);
    const side: Side = INCREASES.has(t.orderType) === !!t.isLong ? 'bid' : 'ask';
    if (!history) this.settle(m.sym, side === 'bid' ? raw : -raw, false); // one read back is in the positions already
    const cost = BigInt(t.positionFeeAmount ?? 0) - BigInt(t.traderDiscountAmount ?? 0) + BigInt(t.borrowingFeeAmount ?? 0) + BigInt(t.fundingFeeAmount ?? 0) + BigInt(t.liquidationFeeAmount ?? 0);
    const feeUsd = fromE30(cost * BigInt(t.collateralTokenPriceMin ?? 0)) + (DECREASES.has(t.orderType) ? fromE30(t.swapFeeUsd ?? '0') : 0);
    const round = (x: number) => Math.round(x * 1e6) / 1e6;
    this.emit('fill', {
      id,
      sym: m.sym,
      side,
      price: contractPrice(t.executionPrice ?? '0', m.index.decimals),
      size: tokens(raw, m.index.decimals),
      feeUsd: round(feeUsd),
      realizedUsd: round(fromE30(t.pnlUsd ?? '0') + feeUsd),
      // Nothing on GMX is a maker. A filled limit (or take profit) waited for its price, which is what Flume counts.
      isMaker: t.orderType === LIMIT_INCREASE || t.orderType === LIMIT_DECREASE,
      ts: t.timestamp * 1000,
      external: !this.mine.has(t.orderKey),
      orderKey: t.orderKey,
    });
  }

  // ---- errors ----

  private toVenueError(e: unknown): VenueError {
    if (e instanceof VenueError) return e;
    const msg = e instanceof Error ? e.message : String(e);
    if (e instanceof HttpError) {
      if (e.statusCode === 429) return new VenueError('rate_limited', `GMX API rate limit: ${msg}`);
      if (e.statusCode >= 500) return new VenueError('disconnected', `GMX API unavailable: ${msg}`);
      // One change at a time (ORDER_CHANGE_PENDING).
      if (e.statusCode === 409) return new VenueError('rejected', 'GMX is still applying an earlier change to this order. Try again in a few seconds.');
      const p = parsePrepareOrderError(e);
      if (p?.code === 'INSUFFICIENT_LIQUIDITY') return new VenueError('rejected', 'GMX has not enough liquidity for this size right now.');
      if (p?.code === 'POSITION_NOT_FOUND') return new VenueError('rejected', 'GMX found no position for this order to reduce.');
      const detail = p ? (typeof p.message === 'string' ? p.message : Object.entries(p.message).map(([k, v]) => `${k}: ${v.message}`).join('; ')) : msg;
      return new VenueError('rejected', `GMX refused the order: ${detail}`);
    }
    // The SDK's own check, run before each prepare: the chain no longer lets this subaccount act.
    if (/subaccount is not active/i.test(msg)) {
      this.chainAt = 0; // read the approval again on the next poll, which tells the runner if it is gone
      return new VenueError('revoked', 'The GMX subaccount can no longer trade (expired, removed or out of actions). Re-approve it in GMX.');
    }
    return new VenueError('disconnected', `GMX request failed: ${msg}`);
  }

  private statusError(st: OrderStatusResponse): VenueError {
    const text = `${st.error?.code ?? ''} ${st.error?.message ?? st.cancellationReason ?? st.status}`.trim();
    if (/subaccount/i.test(text)) {
      this.chainAt = 0;
      return new VenueError('revoked', `GMX refused the subaccount: ${text}`);
    }
    const reason = Object.keys(REASONS).find((r) => text.includes(r));
    return new VenueError('rejected', `GMX could not place the order: ${reason ? REASONS[reason] : text}`);
  }

  private emit<E extends keyof VenueEvents>(event: E, arg: Parameters<VenueEvents[E]>[0]): void {
    for (const cb of this.handlers[event]) {
      try {
        (cb as (a: typeof arg) => void)(arg);
      } catch (e) {
        console.error(`[gmx] ${event} listener failed:`, e instanceof Error ? e.message : e);
      }
    }
  }
}

/** The key form's two values as credentials; throws VenueError('rejected') naming the field that is wrong. */
export function parseKey(account: string, subaccountKey: string): VenueCredentials {
  let main: string;
  try {
    main = getAddress(account.trim());
  } catch {
    throw new VenueError('rejected', 'Main wallet: not an address (0x followed by 40 hex characters).');
  }
  const hex = subaccountKey.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) throw new VenueError('rejected', 'Subaccount private key: expected 64 hex characters (0x optional).');
  const secret = `0x${hex.toLowerCase()}` as const;
  let sub: string;
  try {
    sub = privateKeyToAddress(secret);
  } catch {
    throw new VenueError('rejected', 'Subaccount private key: not a valid private key.');
  }
  if (sub.toLowerCase() === main.toLowerCase()) {
    throw new VenueError('rejected', 'Subaccount private key: this is the main wallet\'s own key, which can withdraw. Use the key of a GMX subaccount instead.');
  }
  return { wallet: main, accountId: 0, token: sub, secret };
}

async function allOrThrow(work: Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(work)).find((r) => r.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}
