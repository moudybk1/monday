// Trading for one Lighter account. Transactions are signed by the official signer (signer.ts) and sent over REST one
// at a time in nonce order (tx.ts). What became of them comes back on one account socket: account_all (positions and
// fills), account_all_orders (orders), account_tx (transaction outcomes) and user_stats (collateral), and local state
// is rebuilt from their snapshots on every connect. Before anything is sent, connect() checks the API key: a plain
// Lighter key can withdraw to its owner's address and move funds between the owner's accounts, and only a market
// whitelist (setApiKeyRestrictions) takes that away, so a key without one is refused.

import { type MarketSym, type QuoteTarget, type Side } from '@monday/core';
import { pull, VenueError, type MarketFeed, type OrderChange, type OrderSpec, type OwnOrders, type RfqQuote, type Venue, type VenueAccount, type VenueCredentials, type VenueEvents, type VenuePosition } from '../types';
import type { LinkFactory } from './feed';
import { getJson, LighterApiError, postForm, sleep, tierOf, toVenueError, venueErrorOf, type LighterConfig, type LighterContext, type LighterMarket, type LighterTier } from './rest';
import { ORDER_TYPE, TIF, type CreateOrderArgs, type LighterSigner, type SignedTx } from './signer';
import { openLink, type Link } from './socket';
import { TxSender, UnknownOutcome } from './tx';

const SIGN_IN_TIMEOUT_MS = 15_000;
// A transaction Lighter accepted but whose outcome never showed is reported failed after this long. Its order, if it
// lands later, is recognised by its client order index: a quote goes back into its slot, a plan's order is cancelled.
const CONFIRM_MS = 15_000;
// account_tx can report a transaction executed a moment before its order update arrives: wait this long for it.
const EXECUTED_GRACE_MS = 2_000;
const TOKEN_TTL_S = 7 * 3600; // auth tokens may be valid for at most 8 h
const REFRESH_MS = 6 * 3_600_000; // reconnect with a fresh token well before the last one lapses
// The fills of a gap are read back from this long before the socket closed: a dead one is noticed only after some 12 s
// of silence, and Lighter's clock is not ours. One read twice is reported once.
const GAP_MARGIN_MS = 30_000;
// A fill whose position update has not arrived: up to this long the position is what the fills say.
const POSITION_LAG_MS = 10_000;
// A key with a market whitelist cannot arm Lighter's dead man's switch (scheduled cancel-all), so quotes carry a
// short expiry instead: if Flume dies, they are gone within the hour rather than resting for weeks. The market maker
// simply places a new one when one expires. For the same reason this venue has no deadman() (Venue.deadman): the
// restricted key Flume requires cannot schedule a cancel-all.
const QUOTE_EXPIRY_MS = 3_600_000;
// A plan's resting orders (GTC and post-only limits, stops): Lighter takes an expiry 5 minutes to 30 days ahead. The
// longest, less a minute so a clock a little ahead of Lighter's is not refused. GTC on Lighter is this GTT.
const ORDER_EXPIRY_MS = 30 * 86_400_000 - 60_000;
// Lighter has no market order without a price: a taker order names the worst price it accepts.
const MARKET_SLIPPAGE_BPS = 100;
const FLATTEN_SLIPPAGE_BPS = 200; // a kill must close; a thin book is better crossed than left open
// RFQ (docs: trading/rfq, developers/integration-guides/rfq). Lighter shows a taker its estimate within 10 s, and its
// expiry worker closes an RFQ 1 to 2 minutes after it opens: Flume waits at most 50 s and offers a quote for 1 minute.
const RFQ_WAIT_MS = 10_000;
const RFQ_MAX_WAIT_MS = 50_000;
const RFQ_QUOTE_MS = 60_000;
const BOOK_FRESH_MS = 5_000; // an RFQ quote is only read off a book this fresh

// Order statuses (docs: websocket, Order JSON)
const WORKING = new Set(['in-progress', 'pending', 'open']);
const IOC_DONE = new Set(['filled', 'canceled', 'canceled-too-much-slippage', 'canceled-not-enough-liquidity', 'canceled-self-trade']);
const REASONS: Record<string, string> = {
  'canceled-margin-not-allowed': 'not enough margin',
  'canceled-position-not-allowed': 'the position would breach a limit',
  'canceled-reduce-only': 'there is no position left for it to reduce',
  'canceled-invalid-balance': 'insufficient balance',
  'canceled-liquidation': 'the account is being liquidated',
  'canceled-expired': 'it expired',
  'canceled-too-much-slippage': 'the book moved past its price',
  'canceled-not-enough-liquidity': 'the book was too thin',
};
// A cancel or modify for an order that is already gone (filled or cancelled under us): the slot is empty, which a
// cancel wanted anyway and which the caller's next setQuote repairs.
const ORDER_GONE = new Set([21600, 21700, 21709, 21715]);
const AUTH_CODES = new Set([20013, 21108, 21109, 21120, 71001, 71006]);

// Wire units. `done` the size filled so far; `trigger` 0 when the order has none; `type` as Lighter names it (limit,
// stop-loss, take-profit-limit...).
interface Resting { mkt: number; oid: number; coi: number; p: number; left: number; done: number; filled: boolean; ask: boolean; quote: boolean; trigger: number; type: string; reduceOnly: boolean }
interface Position { size: number; entryPrice: number; isolatedUsd: number } // human units, size signed

interface Pending {
  kind: 'create' | 'modify' | 'cancel' | 'sweep';
  mkt: number;
  coi?: number; // create: Flume's id for the order
  oid?: number; // modify, cancel: the order's index
  want?: { p: number; s: number; t?: number }; // modify: the wire price, size (and trigger price) that confirm it
  slot?: string; // the quote slot this request fills
  plan?: boolean; // a plan's order: never a quote, left alone by Stop and restarts
  ioc?: boolean;
  key?: string;
  hash?: string;
  timer?: ReturnType<typeof setTimeout>;
  resolve: (key: string) => void;
  reject: (e: VenueError) => void;
}

interface Order { mkt: number; side: 'bid' | 'ask'; s: number; p: number; type: number; tif: number; reduceOnly?: boolean; trigger?: number; expiry: number; slot?: string; plan?: boolean }

const FLAT: VenuePosition = { size: 0, entryPrice: 0 };

/** An RFQ quote being taken: its order's own filled figures once it is done, and its fills as they arrive (human units). */
interface Take { order?: { base: number; quote: number }; fills: { base: number; quote: number } }

export interface VenueDeps {
  signer: () => Promise<LighterSigner>;
  connect?: LinkFactory;
}

export class LighterVenue implements Venue {
  private ctx: LighterContext | null = null;
  private signer: LighterSigner | null = null;
  private sender: TxSender;
  private link: Link | null = null;
  private boot: { resolve: () => void; reject: (e: VenueError) => void } | null = null;
  private ready = false; // signed in, all three snapshots applied, and the fills of a gap read back
  private wasReady = false;
  private snaps = 0; // snapshots on this socket: account_all 1 | orders 2 | user_stats 4; 8 = and the gap's fills asked for
  private gen = 0; // bumped on every open and close, so an answer for an older socket is dropped
  private downAt = 0; // when the last good socket closed, until the fills made since are read back
  private planned = false; // the next close is our own token refresh
  private refresh?: ReturnType<typeof setTimeout>;
  private auth = '';
  private readonly keyIndex: number;
  private allowed = new Set<number>(); // market ids in the key's whitelist that Lighter lists as active perps: the only ones traded
  private keyOk = false;
  private tier: LighterTier | null = null;
  private tierName = '';
  private collateral = 0;
  private since = 0; // fills older than this (the first connect) are history, not news

  private orders = new Map<string, Resting>(); // `${mkt}:${oid}` -> every working order of the account in an allowed market
  private slots = new Map<string, string>(); // `${mkt}:${side}` -> key of the order that is our quote
  private strays: string[] = [];
  private positions = new Map<number, Position>(); // market id -> position (every market: isolated margin is balance)
  private basis = new Map<number, VenuePosition>(); // average-cost basis, for fills that do not carry their own
  // Which came last per market, a fill or a position update: by arrival order (a counter, not the clock, so two
  // messages in one millisecond still order), with the fill's time for the lag bound.
  private seq = 0;
  private fillAt = new Map<number, { n: number; at: number }>();
  private posAt = new Map<number, number>();
  private pending = new Set<Pending>();
  private byCoi = new Map<number, Pending>();
  private byHash = new Map<string, Pending>();
  private early = new Map<string, any>(); // tx outcomes that arrived before their sendTx answer
  private queue = new Map<string, Promise<void>>(); // one quote request in flight per slot
  private seenFills = new Set<string>();
  private rfqs = new Map<string, ReturnType<typeof setTimeout>>(); // RFQ id -> its close, unless a quote is accepted first
  private takes = new Map<number, Take>(); // client order index -> an RFQ quote being taken
  private mine = new Set<string>(); // orders Flume placed or adopted; fills of any other order are external
  // Which orders are Flume's is decided by what Flume sent, never by position on the book: an order the user placed
  // by hand on the same account is left alone. `own` is Flume's resting quotes as of the last look, kept through a
  // reconnect and (through `store`) a restart; `sentCoi` covers a quote whose order lands after its request gave up.
  private own = new Set<string>();
  private savedOwn = '';
  private sentCoi = new Map<number, string>(); // client order index -> quote slot
  // Client order indexes of every order Flume sent (plans' aside). A fill names its order's client index, so it is
  // recognised as Flume's even when it arrives (account_all) before the order's own update (account_all_orders).
  private mineCoi = new Set<number>();
  private gaveUp = new Set<number>(); // client order indexes of plan orders reported failed unconfirmed: theirs may still land
  private lastCoi = 0;
  private reqs = 0;
  private handlers: { [E in keyof VenueEvents]: VenueEvents[E][] } = { fill: [], error: [] };

  constructor(
    private cfg: LighterConfig,
    private loadCtx: () => Promise<LighterContext>,
    private feed: MarketFeed,
    private creds: VenueCredentials,
    private store: OwnOrders | undefined,
    private deps: VenueDeps,
  ) {
    this.keyIndex = Number(creds.token);
    for (const key of store?.load() ?? []) {
      this.own.add(key);
      this.mine.add(key); // one that filled while Flume was away is still Flume's
    }
    this.savedOwn = [...this.own].sort().join(',');
    this.sender = new TxSender({
      nextNonce: async () => (await getJson(`${cfg.apiUrl}/api/v1/nextNonce?account_index=${creds.accountId}&api_key_index=${this.keyIndex}`)).nonce,
      sendTx: async (txType, txInfo) => (await postForm(`${cfg.apiUrl}/api/v1/sendTx`, { tx_type: String(txType), tx_info: txInfo })).tx_hash ?? '',
      txExists: (hash) => getJson(`${cfg.apiUrl}/api/v1/tx?by=hash&value=${hash}`).then(() => true, (e) => {
        if (e instanceof LighterApiError && e.code === 21500) return false; // transaction not found
        throw e;
      }),
    }, () => this.tier?.txPerMin ?? 40, () => this.reqs++);
  }

  // ---- Venue ----

  async connect(): Promise<VenueAccount> {
    if (this.link) return this.account();
    try {
      this.signer = await this.deps.signer();
    } catch (e) {
      throw new VenueError('fatal', e instanceof Error ? e.message : String(e));
    }
    try {
      this.ctx = await this.loadCtx();
    } catch (e) {
      throw new VenueError('disconnected', `Lighter markets unavailable: ${e instanceof Error ? e.message : e}`);
    }
    const acct = this.creds.accountId;
    this.sender.start();
    try {
      this.signer.createClient(this.creds.secret, this.cfg.chainId, this.keyIndex, acct);
      this.auth = this.token();
    } catch (e) {
      throw new VenueError('bad_signature', `The API private key was refused by Lighter's signer: ${e instanceof Error ? e.message : e}`);
    }
    await this.checkKey().catch((e) => Promise.reject(toVenueError(e)));
    this.since ||= Date.now() - 5_000;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => this.failBoot(new VenueError('disconnected', 'Lighter account channels did not answer in time')), SIGN_IN_TIMEOUT_MS);
      this.boot = { resolve: () => (clearTimeout(timer), resolve()), reject: (e) => (clearTimeout(timer), reject(e)) };
      this.link = (this.deps.connect ?? openLink)(this.cfg.wsUrl, {
        open: () => this.onOpen(),
        frame: (m) => this.onFrame(m),
        closed: (code, reason) => this.onClosed(code, reason),
      });
    });
    return this.account();
  }

  close(): void {
    this.ready = false;
    this.gen++;
    this.snaps = 0;
    clearTimeout(this.refresh);
    for (const t of this.rfqs.values()) clearTimeout(t);
    this.rfqs.clear();
    this.sender.stop();
    this.link?.stop();
    this.link = null;
    for (const p of [...this.pending]) this.finish(p, new VenueError('disconnected', 'venue closed'));
  }

  connected(): boolean {
    return this.ready;
  }

  account(): VenueAccount {
    // Cross collateral plus what isolated positions hold apart (docs: PnL and total account value): the cash balance
    // that moves only with realised PnL, fees and funding, which is what callers add unrealised PnL to.
    let isolated = 0;
    for (const p of this.positions.values()) isolated += p.isolatedUsd;
    return { accountId: this.creds.accountId, balanceUsd: this.collateral + isolated, canTrade: this.keyOk && this.allowed.size > 0 };
  }

  position(sym: MarketSym): VenuePosition {
    const m = this.ctx?.markets[sym];
    if (!m) return { ...FLAT };
    // A fill whose position update has not landed yet: the fills' basis is the position.
    if (this.pendingPosition(m.id)) return { ...(this.basis.get(m.id) ?? FLAT) };
    const p = this.positions.get(m.id);
    if (!p) return { ...FLAT };
    return p.isolatedUsd ? { size: p.size, entryPrice: p.entryPrice, marginUsd: p.isolatedUsd } : { size: p.size, entryPrice: p.entryPrice };
  }

  quote(sym: MarketSym, side: Side): QuoteTarget | null {
    const m = this.ctx?.markets[sym];
    const o = m && this.resting(`${m.id}:${side}`);
    return m && o ? { price: o.p / m.px, size: o.left / m.sz } : null;
  }

  /**
   * Lighter sets leverage per market on the account (UpdateLeverage), not per order, so `leverage` is not sent: the
   * account keeps the setting its owner chose, and Flume holds its own leverage limits.
   */
  setQuote(sym: MarketSym, side: Side, target: QuoteTarget | null, _leverage: number): Promise<void> {
    const m = this.ctx?.markets[sym];
    if (!m) return Promise.reject(new VenueError(this.ctx ? 'rejected' : 'disconnected', `${sym} is not tradable on Lighter`));
    const slot = `${m.id}:${side}`;
    // Serialise per slot: a second order sent before the first one is known would leave two quotes resting.
    const run = (this.queue.get(slot) ?? Promise.resolve()).catch(() => {}).then(() => this.applyQuote(m, side, slot, target));
    this.queue.set(slot, run);
    return run;
  }

  async cancelAll(onlyOwn = false): Promise<void> {
    this.requireReady();
    await Promise.allSettled(this.queue.values()); // let in-flight quotes land first so nothing posts behind the sweep
    if (onlyOwn) {
      const own = new Set([...this.mine, ...this.slots.values()]);
      return allOrThrow([...this.orders.keys()].filter((key) => own.has(key)).map((key) => this.cancelKey(key)));
    }
    // A kill sweeps each market with one cancel-all, which also catches an order whose update has not arrived yet.
    // Whitelisted keys may cancel all in a listed market, never across markets.
    const markets = new Set([...this.orders.values()].map((o) => o.mkt));
    await allOrThrow([...markets].map((mkt) => this.submit({ kind: 'sweep', mkt }, (n) => this.signer!.signCancelMarketOrders(mkt, n, this.keyIndex, this.creds.accountId), true).then(() => {})));
  }

  settling(): boolean {
    return [...this.fillAt.keys()].some((mkt) => this.pendingPosition(mkt));
  }

  /** Close every position in the key's markets with reduce-only IOC orders, bounded by FLATTEN_SLIPPAGE_BPS. */
  async flatten(): Promise<void> {
    this.requireReady();
    const open = () => [...this.allowed].filter((mkt) => (this.positions.get(mkt)?.size ?? 0) !== 0);
    await allOrThrow(open().map((mkt) => {
      const m = this.ctx!.byId.get(mkt)!;
      const pos = this.positions.get(mkt)!;
      const side = pos.size > 0 ? 'ask' : 'bid';
      const p = this.takerPrice(m, side, FLATTEN_SLIPPAGE_BPS);
      if (!p) return Promise.reject(new VenueError('rejected', `No ${m.spec.sym} price to close at`));
      return this.create(m, { mkt, side, s: Math.round(Math.abs(pos.size) * m.sz), p, type: ORDER_TYPE.MARKET, tif: TIF.IOC, reduceOnly: true, expiry: 0 }).then(() => {});
    }));
    // An IOC close "succeeds" even when a thin book fills it partly or not at all, and the position update can trail
    // the order's. Give it a moment, then say so rather than report flat.
    for (let i = 0; i < 20 && (open().length || this.settling()); i++) await new Promise((r) => setTimeout(r, 100));
    const left = open().length;
    if (left) throw new VenueError('rejected', `${left} Lighter position(s) still open after the IOC close`);
    if (this.settling()) throw new VenueError('rejected', 'a fill is still settling on Lighter; closing again in a moment');
  }

  on<E extends keyof VenueEvents>(event: E, cb: VenueEvents[E]): void {
    this.handlers[event].push(cb);
  }

  /**
   * A plan's order. A close is reduce-only and, unless it waits for a trigger, sized to the position. A trigger is a
   * stop-loss or take-profit order resting with Lighter, fired by the mark price whether or not Flume is running.
   * Resolves with the order key, or '' when Lighter finished the order without Flume seeing it.
   */
  placeOrder(o: OrderSpec): Promise<string> {
    const m = this.ctx?.markets[o.sym];
    if (!this.ready) return Promise.reject(new VenueError('disconnected', 'Lighter account channels are down'));
    if (!m) return Promise.reject(new VenueError('rejected', `${o.sym} is not tradable on Lighter`));
    if (!this.allowed.has(m.id)) return Promise.reject(this.notAllowed(m));
    let s = Math.round(o.size * m.sz);
    if (!(s > 0)) return Promise.reject(new VenueError('rejected', `invalid size ${o.size} ${o.sym}`));
    if (o.close) {
      const pos = this.positions.get(m.id);
      if (!pos?.size || (o.side === 'ask') !== pos.size > 0) return Promise.reject(new VenueError('rejected', `No ${o.sym} position for this order to close.`));
      // A stop keeps the size it was given, so later entry fills stay covered: Lighter fills a reduce-only order down to
      // the position and cancels the rest (docs: order types). Anything else is clamped now.
      if (!o.trigger) s = Math.min(s, Math.round(Math.abs(pos.size) * m.sz));
    }
    const base = { mkt: m.id, side: o.side, s, reduceOnly: !!o.close, plan: true };
    const slip = o.slippageBps ?? MARKET_SLIPPAGE_BPS;
    if (o.trigger) {
      // Stop-loss sells and take-profit buys fire at or under the trigger, the other two at or over it (docs: order
      // types). Without a limit price it fills as a market order no worse than `slip` past the trigger.
      const stop = (o.side === 'ask') === (o.trigger.when === 'lte');
      const trigger = Math.round(o.trigger.price * m.px);
      const p = o.price != null ? Math.round(o.price * m.px) : this.slipped(o.trigger.price, o.side, slip, m);
      const type = o.price != null ? (stop ? ORDER_TYPE.STOP_LOSS_LIMIT : ORDER_TYPE.TAKE_PROFIT_LIMIT) : stop ? ORDER_TYPE.STOP_LOSS : ORDER_TYPE.TAKE_PROFIT;
      return this.create(m, { ...base, p, type, tif: o.price != null ? TIF.GTT : TIF.IOC, trigger, expiry: Date.now() + ORDER_EXPIRY_MS });
    }
    if (o.price == null) {
      const p = this.takerPrice(m, o.side, slip);
      if (!p) return Promise.reject(new VenueError('rejected', `No ${o.sym} price for a market order`));
      return this.create(m, { ...base, p, type: ORDER_TYPE.MARKET, tif: TIF.IOC, expiry: 0 });
    }
    const p = Math.round(o.price * m.px);
    if (o.postOnly || o.tif === 'gtc') {
      // Both may rest, so both meet the resting minimum. GTC takes what it can on arrival and rests the rest (GTT).
      const small = this.underMinimum(m, s, p);
      if (small) return Promise.reject(small);
      return this.create(m, { ...base, p, type: ORDER_TYPE.LIMIT, tif: o.postOnly ? TIF.POST_ONLY : TIF.GTT, expiry: Date.now() + ORDER_EXPIRY_MS });
    }
    return this.create(m, { ...base, p, type: ORDER_TYPE.LIMIT, tif: TIF.IOC, expiry: 0 });
  }

  /**
   * Change a working order in place with one ModifyOrder, which keeps its order index (so its key). `size` is the new
   * total. Not for Flume's market-making quotes (setQuote owns them), nor for an order that has partly filled: Lighter's
   * docs leave open whether a modify's size counts the part already filled, and guessing wrong would rest the wrong
   * size, so that one is refused (cancel it and place a new one).
   */
  async amendOrder(key: string, change: OrderChange): Promise<string> {
    this.requireReady();
    const m = this.ctx!.byId.get(Number(key.split(':')[0]));
    if (m && !this.allowed.has(m.id)) throw this.notAllowed(m); // before anything is signed
    const cur = this.orders.get(key);
    if (!m || !cur) throw new VenueError('rejected', `Lighter order ${key} is not working (filled, cancelled or never placed)`);
    if ([...this.slots.values()].includes(key)) throw new VenueError('rejected', `${key} is one of Flume's market-making quotes: the market maker moves it`);
    const s = change.size != null ? Math.round(change.size * m.sz) : cur.left;
    if (!(s > 0)) throw new VenueError('rejected', `invalid size ${change.size} ${m.spec.sym}`);
    if (change.size != null && s < cur.done) throw new VenueError('rejected', `${s / m.sz} ${m.spec.sym} is less than the ${cur.done / m.sz} already filled`);
    if (cur.done > 0) throw new VenueError('rejected', `This ${m.spec.sym} order has partly filled: Flume does not amend it in place on Lighter. Cancel it and place a new one.`);
    if (change.triggerPrice != null && !cur.trigger) throw new VenueError('rejected', `This ${m.spec.sym} order has no trigger price to change`);
    const t = change.triggerPrice != null ? Math.round(change.triggerPrice * m.px) : cur.trigger;
    // A stop-market's price is its worst fill: it moves with the trigger unless a new one is given.
    const market = cur.type === 'stop-loss' || cur.type === 'take-profit';
    const p = change.price != null ? Math.round(change.price * m.px) : market && t !== cur.trigger ? Math.max(1, Math.round((cur.p * t) / cur.trigger)) : cur.p;
    if (!(p > 0 && (!cur.trigger || t > 0))) throw new VenueError('rejected', `invalid price for ${m.spec.sym}`);
    if (!cur.reduceOnly) {
      const small = this.underMinimum(m, s, p);
      if (small) throw small;
    }
    if (p === cur.p && s === cur.left && t === cur.trigger) return key;
    await this.submit({ kind: 'modify', mkt: m.id, oid: cur.oid, want: { p, s, t } }, (n) =>
      this.signer!.signModifyOrder({ marketIndex: m.id, orderIndex: cur.oid, baseAmount: s, price: p, triggerPrice: t }, n, this.keyIndex, this.creds.accountId));
    // Settled because the order went away (filled or cancelled under the change): the change did not hold.
    if (!this.orders.has(key)) throw new VenueError('rejected', `Lighter order ${key} is no longer working (filled or cancelled)`);
    return key;
  }

  /**
   * RFQ as Lighter runs it: the request (rfq/create, signed in with the key's auth token) shows Lighter's whitelisted
   * makers the size, not the side; a maker answers with a status and, when it quotes, with post-only orders on the
   * public book. There is no private, priced quote to collect. So after `timeoutMs` the answer is one quote: the book's
   * price for the size on the taker's side, offered only when a maker answered liquidity_provided (else none, and the
   * request is closed). It binds nobody: the makers' orders are on the public book and may move. acceptQuote takes it
   * with an IOC limit at the deepest level it reached.
   */
  async requestQuotes(r: { sym: MarketSym; side: Side; size: number; timeoutMs?: number }): Promise<RfqQuote[]> {
    this.requireReady();
    const m = this.ctx!.markets[r.sym];
    if (!m) throw new VenueError('rejected', `${r.sym} is not tradable on Lighter`);
    if (!this.allowed.has(m.id)) throw this.notAllowed(m); // before anything is sent
    const s = Math.round(r.size * m.sz);
    if (!(s > 0)) throw new VenueError('rejected', `invalid size ${r.size} ${r.sym}`);
    this.feed.watch?.(r.sym); // the quote is read off the book
    const created = await this.rfqPost('create', { market_index: String(m.id), direction: r.side === 'bid' ? '1' : '0', base_amount: String(s) });
    const id = String(created?.id ?? '');
    if (!id) throw new VenueError('rejected', 'Lighter did not answer the RFQ with an id');
    const openedAt = Date.now();
    await sleep(Math.min(Math.max(r.timeoutMs ?? RFQ_WAIT_MS, 0), RFQ_MAX_WAIT_MS));
    if (!this.link) throw new VenueError('disconnected', 'venue closed'); // Lighter closes the RFQ itself within 2 minutes
    const got = await getJson(`${this.cfg.apiUrl}/api/v1/rfq/get?rfq_id=${encodeURIComponent(id)}`, this.auth, () => this.reqs++).catch(() => null);
    const rfq = got?.rfq ?? got?.rfqs?.[0] ?? got;
    const quoted = ((rfq?.responses ?? []) as { status?: string }[]).some((x) => x?.status === 'liquidity_provided');
    const q = quoted ? this.bookQuote(m, r.side, s) : null;
    if (!q) {
      void this.rfqPost('update', { rfq_id: id, status: 'closed' }).catch(() => {});
      return [];
    }
    const expiresAt = openedAt + RFQ_QUOTE_MS;
    // Not taken in time: closed, so the makers can pull their orders.
    const close = setTimeout(() => {
      this.rfqs.delete(id);
      void this.rfqPost('update', { rfq_id: id, status: 'closed' }).catch(() => {});
    }, Math.max(0, expiresAt - Date.now()));
    close.unref?.();
    this.rfqs.set(id, close);
    return [{ id: `lighter-rfq:${id}:${q.worst}`, sym: r.sym, side: r.side, size: q.size, price: q.price, expiresAt }];
  }

  /** Take an RFQ quote: an IOC limit for its size at its deepest price. Answers what filled, at its average price. */
  async acceptQuote(q: RfqQuote): Promise<{ filled: number; price: number }> {
    this.requireReady();
    const [, id, worst] = /^lighter-rfq:([^:]+):(\d+)$/.exec(q.id) ?? [];
    const m = this.ctx!.markets[q.sym];
    if (!id || !m) throw new VenueError('rejected', `Not a Lighter RFQ quote: ${q.id}`);
    if (!this.allowed.has(m.id)) throw this.notAllowed(m); // before anything is signed
    if (Date.now() >= q.expiresAt) throw new VenueError('rejected', `The ${q.sym} RFQ quote expired`);
    const s = Math.round(q.size * m.sz);
    if (!(s > 0)) throw new VenueError('rejected', `invalid size ${q.size} ${q.sym}`);
    clearTimeout(this.rfqs.get(id));
    this.rfqs.delete(id);
    const coi = this.nextCoi();
    const take: Take = { fills: { base: 0, quote: 0 } };
    this.takes.set(coi, take);
    try {
      await this.create(m, { mkt: m.id, side: q.side, s, p: Number(worst), type: ORDER_TYPE.LIMIT, tif: TIF.IOC, expiry: 0, plan: true }, coi);
      void this.rfqPost('update', { rfq_id: id, status: 'order_created' }).catch(() => {});
      // The order's last update says what filled; when Lighter settled it without one, its fills tell (they may trail).
      for (let i = 0; i < 20 && !take.order && !take.fills.base; i++) await sleep(100);
    } finally {
      this.takes.delete(coi);
    }
    const { base, quote } = take.order?.quote ? take.order : take.fills;
    if (!(base > 0 && quote > 0)) throw new VenueError('rejected', `Nothing filled: the ${q.sym} RFQ liquidity was pulled or moved past the quote`);
    return { filled: base, price: quote / base };
  }

  cancelOrder(key: string): Promise<void> {
    if (!this.ready) return Promise.reject(new VenueError('disconnected', 'Lighter account channels are down'));
    return this.cancelKey(key);
  }

  working(key: string): boolean {
    return this.orders.has(key);
  }

  requests(): number {
    return this.reqs;
  }

  // ---- connect: the key check ----

  private token(): string {
    return this.signer!.createAuthToken(Math.floor(Date.now() / 1000) + TOKEN_TTL_S, this.keyIndex, this.creds.accountId);
  }

  /**
   * Before anything is sent: the account exists and is the signed-in wallet's, the key is registered on it (an auth
   * token signed by it is accepted), and the key carries a market whitelist, without which it could withdraw.
   */
  private async checkKey(): Promise<void> {
    const api = this.cfg.apiUrl;
    const acct = this.creds.accountId;
    const get = (path: string, auth?: string) => getJson(`${api}${path}`, auth, () => this.reqs++);

    const owner = await get(`/api/v1/account?by=index&value=${acct}`).then(
      (r) => r.accounts?.[0] as { l1_address?: string; collateral?: string } | undefined,
      (e) => {
        if (e instanceof LighterApiError && (e.code === 29404 || e.code === 21100)) return undefined;
        throw e;
      },
    );
    if (!owner) throw new VenueError('no_account', `Lighter has no account ${acct}. Deposit on Lighter first, then enter that account's index.`);
    if (owner.l1_address?.toLowerCase() !== this.creds.wallet.toLowerCase()) {
      throw new VenueError('no_account', `Lighter account ${acct} belongs to ${owner.l1_address}, not to the wallet you signed in with (${this.creds.wallet}).`);
    }
    this.collateral = Number(owner.collateral ?? 0);

    const limits = await get(`/api/v1/accountLimits?account_index=${acct}`, this.auth).catch((e) => {
      if (e instanceof LighterApiError && e.code === 20013) {
        throw new VenueError('bad_signature', `Lighter refused this key: API key index ${this.keyIndex} on account ${acct} does not match the private key. Check both indexes and the key.`);
      }
      throw e;
    });
    this.tierName = String(limits.user_tier_name ?? limits.user_tier ?? 'standard');
    this.tier = tierOf(this.ctx!, this.tierName);

    const keys = await get(`/api/v1/apikeys?account_index=${acct}&api_key_index=${this.keyIndex}`, this.auth);
    const key = (keys.api_keys ?? []).find((k: any) => k.api_key_index === this.keyIndex);
    // Restrictions are only returned to a token that verifies for the account.
    if (!key?.restrictions) throw new VenueError('bad_signature', `Lighter did not confirm API key ${this.keyIndex} on account ${acct}.`);
    const r = key.restrictions as { market_ids?: number[]; series?: unknown[]; valid_until?: number };
    // A whitelist of series alone (binary options) also blocks withdrawals, but trades no perpetual.
    if (!r.market_ids?.length && !r.series?.length) {
      throw new VenueError('rejected', `This Lighter API key has no market whitelist, so it can also withdraw to your wallet and move funds between your Lighter accounts. Flume only takes a key that cannot: restrict it to the markets Flume should trade (setApiKeyRestrictions, up to 16 markets), then add it again.`);
    }
    if (r.valid_until && r.valid_until * 1000 <= Date.now()) throw new VenueError('revoked', `This Lighter API key expired on ${new Date(r.valid_until * 1000).toISOString()}.`);
    this.allowed = new Set((r.market_ids ?? []).filter((id) => this.ctx!.byId.has(id)));
    if (!this.allowed.size) {
      throw new VenueError('rejected', `This Lighter API key's market whitelist (${(r.market_ids ?? []).join(', ') || 'series only'}) holds no perpetual market Lighter ${this.cfg.network} lists as active. Restrict it to the markets Flume should trade (their ids are in orderBookDetails), then add it again.`);
    }
    this.keyOk = true;
  }

  // ---- quotes and orders ----

  private async applyQuote(m: LighterMarket, side: Side, slot: string, target: QuoteTarget | null): Promise<void> {
    this.requireReady();
    if (!this.allowed.has(m.id)) throw this.notAllowed(m);
    const key = this.slots.get(slot);
    const cur = key ? this.orders.get(key) : undefined;
    if (!target) return cur ? this.cancelKey(key!) : undefined;
    const p = Math.round(target.price * m.px);
    const s = Math.round(target.size * m.sz);
    if (!(p > 0 && s > 0)) throw new VenueError('rejected', `invalid quote ${target.size} @ ${target.price}`);
    const small = this.underMinimum(m, s, p);
    if (small) throw small;
    if (cur && cur.p === p && cur.left === s) return;
    if (cur && !cur.filled) {
      // One request: ModifyOrder changes price and size in place.
      await this.submit({ kind: 'modify', mkt: m.id, oid: cur.oid, want: { p, s }, slot }, (n) =>
        this.signer!.signModifyOrder({ marketIndex: m.id, orderIndex: cur.oid, baseAmount: s, price: p, triggerPrice: 0 }, n, this.keyIndex, this.creds.accountId));
      return;
    }
    // A partly filled quote is replaced, not modified: Lighter's docs leave open whether a modify's size counts the
    // part already filled, and guessing wrong would rest the wrong size.
    if (cur) await this.cancelKey(key!);
    await this.create(m, { mkt: m.id, side, s, p, type: ORDER_TYPE.LIMIT, tif: TIF.POST_ONLY, expiry: Date.now() + QUOTE_EXPIRY_MS, slot });
  }

  private create(m: LighterMarket, o: Order, coi = this.nextCoi()): Promise<string> {
    if (!this.allowed.has(m.id)) return Promise.reject(this.notAllowed(m));
    if (!o.plan) {
      this.mineCoi.add(coi);
      if (this.mineCoi.size > 5_000) for (const c of [...this.mineCoi].slice(0, 1_000)) this.mineCoi.delete(c); // oldest first
    }
    if (o.slot) {
      this.sentCoi.set(coi, o.slot);
      if (this.sentCoi.size > 5_000) for (const c of [...this.sentCoi.keys()].slice(0, 1_000)) this.sentCoi.delete(c); // oldest first
    }
    const args: CreateOrderArgs = {
      marketIndex: m.id, clientOrderIndex: coi, baseAmount: o.s, price: o.p, isAsk: o.side === 'ask', orderType: o.type, timeInForce: o.tif,
      reduceOnly: !!o.reduceOnly, triggerPrice: o.trigger ?? 0, orderExpiry: o.expiry,
    };
    return this.submit({ kind: 'create', mkt: m.id, coi, slot: o.slot, plan: o.plan, ioc: o.tif === TIF.IOC && !o.trigger }, (n) =>
      this.signer!.signCreateOrder(args, n, this.keyIndex, this.creds.accountId));
  }

  private cancelKey(key: string): Promise<void> {
    const o = this.orders.get(key);
    if (!o) return Promise.resolve(); // already gone
    return this.submit({ kind: 'cancel', mkt: o.mkt, oid: o.oid }, (n) => this.signer!.signCancelOrder(o.mkt, o.oid, n, this.keyIndex, this.creds.accountId), true).then(() => {});
  }

  /**
   * Send one transaction and settle the request on what the account channels report: the order's own update (by
   * client order index or order index) or the transaction's outcome on account_tx (by hash).
   */
  private submit(req: Omit<Pending, 'resolve' | 'reject'>, sign: (nonce: number) => SignedTx, cancel = false): Promise<string> {
    return new Promise((resolve, reject) => {
      const p: Pending = { ...req, resolve, reject };
      this.pending.add(p);
      if (p.coi) this.byCoi.set(p.coi, p);
      const confirm = () => {
        if (!this.pending.has(p) || p.timer) return;
        p.timer = setTimeout(() => {
          if (p.plan && p.coi) this.gaveUp.add(p.coi);
          this.finish(p, new VenueError('unconfirmed', `Lighter did not confirm the ${p.kind} within ${CONFIRM_MS / 1000} s`));
        }, CONFIRM_MS);
        const seen = p.hash && this.early.get(p.hash);
        if (seen) this.onTx(seen);
      };
      this.sender.send((nonce) => {
        const tx = sign(nonce);
        if (p.hash) this.byHash.delete(p.hash); // signed again under a fresh nonce
        p.hash = tx.txHash;
        if (tx.txHash) this.byHash.set(tx.txHash, p);
        return tx;
      }, cancel).then((hash) => {
        if (hash && hash !== p.hash) {
          p.hash = hash;
          this.byHash.set(hash, p);
        }
        confirm();
      }, (e: VenueError) => (e instanceof UnknownOutcome ? confirm() : this.finish(p, e)));
    });
  }

  private finish(p: Pending, err?: VenueError): void {
    if (!this.pending.delete(p)) return;
    clearTimeout(p.timer);
    if (p.coi && this.byCoi.get(p.coi) === p) this.byCoi.delete(p.coi);
    if (p.hash && this.byHash.get(p.hash) === p) this.byHash.delete(p.hash);
    if (err) p.reject(err);
    else p.resolve(p.key ?? '');
  }

  private nextCoi(): number {
    // Unique across markets while open, below 2^48 (until the year 10889), and increasing across restarts.
    this.lastCoi = Math.max(this.lastCoi + 1, Date.now());
    return this.lastCoi;
  }

  /** The worst price a taker order accepts: `bps` through the touch (or the mark when a side is empty). */
  private takerPrice(m: LighterMarket, side: Side, bps: number): number | null {
    const snap = this.feed.snapshot(m.spec.sym);
    const ref = side === 'bid' ? snap?.bestAsk ?? snap?.mark : snap?.bestBid ?? snap?.mark;
    return ref ? this.slipped(ref, side, bps, m) : null;
  }

  private slipped(price: number, side: Side, bps: number, m: LighterMarket): number {
    const worst = price * (side === 'bid' ? 1 + bps / 1e4 : 1 - bps / 1e4);
    return Math.max(1, side === 'bid' ? Math.ceil(worst * m.px) : Math.floor(worst * m.px));
  }

  /** Lighter's minimum for a resting order: the larger of min_base_amount and min_quote_amount. */
  private underMinimum(m: LighterMarket, s: number, p: number): VenueError | null {
    const size = s / m.sz;
    if (size + 1e-12 >= m.minBase && size * (p / m.px) + 1e-9 >= m.minQuote) return null;
    return new VenueError('rejected', `${size} ${m.spec.sym} is under Lighter's minimum order (${m.minBase} ${m.spec.sym} and $${m.minQuote})`);
  }

  /** The book's price for `s` (wire units) on the taker's side: how much it holds of it, the average, the deepest level. */
  private bookQuote(m: LighterMarket, side: Side, s: number): { size: number; price: number; worst: number } | null {
    const snap = this.feed.snapshot(m.spec.sym, 1_000);
    if (!snap || Date.now() - snap.updatedAt > BOOK_FRESH_MS) return null;
    let left = s / m.sz;
    let base = 0;
    let quote = 0;
    let worst = 0;
    for (const l of side === 'bid' ? snap.asks : snap.bids) {
      if (left <= 1e-12) break;
      const take = Math.min(left, l.size);
      base += take;
      quote += take * l.price;
      left -= take;
      worst = l.price;
    }
    return base > 0 ? { size: Math.round(base * m.sz) / m.sz, price: quote / base, worst: Math.round(worst * m.px) } : null;
  }

  /** Lighter's RFQ endpoints: forms signed in with the key's auth token. A refusal is the RFQ's, never the key's death. */
  private rfqPost(what: 'create' | 'update', form: Record<string, string>): Promise<any> {
    return postForm(`${this.cfg.apiUrl}/api/v1/rfq/${what}`, form, () => this.reqs++, this.auth).catch((e) => {
      if (!(e instanceof LighterApiError)) throw toVenueError(e);
      const v = venueErrorOf(e.code, e.message);
      throw new VenueError(v.code === 'rate_limited' ? 'rate_limited' : 'rejected', v.message.replace('Lighter refused', 'Lighter refused the RFQ'));
    });
  }

  private notAllowed(m: LighterMarket): VenueError {
    return new VenueError('rejected', `${m.spec.sym} is not in this Lighter API key's market whitelist: Flume can only trade the markets the key is restricted to`);
  }

  private resting(slot: string): Resting | undefined {
    const key = this.slots.get(slot);
    return key ? this.orders.get(key) : undefined;
  }

  private requireReady(): void {
    if (!this.ready) throw new VenueError('disconnected', 'Lighter account channels are down');
  }

  private pendingPosition(mkt: number): boolean {
    const f = this.fillAt.get(mkt);
    return !!f && f.n > (this.posAt.get(mkt) ?? 0) && Date.now() - f.at < POSITION_LAG_MS;
  }

  // ---- account socket ----

  private onOpen(): void {
    this.gen++;
    this.snaps = 0;
    const acct = this.creds.accountId;
    try {
      this.auth = this.token(); // a fresh token on every connection
    } catch (e) {
      return this.fail(new VenueError('bad_signature', `Lighter's signer could not make an auth token: ${e instanceof Error ? e.message : e}`));
    }
    for (const channel of [`account_all/${acct}`, `user_stats/${acct}`, 'height']) this.link?.send({ type: 'subscribe', channel });
    for (const channel of [`account_all_orders/${acct}`, `account_tx/${acct}`]) this.link?.send({ type: 'subscribe', channel, auth: this.auth });
    clearTimeout(this.refresh);
    this.refresh = setTimeout(() => {
      this.planned = true;
      this.link?.bounce();
    }, REFRESH_MS);
  }

  private onFrame(m: any): void {
    if (m.error) return this.onError(m.error);
    switch (m.type) {
      case 'subscribed/account_all':
      case 'update/account_all':
        if (m.account !== undefined && m.account !== this.creds.accountId) return;
        this.onAccountAll(m, m.type === 'subscribed/account_all');
        break;
      case 'subscribed/account_all_orders':
      case 'update/account_all_orders':
        this.onOrders(m.orders ?? {}, m.type === 'subscribed/account_all_orders');
        break;
      case 'subscribed/user_stats':
      case 'update/user_stats':
        if (m.stats?.collateral !== undefined) this.collateral = Number(m.stats.collateral);
        this.snaps |= 4;
        break;
      case 'subscribed/account_tx':
      case 'update/account_tx':
        for (const t of m.txs ?? []) this.onTx(t);
        break;
      case 'update/height':
        if (this.ready) this.link?.ok();
        break;
    }
    if (this.ready || this.snaps !== 7 || !this.link) return;
    if (!this.downAt) return this.onReady();
    this.snaps |= 8;
    void this.readGap();
  }

  /**
   * After a reconnect: the fills made meanwhile, which Lighter's snapshots do not tell of. Until they are read the venue
   * is not ready, or the desk would see an order gone without its fill and leave the position unprotected.
   */
  private async readGap(): Promise<void> {
    const gen = this.gen;
    try {
      await this.readFills(Math.max(this.since, this.downAt - GAP_MARGIN_MS));
    } catch (e) {
      if (gen !== this.gen) return;
      const err = toVenueError(e, true);
      if (err.code === 'disconnected' || err.code === 'rate_limited') {
        console.warn(`[lighter] could not read the fills made while offline, reconnecting: ${err.message}`);
        return this.link?.bounce(); // the next socket asks again, after its backoff
      }
      if (err.code !== 'rejected') return this.fail(err);
      console.error(`[lighter] the fills made while offline were refused: ${err.message}`); // and would be again
    }
    if (gen !== this.gen) return;
    this.downAt = 0;
    this.onReady();
  }

  private onError(err: { code?: number; message?: string }): void {
    const code = Number(err.code);
    if (AUTH_CODES.has(code)) return this.fail(venueErrorOf(code, err.message ?? '', this.wasReady));
    console.warn(`[lighter] account socket: ${code} ${err.message ?? ''}`);
  }

  private onReady(): void {
    this.ready = true;
    this.wasReady = true;
    // Flume's orders that were not in the snapshot were filled or cancelled while the socket was down.
    for (const key of this.own) if (!this.orders.has(key)) this.own.delete(key);
    this.saveOwn();
    // More than one of Flume's own orders on a side cannot all be "the" quote: keep the first, cancel the rest.
    for (const key of this.strays.splice(0)) void this.cancelKey(key).catch(() => {});
    this.boot?.resolve();
    this.boot = null;
  }

  private onAccountAll(m: any, snapshot: boolean): void {
    // Fills first, against the positions as they stood before this message; then the positions it carries.
    for (const [mkt, trades] of Object.entries(m.trades ?? {})) {
      for (const t of (trades as any[]) ?? []) this.onFill(Number(mkt), t, snapshot);
    }
    if (snapshot) {
      this.positions.clear();
      this.basis.clear();
      this.fillAt.clear(); // a snapshot is the whole truth: no fill is pending against it
    }
    for (const p of Object.values(m.positions ?? {}) as any[]) {
      const mkt = Number(p.market_id);
      const size = (Number(p.sign) < 0 ? -1 : 1) * Math.abs(Number(p.position ?? 0));
      this.posAt.set(mkt, ++this.seq);
      if (size) this.positions.set(mkt, { size, entryPrice: Number(p.avg_entry_price ?? 0), isolatedUsd: Number(p.margin_mode) === 1 ? Number(p.allocated_margin ?? 0) : 0 });
      else this.positions.delete(mkt);
      const pos = this.positions.get(mkt);
      this.basis.set(mkt, pos ? { size: pos.size, entryPrice: pos.entryPrice } : { ...FLAT });
    }
    if (snapshot) this.snaps |= 1;
  }

  private onOrders(byMarket: Record<string, any[]>, snapshot: boolean): void {
    if (snapshot) {
      this.orders.clear();
      this.slots.clear();
      this.strays = [];
    }
    for (const list of Object.values(byMarket)) for (const o of list ?? []) this.onOrder(o, snapshot);
    if (!snapshot) return;
    // Requests whose order is no longer there: a cancel or modify of it is done (or moot), a sweep of an empty market too.
    for (const p of [...this.pending]) {
      if ((p.kind === 'cancel' || p.kind === 'modify') && !this.orders.has(`${p.mkt}:${p.oid}`)) this.finish(p);
      else if (p.kind === 'sweep' && ![...this.orders.values()].some((o) => o.mkt === p.mkt)) this.finish(p);
    }
    this.snaps |= 2;
  }

  private onOrder(o: any, snapshot: boolean): void {
    const mkt = Number(o.market_index);
    if (!this.allowed.has(mkt) || (o.owner_account_index !== undefined && o.owner_account_index !== this.creds.accountId)) return;
    const m = this.ctx!.byId.get(mkt)!;
    const oid = Number(o.order_index);
    const coi = Number(o.client_order_index ?? 0);
    const key = `${mkt}:${oid}`;
    const status = String(o.status ?? '');
    const working = WORKING.has(status);
    const take = coi ? this.takes.get(coi) : undefined;
    if (take && !working && status !== 'in-progress') take.order = { base: Number(o.filled_base_amount ?? 0), quote: Number(o.filled_quote_amount ?? 0) };
    let p = coi ? this.byCoi.get(coi) : undefined;
    if (p && p.mkt !== mkt) p = undefined;
    p ??= [...this.pending].find((q) => q.oid === oid && q.mkt === mkt);
    if (p?.kind === 'create') {
      p.key = key;
      if (!p.plan) this.remember(key); // a plan's order is not Flume's to cancel on a Stop
    }
    if (working) this.track(key, o, m, p);
    else this.drop(key);
    if (p) this.settle(p, status, working, this.orders.get(key));
    if (!snapshot) for (const q of [...this.pending]) if (q.kind === 'sweep' && q.mkt === mkt && ![...this.orders.values()].some((r) => r.mkt === mkt)) this.finish(q);
  }

  private track(key: string, o: any, m: LighterMarket, p?: Pending): void {
    const known = this.orders.has(key);
    const left = Math.round(Number(o.remaining_base_amount ?? 0) * m.sz);
    const initial = Math.round(Number(o.initial_base_amount ?? 0) * m.sz);
    const quote = o.type === 'limit' && o.time_in_force === 'post-only' && !o.reduce_only;
    this.orders.set(key, {
      mkt: m.id, oid: Number(o.order_index), coi: Number(o.client_order_index ?? 0), p: Math.round(Number(o.price) * m.px), left, ask: !!o.is_ask, quote,
      // filled_base_amount when Lighter sends it (always, per its Order JSON), else what the sizes imply.
      done: o.filled_base_amount != null ? Math.round(Number(o.filled_base_amount) * m.sz) : Math.max(0, initial - left), filled: left < initial,
      trigger: Math.round(Number(o.trigger_price ?? 0) * m.px), type: String(o.type ?? ''), reduceOnly: !!o.reduce_only,
    });
    if (known) return;
    const coi = Number(o.client_order_index ?? 0);
    if (this.gaveUp.delete(coi)) return pull(this, key);
    const sentSlot = coi ? this.sentCoi.get(coi) : undefined;
    // Someone else's order on this account (placed by hand, or by another app): tracked so a Kill still sweeps it,
    // never adopted as a quote, never cancelled here, and its fills stay external.
    if (!p && !this.own.has(key) && !sentSlot) return;
    if (p?.plan) return; // tracked so a Kill sweeps it, never a quote, never in `own`
    this.own.add(key);
    this.remember(key);
    this.saveOwn();
    // Only a plain post-only limit order can be a quote.
    const slot = p?.slot ?? sentSlot ?? (quote ? `${m.id}:${o.is_ask ? 'ask' : 'bid'}` : null);
    if (!slot) return;
    if (p?.slot || !this.slots.has(slot)) this.slots.set(slot, key); // our request's order, or our quote from before a reconnect or restart
    else if (this.ready) void this.cancelKey(key).catch(() => {}); // a late lander from before a reconnect: one quote per side
    else this.strays.push(key);
  }

  private drop(key: string): void {
    this.orders.delete(key);
    for (const [slot, k] of this.slots) if (k === key) this.slots.delete(slot);
    if (this.own.delete(key)) this.saveOwn();
  }

  /** A request's verdict from its order's status. */
  private settle(p: Pending, status: string, working: boolean, now?: Resting): void {
    if (status === 'in-progress') return; // still being registered
    if (status === 'canceled-post-only') return this.finish(p, new VenueError('crosses_book', 'Lighter cancelled the post-only order: it would have crossed the book'));
    switch (p.kind) {
      case 'create':
        if (working || status === 'filled' || (p.ioc && IOC_DONE.has(status))) return this.finish(p);
        return this.finish(p, new VenueError('rejected', `Lighter cancelled the order: ${REASONS[status] ?? status}`));
      case 'modify':
        // Amended, or gone under us (the next setQuote places afresh). A fill's update before the amendment waits.
        if (!working || (now?.p === p.want?.p && now?.left === p.want?.s && (p.want?.t === undefined || now?.trigger === p.want.t))) this.finish(p);
        return;
      case 'cancel':
        if (!working) this.finish(p);
        return;
    }
  }

  /** A transaction's outcome from account_tx. Success settles cancels and sweeps; orders settle on their own updates. */
  private onTx(t: any): void {
    const p = this.byHash.get(t.hash);
    if (!p) {
      this.early.set(t.hash, t);
      if (this.early.size > 200) this.early.delete(this.early.keys().next().value!); // oldest first
      return;
    }
    this.early.delete(t.hash);
    if (!p.timer) return void this.early.set(t.hash, t); // still waiting for sendTx's answer: replayed from confirm()
    let ae = '';
    try {
      ae = String(JSON.parse(t.event_info ?? '{}')?.ae ?? '');
    } catch {
      // event_info is not JSON: nothing to read an error from
    }
    if (Number(t.status) === 0 || ae) {
      const code = Number(/\b\d{5}\b/.exec(ae)?.[0] ?? 0);
      if (p.oid !== undefined && (p.kind === 'cancel' || p.kind === 'modify') && ORDER_GONE.has(code)) {
        this.drop(`${p.mkt}:${p.oid}`);
        return this.finish(p);
      }
      return this.finish(p, code ? venueErrorOf(code, ae, true) : new VenueError('rejected', `Lighter rejected the ${p.kind}${ae ? `: ${ae}` : ''}`));
    }
    if (Number(t.status) !== 2) return; // pending
    if (p.kind === 'cancel' || p.kind === 'sweep') return this.finish(p);
    // A plan's order that rests is not settled without its key: nobody could watch or cancel it. Its update names it.
    if (p.plan && !p.ioc) return;
    // Executed: the order's own update should be right behind. If it is not, the request still succeeded.
    clearTimeout(p.timer);
    p.timer = setTimeout(() => this.finish(p), EXECUTED_GRACE_MS);
  }

  /** The account's trades, newest first, a page at a time until `since` (docs: GET /api/v1/trades). */
  async readFills(since: number): Promise<void> {
    const q = new URLSearchParams({ account_index: String(this.creds.accountId), sort_by: 'timestamp', limit: '100' });
    const trades: any[] = [];
    for (let page = 0; page < 10; page++) {
      const r = await getJson(`${this.cfg.apiUrl}/api/v1/trades?${q}`, this.auth, () => this.reqs++);
      trades.push(...(r.trades ?? []));
      if (!r.next_cursor || !(Number(trades.at(-1)?.timestamp) >= since)) break;
      q.set('cursor', r.next_cursor);
    }
    for (const t of trades.reverse()) if (Number(t.timestamp) >= since) this.onFill(Number(t.market_id), t, false, true);
  }

  /**
   * A fill of this account. Realised PnL comes from the position Lighter reports the account held just before the
   * trade (`*_position_size_before`, `*_entry_quote_before`), so it does not depend on message order; without those
   * fields it is average cost against the basis, which is Lighter's own rule (docs: PnL and total account value).
   */
  private onFill(mkt: number, t: any, snapshot: boolean, history = false): void {
    const m = this.ctx?.byId.get(mkt);
    const acct = this.creds.accountId;
    const side: Side | null = t.bid_account_id === acct ? 'bid' : t.ask_account_id === acct ? 'ask' : null;
    if (!m || !side) return;
    const ts = Number(t.timestamp ?? Date.now());
    if (snapshot && ts < this.since) return; // from before this session: readFills asks for those
    const id = `lighter:${acct}:${t.trade_id}`;
    if (this.seenFills.has(id)) return;
    if (this.seenFills.size > 10_000) this.seenFills.clear(); // coarse bound; a replay would have to span 10k fills
    this.seenFills.add(id);
    const isMaker = side === 'ask' ? !!t.is_maker_ask : !t.is_maker_ask;
    const role = isMaker ? 'maker' : 'taker';
    const price = Number(t.price);
    const size = Number(t.size);
    const usd = Number(t.usd_amount ?? 0) || price * size;
    const q = side === 'bid' ? size : -size;
    // Before the trade: Lighter's figures when it sends them (an initial margin fraction is never zero, so its presence
    // says the block was sent; the size and entry are omitted when zero), else the basis.
    const reported = t[`${role}_initial_margin_fraction_before`] != null;
    const beforeSize = reported ? Number(t[`${role}_position_size_before`] ?? 0) : this.basis.get(mkt)?.size ?? 0;
    const beforeEntry = reported ? (beforeSize ? Number(t[`${role}_entry_quote_before`] ?? 0) / Math.abs(beforeSize) : 0) : this.basis.get(mkt)?.entryPrice ?? 0;
    const closed = beforeSize * q < 0 ? Math.min(Math.abs(beforeSize), size) : 0;
    // One read back is in the position already.
    if (!history) {
      this.advanceBasis(m, { size: beforeSize, entryPrice: beforeEntry }, q, price);
      this.fillAt.set(mkt, { n: ++this.seq, at: Date.now() });
    }
    const orderKey = `${mkt}:${side === 'ask' ? t.ask_id : t.bid_id}`;
    const coi = Number((side === 'ask' ? t.ask_client_id : t.bid_client_id) ?? 0);
    const take = coi ? this.takes.get(coi) : undefined;
    if (take) {
      take.fills.base += size;
      take.fills.quote += price * size;
    }
    this.emit('fill', {
      id,
      sym: m.spec.sym,
      side,
      price,
      size,
      // Fee rates come in ticks of 1e-6 (100 ticks = 1 bp) and are left out when zero.
      feeUsd: (usd * Number(t[`${role}_fee`] ?? 0)) / 1e6,
      realizedUsd: closed * (price - beforeEntry) * Math.sign(beforeSize),
      isMaker,
      ts,
      external: !this.mine.has(orderKey) && !(coi && this.mineCoi.has(coi)),
      orderKey,
    });
  }

  private advanceBasis(m: LighterMarket, b: VenuePosition, q: number, price: number): void {
    const size = Math.round((b.size + q) * m.sz) / m.sz;
    const reducing = b.size * q < 0;
    let entryPrice = b.entryPrice;
    if (size === 0) entryPrice = 0;
    else if (b.size * size <= 0) entryPrice = price; // opened from flat, or inverted through it
    else if (!reducing) entryPrice = (b.entryPrice * Math.abs(b.size) + price * Math.abs(q)) / Math.abs(size); // increased
    this.basis.set(m.id, { size, entryPrice });
  }

  private saveOwn(): void {
    const s = [...this.own].sort().join(',');
    if (s === this.savedOwn) return;
    this.savedOwn = s;
    try {
      this.store?.save([...this.own]);
    } catch (e) {
      console.error("[lighter] could not save Flume's orders:", e instanceof Error ? e.message : e);
    }
  }

  private remember(key: string): void {
    this.mine.add(key);
    if (this.mine.size > 5_000) for (const k of [...this.mine].slice(0, 1_000)) this.mine.delete(k); // oldest first
  }

  // ---- connection lifecycle ----

  private onClosed(code: number, reason: string): boolean {
    const planned = this.planned;
    this.planned = false;
    if (this.ready) this.downAt = Date.now();
    this.ready = false;
    this.gen++;
    if (this.boot) {
      this.failBoot(new VenueError('disconnected', `Lighter account socket closed (${code}${reason ? ` ${reason}` : ''})`));
      return false;
    }
    // Transactions go over REST, so whatever is pending stays pending: the snapshots after reconnecting settle it.
    if (!planned) this.emit('error', new VenueError('disconnected', `Lighter account socket closed (${code}${reason ? ` ${reason}` : ''})`));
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

  private emit<E extends keyof VenueEvents>(event: E, arg: Parameters<VenueEvents[E]>[0]): void {
    for (const cb of this.handlers[event]) {
      try {
        (cb as (a: typeof arg) => void)(arg);
      } catch (e) {
        console.error(`[lighter] ${event} listener failed:`, e instanceof Error ? e.message : e);
      }
    }
  }
}

async function allOrThrow(requests: Promise<void>[]): Promise<void> {
  const failed = (await Promise.allSettled(requests)).find((r) => r.status === 'rejected');
  if (failed) throw (failed as PromiseRejectedResult).reason;
}
