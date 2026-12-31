// Trading for one dYdX subaccount through a permissioned key: an authenticator on the owner's account that lets this
// key place and cancel orders and do nothing else. Orders go to a validator node as signed transactions; what the
// account does comes back on the indexer's v4_subaccounts stream, which rebuilds local state on every subscription.
//
// Quotes are short-term orders. They live until a block at most 40 blocks ahead (~25 s; ShortBlockWindow in
// x/clob/types/constants.go at protocol v9.10.0) and dYdX cancels them only best-effort: a proposer that missed the
// cancel can still match the order until its block passes. So each quote side keeps one client id for as long as its
// order has not filled: an amend, a keep-alive and a re-quote after a cancel are all the same order id placed again with
// a later goodTilBlock, which replaces it wherever it still rests. At most one order per side can rest, whatever the
// network delivered. After a fill the side moves to a fresh client id, because placing a part-filled id again only
// rests what is left of it. When this process or the indexer stalls, quotes stop being renewed and expire by themselves.
//
// dYdX has no modify message either: amendOrder replaces an order the way its kind allows (amendOrder).

import { randomInt } from 'node:crypto';
import type { MarketSym, QuoteTarget, Side } from '@monday/core';
import {
  VenueError, type MarketSnapshot, type OrderChange, type OrderSpec, type OwnOrders, type Venue, type VenueAccount, type VenueCredentials, type VenueEvents,
  type VenuePosition,
} from '../types';
import {
  batchCancelMsg, cancelMsg, checkAuthenticator, CONDITIONAL, isGone, isHeightError, LONG_TERM, orderUuid, placeMsg, SHORT_TERM, signTx, subaccountUuid, txError,
  walletFrom, type KeyScope, type Node, type OrderParams, type OrderRef, type Signer, type TxResult,
} from './chain';
import { getJson, toQuantums, toSubticks, type DydxContext, type DydxMarket } from './rest';
import { openLink, type Link } from './socket';

// A short-term order's goodTilBlock: this far past the indexer's block height. The node accepts up to 40 past its next
// block; 32 leaves room for the node to run a few blocks behind the indexer.
const AHEAD = 32;
const WINDOW = 40;
// A resting quote is placed again when this few blocks are left (~3.6 s at ~0.6 s a block), so it never lapses while
// the runner still wants it.
const RENEW_LEFT = 6;
// Plans' resting orders and triggers are stateful and rest until cancelled: as long as the chain allows, which is 95 days
// past the block's time (StatefulOrderTimeWindow, x/clob/types/constants.go). An hour less, so a clock running ahead of
// the block's never crosses it.
const STATEFUL_TTL_S = 95 * 86_400 - 3_600;
// A stateful order the indexer has not reported this many blocks after the node took it is looked up over REST.
const CONFIRM_BLOCKS = 30;
const BOOT_TIMEOUT_MS = 20_000;
const DEFAULT_SLIPPAGE_BPS = 50;
// A kill's close: bounded, but wide enough that a thin book still takes it.
const FLATTEN_SLIPPAGE_BPS = 100;
const POST_ONLY_CROSSED = 'ORDER_REMOVAL_REASON_POST_ONLY_WOULD_CROSS_MAKER_ORDER';

interface Order {
  key: string; // the indexer's order id (a UUID derived from the chain's order id), unique per subaccount
  m: DydxMarket;
  ref: OrderRef;
  side: Side;
  price: number;
  size: number;
  filled: number;
  gtb: number; // short-term: the last block it may match in; 0 for stateful orders
  /**
   * cancelling: a cancel was accepted; a short-term order may still match until its block passes. unsure: a replacement
   * was refused or its answer lost, so the old version may or may not rest; not quoted, but a sweep still cancels it.
   */
  state: 'live' | 'cancelling' | 'unsure';
  /** How it executes, enough to place it again changed (amendOrder). Null for fill-or-kill, which Flume never places. */
  terms: Terms | null;
}

interface Terms {
  tif: 'gtt' | 'post' | 'ioc';
  reduceOnly: boolean;
  /** clientMetadata 1: a stop-market, whose limit is only its trigger's slippage cap. */
  market: boolean;
  trigger?: { kind: 'stop' | 'tp'; price: number };
  /** Stateful orders: when it expires, unix seconds. */
  gtbt?: number;
}

/** A stateful order to place: what it is and, for amendOrder, the id and expiry to place it under. */
interface Stateful {
  m: DydxMarket;
  side: Side;
  size: number;
  price: number;
  flags: typeof LONG_TERM | typeof CONDITIONAL;
  tif: Terms['tif'];
  reduceOnly: boolean;
  condition?: { kind: 'stop' | 'tp'; trigger: number };
  market?: boolean;
  /** A take-profit standing in for a resting reduce-only limit (placeOrder): its price is the trigger. */
  restingClose?: boolean;
  clientId?: number;
  gtbt?: number;
}

/** A quote side's order id, kept across cancels until it fills. `gtb` is the latest block it was placed or cancelled until. */
interface Slot { cid: number; key: string; gtb: number; filled: boolean }

/** A stateful order the node took, waiting for the indexer to say it rests. */
interface Wait { ref: OrderRef; deadline: number; checking?: boolean; cancel?: boolean; resolve: (key: string) => void; reject: (e: VenueError) => void }

export interface VenueDeps {
  cfg: { indexerUrl: string; wsUrl: string; chainId: string };
  context: () => Promise<DydxContext>;
  node: () => Node;
  /** The public book, for the price cap of market orders. */
  snapshot: (sym: MarketSym) => MarketSnapshot | null;
}

const FLAT: VenuePosition = { size: 0, entryPrice: 0 };
/** A whole number of steps, without float residue (6 x 0.0001 is 0.0006000000000000001), whatever the step. */
const onGrid = (x: number, step: number) => Number((Math.round(x / step) * step).toPrecision(15));
const signed = (size: unknown, side: unknown) => Math.abs(Number(size ?? 0)) * (side === 'SHORT' ? -1 : 1);
/** A limit that only executes at once is a cap, which rounding must not move past; a resting one goes to the nearest tick. */
const capRounding = (tif: Terms['tif'], side: Side) => (tif !== 'ioc' ? 'round' : side === 'bid' ? 'floor' : 'ceil');

export class DydxVenue implements Venue {
  private ctx: DydxContext | null = null;
  private signer: Signer | null = null;
  private scope: KeyScope | null = null;
  private subUuid: string;
  private seq = 0; // the account's sequence: short-term orders are not checked against it
  private nonce = 0; // stateful orders use timestamp nonces, so the owner's own transactions never collide with Flume's
  private link: Link | null = null;
  private boot: { resolve: () => void; reject: (e: VenueError) => void } | null = null;
  private ready = false;
  private wasReady = false;
  private head = 0; // the indexer's latest block height

  private orders = new Map<string, Order>(); // every open order of the subaccount in a market dYdX lists
  private slots = new Map<string, Slot>(); // `${sym}:${side}` -> the quote's order id
  private waits = new Map<string, Wait>();
  private queue = new Map<string, Promise<void>>(); // one quote request in flight per side
  private pending = new Map<string, number>(); // requests queued per side
  private positions = new Map<string, { size: number; entry: number; id?: string }>(); // by ticker, every market (all count toward the balance)
  private usdc = 0;
  private basis: Partial<Record<MarketSym, VenuePosition>> = {}; // for realised PnL when a fill does not carry the position before it
  private seenFills = new Set<string>();
  private lastFillHeight = 0;
  // amendOrder: a replaced stateful order's key -> its replacement's, what the replaced ones had filled, and which
  // take-profits stand in for a resting close.
  private renamed = new Map<string, string>();
  private carried = new Map<string, number>();
  private restingClose = new Set<string>();
  private missedFrom: number | null = null; // after a drop: the height from which fills are still to be read back
  private turn = 0; // bumped per snapshot and per drop: a read begun before one is void
  private statefulAt: number[] = []; // heights of stateful placements, against the chain's per-block-window limit
  // Which orders are Flume's quotes is decided by what Flume sent, never by price: an order the user placed by hand on
  // the same subaccount is left alone. `own` survives restarts through `store`; `mine` also remembers filled ones.
  private own = new Set<string>();
  private savedOwn = '';
  private mine = new Set<string>();
  // Plans' and the Trade tab's orders Flume sent: their fills are Flume's even when they land before the key is known.
  private placed = new Set<string>();
  private sent = 0;
  private handlers: { [E in keyof VenueEvents]: VenueEvents[E][] } = { fill: [], error: [] };

  constructor(private deps: VenueDeps, private creds: VenueCredentials, private store?: OwnOrders) {
    this.subUuid = subaccountUuid(creds.wallet, creds.accountId);
    for (const key of store?.load() ?? []) {
      this.own.add(key);
      this.mine.add(key); // one that filled while Flume was away is still Flume's
    }
    this.savedOwn = [...this.own].sort().join(',');
  }

  // ---- Venue ----

  async connect(): Promise<VenueAccount> {
    if (this.link) return this.account();
    const wallet = await walletFrom(this.creds.secret);
    const owner = this.creds.wallet;
    let account: { accountNumber: number; sequence: number } | null;
    let auths;
    try {
      this.ctx = await this.deps.context();
      [account, auths] = await Promise.all([this.deps.node().account(owner), this.deps.node().authenticators(owner)]);
    } catch (e) {
      throw new VenueError('disconnected', `dYdX is unreachable: ${e instanceof Error ? e.message : e}`);
    }
    if (!account) throw new VenueError('no_account', `${owner} has no account on dYdX yet. Deposit to it first.`);
    // The no-withdraw promise: refuse any key whose authenticator lets it sign more than orders and cancels.
    this.scope = checkAuthenticator(auths, this.creds.token, owner, Buffer.from(wallet.pubKey!.value, 'base64'), this.creds.accountId);
    this.signer = { wallet, accountNumber: account.accountNumber, chainId: this.deps.cfg.chainId, authenticatorId: this.creds.token };
    this.seq = account.sequence;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.failBoot(new VenueError('disconnected', 'dYdX indexer did not send the subaccount in time')), BOOT_TIMEOUT_MS);
      this.boot = { resolve: () => (clearTimeout(timer), resolve()), reject: (e) => (clearTimeout(timer), reject(e)) };
      this.link = openLink(this.deps.cfg.wsUrl, {
        open: () => {
          this.link?.send({ type: 'subscribe', channel: 'v4_block_height' });
          this.link?.send({ type: 'subscribe', channel: 'v4_subaccounts', id: `${owner}/${this.creds.accountId}` });
        },
        frame: (m) => this.onFrame(m),
        closed: (code, reason) => this.onClosed(code, reason),
      });
    });
    return this.account();
  }

  close(): void {
    this.ready = false;
    this.link?.stop();
    this.link = null;
    for (const [key, w] of this.waits) {
      this.waits.delete(key);
      w.reject(new VenueError('disconnected', 'venue closed'));
    }
  }

  connected(): boolean {
    return this.ready;
  }

  account(): VenueAccount {
    // dYdX pays for a position out of the USDC balance (it goes negative on a long). Adding each position's cost back
    // gives a cash balance that moves only with realised PnL, fees, funding and transfers, which callers add
    // unrealised PnL to.
    let cost = 0;
    for (const p of this.positions.values()) cost += p.size * p.entry;
    return { accountId: this.creds.accountId, balanceUsd: this.usdc + cost, canTrade: this.scope !== null };
  }

  position(sym: MarketSym): VenuePosition {
    const m = this.ctx?.markets[sym];
    const p = m && this.positions.get(m.ticker);
    return p ? { size: p.size, entryPrice: p.entry } : { ...FLAT };
  }

  quote(sym: MarketSym, side: Side): QuoteTarget | null {
    const o = this.quoteOrder(`${sym}:${side}`);
    return o && o.state === 'live' ? { price: o.price, size: onGrid(Math.max(0, o.size - o.filled), o.m.step) } : null;
  }

  /** Leverage is not a per-order setting on dYdX: cross margin, bounded by each market's initial margin. */
  setQuote(sym: MarketSym, side: Side, target: QuoteTarget | null): Promise<void> {
    const m = this.ctx?.markets[sym];
    if (!m) return Promise.reject(new VenueError(this.ctx ? 'rejected' : 'disconnected', `${sym} is not tradable on dYdX`));
    if (target) {
      try {
        this.checkIsolation(m);
      } catch (e) {
        return Promise.reject(e);
      }
    }
    return this.enqueue(`${sym}:${side}`, () => this.applyQuote(m, side, target, false));
  }

  async cancelAll(onlyOwn = false): Promise<void> {
    this.requireReady();
    await Promise.allSettled(this.queue.values()); // let in-flight quotes land first so nothing posts behind the sweep
    const quotes = new Set([...this.mine, ...[...this.slots.values()].map((s) => s.key)]);
    const targets = [...this.orders.values()].filter((o) => !onlyOwn || quotes.has(o.key));
    const short = targets.filter((o) => o.ref.flags === SHORT_TERM && o.state !== 'cancelling');
    const work: Promise<void>[] = targets.filter((o) => o.ref.flags !== SHORT_TERM && o.state === 'live').map((o) => this.cancelStateful(o));
    if (short.length) work.push(this.cancelShortTerm(short));
    await allOrThrow(work);
  }

  async flatten(): Promise<void> {
    this.requireReady();
    // The subaccount's own positions, in every market dYdX still trades (one in final settlement closes by itself).
    const open = () => [...this.positions.keys()].flatMap((ticker) => this.ctx!.byTicker.get(ticker) ?? []);
    await allOrThrow(open().map((m) => {
      const size = this.position(m.sym).size;
      return this.placeIoc(m, size > 0 ? 'ask' : 'bid', Math.abs(size), true, this.capPrice(m, size > 0 ? 'ask' : 'bid', FLATTEN_SLIPPAGE_BPS), true).then(() => {});
    }));
    // An IOC close succeeds even when a thin book fills it partly or not at all, and its fill lands a block or two
    // later. Give it a moment, then say so rather than report flat.
    for (let i = 0; i < 30 && open().length; i++) await new Promise((r) => setTimeout(r, 300));
    const left = open().length;
    if (left) throw new VenueError('rejected', `${left} position(s) still open after the IOC close`);
  }

  on<E extends keyof VenueEvents>(event: E, cb: VenueEvents[E]): void {
    this.handlers[event].push(cb);
  }

  /**
   * A plan's order. Market and IOC orders are short-term IOC orders (a market order is a limit at the touch plus
   * `slippageBps`). A resting limit, PostOnly or GTC (it takes what it can, then rests), is a long-term GTT order. A
   * trigger is a conditional order resting with dYdX (stop-loss or take-profit by side and direction, triggered on the
   * oracle price): with a price a stop-limit, a limit there once triggered; without one a stop-market, IOC. A close is
   * reduce-only, which dYdX allows only on IOC orders: a close that would rest becomes a reduce-only take-profit at its
   * price, so it can never open a position once a stop has closed the one it was for; a GTC close that crosses the book
   * takes what it can at its price and rests nothing; a stop-limit close executes IOC at its price.
   */
  async placeOrder(o: OrderSpec): Promise<string> {
    this.requireReady();
    const m = this.tradable(o.sym);
    let size = o.size;
    if (o.close) {
      const pos = this.position(o.sym).size;
      if (!pos || (o.side === 'ask') !== pos > 0) throw new VenueError('rejected', `No ${o.sym} position for this order to close.`);
      // A stop keeps the size it was given, so later entry fills stay covered: dYdX resizes a reduce-only stop or take
      // profit to the position when it triggers. Anything else is clamped now (an oversized one is refused).
      if (!o.trigger) size = Math.min(size, Math.abs(pos));
    }
    if (toQuantums(m, size) <= 0n) throw new VenueError('rejected', `invalid size ${o.size} ${o.sym}`);
    const buy = o.side === 'bid';
    const slip = o.slippageBps ?? DEFAULT_SLIPPAGE_BPS;
    const at = (p: number, bps: number) => p * (1 + ((buy ? 1 : -1) * bps) / 1e4); // worse for us by bps

    if (o.trigger) {
      // A sell that fires on a fall, or a buy on a rise, is a stop; the other way round a take-profit.
      const kind = (o.side === 'ask') === (o.trigger.when === 'lte') ? 'stop' : 'tp';
      const tif = o.price == null || o.close ? 'ioc' : o.postOnly ? 'post' : 'gtt';
      const condition = { kind, trigger: o.trigger.price } as const;
      return this.placeStateful({ m, side: o.side, size, price: o.price ?? at(o.trigger.price, slip), flags: CONDITIONAL, tif, reduceOnly: !!o.close, condition, market: o.price == null });
    }
    const gtc = o.tif === 'gtc' && !o.postOnly;
    if (o.price != null && (o.postOnly || gtc)) {
      if (o.postOnly) this.rejectIfCrossing(o.sym, o.side, o.price);
      if (!o.close) return this.placeStateful({ m, side: o.side, size, price: o.price, flags: LONG_TERM, tif: gtc ? 'gtt' : 'post', reduceOnly: false });
      if (gtc && this.crosses(o.sym, o.side, o.price)) return this.placeIoc(m, o.side, size, true, o.price, false);
      const condition = { kind: 'tp', trigger: o.price } as const;
      return this.placeStateful({ m, side: o.side, size, price: at(o.price, slip), flags: CONDITIONAL, tif: 'ioc', reduceOnly: true, condition, restingClose: true });
    }
    return this.placeIoc(m, o.side, size, !!o.close, o.price ?? this.capPrice(m, o.side, slip), o.price == null);
  }

  async cancelOrder(key: string): Promise<void> {
    this.requireReady();
    key = this.current(key);
    const w = this.waits.get(key);
    if (w) return void (w.cancel = true); // not in state yet: cancelled the moment it is
    const o = this.orders.get(key);
    if (!o) return;
    return o.ref.flags === SHORT_TERM ? this.cancelShortTerm([o]) : this.cancelStateful(o);
  }

  /**
   * dYdX has no modify message. A short-term order is placed again under its own id with a later block, which replaces it
   * where it rests and keeps its fills (its size is the total), so its key stays. A stateful one (long-term or
   * conditional) is cancelled and what is left of it placed under a fresh id, on the same terms and expiry; the old key
   * then follows the new one (working, cancelOrder, and fills that land late). Between the cancel and its block the old
   * order can still fill, and then more than the new size fills in all. Quotes change through setQuote.
   */
  async amendOrder(key: string, change: OrderChange): Promise<string> {
    this.requireReady();
    const cur = this.current(key);
    const o = this.orders.get(cur);
    if (!o || o.state !== 'live') throw new VenueError('rejected', 'This dYdX order is not working: it filled, was cancelled, or does not rest yet.');
    if ([...this.slots.values()].some((sl) => sl.key === cur)) throw new VenueError('rejected', 'A quote changes through setQuote, not amendOrder.');
    const t = o.terms;
    if (!t) throw new VenueError('rejected', 'A fill-or-kill dYdX order cannot be changed.');
    const m = o.m;
    const closing = this.restingClose.has(cur);
    const carried = this.carried.get(cur) ?? 0;
    const filled = carried + o.filled;
    const total = change.size ?? carried + o.size;
    if (!(total > filled) || toQuantums(m, total - filled) <= 0n) {
      throw new VenueError('rejected', `${filled} ${m.sym} of this order has filled: its new size must be more than that.`);
    }
    if (change.triggerPrice != null && (!t.trigger || closing)) throw new VenueError('rejected', 'This order has no trigger price to change.');
    if (change.price != null && t.market) throw new VenueError('rejected', 'A stop-market order has no limit price: change its trigger instead.');
    // A stop-market's limit is its trigger's slippage cap, and a resting close is a take-profit triggered at its price:
    // either limit moves with the trigger.
    const follow = t.market ? change.triggerPrice : closing ? change.price : undefined;
    const trigger = follow ?? change.triggerPrice ?? t.trigger?.price;
    const price = follow != null ? (o.price * follow) / t.trigger!.price : change.price ?? o.price;
    if (!(price > 0) || (trigger != null && !(trigger > 0))) throw new VenueError('rejected', `invalid price ${price}`);
    if (t.tif === 'post' && !t.trigger) this.rejectIfCrossing(m.sym, o.side, price);

    if (o.ref.flags === SHORT_TERM) {
      const p: OrderParams = {
        clobPairId: o.ref.clobPairId, clientId: o.ref.clientId, flags: SHORT_TERM, buy: o.side === 'bid', quantums: toQuantums(m, total),
        subticks: toSubticks(m, price, capRounding(t.tif, o.side)), tif: t.tif, reduceOnly: t.reduceOnly, clientMetadata: t.market ? 1 : 0,
      };
      const floor = o.gtb;
      const send = async (base: number) => {
        // Later than any block this id was placed until, or the node takes it for an old one.
        const gtb = Math.max(base + AHEAD, this.lastBlock(o) + 1);
        if (gtb > base + WINDOW) throw new VenueError('rejected', 'too many changes to one order within a few blocks');
        o.gtb = gtb; // spent even if the answer is lost: the order may be in a mempool
        return this.broadcast([placeMsg(this.creds.wallet, this.creds.accountId, { ...p, gtb })], false);
      };
      let r = await send(this.head);
      if (isHeightError(r)) {
        o.gtb = floor;
        r = await send(await this.deps.node().height());
      }
      const err = this.refused(r);
      if (err) {
        o.gtb = floor; // refused at CheckTx: never in a mempool
        throw err;
      }
      Object.assign(o, { price, size: total });
      return cur;
    }

    // Checked before the cancel, so the replacement is not refused for it after the order is gone.
    const limited = this.statefulLimited();
    if (limited) throw limited;
    const clientId = randomInt(1, 2 ** 32);
    const next = orderUuid(this.subUuid, { clobPairId: m.clobPairId, clientId, flags: o.ref.flags });
    const r = await this.broadcast([cancelMsg(this.creds.wallet, this.creds.accountId, o.ref, { gtbt: cancelUntil(o) })], true);
    if (isGone(r)) {
      o.state = 'cancelling';
      throw new VenueError('rejected', 'dYdX no longer has this order: it filled or was cancelled meanwhile.');
    }
    const err = this.refused(r);
    if (err) throw err;
    o.state = 'cancelling';
    if (this.renamed.size > 10_000) this.renamed.clear(); // coarse bound, as for fills
    this.renamed.set(cur, next);
    this.carried.set(next, filled);
    try {
      return await this.placeStateful({
        m, side: o.side, size: total - filled, price, flags: o.ref.flags as Stateful['flags'], tif: t.tif, reduceOnly: t.reduceOnly,
        condition: t.trigger && { kind: t.trigger.kind, trigger: trigger! }, market: t.market, restingClose: closing, clientId, gtbt: t.gtbt,
      });
    } catch (e) {
      this.renamed.delete(cur);
      this.carried.delete(next);
      const v = e instanceof VenueError ? e : new VenueError('disconnected', String(e));
      throw new VenueError(v.code, `The order was cancelled but its replacement was not placed: ${v.message}`);
    }
  }

  working(key: string): boolean {
    key = this.current(key);
    return this.orders.get(key)?.state === 'live' || this.waits.has(key);
  }

  private sentByFlume(key: string): void {
    this.placed.add(key);
    if (this.placed.size > 10_000) this.placed.delete(this.placed.values().next().value!); // the oldest: long done
  }

  /** The key an order works under now: amendOrder moves a stateful order to a new one. */
  private current(key: string): string {
    for (let next = this.renamed.get(key); next; next = this.renamed.get(key)) key = next;
    return key;
  }

  requests(): number {
    return this.sent;
  }

  // ---- quotes ----

  private quoteOrder(slot: string): Order | undefined {
    const s = this.slots.get(slot);
    return s ? this.orders.get(s.key) : undefined;
  }

  private async applyQuote(m: DydxMarket, side: Side, target: QuoteTarget | null, renew: boolean): Promise<void> {
    this.requireReady();
    const slotKey = `${m.sym}:${side}`;
    const slot = this.slots.get(slotKey);
    const cur = slot && this.orders.get(slot.key);
    if (!target) return cur && cur.state !== 'cancelling' ? this.cancelShortTerm([cur]) : undefined;
    const subticks = toSubticks(m, target.price);
    const quantums = toQuantums(m, target.size);
    if (subticks <= 0n || quantums <= 0n) throw new VenueError('rejected', `invalid quote ${target.size} @ ${target.price}`);
    if (!renew && cur?.state === 'live' && toSubticks(m, cur.price) === subticks && toQuantums(m, cur.size) === quantums) return;

    let s: Slot;
    if (slot && (!slot.filled || renew)) s = slot;
    else {
      // The side's order filled: a fresh id. Whatever is left of the old one is cancelled first, or two could rest.
      if (cur && cur.state !== 'cancelling') await this.cancelShortTerm([cur]);
      const cid = randomInt(1, 2 ** 32);
      s = { cid, key: orderUuid(this.subUuid, { clobPairId: m.clobPairId, clientId: cid, flags: SHORT_TERM }), gtb: 0, filled: false };
      this.slots.set(slotKey, s);
    }
    this.mine.add(s.key);
    const ref = { clobPairId: m.clobPairId, clientId: s.cid, flags: SHORT_TERM } as const;
    const floor = s.gtb;
    const send = async (base: number) => {
      // Later than any block this id was placed or cancelled until, or the node takes it for an old one.
      const gtb = Math.max(base + AHEAD, floor + 1);
      if (gtb > base + WINDOW) throw new VenueError('rejected', 'too many changes to one quote within a few blocks');
      s.gtb = gtb; // spent even if the answer is lost: the order may be in a mempool
      return { gtb, r: await this.broadcast([placeMsg(this.creds.wallet, this.creds.accountId, { ...ref, buy: side === 'bid', quantums, subticks, gtb, tif: 'post', reduceOnly: false, clientMetadata: 0 })], false) };
    };
    let sent: { gtb: number; r: TxResult };
    try {
      sent = await send(this.head);
      // The indexer's block height and the node's disagree by more than the margin: once more on the node's. The
      // refused block was never in a mempool, so it does not count against the next one.
      if (isHeightError(sent.r)) sent = await send(await this.deps.node().height());
    } catch (e) {
      if (cur && cur.key === s.key) cur.state = 'unsure'; // the old version may still rest somewhere; the next placement replaces it
      throw e;
    }
    const err = this.refused(sent.r);
    if (err) {
      s.gtb = floor; // refused at CheckTx: it never reached a mempool, so its block was not spent
      if (cur && cur.key === s.key) cur.state = 'unsure';
      throw err;
    }
    const filled = cur?.key === s.key ? cur.filled : 0;
    this.orders.set(s.key, { key: s.key, m, ref, side, price: target.price, size: target.size, filled, gtb: sent.gtb, state: 'live', terms: { tif: 'post', reduceOnly: false, market: false } });
    if (!this.own.has(s.key)) (this.own.add(s.key), this.saveOwn());
  }

  /** One request per side at a time: the next one needs the order id and block the last one used. */
  private enqueue(slot: string, fn: () => Promise<void>): Promise<void> {
    this.pending.set(slot, (this.pending.get(slot) ?? 0) + 1);
    const run = (this.queue.get(slot) ?? Promise.resolve()).catch(() => {}).then(fn)
      .finally(() => this.pending.set(slot, this.pending.get(slot)! - 1));
    this.queue.set(slot, run);
    return run;
  }

  /**
   * Placed again with a later block before it lapses: same id, price and size, so a replacement, not a second order. A
   * part-filled quote rests only its remainder, which is what it had. Skipped while the runner's own request for the
   * side is queued, since that one carries a fresh block anyway.
   */
  private renew(slot: string, o: Order): void {
    if (this.pending.get(slot)) return;
    void this.enqueue(slot, async () => {
      if (this.quoteOrder(slot) !== o || o.state !== 'live') return; // changed or pulled meanwhile
      await this.applyQuote(o.m, o.side, { price: o.price, size: o.size }, true);
    }).catch((e) => {
      // A lapsed quote is a missing quote: the runner places it again. Only an account-wide problem needs telling.
      if (e instanceof VenueError && (e.code === 'rate_limited' || e.code === 'revoked' || e.code === 'bad_signature')) this.emit('error', e);
      else console.warn(`[dydx] keep-alive for ${slot} failed: ${e instanceof Error ? e.message : e}`);
    });
  }

  /** One batch cancel for any number of short-term orders, valid until the latest of their blocks. */
  private async cancelShortTerm(orders: Order[]): Promise<void> {
    const live = orders.filter((o) => this.lastBlock(o) > this.head);
    for (const o of orders) if (this.lastBlock(o) <= this.head) this.drop(o.key); // already past their block: gone
    if (!live.length) return;
    const gtb = Math.max(...live.map((o) => this.lastBlock(o)));
    const msg = live.length === 1
      ? cancelMsg(this.creds.wallet, this.creds.accountId, live[0].ref, { gtb })
      : batchCancelMsg(this.creds.wallet, this.creds.accountId, live.map((o) => o.ref), gtb);
    const r = await this.broadcast([msg], false);
    const err = isGone(r) ? null : this.refused(r);
    if (err) throw err;
    // Cancelled best-effort: tracked until its block passes, and the side's id is placed again only after `gtb`.
    for (const o of live) {
      o.state = 'cancelling';
      for (const s of this.slots.values()) if (s.key === o.key) s.gtb = Math.max(s.gtb, gtb);
    }
  }

  /**
   * The last block a short-term order may match in. A quote whose replacement went unanswered may rest until the
   * replacement's block, not just its own.
   */
  private lastBlock(o: Order): number {
    let gtb = o.gtb;
    for (const s of this.slots.values()) if (s.key === o.key) gtb = Math.max(gtb, s.gtb);
    return gtb;
  }

  private async cancelStateful(o: Order): Promise<void> {
    const r = await this.broadcast([cancelMsg(this.creds.wallet, this.creds.accountId, o.ref, { gtbt: cancelUntil(o) })], true);
    if (isGone(r)) return void (o.state = 'cancelling'); // already cancelled or gone; the indexer settles it
    const err = this.refused(r);
    if (err) throw err;
    o.state = 'cancelling'; // final once the block commits and the indexer says CANCELED
  }

  // ---- plans' orders ----

  private tradable(sym: MarketSym): DydxMarket {
    const m = this.ctx?.markets[sym];
    if (!m) throw new VenueError('rejected', `${sym} is not tradable on dYdX`);
    if (this.scope?.clobPairs && !this.scope.clobPairs.has(m.clobPairId)) throw new VenueError('rejected', `This dYdX key may not trade ${sym} (its authenticator limits the markets).`);
    this.checkIsolation(m);
    return m;
  }

  /**
   * dYdX keeps an isolated market's position alone in its subaccount: one holding it may trade no other market, and one
   * holding a cross position may not open an isolated one (x/subaccounts isolated_subaccount.go). The chain only finds
   * out when an order matches, and removes it then; an order that would meet a position or a working order on the other
   * side of that line is refused here instead.
   */
  private checkIsolation(m: DydxMarket): void {
    const others = new Set<string>([...this.positions.keys()]);
    for (const o of this.orders.values()) if (o.state === 'live') others.add(o.m.ticker);
    others.delete(m.ticker);
    const clash = [...others].find((t) => m.isolated || this.ctx?.byTicker.get(t)?.isolated);
    if (!clash) return;
    throw new VenueError('rejected', m.isolated
      ? `${m.sym} is an isolated market on dYdX: its subaccount may hold nothing else, and this one has ${clash}. Trade it from another subaccount.`
      : `This dYdX subaccount has a position or order in the isolated market ${clash}, so it may trade no other market until that is gone.`);
  }

  /** The worst price a market order accepts: the touch it takes from, `bps` further. */
  private capPrice(m: DydxMarket, side: Side, bps: number): number {
    const snap = this.deps.snapshot(m.sym);
    const ref = (side === 'bid' ? snap?.bestAsk : snap?.bestBid) ?? snap?.oracle;
    if (!ref) throw new VenueError('disconnected', `no ${m.sym} market data to price a market order`);
    return ref * (1 + ((side === 'bid' ? 1 : -1) * bps) / 1e4);
  }

  private crosses(sym: MarketSym, side: Side, price: number): boolean {
    const snap = this.deps.snapshot(sym);
    return side === 'bid' ? snap?.bestAsk != null && price >= snap.bestAsk : snap?.bestBid != null && price <= snap.bestBid;
  }

  /** A PostOnly order that would cross is refused, as on Perpl, instead of resting a block and vanishing. */
  private rejectIfCrossing(sym: MarketSym, side: Side, price: number): void {
    if (this.crosses(sym, side, price)) throw new VenueError('crosses_book', `PostOnly ${side === 'bid' ? 'buy' : 'sell'} at ${price} would cross the ${sym} book`);
  }

  /** Short-term IOC: done within a block or two, never resting, so never `working`. Resolves with its key for the fills. */
  private async placeIoc(m: DydxMarket, side: Side, size: number, reduceOnly: boolean, price: number, market: boolean): Promise<string> {
    const ref = { clobPairId: m.clobPairId, clientId: randomInt(1, 2 ** 32), flags: SHORT_TERM } as const;
    this.sentByFlume(orderUuid(this.subUuid, ref));
    const p: OrderParams = {
      ...ref, buy: side === 'bid', quantums: toQuantums(m, size), subticks: toSubticks(m, price, side === 'bid' ? 'floor' : 'ceil'),
      gtb: this.head + AHEAD, tif: 'ioc', reduceOnly, clientMetadata: market ? 1 : 0,
    };
    let r = await this.broadcast([placeMsg(this.creds.wallet, this.creds.accountId, p)], false);
    if (isHeightError(r)) r = await this.broadcast([placeMsg(this.creds.wallet, this.creds.accountId, { ...p, gtb: (await this.deps.node().height()) + AHEAD })], false);
    const err = this.refused(r);
    if (err) throw err;
    return orderUuid(this.subUuid, ref);
  }

  /** The chain allows only so many stateful orders per window of blocks (50 per 100 on 2026-12-17, read live). */
  private statefulLimited(): VenueError | null {
    for (const [blocks, limit] of this.ctx!.params.statefulLimits) {
      if (this.statefulAt.filter((h) => h > this.head - blocks).length >= limit) {
        return new VenueError('rate_limited', `dYdX allows ${limit} resting or trigger orders per ${blocks} blocks; try again in a minute`);
      }
    }
    return null;
  }

  private placeStateful(s: Stateful): Promise<string> {
    const limited = this.statefulLimited();
    if (limited) return Promise.reject(limited);
    const { m, side, tif, condition } = s;
    const ref = { clobPairId: m.clobPairId, clientId: s.clientId ?? randomInt(1, 2 ** 32), flags: s.flags };
    const key = orderUuid(this.subUuid, ref);
    this.sentByFlume(key);
    if (s.restingClose) this.restingClose.add(key);
    const p: OrderParams = {
      ...ref, buy: side === 'bid', quantums: toQuantums(m, s.size), subticks: toSubticks(m, s.price, capRounding(tif, side)),
      gtbt: s.gtbt ?? Math.floor(Date.now() / 1000) + STATEFUL_TTL_S, tif, reduceOnly: s.reduceOnly, clientMetadata: s.market ? 1 : 0,
      condition: condition && { kind: condition.kind, triggerSubticks: toSubticks(m, condition.trigger) },
    };
    return new Promise((resolve, reject) => {
      const fail = (e: unknown) => this.waits.delete(key) && (this.restingClose.delete(key), reject(e));
      // Registered before the broadcast: the indexer can report the order before the node's answer arrives.
      this.waits.set(key, { ref, deadline: this.head + CONFIRM_BLOCKS, resolve, reject });
      this.broadcast([placeMsg(this.creds.wallet, this.creds.accountId, p)], true).then((r) => {
        const err = this.refused(r);
        if (!err) this.statefulAt = [...this.statefulAt.filter((h) => h > this.head - 1_000), this.head];
        else fail(err);
      }, (e) => {
        // No answer: the order may be in a block all the same. The stream, a snapshot or checkWait settles it.
        if (e instanceof VenueError && e.code === 'disconnected') this.statefulAt.push(this.head);
        else fail(e);
      });
    });
  }

  /** Not reported in time: ask the indexer for the order itself. Not there means the block did not take it. */
  private async checkWait(key: string, w: Wait): Promise<void> {
    w.checking = true;
    try {
      const o = await getJson(`${this.deps.cfg.indexerUrl}/orders/${key}`);
      if (!this.waits.has(key)) return;
      if (o) this.onOrder(o);
      if (this.waits.delete(key)) (o ? w.resolve(key) : w.reject(new VenueError('rejected', 'dYdX did not place the order (it never reached a block)')));
    } catch {
      w.checking = false; // the next block asks again
    }
  }

  // ---- transactions ----

  private async broadcast(msgs: { typeUrl: string; value: unknown }[], stateful: boolean): Promise<TxResult> {
    this.nonce = Math.max(Date.now(), this.nonce + 1);
    const tx = await signTx(this.signer!, msgs, stateful ? this.nonce : this.seq);
    this.sent++;
    try {
      return await this.deps.node().broadcast(tx);
    } catch (e) {
      // The answer is lost, not the order: it may be in a mempool. The indexer's stream says what became of it.
      throw new VenueError('disconnected', `dYdX node did not answer: ${e instanceof Error ? e.message : e}`);
    }
  }

  /** A key that worked this session and is now refused was removed by its owner. */
  private refused(r: TxResult): VenueError | null {
    const e = txError(r);
    return e?.code === 'bad_signature' && this.wasReady ? new VenueError('revoked', e.message) : e;
  }

  private requireReady(): void {
    if (!this.ready) throw new VenueError('disconnected', 'dYdX indexer stream is down');
  }

  // ---- the indexer's stream ----

  private onFrame(m: any): void {
    if (m.type === 'error') {
      const e = new VenueError('disconnected', `dYdX indexer: ${String(m.message ?? '').slice(0, 200)}`);
      if (this.boot) return this.failBoot(e);
      // A failed subscription leaves the stream blind: start over, the snapshot then says what happened meanwhile.
      console.warn(`[dydx] ${e.message}; resubscribing`);
      return void this.link?.bounce();
    }
    if (m.channel === 'v4_block_height') return this.onHeight(Number(m.contents?.height ?? m.contents?.blockHeight));
    if (m.channel !== 'v4_subaccounts') return;
    if (m.type === 'subscribed') return this.onSnapshot(m.contents ?? {});
    if (m.type === 'channel_data') this.onUpdate(m.contents ?? {});
  }

  private onSnapshot(c: any): void {
    if (!c.subaccount) {
      const e = new VenueError('no_account', `dYdX has no subaccount ${this.creds.accountId} for ${this.creds.wallet}. Deposit to it first.`);
      if (this.boot) return this.failBoot(e);
      this.emit('error', e);
      return;
    }
    const sub = c.subaccount;
    this.positions.clear();
    for (const p of Object.values<any>(sub.openPerpetualPositions ?? {})) this.onPosition(p);
    const usdc = sub.assetPositions?.USDC;
    this.usdc = usdc ? signed(usdc.size, usdc.side) : 0;
    this.head = Math.max(this.head, Number(c.blockHeight ?? 0));
    if (!this.wasReady) this.lastFillHeight = this.head;
    this.orders.clear();
    for (const o of c.orders ?? []) this.onOrder(o);

    // Flume's quotes from before a reconnect or restart: adopted into their side, one per side, any others cancelled.
    const strays: Order[] = [];
    for (const key of this.own) {
      const o = this.orders.get(key);
      if (!o) {
        this.own.delete(key);
        continue;
      }
      this.mine.add(key);
      const slotKey = `${o.m.sym}:${o.side}`;
      const s = this.slots.get(slotKey);
      if (!s || s.key === key) this.slots.set(slotKey, { cid: o.ref.clientId, key, gtb: Math.max(o.gtb, s?.gtb ?? 0), filled: o.filled > 0 });
      else if (o.state === 'live') strays.push(o);
    }
    this.saveOwn();
    const go = () => {
      this.missedFrom = null;
      this.reseedBasis();
      this.ready = true;
      this.wasReady = true;
      this.boot?.resolve();
      this.boot = null;
      if (strays.length) void this.cancelShortTerm(strays).catch(() => {});
    };
    const turn = ++this.turn;
    if (!this.wasReady) return go();
    // Fills are only streamed: those made while the socket was down are fetched, by height, before anything trades again.
    const from = (this.missedFrom ??= this.lastFillHeight);
    this.replay((f) => Number(f.createdAtHeight) >= from).then(() => void (turn === this.turn && go()), (e: Error) => {
      if (turn !== this.turn) return;
      console.error(`[dydx] could not fetch fills missed during the reconnect: ${e.message}`);
      if (/-> 4\d\d$/.test(e.message)) go(); // refused: it would be again
      else this.link?.bounce();
    });
  }

  readFills(since: number): Promise<void> {
    return this.replay((f) => Date.parse(f.createdAt) >= since).then(() => this.reseedBasis());
  }

  // ponytail: the latest 100 fills; page back (createdBeforeOrAtHeight) if an account ever makes more in one gap.
  private async replay(missed: (f: any) => boolean): Promise<void> {
    const q = new URLSearchParams({ address: this.creds.wallet, subaccountNumber: String(this.creds.accountId), limit: '100' });
    const res = (await getJson(`${this.deps.cfg.indexerUrl}/fills?${q}`)) as { fills?: any[] } | null;
    for (const f of (res?.fills ?? []).filter(missed).reverse()) this.onFill(f, true);
  }

  private onUpdate(c: any): void {
    // Fills first: they carry the position they started from, and the orders and positions after them follow.
    for (const f of c.fills ?? []) this.onFill(f, false);
    for (const o of c.orders ?? []) this.onOrder(o);
    for (const p of c.perpetualPositions ?? []) this.onPosition(p);
    for (const a of c.assetPositions ?? []) if (a.symbol === 'USDC') this.usdc = signed(a.size, a.side);
  }

  private onHeight(h: number): void {
    if (!(h > this.head)) return;
    this.head = h;
    this.link?.ok();
    if (!this.ready) return;
    for (const o of [...this.orders.values()]) if (o.ref.flags === SHORT_TERM && this.lastBlock(o) < h) this.drop(o.key); // past its block: gone for good
    for (const [slotKey] of this.slots) {
      const o = this.quoteOrder(slotKey);
      if (o?.state === 'live' && o.gtb - h <= RENEW_LEFT) this.renew(slotKey, o);
    }
    for (const [key, w] of this.waits) if (h > w.deadline && !w.checking) void this.checkWait(key, w);
  }

  private onOrder(o: any): void {
    const m = this.ctx?.byClob.get(Number(o.clobPairId));
    if (!m || !o.id) return; // orders in other markets are not Flume's to touch
    const key: string = o.id;
    const flags = Number(o.orderFlags);
    const gtb = Number(o.goodTilBlock ?? 0);
    const cur = this.orders.get(key);
    const filled = Number(o.totalFilled ?? cur?.filled ?? 0);
    // A report on an older version of a replaced quote, or the replacement's own removal of it: only fills count.
    if ((cur && flags === SHORT_TERM && gtb && gtb < cur.gtb) || o.removalReason === 'ORDER_REMOVAL_REASON_REPLACED') {
      if (cur) cur.filled = Math.max(cur.filled, filled);
      return;
    }
    const status: string = o.status;
    const live = status === 'OPEN' || status === 'BEST_EFFORT_OPENED' || status === 'UNTRIGGERED';
    // IOC orders never rest: their fills find them by key, and nothing about them is left to watch.
    const ioc = o.timeInForce === 'IOC' && flags === SHORT_TERM;
    const gone = status === 'FILLED' || status === 'CANCELED' || (status === 'BEST_EFFORT_CANCELED' && flags === SHORT_TERM && gtb < this.head);
    if (gone || (ioc && !live)) this.drop(key);
    else if (!ioc && (live || status === 'BEST_EFFORT_CANCELED')) {
      // A cancelled short-term order can still match until its block: tracked, as cancelling, so a Kill still sweeps it.
      this.orders.set(key, {
        key, m, ref: { clobPairId: m.clobPairId, clientId: Number(o.clientId), flags }, side: o.side === 'BUY' ? 'bid' : 'ask',
        price: Number(o.price), size: Number(o.size), filled, gtb: flags === SHORT_TERM ? gtb : 0, state: live ? 'live' : 'cancelling', terms: termsOf(o),
      });
    }
    const w = this.waits.get(key);
    if (!w || !(live || gone || status === 'BEST_EFFORT_CANCELED')) return;
    this.waits.delete(key);
    if (live || status === 'FILLED') {
      w.resolve(key);
      const placed = this.orders.get(key);
      if (w.cancel && placed) void this.cancelStateful(placed).catch(() => {}); // cancelled before it was known to rest
    } else w.reject(new VenueError(o.removalReason === POST_ONLY_CROSSED ? 'crosses_book' : 'rejected', `dYdX removed the order: ${o.removalReason ?? status}`));
  }

  private drop(key: string): void {
    this.orders.delete(key);
    this.carried.delete(key);
    this.restingClose.delete(key);
    if (this.own.delete(key)) this.saveOwn();
  }

  private onFill(f: any, replay: boolean): void {
    const m = this.ctx?.byTicker.get(f.ticker ?? f.market);
    if (!m) return;
    const id = `dydx:${this.creds.wallet}:${this.creds.accountId}:${f.id}`;
    if (this.seenFills.has(id)) return;
    if (this.seenFills.size > 10_000) this.seenFills.clear(); // coarse bound; a replay would have to span 10k fills to slip through
    this.seenFills.add(id);
    this.lastFillHeight = Math.max(this.lastFillHeight, Number(f.createdAtHeight ?? 0));
    const side: Side = f.side === 'BUY' ? 'bid' : 'ask';
    const price = Number(f.price);
    const size = Number(f.size);
    const key: string | undefined = f.orderId ?? undefined;
    const orderKey = key && this.current(key);
    if (key) {
      for (const s of this.slots.values()) if (s.key === key) s.filled = true; // the side moves to a fresh id
      const o = this.orders.get(key);
      // The stream's order update that follows carries the authoritative total; a replay's was in the snapshot.
      if (o && !replay) o.filled = Math.min(o.size, o.filled + size);
      // An order amendOrder replaced, filling before its cancel landed: it counts toward the replacement's fills.
      if (orderKey && orderKey !== key && !replay) this.carried.set(orderKey, (this.carried.get(orderKey) ?? 0) + size);
    }
    this.emit('fill', {
      id,
      sym: m.sym,
      side,
      price,
      size,
      feeUsd: Number(f.fee ?? 0), // negative is a rebate
      realizedUsd: this.realize(m, side === 'bid' ? size : -size, price, f),
      isMaker: f.liquidity === 'MAKER',
      ts: Date.parse(f.createdAt) || Date.now(),
      external: !key || !(this.mine.has(key) || this.placed.has(key)),
      orderKey: orderKey || undefined,
    });
  }

  /**
   * Realised PnL before fees. dYdX's fills carry the position before them (positionSizeBefore, entryPriceBefore), which
   * is exact; without those, average cost against a basis seeded from the positions snapshot and advanced by fills.
   */
  private realize(m: DydxMarket, q: number, price: number, f: any): number {
    const before = f.positionSizeBefore != null && f.entryPriceBefore != null
      ? { size: signed(f.positionSizeBefore, f.positionSideBefore), entryPrice: Number(f.entryPriceBefore) }
      : this.basis[m.sym] ?? FLAT;
    const closed = before.size * q < 0 ? Math.min(Math.abs(before.size), Math.abs(q)) : 0;
    const size = onGrid(before.size + q, m.step);
    let entryPrice = before.entryPrice;
    if (size === 0) entryPrice = 0;
    else if (before.size * size <= 0) entryPrice = price; // opened from flat, or inverted through it
    else if (!closed) entryPrice = (before.entryPrice * Math.abs(before.size) + price * Math.abs(q)) / Math.abs(size); // increased
    this.basis[m.sym] = { size, entryPrice };
    return closed * (price - before.entryPrice) * Math.sign(before.size);
  }

  private onPosition(p: any): void {
    const size = signed(p.size, p.side);
    if ((p.status ?? 'OPEN') === 'OPEN' && size !== 0) {
      this.positions.set(p.market, { size, entry: Number(p.entryPrice), id: p.positionId });
      return;
    }
    // An inversion closes one position and opens another in the same update, in either order.
    const cur = this.positions.get(p.market);
    if (cur && (!cur.id || !p.positionId || cur.id === p.positionId)) this.positions.delete(p.market);
  }

  private reseedBasis(): void {
    this.basis = {};
    for (const [ticker, p] of this.positions) {
      const m = this.ctx?.byTicker.get(ticker);
      if (m) this.basis[m.sym] = { size: p.size, entryPrice: p.entry };
    }
  }

  private saveOwn(): void {
    const s = [...this.own].sort().join(',');
    if (s === this.savedOwn) return;
    this.savedOwn = s;
    try {
      this.store?.save([...this.own]);
    } catch (e) {
      console.error("[dydx] could not save Flume's orders:", e instanceof Error ? e.message : e);
    }
  }

  // ---- connection lifecycle ----

  private onClosed(code: number, reason: string): boolean {
    this.ready = false;
    this.turn++;
    const err = new VenueError('disconnected', `dYdX indexer stream closed (${code}${reason ? ` ${reason}` : ''})`);
    if (this.boot) {
      this.failBoot(err); // connect() failed: stay down, the caller decides
      return false;
    }
    // Resting quotes lapse by themselves while the stream is down: nothing renews them. The snapshot on the next
    // subscription is the truth.
    this.emit('error', err);
    return true;
  }

  private failBoot(err: VenueError): void {
    const boot = this.boot;
    this.boot = null;
    this.close();
    boot?.reject(err);
  }

  private emit<E extends keyof VenueEvents>(event: E, arg: Parameters<VenueEvents[E]>[0]): void {
    for (const cb of this.handlers[event]) {
      try {
        (cb as (a: typeof arg) => void)(arg);
      } catch (e) {
        console.error(`[dydx] ${event} listener failed:`, e instanceof Error ? e.message : e);
      }
    }
  }
}

/**
 * A stateful cancel's own expiry, unix seconds. The chain refuses one that lapses before the order it cancels (clob 29;
 * x/clob/keeper/orders.go, PerformOrderCancellationStatefulValidation) and one past the 95 days it allows an order. As
 * long as a new order would get is late enough for any Flume placed earlier, also one whose expiry the indexer left out;
 * a later one was the order's own, so the chain took it before.
 */
const cancelUntil = (o: Order) => Math.max(o.terms?.gtbt ?? 0, Math.floor(Date.now() / 1000) + STATEFUL_TTL_S);

/** What the indexer says of an order's execution. Post-only shows as GTT with postOnly set. */
function termsOf(o: any): Terms | null {
  if (o.timeInForce === 'FOK') return null;
  const kind = o.type === 'STOP_LIMIT' || o.type === 'STOP_MARKET' ? 'stop' : o.type === 'TAKE_PROFIT' || o.type === 'TAKE_PROFIT_MARKET' ? 'tp' : null;
  const gtbt = Date.parse(o.goodTilBlockTime ?? '');
  return {
    tif: o.timeInForce === 'IOC' ? 'ioc' : o.postOnly || o.timeInForce === 'POST_ONLY' ? 'post' : 'gtt',
    reduceOnly: !!o.reduceOnly,
    market: String(o.clientMetadata) === '1',
    ...(kind && Number(o.triggerPrice) > 0 && { trigger: { kind, price: Number(o.triggerPrice) } }),
    ...(gtbt > 0 && { gtbt: Math.floor(gtbt / 1000) }),
  };
}

async function allOrThrow(requests: Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(requests)).find((r) => r.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}
