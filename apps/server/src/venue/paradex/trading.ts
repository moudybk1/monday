// Trading for one Paradex account with a subkey: orders go over REST, signed with the subkey and authorised by a JWT
// the subkey mints (POST /auth/{public key}, 5-minute tokens); their outcomes, fills, positions and the balance come
// over the private WebSocket; and the account is rebuilt from REST snapshots on every (re)connect. A request only
// settles once the socket shows its result (an order resting, changed, closed), or a REST read of the order after a
// few quiet seconds. The same socket carries the dead-man switch (cancel-on-disconnect) and the RFQ channel.
// Reference: https://docs.paradex.trade/api/general-information/api-authentication.

import { randomBytes } from 'node:crypto';
import type { MarketSym, QuoteTarget, Side } from '@monday/core';
import { pull, VenueError, type MarketFeed, type OrderChange, type OrderSpec, type OwnOrders, type RfqQuote, type Venue, type VenueAccount, type VenueCredentials, type VenueEvents, type VenuePosition } from '../types';
import { call, ParadexHttpError, toStep, type ParadexConfig, type ParadexContext, type ParadexMarket } from './rest';
import { authHeaders, modifyTypedData, orderTypedData, parseStarkKey, publicKeyOf, sameFelt, sign, type SignedOrderFields } from './signing';
import { openLink, type ChannelMessage, type Link, type RpcAnswer } from './socket';

const CONNECT_TIMEOUT_MS = 20_000;
const CONFIRM_MS = 5_000; // no word on the socket this long: read the order over REST
const AUTH_TTL_SEC = 300; // how long the signed /auth request stays valid; the JWT it buys lives 5 minutes either way
const JWT_MARGIN_MS = 60_000; // a token this close to expiry is replaced before use
// Fills and position updates arrive on separate channels. Until the position catches up with a fill (normally within
// milliseconds), the position is what the fills say; past this, the venue's position stands again.
const POSITION_LAG_MS = 5_000;
const AUTH_ID = 1;
const SUB_ID = 10;
const CHANNELS = ['orders.ALL', 'fills.ALL', 'positions', 'balance_events'];
// client_id prefixes: what Flume sent is told apart from what the user placed by hand, across reconnects and restarts.
const QUOTE_TAG = 'flq'; // the market maker's post-only quotes
const PLAN_TAG = 'flp'; // Agentic Trade, TWAP and the Trade tab
const GONE = new Set(['ORDER_IS_CLOSED', 'ORDER_ID_NOT_FOUND', 'ORDER_IS_NOT_OPEN', 'NOT_FOUND']);
const RPC_TIMEOUT_MS = 5_000; // an answer to a request on the socket (cancel-on-disconnect, the rfq subscription)
const CLOSE_GRACE_MS = 1_000; // how long close() waits for the dead-man switch to be disarmed
const RFQ_WAIT_MS = 5_000; // how long makers get to answer an RFQ, unless the caller says
const RFQ_RESULT_MS = 10_000; // Paradex's verdict on an RFQ command, which comes on the rfq channel
const RFQ_QUOTE_TTL_MS = 10_000; // how long a quote is taken to live when its RFQ names no expiry
export const RFQ_DISABLED_MESSAGE =
  "RFQ is not enabled for this Paradex account. Turn on RFQ (block trades) in the Paradex app first: only the account's main key can enable it, and Flume holds a subkey. Then ask again.";

export const MAIN_KEY_MESSAGE = "This is the account's main private key, which can withdraw and transfer funds. Flume only takes a subkey: in Paradex, Key Management → Subkeys → Add New Key.";

/** An order as Paradex sends it (REST and the `orders` channel share the shape). */
export interface WireOrder {
  id: string;
  account?: string;
  client_id?: string;
  market: string;
  side: 'BUY' | 'SELL';
  type: string;
  instruction?: string;
  size: string;
  remaining_size: string;
  price: string;
  trigger_price?: string;
  status: 'NEW' | 'UNTRIGGERED' | 'OPEN' | 'CLOSED';
  flags?: string[];
  cancel_reason?: string;
  last_updated_at?: number;
  request_info?: { id?: string; status?: string; request_type?: string; message?: string };
}

interface Order {
  id: string;
  cid: string;
  sym: MarketSym;
  side: Side;
  type: string;
  status: WireOrder['status'];
  price: number;
  trigger: number; // 0 without one
  size: number;
  left: number;
  reduceOnly: boolean;
  at: number; // last_updated_at: a REST answer older than a socket update must not undo it
}

interface Watch {
  id?: string;
  cid?: string;
  test: (o: WireOrder) => true | VenueError | undefined;
  /** Still unsettled once the order has been read over REST: resolve (null) or fail with this. */
  late: string | null;
  timer?: ReturnType<typeof setTimeout>;
  done: Promise<void>;
  resolve: () => void;
  reject: (e: VenueError) => void;
}

interface OrderFields extends SignedOrderFields {
  instruction: 'GTC' | 'POST_ONLY' | 'IOC';
  trigger_price?: string;
  reduceOnly?: boolean;
}

interface PendingFill { at: number; q: number; price: number; seenAt: number }

export interface ParadexVenueDeps {
  cfg: ParadexConfig;
  context: () => Promise<ParadexContext>;
  feed: MarketFeed;
  creds: VenueCredentials;
  own?: OwnOrders;
  /** Every balance this session learns, so the driver can answer detectAccount without a key. */
  report?: (balanceUsd: number) => void;
}

const FLAT: VenuePosition = { size: 0, entryPrice: 0 };
const sideOf = (s: string): Side => (s === 'BUY' ? 'bid' : 'ask');
const wireSide = (s: Side): 'BUY' | 'SELL' => (s === 'bid' ? 'BUY' : 'SELL');
const clientId = (tag: string) => `${tag}${Date.now().toString(36)}${randomBytes(4).toString('hex')}`;

export class ParadexVenue implements Venue {
  private ctx: ParadexContext | null = null;
  private key = '';
  private pub = '';
  private link: Link | null = null;
  private boot: { resolve: () => void; reject: (e: VenueError) => void } | null = null;
  private ready = false;
  private wasReady = false;
  private acks = 0;
  private downSince = 0;
  private token: { value: string; exp: number } | null = null;
  private minting: Promise<string> | null = null;
  private deployed = false;
  private cash = 0;
  private cashAt = 0;
  private sent = 0;

  private orders = new Map<string, Order>(); // open orders of the account in the perpetuals Paradex lists
  private slots = new Map<string, string>(); // `${sym}:${side}` -> id of the order that is Flume's quote
  private creating = new Map<string, string>(); // client id -> the slot a quote being placed will fill
  private strays: string[] = [];
  private gaveUp = new Set<string>(); // client ids of plan orders whose answer was lost: theirs may still land
  private known = new Map<string, { side: Side; cid: string }>(); // order id -> side and client id, after the order closes too
  private closed = new Set<string>(); // ids seen closed: a late REST answer must not bring one back
  private own = new Set<string>(); // Flume's resting quotes, kept through restarts by `store`
  private savedOwn = '';
  private watches = new Set<Watch>();
  private queue = new Map<string, Promise<void>>(); // one quote request in flight per slot
  private buffer: (() => void)[] | null = null; // socket updates held while a REST snapshot is applied
  private venuePos = new Map<MarketSym, { pos: VenuePosition; at: number }>();
  private pendingFills = new Map<MarketSym, PendingFill[]>();
  private seenFills = new Set<string>();
  private rpcs = new Map<number, { resolve: (r: any) => void; reject: (e: VenueError) => void; timer: ReturnType<typeof setTimeout> }>();
  private rpcId = 100; // above AUTH_ID and the subscriptions
  private codOn = false; // cancel-on-disconnect is armed on the current socket
  private codWanted = false;
  private codRun: Promise<void> = Promise.resolve(); // one change of it at a time
  private rfqSubscribed = false; // the rfq channel, on the current socket
  private rfqCbs = new Set<(e: any) => void>();
  private offers = new Map<string, { rfqId: string; price: string; quantity: string }>(); // live RFQ quotes, by RfqQuote.id
  private rfqTimers = new Map<string, ReturnType<typeof setTimeout>>(); // open RFQs Flume made: cancelled when their quotes lapse
  private blockOrders = new Set<string>(); // the orders RFQ executions became, so their fills are Flume's
  private handlers: { [E in keyof VenueEvents]: VenueEvents[E][] } = { fill: [], error: [] };

  constructor(private d: ParadexVenueDeps) {
    for (const id of d.own?.load() ?? []) this.own.add(id);
    this.savedOwn = [...this.own].sort().join(',');
  }

  /** The Paradex account the subkey trades for (its main account's address). */
  private get address(): string {
    return this.d.creds.wallet;
  }

  // ---- Venue ----

  async connect(): Promise<VenueAccount> {
    if (this.link) return this.account();
    this.key = parseStarkKey(this.d.creds.secret);
    this.pub = publicKeyOf(this.key);
    try {
      this.ctx = await this.d.context();
    } catch (e) {
      throw new VenueError('disconnected', `Paradex markets unavailable: ${e instanceof Error ? e.message : e}`);
    }
    await this.jwt();
    await this.checkKey();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.failBoot(new VenueError('disconnected', 'Paradex sign-in timed out')), CONNECT_TIMEOUT_MS);
      this.boot = { resolve: () => (clearTimeout(timer), resolve()), reject: (e) => (clearTimeout(timer), reject(e)) };
      this.link = openLink(this.d.cfg.wsUrl, {
        open: () => void this.onOpen(),
        message: (m) => this.onMessage(m),
        answer: (a) => this.onAnswer(a),
        closed: (code, reason) => this.onClosed(code, reason),
      }, 'trading');
    });
    return this.account();
  }

  close(): void {
    this.ready = false;
    const link = this.link;
    this.link = null;
    this.failWatches(new VenueError('disconnected', 'venue closed'));
    this.failRpcs(new VenueError('disconnected', 'venue closed'));
    for (const t of this.rfqTimers.values()) clearTimeout(t); // an open RFQ runs out on its own
    this.rfqTimers.clear();
    if (!link) return;
    if (!this.codOn) return link.stop();
    // Closing on purpose is not a server dying: the dead-man switch is disarmed first, or Paradex would cancel every
    // order as the socket goes.
    this.codOn = false;
    void this.rpc('order.cancel_on_disconnect', { enabled: false }, link, CLOSE_GRACE_MS).catch(() => {}).finally(() => link.stop());
  }

  connected(): boolean {
    return this.ready;
  }

  account(): VenueAccount {
    // `cash` is the USDC balance: deposits, realised PnL, funding and fees, with no unrealised PnL, which callers add.
    return { accountId: this.d.creds.accountId, balanceUsd: this.cash, canTrade: this.deployed };
  }

  position(sym: MarketSym): VenuePosition {
    const base = this.venuePos.get(sym)?.pos ?? FLAT;
    const step = this.ctx?.markets[sym]?.spec.sizeStep ?? 1e-9;
    return this.unreflected(sym).reduce((p, f) => advance(p, f.q, f.price, step), { ...base });
  }

  quote(sym: MarketSym, side: Side): QuoteTarget | null {
    const o = this.resting(`${sym}:${side}`);
    return o ? { price: o.price, size: o.left } : null;
  }

  /**
   * Paradex sets leverage per market on the account (and a subkey cannot change account settings), so `leverage` is
   * not sent: margin is the market's maximum leverage, or what the user set in the Paradex app.
   */
  setQuote(sym: MarketSym, side: Side, target: QuoteTarget | null, _leverage: number): Promise<void> {
    const m = this.ctx?.markets[sym];
    if (!m) return Promise.reject(new VenueError(this.ctx ? 'rejected' : 'disconnected', `${sym} is not tradable on Paradex`));
    const slot = `${sym}:${side}`;
    // Serialised per slot: a second create sent before the first one's order is known would leave two quotes resting.
    const run = (this.queue.get(slot) ?? Promise.resolve()).catch(() => {}).then(() => this.applyQuote(m, side, slot, target));
    this.queue.set(slot, run);
    return run;
  }

  async cancelAll(onlyOwn = false): Promise<void> {
    this.requireReady();
    await Promise.allSettled(this.queue.values()); // let in-flight quotes land first so nothing posts behind the sweep
    const open = [...this.orders.values()];
    if (onlyOwn) return allOrThrow(open.filter((o) => this.isQuote(o)).map((o) => this.cancel(o.id)));
    // A kill: every order in the perpetuals, the user's own included, with one cancel-all request per market.
    const bySym = new Map<MarketSym, Order[]>();
    for (const o of open) bySym.set(o.sym, [...(bySym.get(o.sym) ?? []), o]);
    await allOrThrow([...bySym].map(async ([sym, list]) => {
      const ws = list.map((o) => this.expect({ id: o.id }, isClosed, 'Paradex did not confirm the cancel'));
      try {
        await this.api('DELETE', `/orders?market=${this.ctx!.markets[sym]!.symbol}`, undefined, true);
      } catch (e) {
        for (const w of ws) this.unwatch(w);
        throw venueError(e, 'cancel');
      }
      await allOrThrow(ws.map((w) => this.arm(w)));
    }));
  }

  /** Every position the account holds closed with reduce-only market orders. */
  async flatten(): Promise<void> {
    this.requireReady();
    const open = this.held();
    await allOrThrow(open.map(async (sym) => {
      const size = this.position(sym).size;
      await this.placeOrder({ sym, side: size > 0 ? 'ask' : 'bid', size: Math.abs(size), leverage: 0, close: true });
    }));
    // The position update follows the fill on its own channel: give it a moment, then say so rather than report flat.
    for (let i = 0; i < 20 && open.some((s) => this.position(s).size !== 0); i++) await new Promise((r) => setTimeout(r, 100));
    const left = open.filter((s) => this.position(s).size !== 0);
    if (left.length) throw new VenueError('rejected', `${left.join(', ')} still open after the market close`);
  }

  on<E extends keyof VenueEvents>(event: E, cb: VenueEvents[E]): void {
    this.handlers[event].push(cb);
  }

  /**
   * A plan's order. A close is reduce-only; a trigger rests on Paradex and fires on the mark, as a take profit or stop
   * loss (position-linked TP/SL types) when it closes, a plain stop otherwise. A trigger the mark has already passed is
   * sent as the order it would become. Resolves with the order id once Paradex has ruled on it.
   */
  placeOrder(o: OrderSpec): Promise<string> {
    const m = this.ctx?.markets[o.sym];
    if (!this.ready) return Promise.reject(new VenueError('disconnected', 'Paradex trading socket is down'));
    if (!m) return Promise.reject(new VenueError('rejected', `${o.sym} is not tradable on Paradex`));
    try {
      return this.create(m, this.orderFields(m, o), PLAN_TAG);
    } catch (e) {
      return Promise.reject(e);
    }
  }

  cancelOrder(key: string): Promise<void> {
    if (!this.ready) return Promise.reject(new VenueError('disconnected', 'Paradex trading socket is down'));
    return this.cancel(key);
  }

  /**
   * PUT /orders/{id}: a plain limit's price and size, or an untriggered take profit or stop loss's trigger, size and (a
   * limit one's) price, changed in place under the same id. `size` is the new total, so it must stay above what has
   * filled. Paradex modifies nothing else (a plain stop, a fired trigger, a market order's price): those are refused as
   * "cannot change it in place", for the caller to cancel and place anew.
   */
  async amendOrder(key: string, change: OrderChange): Promise<string> {
    this.requireReady();
    const cur = this.orders.get(key);
    const m = cur && this.ctx?.markets[cur.sym];
    if (!cur || !m) throw new VenueError('rejected', `Paradex order ${key} is not working`);
    const tpsl = /^(TAKE_PROFIT|STOP_LOSS)_(LIMIT|MARKET)$/.test(cur.type);
    const limit = cur.type === 'LIMIT' || (tpsl && cur.type.endsWith('_LIMIT'));
    const armed = tpsl && cur.status === 'UNTRIGGERED';
    const cannot = (why: string) => new VenueError('rejected', `Paradex cannot change it in place: ${why}. Cancel it and place a new one.`);
    if (cur.type !== 'LIMIT' && !tpsl) throw cannot(`it modifies limits, take profits and stop losses, not a ${cur.type} order`);
    if (change.price != null && !limit) throw cannot('a market order has no price to change');
    if (change.triggerPrice != null && !armed) throw cannot(tpsl ? 'its trigger has fired' : 'it has no trigger');
    const tick = (p: number) => toStep(p, m.spec.priceTick, m.priceDp);
    const size = toStep(change.size ?? cur.size, m.spec.sizeStep, m.sizeDp);
    const price = limit ? tick(change.price ?? cur.price) : undefined;
    const trigger = armed ? tick(change.triggerPrice ?? cur.trigger) : undefined;
    const filled = cur.size - cur.left;
    if (Number(size) - filled < m.spec.sizeStep / 2) throw new VenueError('rejected', `A size of ${size} ${cur.sym} is not above the ${Number(filled.toFixed(m.sizeDp))} already filled.`);
    if ((price !== undefined && !(Number(price) > 0)) || (trigger !== undefined && !(Number(trigger) > 0))) throw new VenueError('rejected', `invalid price for the ${cur.sym} order`);
    if (Number(size) === cur.size && (price === undefined || Number(price) === cur.price) && (trigger === undefined || Number(trigger) === cur.trigger)) return key;

    const ts = Date.now();
    const f: SignedOrderFields = { market: m.symbol, side: wireSide(cur.side), type: cur.type, size, price };
    let request: string | undefined; // the id Paradex gives this change, so an older change's outcome is not taken for it
    const w = this.expect({ id: key }, (o) => {
      const r = o.request_info;
      if (r?.request_type === 'MODIFY_ORDER' && (!request || r.id === request)) {
        if (r.status === 'REJECTED') return refusal(r.message, `refused the ${cur.sym} change`);
        if (r.status === 'SUCCESS' && request) return true;
      }
      if (Number(o.size) === Number(size) && (price === undefined || Number(o.price) === Number(price)) && (trigger === undefined || Number(o.trigger_price) === Number(trigger))) return true;
      return o.status === 'CLOSED' ? new VenueError('rejected', `Paradex closed the ${cur.sym} order before the change (${o.cancel_reason || 'filled'})`) : undefined;
    }, 'Paradex did not confirm the change');
    try {
      const body = { id: key, ...f, price: price ?? '0', ...(trigger !== undefined ? { trigger_price: trigger } : {}), signature: sign(modifyTypedData(this.ctx!.chainId, { ...f, id: key }, ts), this.address, this.key), signature_timestamp: ts };
      const res = (await this.api('PUT', `/orders/${key}`, body, true)) as WireOrder;
      request = res?.request_info?.id;
      this.onOrder(res);
    } catch (e) {
      this.unwatch(w);
      if (!isGone(e)) throw venueError(e, 'change');
      this.drop(key);
      throw new VenueError('rejected', `Paradex order ${key} is not working any more`);
    }
    await this.arm(w);
    return key;
  }

  /**
   * Paradex's dead-man switch is cancel-on-disconnect (order.cancel_on_disconnect on the trading socket): not a timer but
   * the connection itself. Armed, Paradex cancels the orders the connection tracks once the socket drops without a clean
   * close, which a dead server's does within 10 s (pings every 2 s). So `atMs` only says on (a time) or off (null), and
   * re-arming is free; `syms` does not apply. It does not survive a reconnect, so onReady arms it again. It is held off
   * while the account has any order that is not a Flume quote (a stop loss placed by hand, a plan's), which a network
   * blip must never cancel.
   */
  deadman(atMs: number | null, _syms: MarketSym[]): Promise<void> {
    this.codWanted = atMs !== null;
    return this.syncDeadman();
  }

  /**
   * RFQ (Paradex's block trades, run with Paradigm): one RFQ for `size` of the perpetual, committed to the taker's side,
   * and the makers' quotes that are open after `timeoutMs`, best first. Creating, executing and cancelling answer
   * asynchronously on the account's rfq channel, which is subscribed first. An RFQ without quotes is cancelled at once;
   * one with quotes is cancelled when they lapse unless one is accepted. The account must have RFQ enabled, which only
   * its main key can do (RFQ_DISABLED_MESSAGE).
   */
  async requestQuotes(r: { sym: MarketSym; side: Side; size: number; timeoutMs?: number }): Promise<RfqQuote[]> {
    this.requireReady();
    const m = this.ctx?.markets[r.sym];
    if (!m) throw new VenueError('rejected', `${r.sym} is not tradable on Paradex`);
    const quantity = toStep(r.size, m.spec.sizeStep, m.sizeDp);
    if (!(Number(quantity) > 0)) throw new VenueError('rejected', `invalid size ${r.size} ${r.sym}`);
    await this.rfqChannel();
    const taker = wireSide(r.side);
    const tap = this.rfqTap();
    try {
      const res = await this.api('POST', '/rfqs', { legs: [{ market: m.symbol, ratio: '1', side: 'BUY' }], quantity, side: taker, is_anonymous: true, label: clientId(PLAN_TAG) }, true).catch((e) => {
        throw rfqError(e);
      });
      const made = await tap.wait(() => tap.events.find((e) => e.type === 'RESULT' && e.result?.operation === 'RFQ_CREATE' && e.result.request_id === res?.request_id), RFQ_RESULT_MS);
      if (!made) throw new VenueError('disconnected', 'Paradex did not confirm the RFQ');
      if (made.result.status !== 'SUCCESS' || !made.rfq_id) throw new VenueError('rejected', `Paradex refused the RFQ: ${made.result.message || 'no reason given'}`);
      const rfqId: string = made.rfq_id;
      const allowed = made.result.allowed_side;
      if (allowed && allowed !== 'TWO_WAY' && allowed !== taker) {
        this.cancelRfq(rfqId);
        throw new VenueError('rejected', `Paradex's risk check only lets this account ${allowed === 'BUY' ? 'buy' : 'sell'} ${r.sym} by RFQ`);
      }
      await tap.wait(() => undefined, r.timeoutMs ?? RFQ_WAIT_MS); // the makers' time to answer
      const mine = tap.events.filter((e) => e.rfq_id === rfqId).sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
      const rfq = mine.filter((e) => e.type === 'RFQ').at(-1)?.rfq;
      const latest = new Map<string, any>(); // each maker quote as it stands now
      for (const e of mine) if (e.type === 'QUOTE' && e.quote?.role === 'MAKER') latest.set(e.quote.order_id, e.quote);
      // A maker answering a buy sells: its quote is on the other side.
      const live = [...latest.values()].filter((q) => q.state === 'OPENED' && q.side !== taker && Number(q.price) > 0 && Number(q.quantity) > 0);
      if (!live.length || rfq?.state === 'CLOSED') {
        this.cancelRfq(rfqId);
        return [];
      }
      const expiresAt = Number(rfq?.expires_at) || Date.now() + RFQ_QUOTE_TTL_MS;
      const quotes = live.map((q): RfqQuote => {
        const size = Math.min(Number(q.quantity), Number(quantity));
        const id = `${rfqId}/${q.order_id}`;
        this.offers.set(id, { rfqId, price: String(q.price), quantity: toStep(size, m.spec.sizeStep, m.sizeDp) });
        return { id, sym: r.sym, side: r.side, size, price: Number(q.price), expiresAt };
      });
      this.rfqTimers.set(rfqId, setTimeout(() => this.cancelRfq(rfqId), Math.max(0, expiresAt - Date.now())));
      return quotes.sort((a, b) => (r.side === 'bid' ? a.price - b.price : b.price - a.price));
    } finally {
      tap.close();
    }
  }

  /**
   * POST /rfqs/{id}/execute: a fill-or-kill at the quote's price for its size. Answers what the block trade filled, from
   * the rfq channel's TRADE event; its fill also comes on the fills channel as Flume's.
   */
  async acceptQuote(q: RfqQuote): Promise<{ filled: number; price: number }> {
    this.requireReady();
    const o = this.offers.get(q.id);
    if (!o || q.expiresAt < Date.now()) throw new VenueError('rejected', 'That quote has expired or was already taken: ask again.');
    for (const [id, x] of this.offers) if (x.rfqId === o.rfqId) this.offers.delete(id); // one RFQ, one execution
    clearTimeout(this.rfqTimers.get(o.rfqId));
    this.rfqTimers.delete(o.rfqId);
    await this.rfqChannel();
    const tap = this.rfqTap();
    let done = false;
    try {
      const res = await this.api('POST', `/rfqs/${o.rfqId}/execute`, { price: o.price, quantity: o.quantity, side: wireSide(q.side), label: clientId(PLAN_TAG) }, true).catch((e) => {
        throw rfqError(e);
      });
      const result = await tap.wait(() => tap.events.find((e) => e.type === 'RESULT' && e.result?.operation === 'RFQ_EXECUTE' && e.result.request_id === res?.request_id), RFQ_RESULT_MS);
      if (!result) throw new VenueError('disconnected', 'Paradex did not confirm the block trade: check the account before trying again');
      if (result.result.status !== 'SUCCESS') throw new VenueError('rejected', `Paradex refused the block trade: ${result.result.message || 'no reason given'}`);
      if (result.result.order_id) remember(this.blockOrders, String(result.result.order_id));
      // The trade's outcome, or the taker order closing without one (the quote was pulled, or moved).
      const end = await tap.wait(() => tap.events.find((e) => e.rfq_id === o.rfqId && (
        (e.type === 'TRADE' && (e.trade?.state === 'EXECUTED' || e.trade?.state === 'REJECTED')) ||
        (e.type === 'QUOTE' && e.quote?.role === 'TAKER' && e.quote.state === 'CLOSED' && e.quote.close_reason !== 'FILLED'))), RFQ_RESULT_MS);
      if (!end) throw new VenueError('disconnected', 'Paradex did not report the block trade: check the account before trying again');
      if (end.type === 'QUOTE') throw new VenueError('rejected', `The quote was no longer there (${end.quote.close_reason || 'closed'}): ask again.`);
      if (end.trade.state === 'REJECTED') throw new VenueError('rejected', `Paradex rejected the block trade: ${end.trade.reason || 'no reason given'}`);
      done = true;
      return { filled: Number(end.trade.quantity), price: Number(end.trade.price) };
    } finally {
      tap.close();
      if (!done) this.cancelRfq(o.rfqId); // still open after a failed execution: let it go
    }
  }

  working(key: string): boolean {
    return this.orders.has(key);
  }

  requests(): number {
    return this.sent;
  }

  settling(): boolean {
    return [...this.pendingFills.keys()].some((s) => this.unreflected(s).length > 0);
  }

  // ---- dead-man switch, RFQ ----

  /** Arms or disarms cancel-on-disconnect to match what is wanted and allowed now; one change at a time. */
  private syncDeadman(): Promise<void> {
    const run = this.codRun.catch(() => {}).then(async () => {
      const want = this.codWanted && ![...this.orders.values()].some((o) => !this.isQuote(o));
      if (want === this.codOn || !this.ready) return; // down: onReady arms it once the socket is back
      const res = await this.rpc('order.cancel_on_disconnect', { enabled: want });
      this.codOn = typeof res?.enabled === 'boolean' ? res.enabled : want;
    });
    this.codRun = run;
    return run;
  }

  /** A JSON-RPC request on the trading socket, answered in onAnswer. */
  private rpc(method: string, params: Record<string, unknown>, link = this.link, ms = RPC_TIMEOUT_MS): Promise<any> {
    const id = ++this.rpcId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.rpcs.delete(id);
        reject(new VenueError('disconnected', `Paradex did not answer ${method}`));
      }, ms);
      this.rpcs.set(id, { resolve, reject, timer });
      if (!link?.send(method, params, id)) {
        clearTimeout(timer);
        this.rpcs.delete(id);
        reject(new VenueError('disconnected', 'Paradex trading socket is down'));
      }
    });
  }

  private failRpcs(err: VenueError): void {
    for (const [id, p] of this.rpcs) {
      clearTimeout(p.timer);
      this.rpcs.delete(id);
      p.reject(err);
    }
  }

  /** The account's rfq channel, subscribed when first needed: an account without RFQ may be refused it. */
  private async rfqChannel(): Promise<void> {
    if (this.rfqSubscribed) return;
    await this.rpc('subscribe', { channel: 'rfq' }).catch((e: VenueError) => {
      throw e.code === 'rejected' ? new VenueError('rejected', `${RFQ_DISABLED_MESSAGE} (${e.message})`) : e;
    });
    this.rfqSubscribed = true;
  }

  /** The rfq channel's events from now on, for one request; `wait` resolves once `find` finds something, or at `ms`. */
  private rfqTap() {
    const events: any[] = [];
    let wake = () => {};
    const cb = (e: any) => {
      events.push(e);
      wake();
    };
    this.rfqCbs.add(cb);
    return {
      events,
      wait: <T>(find: () => T | undefined, ms: number) =>
        new Promise<T | undefined>((resolve) => {
          const end = (v: T | undefined) => {
            clearTimeout(timer);
            wake = () => {};
            resolve(v);
          };
          const timer = setTimeout(() => end(find()), ms);
          wake = () => {
            const v = find();
            if (v !== undefined) end(v);
          };
          wake();
        }),
      close: () => void this.rfqCbs.delete(cb),
    };
  }

  /** DELETE /rfqs/{id}: queued, its verdict unread (the RFQ runs out on its own if this fails). */
  private cancelRfq(rfqId: string): void {
    clearTimeout(this.rfqTimers.get(rfqId));
    this.rfqTimers.delete(rfqId);
    for (const [id, x] of this.offers) if (x.rfqId === rfqId) this.offers.delete(id);
    if (this.ready) void this.api('DELETE', `/rfqs/${encodeURIComponent(rfqId)}`, undefined, true).catch(() => {});
  }

  // ---- orders ----

  private async applyQuote(m: ParadexMarket, side: Side, slot: string, target: QuoteTarget | null): Promise<void> {
    this.requireReady();
    const cur = this.resting(slot);
    if (!target) return cur ? this.cancel(cur.id) : undefined;
    const price = toStep(target.price, m.spec.priceTick, m.priceDp);
    const size = toStep(target.size, m.spec.sizeStep, m.sizeDp);
    if (!(Number(price) > 0 && Number(size) > 0)) throw new VenueError('rejected', `invalid quote ${target.size} @ ${target.price}`);
    if (Number(price) * Number(size) < m.minNotional) throw new VenueError('rejected', `${m.spec.sym} quote of $${(Number(price) * Number(size)).toFixed(2)} is under Paradex's $${m.minNotional} minimum order`);
    if (cur && cur.price === Number(price) && cur.left === Number(size)) return;
    // Changed in place, one request, same id. Paradex's `size` is the order's whole size, so a partly filled order is
    // replaced instead: changing it would rest the filled part again, or less than asked, depending on the reading.
    if (cur && cur.left === cur.size) return this.modify(m, cur, price, size);
    if (cur) await this.cancel(cur.id);
    await this.create(m, { market: m.symbol, side: wireSide(side), type: 'LIMIT', price, size, instruction: 'POST_ONLY' }, QUOTE_TAG, slot);
  }

  /** OrderSpec to the order Paradex takes (see placeOrder). */
  private orderFields(m: ParadexMarket, o: OrderSpec): OrderFields {
    const snap = this.d.feed.snapshot(o.sym);
    const tick = (p: number, mode?: 'floor' | 'ceil') => toStep(p, m.spec.priceTick, m.priceDp, mode);
    let size = o.size;
    if (o.close) {
      const pos = this.position(o.sym).size;
      if (!pos || (o.side === 'ask') !== (pos > 0)) throw new VenueError('rejected', `No ${o.sym} position for this order to close.`);
      // A trigger keeps its size, so it covers a position that grows before it fires; Paradex trims it when it does.
      if (!o.trigger) size = Math.min(size, Math.abs(pos));
    }
    const f: OrderFields = { market: m.symbol, side: wireSide(o.side), size: toStep(size, m.spec.sizeStep, m.sizeDp), type: 'MARKET', instruction: 'GTC', reduceOnly: !!o.close };
    if (!(Number(f.size) > 0)) throw new VenueError('rejected', `invalid size ${o.size} ${o.sym}`);
    const fired = o.trigger && snap && (o.trigger.when === 'gte' ? snap.mark >= o.trigger.price : snap.mark <= o.trigger.price);
    if (o.trigger && !fired) {
      // Closing a long (a sell): above the mark is a take profit, below a stop loss; the other way round for a short. With
      // a price it is the limit variant (a stop-limit: the triggered order rests at that price), without the market one.
      const kind = !o.close ? 'STOP' : (o.side === 'ask') === (o.trigger.when === 'gte') ? 'TAKE_PROFIT' : 'STOP_LOSS';
      Object.assign(f, { type: `${kind}_${o.price != null ? 'LIMIT' : 'MARKET'}`, trigger_price: tick(o.trigger.price), price: o.price != null ? tick(o.price) : undefined });
    } else if (o.price != null) {
      // Rests only (post-only); takes what it can and rests the rest (gtc, and a stop-limit whose trigger the mark has
      // passed, which is what it would have become); or takes what it can and is done (IOC).
      Object.assign(f, { type: 'LIMIT', price: tick(o.price), instruction: o.postOnly ? 'POST_ONLY' : o.tif === 'gtc' || fired ? 'GTC' : 'IOC' });
    } else if (o.slippageBps != null) {
      // A market order with Flume's own cap: an IOC limit at the far touch moved by the slippage, rounded inside it.
      const ref = (o.side === 'bid' ? snap?.bestAsk : snap?.bestBid) ?? snap?.mark;
      if (!ref) throw new VenueError('rejected', `no ${o.sym} price to bound the market order with`);
      const k = o.slippageBps / 1e4;
      Object.assign(f, { type: 'LIMIT', instruction: 'IOC', price: o.side === 'bid' ? tick(ref * (1 + k), 'floor') : tick(ref * (1 - k), 'ceil') });
    }
    const at = f.price !== undefined ? Number(f.price) : f.trigger_price !== undefined ? Number(f.trigger_price) : snap?.mark ?? 0;
    if (!o.close && at && Number(f.size) * at < m.minNotional) throw new VenueError('rejected', `Too small: Paradex's minimum ${o.sym} order is $${m.minNotional}.`);
    return f;
  }

  /** POST /orders. Resolves with the order id once it rests, waits for its trigger, or has filled at least in part. */
  private async create(m: ParadexMarket, f: OrderFields, tag: string, slot?: string): Promise<string> {
    const cid = clientId(tag);
    const ts = Date.now();
    const body = {
      market: f.market, side: f.side, type: f.type, size: f.size, instruction: f.instruction, client_id: cid,
      ...(f.price !== undefined ? { price: f.price } : {}), // a market type signs price 0 and sends none
      ...(f.trigger_price !== undefined ? { trigger_price: f.trigger_price } : {}),
      ...(f.reduceOnly ? { flags: ['REDUCE_ONLY'] } : {}),
      signature: sign(orderTypedData(this.ctx!.chainId, f, ts), this.address, this.key),
      signature_timestamp: ts,
    };
    if (slot) this.creating.set(cid, slot);
    const w = this.expect({ cid }, (o) => {
      if (o.status === 'OPEN' || o.status === 'UNTRIGGERED') return true;
      if (o.status !== 'CLOSED') return undefined;
      // Filled at least in part (an IOC or a market order done): a success. Closed with nothing done: refused.
      return Number(o.remaining_size) < Number(o.size) ? true : refusal(o.cancel_reason, `closed the ${m.spec.sym} order`);
    }, null);
    try {
      const res = (await this.api('POST', '/orders', body, true)) as WireOrder;
      w.id = res.id;
      this.onOrder(res);
      await this.arm(w);
      return res.id;
    } catch (e) {
      this.unwatch(w);
      const err = venueError(e, 'order');
      // The answer is lost, not the order: one that rests, now or once it shows up, is cancelled. (A quote that turns up
      // is taken back into its slot instead.)
      if (err.code === 'disconnected' && !slot) {
        const o = [...this.orders.values()].find((x) => x.cid === cid);
        if (o) pull(this, o.id);
        else this.gaveUp.add(cid);
      }
      throw err;
    } finally {
      this.creating.delete(cid);
    }
  }

  /** PUT /orders/{id}: a new price and size for a resting quote, keeping its id. */
  private async modify(m: ParadexMarket, cur: Order, price: string, size: string): Promise<void> {
    const ts = Date.now();
    const f: SignedOrderFields = { market: m.symbol, side: wireSide(cur.side), type: cur.type, size, price };
    const w = this.expect({ id: cur.id }, (o) => {
      if (o.status === 'CLOSED') return true; // gone under us (filled, cancelled): the next setQuote places afresh
      if (o.request_info?.request_type === 'MODIFY_ORDER' && o.request_info.status === 'REJECTED') return refusal(o.request_info.message, `refused the ${m.spec.sym} change`);
      return Number(o.price) === Number(price) && Number(o.remaining_size) === Number(size) ? true : undefined;
    }, 'Paradex did not confirm the change');
    try {
      const res = (await this.api('PUT', `/orders/${cur.id}`, { id: cur.id, ...f, signature: sign(modifyTypedData(this.ctx!.chainId, { ...f, id: cur.id }, ts), this.address, this.key), signature_timestamp: ts }, true)) as WireOrder;
      this.onOrder(res);
    } catch (e) {
      this.unwatch(w);
      if (isGone(e)) return this.drop(cur.id);
      throw venueError(e, 'change');
    }
    return this.arm(w);
  }

  /** DELETE /orders/{id}. Resolves once the order is closed (or was already). */
  private async cancel(id: string): Promise<void> {
    if (!this.orders.has(id)) return;
    const w = this.expect({ id }, isClosed, 'Paradex did not confirm the cancel');
    try {
      await this.api('DELETE', `/orders/${id}`, undefined, true);
    } catch (e) {
      this.unwatch(w);
      if (isGone(e)) return this.drop(id);
      throw venueError(e, 'cancel');
    }
    return this.arm(w);
  }

  // ---- watches: a request settles on what the socket shows ----

  /** Registered before the request goes out, so an answer on the socket that beats the HTTP response is not missed. */
  private expect(key: { id?: string; cid?: string }, test: Watch['test'], late: string | null): Watch {
    const w = { ...key, test, late } as Watch;
    w.done = new Promise<void>((resolve, reject) => Object.assign(w, { resolve, reject }));
    w.done.catch(() => {}); // a watch dropped before it is armed has nobody awaiting it
    this.watches.add(w);
    return w;
  }

  /** The request went through: wait for its outcome, and past CONFIRM_MS read the order over REST. */
  private arm(w: Watch): Promise<void> {
    if (this.watches.has(w)) w.timer = setTimeout(() => void this.lateCheck(w), CONFIRM_MS);
    return w.done;
  }

  private async lateCheck(w: Watch): Promise<void> {
    if (!this.watches.has(w)) return;
    if (w.id) {
      try {
        this.onOrder((await this.api('GET', `/orders/${w.id}`)) as WireOrder); // settles `w` if the order shows its outcome
      } catch (e) {
        if (!isGone(e)) return this.settle(w, venueError(e, 'order lookup'));
        this.drop(w.id); // cancelled or never there: nothing is working, which is what a cancel or a change needs
        return this.settle(w);
      }
    }
    // Paradex holds the order and has not ruled: a create still NEW is working and stays tracked; a change or a cancel failed.
    this.settle(w, w.late ? new VenueError('rejected', w.late) : undefined);
  }

  private settle(w: Watch, err?: VenueError): void {
    if (!this.watches.delete(w)) return;
    clearTimeout(w.timer);
    if (err) w.reject(err);
    else w.resolve();
  }

  private unwatch(w: Watch): void {
    this.watches.delete(w);
    clearTimeout(w.timer);
  }

  private failWatches(err: VenueError): void {
    for (const w of [...this.watches]) this.settle(w, err);
  }

  // ---- order state ----

  private onOrder(o: WireOrder): void {
    if (!o?.id || (o.account && !sameFelt(o.account, this.address))) return;
    const m = this.ctx?.bySymbol.get(o.market);
    const at = Number(o.last_updated_at) || 0;
    const cur = this.orders.get(o.id);
    if (m && !this.closed.has(o.id) && !(cur && at < cur.at)) {
      if (o.status === 'CLOSED') this.drop(o.id);
      else this.track(m, o, at);
    }
    for (const w of [...this.watches]) {
      if (w.id !== o.id && !(w.cid && w.cid === o.client_id)) continue;
      w.id ??= o.id;
      const r = w.test(o);
      if (r) this.settle(w, r === true ? undefined : r);
    }
  }

  private track(m: ParadexMarket, o: WireOrder, at: number): void {
    const known = this.orders.has(o.id);
    const order: Order = {
      id: o.id, cid: o.client_id ?? '', sym: m.spec.sym, side: sideOf(o.side), type: o.type, status: o.status, price: Number(o.price), trigger: Number(o.trigger_price) || 0, size: Number(o.size),
      left: Number(o.remaining_size), reduceOnly: (o.flags ?? []).includes('REDUCE_ONLY'), at,
    };
    this.orders.set(o.id, order);
    remember(this.known, o.id, { side: order.side, cid: order.cid });
    if (this.gaveUp.delete(order.cid)) return pull(this, o.id);
    // An order that is not a quote must never be cancelled by a network blip: the dead-man switch steps back.
    if (this.codOn && !this.isQuote(order)) void this.syncDeadman().catch((e) => console.warn('[paradex] could not disarm cancel-on-disconnect:', e instanceof Error ? e.message : e));
    if (known || !this.isQuote(order)) return; // the user's own orders and plan orders are tracked (a kill sweeps them), never quotes
    this.own.add(o.id);
    this.saveOwn();
    const slot = this.creating.get(order.cid) ?? `${order.sym}:${order.side}`;
    if (this.creating.has(order.cid) || !this.slots.has(slot)) this.slots.set(slot, o.id); // ours, or a quote from before a reconnect or restart
    else if (this.slots.get(slot) !== o.id) {
      // A second quote on a side (one that landed after a reconnect): keep the first, cancel this one.
      if (this.ready) void this.cancel(o.id).catch(() => {});
      else this.strays.push(o.id);
    }
  }

  private drop(id: string): void {
    this.orders.delete(id);
    remember(this.closed, id);
    for (const [slot, k] of this.slots) if (k === id) this.slots.delete(slot);
    if (this.own.delete(id)) this.saveOwn();
  }

  /** Flume's quote: placed by the market maker (its client id says so) or remembered as one, and a plain post-only limit. */
  private isQuote(o: Order): boolean {
    return (o.cid.startsWith(QUOTE_TAG) || this.own.has(o.id)) && o.type === 'LIMIT' && !o.reduceOnly;
  }

  private resting(slot: string): Order | undefined {
    const id = this.slots.get(slot);
    return id ? this.orders.get(id) : undefined;
  }

  private saveOwn(): void {
    const s = [...this.own].sort().join(',');
    if (s === this.savedOwn) return;
    this.savedOwn = s;
    try {
      this.d.own?.save([...this.own]);
    } catch (e) {
      console.error("[paradex] could not save Flume's orders:", e instanceof Error ? e.message : e);
    }
  }

  // ---- fills, positions, balance ----

  /** `history`: read back after the account's snapshot, whose position counts it already. */
  private onFill(f: any, history = false): void {
    if (f.account && !sameFelt(f.account, this.address)) return;
    const m = this.ctx?.bySymbol.get(f.market);
    if (!m) return;
    const id = `paradex:${this.address}:${f.fill_type ?? 'FILL'}:${f.id}`;
    if (this.seenFills.has(id)) return;
    remember(this.seenFills, id, undefined, 10_000);
    const k = this.known.get(f.order_id);
    // The order's own side where Flume knows the order; the fill's otherwise.
    const side = k?.side ?? sideOf(f.side);
    const size = Number(f.size), price = Number(f.price), at = Number(f.created_at) || Date.now();
    const sym = m.spec.sym;
    if (!history && at > (this.venuePos.get(sym)?.at ?? 0)) this.pendingFills.set(sym, [...this.unreflected(sym), { at, q: side === 'bid' ? size : -size, price, seenAt: Date.now() }]);
    const cid: string = f.client_id || k?.cid || '';
    this.emit('fill', {
      id,
      sym,
      side,
      price,
      size,
      feeUsd: Number(f.fee ?? 0), // USDC; negative is a rebate
      realizedUsd: Number(f.realized_pnl ?? 0), // Paradex's own figure, before fees and without funding
      isMaker: f.liquidity === 'MAKER',
      ts: at,
      external: !(cid.startsWith(QUOTE_TAG) || cid.startsWith(PLAN_TAG) || this.own.has(f.order_id) || this.blockOrders.has(String(f.order_id))),
      orderKey: f.order_id,
    });
  }

  private onPosition(p: any): void {
    if (p.account && !sameFelt(p.account, this.address)) return;
    const m = this.ctx?.bySymbol.get(p.market);
    if (!m) return;
    const sym = m.spec.sym;
    const at = Number(p.last_updated_at) || Date.now();
    if (at < (this.venuePos.get(sym)?.at ?? 0)) return;
    const size = p.status === 'CLOSED' ? 0 : Number(p.size); // signed: long positive
    this.venuePos.set(sym, { pos: { size, entryPrice: size ? Number(p.average_entry_price) : 0 }, at });
    // Fills up to this update are in it now.
    const pending = this.unreflected(sym).filter((f) => f.at > at);
    if (pending.length) this.pendingFills.set(sym, pending);
    else this.pendingFills.delete(sym);
  }

  private onBalance(e: any): void {
    if (e.settlement_asset_name && e.settlement_asset_name !== 'USDC') return;
    const at = Number(e.created_at) || 0;
    if (at < this.cashAt || e.settlement_asset_balance_after == null) return;
    this.setCash(Number(e.settlement_asset_balance_after), at);
  }

  private setCash(usd: number, at: number): void {
    this.cash = usd;
    this.cashAt = at;
    this.d.report?.(usd);
  }

  /** Markets with a position, as the venue reports it or as fills not reflected yet make it. */
  private held(): MarketSym[] {
    return [...new Set([...this.venuePos.keys(), ...this.pendingFills.keys()])].filter((s) => this.position(s).size !== 0);
  }

  /** Fills the venue's position does not count yet, younger than POSITION_LAG_MS. */
  private unreflected(sym: MarketSym): PendingFill[] {
    const now = Date.now();
    return (this.pendingFills.get(sym) ?? []).filter((f) => now - f.seenAt < POSITION_LAG_MS);
  }

  // ---- session ----

  /** The subkey's JWT for REST, minted again when it nears its 5-minute expiry. */
  private jwt(force = false): Promise<string> {
    if (!force && this.token && this.token.exp - Date.now() > JWT_MARGIN_MS) return Promise.resolve(this.token.value);
    return (this.minting ??= this.mint().finally(() => (this.minting = null)));
  }

  private async mint(): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    try {
      // The subkey's public key in the path: plain /auth would check the signature against the account's main key.
      const res = await call(`${this.d.cfg.apiUrl}/auth/${this.pub}`, { method: 'POST', headers: authHeaders(this.ctx!.chainId, this.address, this.key, now, AUTH_TTL_SEC) });
      const value = res?.jwt_token;
      if (typeof value !== 'string' || !value) throw new VenueError('disconnected', 'Paradex /auth returned no token');
      this.token = { value, exp: (jwtExp(value) ?? now + 240) * 1000 };
      return value;
    } catch (e) {
      throw authError(e, this.wasReady);
    }
  }

  /**
   * The no-withdraw rule: GET /account/info names the account's main Stark key, the one that can withdraw and
   * transfer. A key equal to it is refused, and so is an account whose main key Paradex does not report, since then a
   * subkey cannot be told from it. Anything else that signs in for the account is one of its subkeys, and subkeys
   * cannot withdraw, transfer or manage keys.
   */
  private async checkKey(): Promise<void> {
    const res = await this.api('GET', '/account/info').catch((e) => {
      throw venueError(e, 'account lookup');
    });
    const rows: any[] = res?.results ?? [];
    const row = rows.find((r) => r?.account && sameFelt(r.account, this.address)) ?? rows[0];
    if (!row) throw new VenueError('no_account', `Paradex has no account ${this.address}`);
    if (!row.public_key) throw new VenueError('rejected', "Paradex did not report this account's main key, so Flume cannot confirm the key is a subkey. Nothing was traded.");
    if (sameFelt(row.public_key, this.pub)) throw new VenueError('rejected', MAIN_KEY_MESSAGE);
    // A new account waits for its first deposit to be deployed; until then it cannot trade.
    this.deployed = row.is_deployed !== false && row.onboarding_status !== 'BLOCKED';
  }

  private async onOpen(): Promise<void> {
    this.ready = false;
    this.acks = 0;
    // Cancel-on-disconnect and subscriptions belong to a connection: a new one starts without them.
    this.codOn = false;
    this.rfqSubscribed = false;
    try {
      // The socket stays authenticated for its lifetime; only a new socket needs a fresh token.
      this.link?.send('auth', { bearer: await this.jwt() }, AUTH_ID);
    } catch (e) {
      const err = authError(e, this.wasReady);
      // Paradex unreachable for a moment: back off and try again. A key Paradex refuses ends the session.
      if (err.code === 'disconnected' || err.code === 'rate_limited') return void this.link?.bounce();
      this.fail(err);
    }
  }

  private onAnswer(a: RpcAnswer): void {
    const p = this.rpcs.get(a.id);
    if (p) {
      this.rpcs.delete(a.id);
      clearTimeout(p.timer);
      return a.error ? p.reject(new VenueError('rejected', `Paradex refused the request: ${a.error.code} ${a.error.message}`)) : p.resolve(a.result);
    }
    if (a.id === AUTH_ID) {
      if (a.error?.code === 40112) return this.fail(new VenueError('fatal', `Paradex refused this server's region: ${a.error.message}`));
      if (a.error) {
        // An expired or unreadable token: mint a new one on the next connection.
        this.token = null;
        return void this.link?.bounce();
      }
      CHANNELS.forEach((channel, i) => this.link?.send('subscribe', { channel }, SUB_ID + i));
      return;
    }
    if (a.id < SUB_ID || a.id >= SUB_ID + CHANNELS.length) return;
    if (a.error) {
      console.warn(`[paradex trading] subscribe ${CHANNELS[a.id - SUB_ID]} refused: ${a.error.code} ${a.error.message}`);
      return void this.link?.bounce();
    }
    if (++this.acks === CHANNELS.length) void this.sync();
  }

  private onMessage(msg: ChannelMessage): void {
    const d = msg.data;
    const run = msg.channel === 'orders' ? () => this.onOrder(d) : msg.channel === 'positions' ? () => this.onPosition(d) : msg.channel === 'balance_events' ? () => this.onBalance(d) : null;
    if (msg.channel === 'rfq') {
      if (!d?.account || sameFelt(d.account, this.address)) for (const cb of [...this.rfqCbs]) cb(d);
    } else if (msg.channel === 'fills') this.onFill(d);
    else if (run) this.buffer ? this.buffer.push(run) : run();
  }

  /** Subscribed: the REST snapshots are the truth, then whatever the socket said meanwhile, then the missed fills. */
  private async sync(): Promise<void> {
    this.buffer = [];
    try {
      const [orders, positions, balance] = await Promise.all([this.api('GET', '/orders'), this.api('GET', '/positions'), this.api('GET', '/balance')]);
      this.orders.clear();
      this.slots.clear();
      this.strays = [];
      for (const o of orders?.results ?? []) this.onOrder(o);
      this.venuePos.clear(); // a market missing from the snapshot is flat; its pending fills still count until they age out
      for (const p of positions?.results ?? []) this.onPosition(p);
      const usdc = (balance?.results ?? []).find((b: any) => b.token === 'USDC');
      this.setCash(Number(usdc?.size ?? 0), Number(usdc?.last_updated_at) || 0);
      for (const run of this.buffer.splice(0)) run();
      this.buffer = null;
      // Fills while the socket was down came on no channel: read them back (the dedupe drops any seen already).
      if (this.downSince) await this.readFills(this.downSince - 10_000);
    } catch (e) {
      this.buffer = null;
      const err = venueError(e, 'account snapshot');
      if (this.boot) return this.failBoot(err);
      return void this.link?.bounce(); // try the whole sign-in again on a fresh socket
    }
    this.onReady();
  }

  async readFills(since: number): Promise<void> {
    const res = await this.api('GET', `/fills?start_at=${since}&page_size=500`);
    for (const f of [...(res?.results ?? [])].sort((a: any, b: any) => a.created_at - b.created_at)) this.onFill(f, true);
  }

  private onReady(): void {
    this.ready = true;
    this.wasReady = true;
    this.downSince = 0;
    this.link?.ok();
    // Flume's quotes missing from the snapshot were filled or cancelled while it was away.
    for (const id of this.own) if (!this.orders.has(id)) this.own.delete(id);
    this.saveOwn();
    for (const id of this.strays.splice(0)) void this.cancel(id).catch(() => {});
    // A dead-man switch armed before the drop is armed again on this connection.
    if (this.codWanted) void this.syncDeadman().catch((e) => console.warn('[paradex] could not arm cancel-on-disconnect:', e instanceof Error ? e.message : e));
    this.boot?.resolve();
    this.boot = null;
  }

  private onClosed(code: number, reason: string): boolean {
    if (!this.link) return false; // closed on purpose (close() waits to disarm the dead-man): stay down
    const live = this.ready;
    this.ready = false;
    this.codOn = this.rfqSubscribed = false;
    this.failRpcs(new VenueError('disconnected', 'Paradex trading socket closed'));
    if (live) this.downSince = Date.now();
    const what = `Paradex trading socket closed (${code}${reason ? ` ${reason}` : ''})`;
    // Requests in flight may or may not have landed; the snapshot after reconnecting is the truth.
    this.failWatches(new VenueError('disconnected', what));
    if (this.boot) {
      this.failBoot(new VenueError('disconnected', what));
      return false;
    }
    // 4032: Flume sent faster than the server reads. Anything else is a drop: sign in again and resync.
    this.emit('error', new VenueError(code === 4032 ? 'rate_limited' : 'disconnected', what));
    return true;
  }

  private fail(err: VenueError): void {
    if (this.boot) return this.failBoot(err);
    this.close();
    this.emit('error', err);
  }

  private failBoot(err: VenueError): void {
    const boot = this.boot;
    this.boot = null;
    this.close();
    boot?.reject(err);
  }

  private requireReady(): void {
    if (!this.ready) throw new VenueError('disconnected', 'Paradex trading socket is down');
  }

  /**
   * An authorised REST call. A 401 means the token died early (or the key did): one fresh token and one retry, safe
   * because a 401 is refused before anything is done. `order` counts it against the order rate limit.
   */
  private async api(method: string, path: string, body?: unknown, order = false): Promise<any> {
    const go = async (force: boolean) => {
      if (order) this.sent++;
      return call(`${this.d.cfg.apiUrl}${path}`, { method, body, headers: { Authorization: `Bearer ${await this.jwt(force)}` } });
    };
    try {
      return await go(false);
    } catch (e) {
      if (e instanceof ParadexHttpError && e.status === 401) return go(true);
      throw e;
    }
  }

  private emit<E extends keyof VenueEvents>(event: E, arg: Parameters<VenueEvents[E]>[0]): void {
    for (const cb of this.handlers[event]) {
      try {
        (cb as (a: typeof arg) => void)(arg);
      } catch (e) {
        console.error(`[paradex] ${event} listener failed:`, e instanceof Error ? e.message : e);
      }
    }
  }
}

// ---- helpers ----

const isClosed = (o: WireOrder) => (o.status === 'CLOSED' ? true : undefined);

const isGone = (e: unknown) => e instanceof ParadexHttpError && (e.status === 404 || GONE.has(e.code));

/** An order closed with nothing done. Paradex's reasons are free text; a post-only that would take is crosses_book. */
export function refusal(reason: string | undefined, what: string): VenueError {
  const r = reason || 'no reason given';
  return new VenueError(/POST_ONLY|CROSS/i.test(r) ? 'crosses_book' : 'rejected', `Paradex ${what}: ${r}`);
}

/** A failed order request as the runner reads it. */
export function venueError(e: unknown, what: string): VenueError {
  if (e instanceof VenueError) return e;
  if (e instanceof ParadexHttpError) {
    if (e.status === 429) return new VenueError('rate_limited', e.message);
    if (e.code === 'INVALID_TOKEN_SCOPE') return new VenueError('read_only_key', e.message);
    if (e.status >= 500) return new VenueError('disconnected', e.message);
    return new VenueError('rejected', e.message);
  }
  // Timeouts and dropped connections: whether a write landed is for the next snapshot to say.
  return new VenueError('disconnected', `Paradex ${what} failed: ${e instanceof Error ? e.message : e}`);
}

/** An RFQ command refused over HTTP, with what to do about it. */
export function rfqError(e: unknown): VenueError {
  if (e instanceof ParadexHttpError) {
    if (e.code === 'RFQ_NOT_ENABLED' || e.code === 'SESSION_RFQ_NOT_ENABLED') return new VenueError('rejected', RFQ_DISABLED_MESSAGE);
    if (e.code === 'RFQ_VENUE_UNAVAILABLE') return new VenueError('rejected', "Paradex's RFQ venue is not taking requests right now (cancel-only or down). Try again later.");
  }
  return venueError(e, 'RFQ');
}

/** POST /auth refused: what it says about the key. */
export function authError(e: unknown, wasReady: boolean): VenueError {
  if (e instanceof VenueError) return e;
  if (!(e instanceof ParadexHttpError)) return new VenueError('disconnected', `Paradex sign-in failed: ${e instanceof Error ? e.message : e}`);
  switch (e.code) {
    case 'SUBKEY_REVOKED': return new VenueError('revoked', `Paradex says this subkey was revoked (${e.message})`);
    case 'ACCOUNT_NOT_FOUND':
    case 'NOT_ONBOARDED':
    case 'INVALID_STARKNET_ADDRESS': return new VenueError('no_account', `Paradex has no such account (${e.message})`);
    case 'GEO_IP_BLOCK': return new VenueError('fatal', `Paradex refused this server's region (${e.message})`);
    case 'INVALID_TIMESTAMP': return new VenueError('disconnected', `Paradex refused the sign-in time: is this server's clock right? (${e.message})`);
    case 'IP_NOT_ALLOWED': return new VenueError('rejected', `The subkey's IP allowlist does not include this server (${e.message})`);
  }
  if (e.status === 429) return new VenueError('rate_limited', e.message);
  if (e.status >= 500) return new VenueError('disconnected', e.message);
  // The subkey is not registered to this account, or the signature does not verify.
  return new VenueError(wasReady ? 'revoked' : 'bad_signature', `Paradex refused the subkey for this account (${e.message})`);
}

/** `exp` (seconds) of a JWT, read without verifying it. */
export function jwtExp(token: string): number | undefined {
  try {
    const exp = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()).exp;
    return typeof exp === 'number' ? exp : undefined;
  } catch {
    return undefined;
  }
}

/** A position after a fill of `q` (signed) at `price`: average cost, the entry kept on a reduce, reset on a flip. */
export function advance(p: VenuePosition, q: number, price: number, step: number): VenuePosition {
  const size = Math.round((p.size + q) / step) * step;
  const clean = Number(size.toFixed(12));
  if (clean === 0) return { size: 0, entryPrice: 0 };
  if (p.size * clean <= 0) return { size: clean, entryPrice: price }; // opened from flat, or flipped through it
  if (Math.abs(clean) > Math.abs(p.size)) return { size: clean, entryPrice: (p.entryPrice * Math.abs(p.size) + price * Math.abs(q)) / Math.abs(clean) };
  return { size: clean, entryPrice: p.entryPrice };
}

/** Insertion-ordered memory with a bound: the oldest fifth goes when it is full. */
function remember<K, V>(store: Map<K, V> | Set<K>, key: K, value?: V, max = 5_000): void {
  if (store instanceof Map) store.set(key, value as V);
  else store.add(key);
  if (store.size > max) for (const k of [...store.keys()].slice(0, max / 5)) store.delete(k);
}

async function allOrThrow(requests: Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(requests)).find((r) => r.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}
