// One runner per user account (PRD 9.2, 9.3): engine tick, reflex, governor
// scheduling, risk monitor and order sync. The venue is the only thing that
// sends orders, and only this file tells the venue what to do.
//
// Every order passes riskGate (core/execution.ts) right before it is queued, and
// leaves through one scheduler that serves risk work first and shares the request
// budget across markets. Fills, cash moving in or out and every request are written
// down (db.ts), so a fill can be traced to the market, signal, policy and decision
// behind it, and a restart does not lose positions, PnL or unfinished cleanup.

import {
  CORE_MARKETS, DEFAULT_CONFIG, DGRID, KILL_CODE, REGIME_CODE, rsiOf, STAGE, STRATEGY_VERSION, bookImbalance, bookTrigger, clamp, computeQuotes, depthAhead, ewmaVar, exitOf, fillTrigger, inventoryStage, balanceNeededUsd, marginFloorUsd,
  markoutBps, median, nextReflex, orderJobs, quotingFor, refTrigger, reflexTrigger, riskGate, shouldRequote, touchRequote, tradeSign, usd, usdCompact, varToBps, VENUES, DEFAULT_VENUE,
  type AgentStatus, type Alert, type BookLevel, type DashboardState, type Decision, type DecisionSource, type Fill, type GateReason, type GovernorParams,
  type InventoryStage, type Job, type KillReason, type MarketSignal, type MarketSpec, type MarketSym, type PlanView, type Policy, type Priority,
  type QuoteOutput, type QuoteTarget, type ReflexState, type Side, type StrategyConfig, type TapePrint, type TwapExitInput, type VenueId,
} from '@monday/core';
import type { Hex } from 'viem';
import { agentAddress, anchorOf, chainEnabled, enqueue } from './chain';
import type { Collector } from './collector';
import { config } from './config';
import { atomically, db, event, journal, tryWrite } from './db';
import { decide, fallbackDecision, hashOf, llmEnabled, llmFailures, rulesProposal, type GovernorContext } from './governor';
import { hlAgeMs, hlMid, hlMoveBps } from './hyperliquid';
import { ManualDesk } from './manual';
import { PlanBook, PlanError } from './plans';
import type { HedgeVenue } from './hedge/types';
import { isVenueLedger, modeOfLedger, revokeVenueKey } from './accounts';
import { VenueError, WATCH_TTL_MS, isLive, type MarketFeed, type MarketSnapshot, type Venue, type VenueCredentials, type VenueDriver, type VenueFill } from './venue/types';

const MIN_REQUOTE_MS = 1_500;
const RESERVED_TOKENS = 8; // PRD 11.7: kept for cancels and exits, never spent on routine requotes
const STALE_CANCEL_MS = 5_000;
const STALE_KILL_MS = 30_000;
const LATE_DECISION_MS = 120_000; // a governor answer older than this describes a market that has moved on
const VOL_WAIT_MS = 30_000; // the first review waits this long at most for the candles volatility is read from
// An unexplained balance move must hold this long before it is booked. Perpl reports cash and position margin in
// separate messages: after a fill the margin has left the cash seconds before the position shows it.
const CASH_SETTLE_MS = 15_000;
/** How long a kill's sweep of the orders may hold up closing the positions. */
const KILL_SWEEP_MS = 3_000;
/** An alert whose cause can come back every minute is told once in this time. */
const NAG_MS = 3_600_000;
const DEPOSIT_MIN_USD = 1; // smaller unexplained moves are funding or rounding, and count as trading PnL

/** How far ahead the dead-man switch is set while the market maker quotes, and how often it is set again. */
const DEADMAN_MS = 60_000;
const DEADMAN_REARM_MS = 30_000;

export interface RunnerDeps {
  driver: VenueDriver;
  collector: Collector;
  creds: () => VenueCredentials;
  /** Nansen skew per unit of S for this market; 0 until the event study supports leaning. */
  k: (sym: MarketSym) => number;
  notify: (text: string) => void;
  /** Tell the account's owner, wherever they are (alerts.ts). Absent on the house account, which belongs to nobody. */
  tell?: (severity: Alert['severity'], message: string, push: boolean, everyMs?: number) => void;
  /**
   * The wallet decisions are anchored on Monad for: the user's own sign-in wallet. Absent, the runner's wallet; a venue
   * account trades for an address of its own (a dydx1… one, a Starknet one), never the one to anchor under.
   */
  owner?: string;
  /** The hedge leg on another venue for this account's Delta Neutral pairs: the user's account there, in the same mode. */
  hedge?: (venue: VenueId) => HedgeVenue | null;
  /**
   * The markets in which the user's pairs on other venues have their second leg on this account. Not this account's: its
   * market maker leaves those markets alone and its limits leave their result out (the pair's own account counts it).
   */
  hedged?: () => MarketSym[];
  /** A fill of such a leg, whoever sent the order: the pair books it. `reduces`: it closed some of the leg. */
  legFill?: (f: VenueFill, reduces: boolean) => void;
  /** A kill closes everything on this account, those legs too: end the pairs they belong to. */
  endPairs?: () => void;
}

type Cleanup = 'cancel' | 'close' | 'flatten';

interface MinuteAgg {
  k: number;
  o: number; h: number; l: number; c: number;
  hl: number | null;
  spread: number; spreadN: number;
  bid: number; bidN: number; ask: number; askN: number; both: number; ticks: number;
  why: Map<string, number>;
}

interface Want extends Job {
  sym: MarketSym;
  target: QuoteTarget | null;
  reason: string;
}

interface MarketRt {
  sym: MarketSym;
  var1m: number;
  lastClose: number;
  lastMinute: number;
  /** Volatility is still loading from candles: no governor review before this time. 0 once they are in, or could not be read. */
  volWaitUntil: number;
  sigmaHist: number[];
  book: number;
  params: GovernorParams;
  paramsSource: DecisionSource;
  paramsUntil: number;
  nextGovAt: number;
  lastGovAt: number;
  govBusy: boolean;
  govAsap: boolean;
  wasStorm: boolean;
  wasStale: boolean;
  reflex: ReflexState | null;
  lastBigTs: number;
  lastSent: Record<Side, number>;
  inflight: Record<Side, boolean>;
  /** The target of the request in flight, counted as exposure until the venue answers. */
  sending: Record<Side, QuoteTarget | null>;
  /** Since when a side has wanted a change that has not been sent: the scheduler's age. 0 when nothing waits. */
  since: Record<Side, number>;
  /** Why the scheduler held a side back on the last tick. */
  held: Record<Side, 'budget' | 'pace' | 'confirm' | null>;
  /** The last thing that kept a side off the book (risk, reflex, lifecycle), for the dashboard. */
  block: Record<Side, string | null>;
  ackedAt: Record<Side, number>;
  /** quote_events id of the request that put the resting order there. */
  resting: Record<Side, number | null>;
  model: QuoteOutput | null;
  stage: InventoryStage;
  posSince: number;
  posSign: number;
  /** Times of fills that grew the position, per side, within the burst window (fillTrigger). */
  opens: Record<Side, number[]>;
  basis: { bps: number; dev: number; gap: number; n: number };
  gapAlarm: boolean;
  why: string;
  min: MinuteAgg | null;
  bothHist: number[];
  lastDecisionId: number | null;
  series: { t: number; p: number }[]; // the mark every 5 s, for the trend term
  bandAlertAt: number;
  /** Anchor mode: the price of the market maker's last fill here. */
  lastFillPx?: number | null;
  /** DGrid: the 1-minute variance's slow twin (a four-hour half-life), and the volatility ratio while it runs high. */
  varLong?: number;
  volWide?: number | null;
}

const KILL_TEXT: Record<KillReason, string> = {
  manual: 'Kill switch pressed. All orders were cancelled and positions closed.',
  loss_limit: 'Daily loss limit reached. All orders were cancelled and positions closed.',
  stale_data: 'VENUE market data stopped for 30 seconds. All orders were cancelled and positions closed.',
  order_failures: 'Three orders failed in a row. All orders were cancelled and positions closed.',
  key_error: 'VENUE rejected the API key. The agent has stopped.',
  session_loss: 'Session stop loss reached. All orders were cancelled and positions closed.',
  margin: 'Equity fell below the margin this policy needs. All orders were cancelled and positions closed.',
};

const GATE_TEXT: Record<GateReason, string> = {
  price_band: 'it would sit more than 1% from the oracle price',
  max_order_size: 'the order is bigger than the policy allows',
  max_inventory: 'inventory is at its limit',
  max_account: 'the account-wide exposure limit is reached',
  max_leverage: 'the account would pass its leverage limit',
};

/**
 * Since the last Start: a stop loss and take profit per session, on top of the daily loss limit; and when a run ends on
 * its own (its time, its volume, its take profit) and how many more runs follow it.
 */
export interface SessionLimits {
  stopLossUsd: number | null;
  takeProfitUsd: number | null;
  /** The run ends this many minutes after it started. Null: until stopped. */
  runMin?: number | null;
  /** The run ends once the market maker's own fills reach this much traded notional. Null: no target. */
  volumeTargetUsd?: number | null;
  /** Runs to start, one after another, once this one ends on its own. A stop loss, a kill or Stop ends them all. */
  repeat?: number;
  /**
   * How a run that ends on its own (take profit, time, volume) closes its position. market (the default): at once.
   * passive: reduce-only quotes work it out for `cleanupMin` minutes (default 10), then what is left closes at market.
   */
  cleanup?: 'market' | 'passive';
  cleanupMin?: number;
}

// The last 24 hours of candles per market, shared by every runner on a feed (each venue has its own) and refreshed every
// 10 minutes: average hourly volume (null until known, and always on the simulator, whose candles carry no volume), the
// day's open, high and low.
interface Day { at: number; hourlyUsd: number | null; open: number | null; high: number | null; low: number | null }
const volumes = new WeakMap<MarketFeed, Map<MarketSym, Day>>();
const NO_DAY: Day = { at: 0, hourlyUsd: null, open: null, high: null, low: null };
// Beside the core markets, every one a screen shows needs its day too: only so many of them asked for in a minute.
const DAYS_A_MINUTE = 6;
const dayAsks = new WeakMap<MarketFeed, { minute: number; n: number }>();
function mayAskDay(feed: MarketFeed, sym: MarketSym, now: number): boolean {
  if ((CORE_MARKETS as readonly string[]).includes(sym)) return true;
  const minute = Math.floor(now / 60_000);
  const asks = dayAsks.get(feed);
  if (asks?.minute !== minute) return dayAsks.set(feed, { minute, n: 1 }), true;
  return ++asks.n <= DAYS_A_MINUTE;
}

// The tape per market, shared by every runner on a feed: each minute's high, low and volume, which the minute records
// use to show whether price ever reached Flume's quotes when nothing filled, and the last prints for the dashboard.
const TAPE_PRINTS = 40;
interface Tape { minutes: Map<string, { hi: number; lo: number; usd: number }>; prints: Map<MarketSym, TapePrint[]> }
const tapes = new WeakMap<MarketFeed, Tape>();
function tapeOf(feed: MarketFeed): Tape {
  let t = tapes.get(feed);
  if (!t) {
    const minutes: Tape['minutes'] = new Map();
    const prints: Tape['prints'] = new Map();
    tapes.set(feed, (t = { minutes, prints }));
    feed.onTrade?.((tr) => {
      const ts = tr.ts ?? Date.now();
      const k = `${tr.sym}:${Math.floor(ts / 60_000)}`;
      const a = minutes.get(k);
      if (a) Object.assign(a, { hi: Math.max(a.hi, tr.price), lo: Math.min(a.lo, tr.price), usd: a.usd + tr.price * tr.size });
      else minutes.set(k, { hi: tr.price, lo: tr.price, usd: tr.price * tr.size });
      if (minutes.size > 300) minutes.delete(minutes.keys().next().value!);
      const p = prints.get(tr.sym) ?? [];
      p.unshift({ price: tr.price, size: tr.size, side: tr.side, ts });
      if (p.length > TAPE_PRINTS) p.length = TAPE_PRINTS;
      prints.set(tr.sym, p);
    });
  }
  return t;
}

const insDecision = db.prepare(
  'insert into decisions (user_id, at, market, source, regime, params, evidence, params_hash, evidence_hash, reason, llm_model, llm_ms, llm_cost) values (?,?,?,?,?,?,?,?,?,?,?,?,?)',
);
const insFill = db.prepare('insert or ignore into fills (id, user_id, sym, side, price, size, fee, is_maker, ts, regime, realized, half_bps, external, quote_event_id, ctx, plan_id) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
const insQuote = db.prepare('insert into quote_events (user_id, sym, side, action, prio, price, size, reason, data_at, sent_at, ctx) values (?,?,?,?,?,?,?,?,?,?,?)');
const doneQuote = db.prepare('update quote_events set done_at = ?, ok = ?, error = ? where id = ?');
const insMinute = db.prepare(
  'insert or replace into market_minutes (user_id, sym, minute, mid_o, mid_h, mid_l, mid_c, tape_hi, tape_lo, tape_usd, hl, spread_bps, bid_bps, ask_bps, bid_s, ask_s, both_s, ticks, pos_usd, regime, stage, why) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
);

export class Runner {
  status: AgentStatus = 'idle';
  killReason: KillReason | null = null;
  startedAt: number | null = null;
  lastSeenAt = Date.now();
  private venue: Venue | null = null;
  private opening: Promise<void> | null = null;
  private m = {} as Record<MarketSym, MarketRt>;
  private budget = config.budgetPerMin;
  private budgetRestoreAt = 0;
  private tokens = config.budgetPerMin;
  private lastRefill = Date.now();
  private ownRequests = 0;
  private seenRequests = { venue: 0, own: 0 };
  private turn = 0;
  private failures = 0;
  private dayKey = '';
  private dayStartEquity = 0;
  /** What Delta Neutral pairs' other legs added when dayStartEquity was taken (pairsSince), so only what came after counts. */
  private pairsAtDayStart = 0;
  private warned70 = false;
  private realized = 0;
  private fees = 0;
  private fills: Fill[] = [];
  private decisions: Decision[] = [];
  private equity: { t: number; v: number }[] = [];
  private alerts: Alert[] = [];
  private pendingMarkouts: Fill[] = [];
  private listeners = new Set<(s: DashboardState) => void>();
  private lastPnlWrite = 0;
  private disconnectedAt = 0;
  private session: (SessionLimits & { startedAt: number; startEquity: number }) | null = null;
  /** A run ending with a passive cleanup: why it ends, and when what is left closes at market. */
  private winding: { why: 'take_profit' | 'time' | 'volume'; until: number } | null = null;
  private lastRun: DashboardState['lastRun'] = null;
  /** The market maker's own fills this session, realized minus fees. Plans and hand-placed trades are not in it. */
  private makerBooked = 0;
  /** And their traded notional, for the run's volume target. */
  private makerVolume = 0;
  private policyHash: string;
  /**
   * Cash that moved without a fill. `expected` is the balance the fills explain; a different balance that holds for
   * CASH_SETTLE_MS is booked: $1 or more as a deposit or withdrawal, less as funding. `flat`: no position was open when
   * the two last agreed.
   */
  private cash = { expected: null as number | null, drift: 0, since: 0, flat: false };
  /** Markets Flume itself traded (in the day before boot, or since): outside the policy, only there can a position be its to close. */
  private ownSyms = new Set<MarketSym>();
  /** dayOutIdle: withdrawals made while stopped and flat all along, the only ones the loss limit is sure are not losses. */
  private flows = { dayIn: 0, dayOut: 0, dayOutIdle: 0, dayFunding: 0, sessionIn: 0, sessionOut: 0 };
  /** Positions as Flume's own records have them, compared with Perpl's after every reconnect. */
  private expectedPos: Partial<Record<MarketSym, number>> = {};
  private wasConnected = false;
  /** Fills the database has not taken yet, oldest first: a venue reports each once, so they are kept and tried again. */
  private unbooked: VenueFill[] = [];
  /** Fills made while Flume was away, from this time on, are not read back yet: nothing is decided on what is held. */
  private unread: { since: number; tries: number; at: number } | null = null;
  private reading: Promise<void> | null = null;
  private latency = { send: [] as number[], venue: [] as number[] };
  private costCache = { at: 0, usd: null as number | null, calls: 0 };
  /**
   * Cleanup that did not reach Perpl (socket down, or an IOC close left a position). Stored, and retried every 10 s, also
   * after a restart. 'cancel': Flume's quotes, after a Stop. 'close': those and the market maker's positions, after a run
   * that ended. 'flatten': every order and position on the account, after a kill.
   */
  private owed: Cleanup | null = null;
  private owedRetryAt = 0;
  /** Cleanups running now: a Kill can come while a Stop's is still on its way. */
  private cleaning = 0;
  /** The stored state is behind: a write failed. */
  private unsaved = false;
  /** Bumped by every Stop, Kill and dispose, so a Start still connecting to Perpl when one arrives cannot undo it. */
  private epoch = 0;
  private disposed = false;
  /** Saved as quoting when the process stopped: tick keeps trying to resume from this time until it works or the user acts. */
  private resumeAt = 0;
  /** Agentic Trade and TWAP: the user's own trades, run on this runner's connection whether or not it quotes. */
  readonly plans: PlanBook;
  readonly manual: ManualDesk;
  private planOpenAt = 0;
  /** Cancel, close or flatten still owed to Perpl. */
  get owes() {
    return this.owed;
  }

  /** The exchange this runner trades, by name, for what it tells the user. */
  private get venueName(): string {
    return VENUES[this.venueId].name;
  }

  /** Requests a minute this runner may send: the venue's own budget where its adapter sets one, else TRADING_REQ_BUDGET_PER_MIN. */
  private get baseBudget(): number {
    return this.deps.driver.budgetPerMin ?? config.budgetPerMin;
  }

  constructor(readonly userId: number, readonly wallet: string, private accountId: number, public policy: Policy, private deps: RunnerDeps) {
    this.budget = this.tokens = this.baseBudget;
    this.policyHash = hashOf(policy);
    // Restore what the dashboard shows after a process restart.
    const dayStart = new Date().setUTCHours(0, 0, 0, 0);
    const d = db.prepare('select * from decisions where user_id = ? order by id desc limit 60').all(userId) as Record<string, never>[];
    this.decisions = d.map((r) => ({
      id: r.id, at: r.at, market: r.market, source: r.source, regime: r.regime, params: JSON.parse(r.params), reason: r.reason ?? '',
      paramsHash: r.params_hash, evidenceHash: r.evidence_hash, llmModel: r.llm_model, txHash: r.tx_hash, onchainId: r.onchain_id, anchor: r.tx_hash ? 'confirmed' : chainEnabled ? 'pending' : 'off',
    }));
    // Flume's own fills only: a trade placed by hand, or a plan's, counts for risk (it is in equity), not in Flume's results.
    const f = db.prepare('select * from fills where user_id = ? and ts >= ? and coalesce(external, 0) = 0 and plan_id is null order by ts desc').all(userId, dayStart) as Record<string, never>[];
    for (const r of f) {
      this.realized += r.realized ?? 0;
      this.fees += r.fee;
    }
    this.fills = f.slice(0, 80).map((r) => ({
      id: r.id, sym: r.sym, side: r.side, price: r.price, size: r.size, feeUsd: r.fee, isMaker: !!r.is_maker, ts: r.ts, regime: r.regime,
      markout1sBps: r.markout_1s, markout5sBps: r.markout_5s, markout10sBps: r.markout_10s, markout1mBps: r.markout_1m, markout5mBps: r.markout_5m,
      // Rows from before ctx said whether a fill closed only know their PnL: a non-zero one was a close.
      realizedUsd: ((r.ctx ? JSON.parse(r.ctx).reduces : undefined) ?? r.realized) ? r.realized : null,
    }));
    const e = db.prepare('select ts, equity, pairs from pnl_snapshots where user_id = ? and ts >= ? order by ts').all(userId, Date.now() - 86_400_000) as { ts: number; equity: number; pairs: number | null }[];
    this.equity = e.map((r) => ({ t: r.ts, v: r.equity }));
    const first = e.find((r) => r.ts >= dayStart);
    if (first) {
      this.dayKey = new Date().toISOString().slice(0, 10);
      this.dayStartEquity = first.equity;
      this.pairsAtDayStart = first.pairs ?? 0;
      // The balance before the restart: cash that moved while the server was down is booked as a deposit or withdrawal, not PnL.
      const last = db.prepare('select ts, balance, coalesce(flat, unrealized = 0) as flat from pnl_snapshots where user_id = ? and ts >= ? and balance > 0 order by ts desc limit 1').get(userId, dayStart) as { ts: number; balance: number; flat: number } | undefined;
      // A fill after it (a crash comes between two snapshots) may have opened a position it does not know of.
      if (last) Object.assign(this.cash, { expected: this.cashSince(last.ts) ?? last.balance, flat: last.flat === 1 && !db.prepare('select 1 from fills where user_id = ? and ts >= ?').get(userId, last.ts) });
    }
    const a = db.prepare('select status, kill_reason, started_at, session_sl, session_tp, session_equity, session_run_min, session_volume_target, session_repeat, owed from agents where user_id = ?').get(userId) as Record<string, never> | undefined;
    if (a?.session_equity != null) {
      this.session = {
        startedAt: a.started_at ?? Date.now(), startEquity: a.session_equity, stopLossUsd: a.session_sl, takeProfitUsd: a.session_tp,
        runMin: a.session_run_min, volumeTargetUsd: a.session_volume_target, repeat: a.session_repeat ?? 0,
      };
      // The Trade tab's fills are not the market maker's either: they carry ctx.manual.
      const b = db.prepare("select coalesce(sum(coalesce(realized, 0) - fee), 0) as v, coalesce(sum(price * size), 0) as n from fills where user_id = ? and ts >= ? and coalesce(external, 0) = 0 and plan_id is null and coalesce(json_extract(ctx, '$.manual'), 0) = 0").get(userId, this.session.startedAt) as { v: number; n: number };
      this.makerBooked = b.v;
      this.makerVolume = b.n;
    }
    this.legFills = db.prepare("select ts, coalesce(realized, 0) - fee as usd from fills where user_id = ? and ts >= ? and json_extract(ctx, '$.hedge') = 1").all(userId, Math.min(dayStart, this.session?.startedAt ?? dayStart)) as { ts: number; usd: number }[];
    // A stopped agent comes back stopped, with whatever cleanup it still owes. A quoting one is resumed by boot (start()).
    if (a?.status === 'killed' || a?.status === 'paused') {
      this.status = a.status;
      this.killReason = a.kill_reason;
    }
    if (a?.status === 'quoting') this.resumeAt = Date.now();
    this.owed = a?.owed ?? null;
    const sum = (kind: string, from: number) => (db.prepare('select coalesce(sum(amount), 0) s from journal where user_id = ? and kind = ? and at >= ?').get(userId, kind, from) as { s: number }).s;
    this.flows = {
      dayIn: sum('deposit', dayStart), dayOut: sum('withdrawal', dayStart), dayFunding: sum('funding', dayStart),
      dayOutIdle: (db.prepare("select coalesce(sum(amount), 0) s from journal where user_id = ? and kind = 'withdrawal' and at >= ? and json_extract(detail, '$.idle') = 1").get(userId, dayStart) as { s: number }).s,
      // Past the session's first millisecond: Start books the cash that moved before it just ahead of startedAt, often in the
      // same one, and that is in startEquity already. Counted twice, a deposit reads as a loss of its size.
      sessionIn: this.session ? sum('deposit', this.session.startedAt + 1) : 0, sessionOut: this.session ? sum('withdrawal', this.session.startedAt + 1) : 0,
    };
    for (const r of db.prepare('select distinct sym from fills where user_id = ? and coalesce(external, 0) = 0 and plan_id is null and ts >= ?').all(userId, Date.now() - 86_400_000) as { sym: MarketSym }[]) this.ownSyms.add(r.sym);
    tapeOf(deps.driver.feed);
    // A plan's critical alert (a leg left unhedged) also goes out of the app, as the kill switch's does.
    this.plans = new PlanBook(userId, deps.driver.feed, () => this.venue, (severity, message, how) => {
      this.alert(severity, message, how);
      if (severity === 'critical') deps.notify(`Flume plan alert for ${this.wallet.slice(0, 8)}: ${message}`);
    }, (venue) => deps.hedge?.(venue) ?? null, deps.driver.venue ?? DEFAULT_VENUE, (sym) => void this.manual.dropExits(sym), (sym) => this.manual.opening(sym));
    this.manual = new ManualDesk(userId, deps.driver.feed, () => this.venue, (severity, message) => this.alert(severity, message));
    if (this.owed === 'flatten' && this.status === 'killed') this.plans.onKill(); // the process stopped before the kill had ended them
  }

  /** Markets the market maker, a running plan or another account's pair trades: the Trade tab leaves them alone. */
  takenMarkets(): MarketSym[] {
    return [...new Set([...(this.status === 'quoting' ? this.policy.markets : []), ...this.plans.trading(), ...this.hedgedMarkets()])];
  }

  /**
   * Collateral free for a hand-placed order: the balance less what the market maker and the plans hold, and less the
   * margin of the hand-traded positions. Perpl takes a position's margin out of the balance and reports it; a simulated
   * venue does neither, so there it is counted here at the leverage the position was opened with.
   */
  freeUsd(): number {
    const v = this.venue;
    if (!v) return 0;
    const c = this.committed();
    const held = new Set([...this.managed(), ...this.plans.trading()]);
    const hand = this.syms().filter((s) => !held.has(s)).reduce((a, s) => {
      const p = v.position(s);
      if (!p.size || p.marginUsd != null) return a;
      const mark = this.deps.driver.feed.snapshot(s)?.mark ?? p.entryPrice;
      return a + (Math.abs(p.size) * mark) / this.leverageHeld(s);
    }, 0);
    return Math.max(0, v.account().balanceUsd - c.makerUsd - c.plansUsd - hand);
  }

  /** The leverage of a position no plan holds: what it was opened with by hand, else the market maker's. */
  private leverageHeld(sym: MarketSym): number {
    return this.manual.leverageOf(sym) ?? Math.max(1, this.policy.maxLeverage);
  }

  /** Close a market's position in slices (PlanBook.exit): not one the market maker is working, nor a pair's leg. */
  async twapExit(o: TwapExitInput): Promise<PlanView> {
    if (this.status === 'quoting' && this.policy.markets.includes(o.sym)) throw new PlanError(`The market maker quotes ${o.sym} and works that position itself. Stop it first.`, 'sym', 409);
    if (this.hedgedMarkets().includes(o.sym)) throw new PlanError(`This ${o.sym} position is one leg of a Delta Neutral pair on another venue. Close the pair instead.`, 'sym', 409);
    return this.plans.exit(o, this.leverageHeld(o.sym));
  }

  /** Close every position traded by hand at market, one already being closed in slices included. */
  async closeAllByHand(): Promise<MarketSym[]> {
    const closed = await this.manual.closeAll(this.takenMarkets());
    for (const p of this.plans.running()) {
      if (exitOf(p.input)?.plan !== null) continue;
      await this.plans.cancel(p.id, true);
      closed.push(p.input.sym);
    }
    return closed;
  }

  /** Delta Neutral's other leg on `venue`: the user's account there, in this account's mode. */
  hedgeLeg(venue: VenueId): HedgeVenue | null {
    return this.deps.hedge?.(venue) ?? null;
  }

  /** The venue this runner trades. */
  get venueId(): VenueId {
    return this.deps.driver.venue ?? DEFAULT_VENUE;
  }

  /** The venue's market data, which every runner on it shares. */
  get feed(): MarketFeed {
    return this.deps.driver.feed;
  }

  /**
   * The trading session, opened if it is not: another account's Delta Neutral pair holds its hedge leg here and trades
   * through it, so the account never has two connections (one venue nonce sequence, one stream).
   */
  async tradingSession(): Promise<Venue> {
    await this.open();
    if (!this.venue) throw new VenueError('disconnected', `Not connected to ${this.venueName}.`);
    return this.venue;
  }

  /** The session if one is open, without opening it. */
  sessionNow(): Venue | null {
    return this.venue;
  }

  sessionUp(): boolean {
    return this.venue?.connected() ?? false;
  }

  /**
   * An order another account's plan is sending through this session (a hedge leg): its fills are that plan's, kept out of
   * this runner's results. Before the venue names the order, any fill of its market in the next seconds is taken as it.
   */
  foreign(sym: MarketSym, key?: string): void {
    if (!key) return void this.foreignUntil.set(sym, Date.now() + 10_000);
    this.foreignKeys.add(key);
    if (this.foreignKeys.size > 2_000) for (const k of [...this.foreignKeys].slice(0, 500)) this.foreignKeys.delete(k);
  }
  private foreignKeys = new Set<string>();
  private foreignUntil = new Map<MarketSym, number>();
  /** Requests for those legs on their way (hedge/venue.ts): a kill's sweep cannot see them, so it waits for them. */
  readonly legSends = new Set<Promise<unknown>>();
  /** When a leg's fill last came in, per market, and what the legs' fills made: realised less fees, since the day or the session began. */
  private legFilledAt: Partial<Record<MarketSym, number>> = {};
  private legFills: { ts: number; usd: number }[] = [];

  /**
   * The position in `sym` as its booked fills leave it. A venue that reports a fill before the position (GMX) still shows
   * the part just closed, whose result is booked already: it would count twice.
   */
  openAfterFills(sym: MarketSym): number {
    const size = this.venue?.position(sym).size ?? 0;
    const mine = this.expectedPos[sym];
    if (mine === undefined || Date.now() - (this.legFilledAt[sym] ?? 0) > 60_000 || !this.venue?.settling?.()) return size;
    return size * mine > 0 ? Math.sign(size) * Math.min(Math.abs(size), Math.abs(mine)) : 0;
  }

  /** Open the trading connection now (a plan needs it before it can start). Throws VenueError. */
  connect(): Promise<void> {
    return this.open();
  }

  /**
   * Collateral this account has already given out: the market maker's budget while it quotes (its margin and daily loss,
   * as the policy check counts them), else the margin of any position it still holds; and each running plan's margin.
   * A new plan gets the balance less both; the market maker's own settings get the balance less the plans.
   */
  committed(): { makerUsd: number; plansUsd: number } {
    const v = this.venue;
    const makerUsd = this.status === 'quoting'
      ? balanceNeededUsd(this.policy, this.policy.markets.length)
      : this.managed().reduce((a, s) => a + (Math.abs(v?.position(s).size ?? 0) * (this.deps.driver.feed.snapshot(s)?.mark ?? 0)) / Math.max(1, this.policy.maxLeverage), 0);
    return { makerUsd, plansUsd: this.plans.running().reduce((a, p) => a + p.input.marginUsd, 0) };
  }

  /**
   * The markets the market maker holds, which no plan may trade: its policy's, until a kill has closed everything. After
   * that it starts again only from Setup, so its markets are free.
   */
  makerMarkets(): MarketSym[] {
    return this.status === 'killed' && !this.owed ? [] : this.policy.markets;
  }

  // ---- lifecycle ----
  private open(): Promise<void> {
    if (this.venue) return Promise.resolve();
    this.opening ??= (async () => {
      const v = this.deps.driver.open(this.deps.creds(), {
        // Flume's resting orders, so a restart picks its quotes back up and leaves the user's own orders alone.
        load: () => {
          const r = db.prepare('select own_orders from agents where user_id = ?').get(this.userId) as { own_orders: string | null } | undefined;
          return r?.own_orders ? (JSON.parse(r.own_orders) as string[]) : [];
        },
        save: (keys) => db.prepare("insert into agents (user_id, status, own_orders) values (?, 'idle', ?) on conflict(user_id) do update set own_orders = excluded.own_orders").run(this.userId, JSON.stringify(keys)),
      });
    this.plans.again = (input) => this.plans.create(input, this.makerMarkets(), this.committed().makerUsd);
      // Before connecting: a quote resting since before a restart can fill during sign-in, and the venue reports each fill
      // once. Recorded late is better than lost (it would show up as a deposit or withdrawal instead of a trade).
      v.on('fill', (f) => this.book(f));
      const since = v.readFills ? this.awaySince() : null;
      try {
        await v.connect(); // throws VenueError: the API surfaces the exact reason
        // Disposed while connecting (key replaced or removed): a socket kept now would live on with nobody ticking it.
        if (this.disposed) throw new VenueError('disconnected', `Flume was shut down while connecting to ${this.venueName}.`);
      } catch (e) {
        v.close();
        throw e;
      }
      v.on('error', (e) => this.onVenueError(e));
      this.venue = v;
      this.unread = since == null ? null : { since, tries: 0, at: 0 };
      void this.catchUp();
      this.seenRequests = { venue: v.requests?.() ?? 0, own: this.ownRequests };
    })().finally(() => (this.opening = null));
    return this.opening;
  }

  /** With something of Flume's at work on the venue: the time to read its fills back from, a minute before the last record. */
  private awaySince(): number | null {
    if (!this.plans.running().length && !this.hedgedMarkets().length && !this.manual.active() && !this.resumeAt && !this.owed) return null;
    const { ts } = db.prepare('select max(ts) as ts from pnl_snapshots where user_id = ?').get(this.userId) as { ts: number | null };
    // Aster answers for at most a week.
    return ts && Math.max(ts - 60_000, Date.now() - 6 * 86_400_000);
  }

  /** Read back the fills made while Flume was away. After six failures, about a minute, it carries on without them and says so. */
  private catchUp(): Promise<void> {
    const v = this.venue, u = this.unread;
    if (!u || !v?.connected()) return Promise.resolve();
    return (this.reading ??= v.readFills!(u.since).then(() => {
      if (this.unread === u) this.unread = null;
    }, (e: unknown) => {
      if (this.unread !== u) return;
      event(this.userId, 'error', { readFills: e instanceof Error ? e.message : String(e) });
      u.at = Date.now() + 10_000;
      if (++u.tries < 6) return;
      this.unread = null;
      this.alert('warn', `${this.venueName} did not say what filled while Flume was offline. Flume continues from the positions it reports; the results of those trades may be missing.`, 'push');
    }).finally(() => (this.reading = null)));
  }

  /** `limits` opens a new session; without it (boot resume) the persisted session carries on. */
  async start(limits?: SessionLimits) {
    if (this.status === 'quoting') return;
    this.winding = null;
    // A kill, or a run's end, whose close has not landed is not over: quoting again would drop that duty while the position stays open.
    if (this.owed === 'flatten' || this.owed === 'close') throw new VenueError('rejected', `${this.owed === 'flatten' ? 'The kill' : 'The last run'} is still closing positions. Wait for ${this.venueName} to confirm, or close them on ${this.venueName}, then start again.`);
    // One position per market: a plan's market is the plan's until it ends.
    const shared = this.policy.markets.filter((s) => this.plans.markets().includes(s));
    if (shared.length) throw new VenueError('rejected', `${shared.join(', ')}: a running plan trades ${shared.length > 1 ? 'these markets' : 'this market'}. Let it finish, or take ${shared.length > 1 ? 'them' : 'it'} out of the market maker's markets.`);
    const epoch = this.epoch;
    await this.open();
    await this.catchUp();
    // A Stop or Kill pressed while Perpl was connecting wins; so does a second Start that got there first.
    // (The status is read again: TypeScript's narrowing from the first line does not survive the await.)
    if (epoch !== this.epoch || (this.status as AgentStatus) === 'quoting') return;
    // Cash moved by a fill not known yet would be booked as a withdrawal below.
    if (this.unread) throw new VenueError('disconnected', `Flume is still reading what filled on ${this.venueName} while it was offline. Try again in a few seconds.`);
    // A Start the user pressed must fit the balance, less the plans' margins (a boot resume carries on as it was).
    // Starting short would trip the margin kill on the first tick, and a kill closes every position on the account.
    const { plansUsd } = this.committed();
    const free = (this.venue?.account().balanceUsd ?? 0) - plansUsd, need = balanceNeededUsd(this.policy, this.policy.markets.length);
    if (limits && free < need) {
      throw new VenueError('rejected', plansUsd > 0
        ? `Running plans hold ${usd(plansUsd)} of margin, which leaves ${usd(Math.max(0, free))}; this market maker needs ${usd(need)}. Lower its limits in Setup, or let a plan finish.`
        : `The account has ${usd(Math.max(0, free))} on ${this.venueName}; this market maker needs ${usd(need)}. Deposit on ${this.venueName}, or lower its limits in Setup.`);
    }
    this.resumeAt = 0;
    this.trackCash(Date.now(), true);
    this.killReason = null;
    this.failures = 0;
    this.owed = null; // quoting again: the runner manages its own orders (a cancel owed by a pause is moot)
    this.status = 'quoting';
    this.startedAt = Date.now();
    if (limits || !this.session) {
      this.session = { stopLossUsd: null, takeProfitUsd: null, ...limits, startedAt: this.startedAt, startEquity: this.equityNow() + this.pairsOpen() };
      this.flows.sessionIn = this.flows.sessionOut = 0;
      this.makerBooked = 0;
      this.makerVolume = 0;
      journal(this.userId, 'session_start', null, this.session.startEquity, {
        strategy: STRATEGY_VERSION, policyHash: this.policyHash, policy: this.policy, stopLossUsd: this.session.stopLossUsd, takeProfitUsd: this.session.takeProfitUsd,
        runMin: this.session.runMin ?? null, volumeTargetUsd: this.session.volumeTargetUsd ?? null, repeat: this.session.repeat ?? 0,
        positions: Object.fromEntries(this.held().map((s) => [s, this.venue?.position(s).size ?? 0])),
      });
    }
    for (const sym of this.policy.markets) this.rt(sym).govAsap = true;
    this.persist();
    this.alert('info', 'Flume started quoting.', 'quiet');
    event(this.userId, 'connect', { markets: this.policy.markets });
  }

  /** Boot: a stopped agent that still owes a cancel or a flatten connects to finish it. Tick retries until it lands. */
  async resumeCleanup() {
    if (!this.owed) return;
    this.alert('warn', `Flume restarted with ${this.owed === 'cancel' ? 'orders' : 'positions'} still to close. Retrying.`);
    await this.open().catch((e) => {
      this.owedRetryAt = Date.now() + 10_000;
      event(this.userId, 'error', { resumeCleanup: String(e) });
    });
  }

  async pause() {
    this.epoch++; // also cancels a Start still connecting
    this.winding = null;
    const resuming = this.resumeAt > 0;
    this.resumeAt = 0;
    if (this.status !== 'quoting') {
      // Boot was still resuming a quoting agent: the stored status says quoting, so without this the next restart
      // would start it again. Its quotes from before the restart may still rest: cancel them (tick retries until it lands).
      if (resuming) {
        this.status = 'paused';
        this.endSession('pause');
        this.persist();
        await this.cleanup('cancel');
      }
      return;
    }
    this.status = 'paused';
    this.endSession('pause');
    this.persist();
    const err = await this.cleanup('cancel');
    if (err) this.alert('warn', `Stopped, but Flume's orders could not be cancelled yet (${err}). Flume retries while ${this.venueName} is reachable.`);
    else this.alert('info', `Stopped. Flume's orders are cancelled. Open positions and orders you placed yourself are kept, and Flume no longer watches them: close them on ${this.venueName} or use Kill and flatten.${this.plans.running().length ? ' Agentic Trade, TWAP and Delta Neutral plans keep running.' : ''}`, 'quiet');
  }

  async kill(reason: KillReason) {
    this.epoch++;
    this.winding = null;
    this.resumeAt = 0;
    if (this.status === 'killed') {
      // A kill still sweeping, or being retried, covers this one. A finished one does not: what was opened since is open.
      // Not connected: what is open is unknown, so it counts as open.
      const open = !this.venue || this.plans.running().length > 0 || this.hedgedMarkets().length > 0 || this.manual.active() || this.held().length > 0;
      if (this.owed === 'flatten' || !open) return;
    }
    this.status = 'killed';
    this.killReason = reason;
    this.persist();
    const evidence = { at: Date.now(), reason, strategy: STRATEGY_VERSION, policyHash: this.policyHash, equityUsd: this.equityNow(), pnlTodayUsd: this.pnlToday(), positions: this.held().map((s) => ({ market: s, size: this.venue?.position(s).size ?? 0 })) };
    this.manual.stopSending();
    this.deps.endPairs?.(); // before the sweep: a pair still entering would hedge here again
    const late = [...this.plans.sending, ...this.manual.sending, ...this.legSends]; // taken before the sweep: one answered in the middle of it is missed by it too
    let err = await this.cleanup('flatten');
    this.plans.onKill(); // a kill sweeps every order and closes every position, the plans' too
    // Orders already on their way when the sweep ran land behind it: wait for their answers, then sweep once more.
    if (late.length) {
      await Promise.allSettled(late);
      err = await this.cleanup('flatten');
    }
    if (err) this.alert('critical', `Could not flatten automatically: ${err}. Flume retries every 10 seconds while ${this.venueName} is reachable; you can also close the position on ${this.venueName}.`);
    const done = 'All orders were cancelled and positions closed.';
    let text = reason === 'loss_limit' ? `Daily loss limit of ${usd(this.policy.maxDailyLossUsd)} reached. ${done}`
      : reason === 'session_loss' && this.session?.stopLossUsd != null ? `Session stop loss of ${cents(this.session.stopLossUsd)} reached. ${done}`
      : reason === 'margin' ? `Equity fell below the ${usd(marginFloorUsd(this.policy, this.policy.markets.length))} of margin this policy needs at ${this.policy.maxLeverage}x. ${done} Lower the limits or deposit more.`
      : KILL_TEXT[reason].replace('VENUE', this.venueName);
    if (err) text = text.replace(done, 'Orders and positions could not be closed yet; Flume is retrying.');
    this.endSession(`kill:${reason}`);
    this.persist();
    tryWrite(() => this.logDecision(this.policy.markets[0] ?? 'BTC', 'kill', 'killed', { reason }, text, evidence, null));
    this.alert('critical', text, reason === 'manual' ? 'quiet' : 'push');
    this.deps.notify(`Flume kill switch (${reason}) for ${this.wallet.slice(0, 8)}: ${text}`);
    event(this.userId, 'kill', { reason });
  }

  /**
   * A run that ended on its own (take profit, its time, its volume target): cancel its quotes, close its positions and
   * stop. Not a kill, nothing went wrong: plans, hand trades and other pairs' legs go on. With repeats left, the next run
   * starts once the positions are closed, with the same limits; one that cannot close first starts nothing.
   */
  private async completeRun(why: 'take_profit' | 'time' | 'volume', pnlUsd: number) {
    const s = this.session;
    const next: SessionLimits | null = s && (s.repeat ?? 0) > 0
      ? { stopLossUsd: s.stopLossUsd, takeProfitUsd: s.takeProfitUsd, runMin: s.runMin ?? null, volumeTargetUsd: s.volumeTargetUsd ?? null, repeat: (s.repeat ?? 0) - 1, cleanup: s.cleanup, cleanupMin: s.cleanupMin }
      : null;
    this.winding = null;
    const epoch = ++this.epoch;
    this.status = 'paused';
    this.endSession(why);
    this.persist();
    const err = await this.cleanup('close');
    const what = why === 'take_profit' ? 'Take profit reached' : why === 'time' ? 'Run time is up' : 'Volume target reached';
    if (err) this.alert('critical', `${what} (${cents(pnlUsd)} this session) but the position could not be closed yet: ${err}. Flume retries while ${this.venueName} is reachable; you can also close it on ${this.venueName}.${next ? ' The next run waits.' : ''}`);
    else this.alert('info', `${what}: ${cents(pnlUsd)} this session. The market maker's orders are cancelled and its positions closed.${next ? ` Starting the next run${next.repeat ? ` (${next.repeat} more after it)` : ''}.` : ''}`, 'push');
    this.deps.notify(`Flume ${what.toLowerCase()} (${cents(pnlUsd)}) for ${this.wallet.slice(0, 8)}${err ? ', position still closing' : ''}`);
    event(this.userId, why === 'take_profit' ? 'take_profit' : 'run_end', { pnlUsd, why });
    // Stop, Kill or a Start pressed meanwhile bumped the epoch: theirs is the last word.
    if (!next || err || epoch !== this.epoch) return;
    await this.start(next).catch((e) => this.alert('warn', `The next run did not start: ${e instanceof Error ? e.message : e}`));
  }

  private endSession(why: string) {
    if (!this.session) return;
    const pnlUsd = this.sessionPnl();
    const { startedAt } = this.session;
    tryWrite(() => journal(this.userId, 'session_stop', null, this.equityNow(), { why, pnlUsd, makerPnlUsd: this.makerPnl(), startedAt }));
    this.lastRun = { startedAt, endedAt: Date.now(), why, pnlUsd: this.makerPnl() };
    this.session = null;
  }

  /**
   * New limits apply at the next tick (FR-POL-4), through the same gate as everything else. A market taken out of the
   * policy gets no new inventory, but a position there stays on the dashboard and Flume keeps working its exit.
   */
  setPolicy(p: Policy) {
    this.policy = p;
    this.policyHash = hashOf(p);
    journal(this.userId, 'policy', null, null, { policyHash: this.policyHash, policy: p });
    for (const sym of p.markets) this.rt(sym).govAsap = true;
  }

  /** Do what a Stop, a run's end or a kill owes (see `owed`). On failure the work stays owed (and stored) for tick to retry. Returns the error. */
  private async cleanup(what: Cleanup): Promise<string | null> {
    if (this.owed === 'flatten' || (this.owed === 'close' && what === 'cancel')) what = this.owed; // what is owed is never downgraded
    this.owed = what;
    this.persist();
    this.cleaning++;
    if (what === 'flatten') this.manual.onKill();
    try {
      const v = this.venue;
      if (!v) throw new VenueError('disconnected', `not connected to ${this.venueName} yet`);
      // An order that will not cancel must not leave the positions open too: close them, then say what failed.
      const sweep = v.cancelAll(what !== 'flatten').then(() => null, (e: unknown) => ({ e }));
      if (what === 'flatten') await this.closeBeside(v, sweep);
      else if (what === 'close') await sweep.then(() => this.closeOwn(v));
      const failed = await sweep;
      if (failed) throw failed.e;
      if (this.owed === what) this.owed = null; // not what a kill pressed meanwhile owes
      return null;
    } catch (e) {
      this.owedRetryAt = Date.now() + 10_000;
      return e instanceof Error ? e.message : String(e);
    } finally {
      this.cleaning--;
      this.persist();
    }
  }

  /**
   * A kill: close every position once the orders are swept, or beside a sweep that takes long (GMX applies a cancel seconds
   * later, and up to a minute goes by when it does not answer). An order that filled behind the close is closed after it.
   */
  private async closeBeside(v: Venue, sweep: Promise<unknown>): Promise<void> {
    let swept = false;
    let timer: NodeJS.Timeout | undefined;
    const done = sweep.then(() => void (swept = true));
    await Promise.race([done, new Promise<void>((ok) => (timer = setTimeout(ok, KILL_SWEEP_MS)))]);
    clearTimeout(timer);
    if (swept) return v.flatten();
    const err = await v.flatten().then(() => null, (e: unknown) => ({ e }));
    await done;
    if (this.held().length) return v.flatten();
    if (err) throw err.e;
  }

  /** Close the positions the market maker holds with reduce-only orders, and wait to see them gone. No one else's. */
  private async closeOwn(v: Venue): Promise<void> {
    const open = () => this.managed().filter((s) => v.position(s).size !== 0);
    const sent = await Promise.allSettled(open().map((sym) => {
      const { size } = v.position(sym);
      return v.placeOrder({ sym, side: size > 0 ? 'ask' : 'bid', size: Math.abs(size), leverage: this.policy.maxLeverage, close: true });
    }));
    // The position update can trail the order's answer: give it a moment, then say so rather than report flat.
    for (let i = 0; i < 20 && (open().length || v.settling?.()); i++) await new Promise((r) => setTimeout(r, 100));
    const left = open();
    if (!left.length && !v.settling?.()) return;
    const why = sent.find((r): r is PromiseRejectedResult => r.status === 'rejected')?.reason;
    throw new VenueError('rejected', left.length ? `${left.join(', ')} still open after the market close${why instanceof Error ? ` (${why.message})` : ''}` : 'a fill is still settling; closing again in a moment');
  }

  /** Process is stopping: pull resting orders off the book, but leave the persisted status so boot resumes. */
  async shutdown() {
    this.status = 'idle'; // in memory only: a tick during the cancels must not post a new quote
    if (this.venue) this.snapshot(Date.now(), this.equityNow());
    const [err] = await Promise.all([
      this.venue?.cancelAll(true).then(() => null, (e) => (e instanceof Error ? e.message : String(e))),
      this.plans.shutdown().catch(() => {}), // entries nobody will watch come off the book; stop losses stay on it
    ]);
    if (err) {
      console.error(JSON.stringify({ service: 'runner', user: this.userId, event: 'shutdown_cancel_failed', error: err }));
      this.deps.notify(`Flume stopped but could not cancel the orders of ${this.wallet.slice(0, 8)} (${err}). Check ${this.venueName}.`);
    }
    this.dispose();
  }

  private dropVenue() {
    const v = this.venue;
    this.venue = null;
    v?.close();
  }

  dispose() {
    this.epoch++;
    this.disposed = true;
    this.venue?.close();
    this.venue = null;
    this.status = 'idle';
    this.listeners.clear();
  }

  subscribe(cb: (s: DashboardState) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private persist() {
    const s = this.session;
    // started_at is the session's start, which a restart reads back: resuming must not move it, or the deposits made
    // earlier in the session would stop counting as deposits and show up as session profit.
    this.unsaved = !tryWrite(() => db.prepare('insert into agents (user_id, status, kill_reason, started_at, session_sl, session_tp, session_equity, session_run_min, session_volume_target, session_repeat, owed) values (?,?,?,?,?,?,?,?,?,?,?) on conflict(user_id) do update set status = excluded.status, kill_reason = excluded.kill_reason, started_at = excluded.started_at, session_sl = excluded.session_sl, session_tp = excluded.session_tp, session_equity = excluded.session_equity, session_run_min = excluded.session_run_min, session_volume_target = excluded.session_volume_target, session_repeat = excluded.session_repeat, owed = excluded.owed')
      .run(this.userId, this.status, this.killReason, s?.startedAt ?? this.startedAt, s?.stopLossUsd ?? null, s?.takeProfitUsd ?? null, s?.startEquity ?? null, s?.runMin ?? null, s?.volumeTargetUsd ?? null, s?.repeat ?? null, this.owed));
  }

  // ---- per-market runtime ----
  /** Every market the venue lists, and the market maker's own ones it no longer does: a position there still has to be closed. */
  private syms(): MarketSym[] {
    const specs = this.deps.driver.feed.specs();
    return [...Object.keys(specs), ...new Set([...this.policy.markets, ...this.ownSyms].filter((s) => !specs[s]))];
  }

  /** Markets this account holds a position in. */
  private held(): MarketSym[] {
    const v = this.venue;
    return v ? this.syms().filter((s) => v.position(s).size !== 0) : [];
  }

  /** Markets a screen asked to see lately (view), until WATCH_TTL_MS after the last ask. */
  private viewed = new Map<MarketSym, number>();
  private watchAt = 0;

  /** A screen shows `sym`: keep its book live and put it in state() for a while. */
  view(sym: MarketSym): void {
    if (!this.spec(sym)) return;
    this.viewed.set(sym, Date.now() + WATCH_TTL_MS);
    this.deps.driver.feed.watch?.(sym);
  }

  /** What state() carries: the core markets, the policy's, the plans', the positions' and the viewed ones. */
  private shown(now: number): MarketSym[] {
    for (const [s, until] of this.viewed) if (until < now) this.viewed.delete(s);
    return [...new Set([...CORE_MARKETS, ...this.policy.markets, ...this.plans.markets(), ...this.hedgedMarkets(), ...this.held(), ...this.viewed.keys()])];
  }

  /**
   * The venue's dead-man switch (Venue.deadman): while the market maker quotes, the venue cancels its orders a minute
   * from now unless Flume says again within it, so quotes never outlive a dead server for long. Cleared once it stops.
   * A venue that refuses it is left without one for the session (logged once): the switch is a backstop, not a gate.
   * A clear is asked again until it lands: a switch left standing takes the user's own stop loss with it.
   */
  private deadmanArmed = false; // the venue holds one, or may: an arm that failed can still have landed
  private deadmanOff = false;
  private deadmanAt = 0; // when to ask next
  private deadmanUntil = 0; // when the last one asked for runs out
  private deadmanFails = 0; // clears failed in a row
  private deadmanBusy = false;
  private armDeadman(now: number) {
    const v = this.venue;
    if (!v?.deadman || this.deadmanBusy || !v.connected()) return;
    // Most venues' switch cancels every order of the account, a plan's resting stop loss and the Trade tab's take profit
    // too, which must outlive Flume. So it is armed only while the market maker's quotes are all there is, and cleared
    // the moment anything else rests.
    const want = !this.deadmanOff && this.status === 'quoting' && this.plans.running().length === 0 && !this.manual.active();
    // A first clear goes at once, whenever the next arm was due; only its retries wait.
    if (want ? now < this.deadmanAt : !this.deadmanArmed || (this.deadmanFails > 0 && now < this.deadmanAt)) return;
    this.deadmanBusy = true;
    this.deadmanAt = now + DEADMAN_REARM_MS;
    if (want) Object.assign(this, { deadmanArmed: true, deadmanUntil: now + DEADMAN_MS, deadmanFails: 0 });
    void v.deadman(want ? now + DEADMAN_MS : null, want ? this.managed() : [])
      .then(() => void Object.assign(this, { deadmanArmed: want, deadmanFails: 0 }), (e) => {
        // Refused, the venue has none to offer. Unanswered, it is asked again at the next re-arm.
        if (want) this.deadmanOff = !(e instanceof VenueError) || e.code === 'rejected';
        // Past its time the switch has fired or lapsed: there is nothing left to clear.
        else if (now > this.deadmanUntil + DEADMAN_REARM_MS) Object.assign(this, { deadmanArmed: false, deadmanFails: 0 });
        else {
          this.deadmanAt = now + Math.min(DEADMAN_REARM_MS, 1_000 * 2 ** this.deadmanFails++);
          if (this.deadmanFails === 3) this.alert('warn', `${this.venueName} has not confirmed that its dead-man switch is off. Until it does it may cancel every open order here within a minute, stop losses included. Flume keeps asking; check that your orders are still there.`);
        }
        if (want || this.deadmanFails <= 1) event(this.userId, 'error', { deadman: e instanceof Error ? e.message : String(e) });
      })
      .finally(() => void (this.deadmanBusy = false));
  }

  /** Keep the books of every market Flume trades live (MarketFeed.watch): the core ones always are. */
  private watchInUse(): void {
    const feed = this.deps.driver.feed;
    if (!feed.watch) return;
    for (const s of new Set([...this.policy.markets, ...this.plans.markets(), ...this.hedgedMarkets(), ...this.held()])) feed.watch(s);
  }

  private rt(sym: MarketSym): MarketRt {
    return (this.m[sym] ??= {
      sym, var1m: 0, lastClose: 0, lastMinute: 0, volWaitUntil: 0, sigmaHist: [], book: 0,
      params: { market: sym, enabled: true, spread_mult: 2, skew_bias_bps: 0, size_mult: 0.5, max_inventory_usd: this.policy.maxInventoryUsd, ttl_min: 15, regime: 'stale', reason: 'Waiting for the first governor decision.' },
      paramsSource: 'fallback', paramsUntil: 0, nextGovAt: 0, lastGovAt: 0, govBusy: false, govAsap: false, wasStorm: false, wasStale: false, reflex: null, lastBigTs: Date.now(),
      lastSent: { bid: 0, ask: 0 }, inflight: { bid: false, ask: false }, sending: { bid: null, ask: null }, since: { bid: 0, ask: 0 }, held: { bid: null, ask: null },
      block: { bid: null, ask: null }, ackedAt: { bid: 0, ask: 0 }, resting: { bid: null, ask: null }, model: null, stage: 'normal', posSince: 0, posSign: 0, opens: { bid: [], ask: [] },
      basis: { bps: 0, dev: 0, gap: 0, n: 0 }, gapAlarm: false, why: '', min: null, bothHist: [], lastDecisionId: null, series: [], bandAlertAt: 0,
    });
  }
  private cfg(sym: MarketSym): StrategyConfig {
    return { ...DEFAULT_CONFIG, k: this.deps.k(sym), ...quotingFor(this.policy).cfg };
  }
  private spec(sym: MarketSym): MarketSpec {
    return this.deps.driver.feed.specs()[sym]!;
  }
  /** Markets another account's Delta Neutral pair holds its leg in, on this account. */
  hedgedMarkets(): MarketSym[] {
    return this.deps.hedged?.() ?? [];
  }
  /**
   * Markets Flume looks after: the policy's, plus any other where its own quote still rests or where it traded in the
   * last day and a position is left (a market dropped from the policy: Flume works that exit). A position the user
   * opened by hand in a market Flume has not traded is theirs, and left alone.
   */
  /** The market maker's markets that hold a position now (never a plan's or a pair's leg). */
  private makerHeld(): MarketSym[] {
    const planned = [...this.plans.markets(), ...this.hedgedMarkets()];
    return [...new Set([...this.policy.markets, ...this.managed()])].filter((s) => !planned.includes(s) && (this.venue?.position(s).size ?? 0) !== 0);
  }

  private managed(): MarketSym[] {
    const v = this.venue;
    // A plan's market and position are the plan's; a pair's hedge leg held here is that pair's.
    const planned = [...this.plans.markets(), ...this.hedgedMarkets()];
    return this.syms().filter((s) => !planned.includes(s) && (this.policy.markets.includes(s) || (v && (v.quote(s, 'bid') || v.quote(s, 'ask') || (v.position(s).size !== 0 && this.ownSyms.has(s))))));
  }
  private day(sym: MarketSym, now: number): Day {
    let volume = volumes.get(this.deps.driver.feed);
    if (!volume) volumes.set(this.deps.driver.feed, (volume = new Map()));
    const hit = volume.get(sym);
    if ((!hit || now - hit.at > 10 * 60_000) && mayAskDay(this.deps.driver.feed, sym, now)) {
      volume.set(sym, { hourlyUsd: null, open: null, high: null, low: null, ...hit, at: now }); // one fetch in flight
      void this.deps.driver.feed.candles(sym, now - 86_400_000, now).then((cs) => {
        const usd = cs.reduce((s, c) => s + (c.v ?? 0), 0);
        let high: number | null = null, low: number | null = null;
        for (const c of cs) {
          high = high == null ? c.h : Math.max(high, c.h);
          low = low == null ? c.l : Math.min(low, c.l);
        }
        volume.set(sym, { at: now, hourlyUsd: usd > 0 ? usd / 24 : null, open: cs[0]?.o ?? null, high, low });
      }).catch(() => {});
    }
    return volume.get(sym) ?? NO_DAY;
  }
  private hourlyVolume(sym: MarketSym, now: number): number | null {
    return this.day(sym, now).hourlyUsd;
  }

  // ---- the tick (PRD 9.3) ----
  tick() {
    const now = Date.now();
    if (this.unsaved) this.persist();
    this.plans.saveMissed();
    this.refill(now);
    const feed = this.deps.driver.feed;
    const v = this.venue;
    this.book();
    if (this.unread && now >= this.unread.at) void this.catchUp();
    // Perpl's snapshots after a (re)connect are the truth; compare before anything new is quoted.
    const synced = Boolean(v?.connected() && !this.unread);
    if (synced && !this.wasConnected) this.reconcile();
    this.wasConnected = synced;
    if (v && !this.behind) this.trackCash(now);
    if (this.resumeAt && now >= this.resumeAt && this.status === 'idle') {
      this.resumeAt = now + 10_000; // Perpl unreachable at boot: try again until it answers
      void this.start().catch((e) => event(this.userId, 'error', { resume: e instanceof Error ? e.message : String(e) }));
    }
    // Account limits before any market is quoted: a breach must stop this tick's orders, not follow them.
    if (v) this.riskAndBooks(now);

    const wants: Want[] = [];
    const quoted: [MarketRt, MarketSnapshot, number][] = [];
    const equity = this.equityNow();
    for (const sym of this.managed()) {
      const snap = feed.snapshot(sym);
      if (!snap || !this.spec(sym)) continue;
      const rt = this.rt(sym);
      const inPolicy = this.policy.markets.includes(sym);
      this.updateVol(rt, snap, now);
      // EWMA with a 5-tick half-life (ticks are 1 s), so one flickering level cannot fire the reflex.
      rt.book += (this.bookNow(sym, snap) - rt.book) * 0.13;
      this.updateBasis(rt, snap);
      if (!rt.series.length || now - rt.series[rt.series.length - 1].t >= 5_000) {
        rt.series.push({ t: now, p: snap.mark });
        if (rt.series.length > 240) rt.series.shift();
      }
      if (this.status !== 'quoting' || !v) {
        rt.why = this.status === 'killed' ? 'Flume is stopped by its kill switch.' : this.status === 'paused' ? 'Flume is stopped.' : 'Flume is not started.';
        continue;
      }
      this.record(rt, snap, now);

      // 1. Stale market data: cancel at 5 s, kill at 30 s. Fail closed.
      const age = now - snap.updatedAt;
      if (age > STALE_KILL_MS) return void this.kill('stale_data');
      if (age > STALE_CANCEL_MS) {
        rt.block = { bid: 'stale', ask: 'stale' };
        for (const side of ['bid', 'ask'] as const) this.plan(wants, rt, side, null, 1, 'stale data', 1, now);
        rt.why = `${this.venueName} market data is late, so quotes are pulled until it returns.`;
        continue;
      }
      // Outside the user's quoting hours, or winding a run down: the quotes come down; a position left still gets its
      // exit worked below.
      if ((this.winding || !this.inHours(now)) && v.position(sym).size === 0) {
        for (const side of ['bid', 'ask'] as const) this.plan(wants, rt, side, null, 1, this.winding ? 'winding down' : 'outside hours', 1, now);
        rt.why = this.winding ? 'The run is ending: nothing is held here.' : `Outside your quoting hours (${this.policy.schedule!.from}–${this.policy.schedule!.to} UTC).`;
        continue;
      }
      // A market's book comes only while it is watched (MarketFeed.watch): fresh marks without a book are no basis to quote.
      if (snap.bestBid == null || snap.bestAsk == null) {
        this.deps.driver.feed.watch?.(sym);
        for (const side of ['bid', 'ask'] as const) this.plan(wants, rt, side, null, 1, 'no book', 1, now);
        rt.why = `Waiting for ${sym}'s order book on ${this.venueName}, so nothing is quoted yet.`;
        continue;
      }
      // 2-4. Signal, reflex, governor parameters
      const sig = this.deps.collector.signal(sym);
      if (inPolicy) {
        this.runReflex(rt, sig, snap, now);
        this.runGovernor(rt, snap, sig, now);
      }

      const spec = this.spec(sym);
      const pos = v.position(sym);
      const posUsd = pos.size * snap.mark;
      const cap = this.capUsd(rt);
      const ageMs = this.positionAge(rt, pos.size, now);
      const unrealizedUsd = pos.size * (snap.mark - pos.entryPrice);
      rt.stage = inventoryStage({ positionUsd: posUsd, capUsd: cap, ageMs, unrealizedUsd, dailyLossUsd: this.policy.maxDailyLossUsd, inPolicy });
      // Outside quoting hours, or as a run ends, a position is only worked out: nothing is added.
      const leaving = !!this.winding || !this.inHours(now);
      if (leaving && rt.stage === 'normal' && pos.size !== 0) rt.stage = 'reduce';
      if (leaving && spec.minNotionalUsd != null && Math.abs(posUsd) < spec.minNotionalUsd) {
        // Too small for an order of its own, and quoting both sides to grow it past that (computeQuotes) would add to it.
        for (const side of ['bid', 'ask'] as const) this.plan(wants, rt, side, null, 1, this.winding ? 'winding down' : 'outside hours', 1, now);
        rt.why = `The ${usd(Math.abs(posUsd))} left here is under ${this.venueName}'s smallest order, so nothing is quoted ${this.winding ? 'while the run ends' : 'outside your quoting hours'}.`;
        continue;
      }
      // The user's target position is where the skew and the exit side point, so it holds only while Flume may still add:
      // not then, nor in a market taken out of the policy, nor with a position losing too much (inventoryStage's urgent
      // loss). There the way out is flat. And a target never asks for more than the position limit.
      const cfg = this.cfg(sym);
      const losing = unrealizedUsd <= -STAGE.urgentLossFrac * this.policy.maxDailyLossUsd;
      const target = leaving || !inPolicy || losing ? 0 : clamp(cfg.targetUsd ?? 0, -cap, cap);
      // A Perpl/Hyperliquid gap far from its usual level: quote wider and smaller until it settles, rather than treat it as an opportunity.
      const gov = { ...rt.params, max_inventory_usd: cap, enabled: inPolicy && rt.params.enabled };
      if (rt.gapAlarm) Object.assign(gov, { spread_mult: gov.spread_mult * 1.5, size_mult: gov.size_mult * 0.5 });
      // The operator's quote cap holds per order, whatever size multiplier the governor picked.
      if (config.caps) gov.size_mult = Math.min(gov.size_mult, config.caps.quoteSizeUsd / this.policy.quoteSizeUsd);
      const out = computeQuotes({
        mark: snap.mark, mid: snap.mid, bestBid: snap.bestBid, bestAsk: snap.bestAsk, sigma1mBps: varToBps(rt.var1m), positionUsd: posUsd, S: sig.S, book: rt.book,
        hlMid: this.hlReference(rt), hourlyVolumeUsd: this.hourlyVolume(sym, now), policy: this.policy, gov, reflex: rt.reflex, spec, cfg: { ...cfg, targetUsd: target },
        stage: rt.stage, positionBase: pos.size, entryPrice: pos.entryPrice, positionAgeMs: ageMs, trendBps: this.trendBps(rt, now, snap.mark),
        lastFillPrice: rt.lastFillPx ?? null, volWide: rt.volWide ?? null, rsi: this.policy.refMode === 'signal' ? this.rsi(rt) : null,
      });
      rt.model = out;

      // 5-6. The final risk gate, then queue only what changed.
      const others = this.grossExcept(sym);
      const exit = rt.stage !== 'normal' ? (pos.size > 0 ? 'ask' : 'bid') : null;
      for (const side of ['bid', 'ask'] as const) {
        let target: QuoteTarget | null = out[side];
        let gate: GateReason | null = null;
        if (target) {
          const g = riskGate({
            side, target, oracle: snap.oracle, mark: snap.mark, positionSize: pos.size, otherUsd: others, equityUsd: equity, capUsd: cap,
            accountCapUsd: this.accountCapUsd(), maxOrderUsd: Math.min(this.policy.quoteSizeUsd * 1.5, config.caps?.quoteSizeUsd ?? Infinity),
            maxLeverage: this.policy.maxLeverage, sizeStep: spec.sizeStep,
          });
          if ('reject' in g) {
            target = null;
            gate = g.reject;
            if (gate === 'price_band' && now - rt.bandAlertAt > 60_000) {
              rt.bandAlertAt = now;
              this.alert('warn', `${sym} ${side} would sit more than 1% from the oracle price. Order blocked.`, 'list', NAG_MS);
            }
          } else target = g.target;
        }
        rt.block[side] = gate ? `risk:${gate}` : target ? null
          : !inPolicy ? 'not in policy'
          : exit && side !== exit ? 'exit'
          : rt.reflex?.side === side && rt.reflex.action === 'pull' ? 'reflex'
          : !gov.enabled ? 'governor'
          : 'size';
        const prio: Priority = !target && (gate || !inPolicy) ? 1 : side === exit ? 2 : 3;
        this.plan(wants, rt, side, target, out.halfBps, gate ? `risk:${gate}` : side === exit ? `exit:${rt.stage}` : rt.block[side] ?? 'quote', prio, now, out.touch[side] ? snap : null);
      }
      quoted.push([rt, snap, posUsd]);
    }
    this.dispatch(wants, now);
    for (const [rt, snap, posUsd] of quoted) rt.why = this.whyIdle(rt, snap, posUsd);

    if (this.owed && !this.cleaning && this.status !== 'quoting' && now >= this.owedRetryAt) {
      if (!this.venue) {
        // Restarted with cleanup owed and Perpl unreachable at boot: keep trying to connect.
        this.owedRetryAt = now + 10_000;
        void this.open().catch(() => {});
      } else if (this.venue.connected()) {
        const what = this.owed;
        void this.cleanup(what).then((err) => err
          ? event(this.userId, 'error', { cleanup: what, message: err })
          : this.alert('info', `${this.venueName} is reachable again: ${what === 'close' ? "the market maker's orders are cancelled and its positions closed" : `all orders cancelled${what === 'flatten' ? ' and positions closed' : ''}`}.`, 'push'));
      }
    }
    if (this.venue?.connected()) this.manual.tick(this.behind);
    if (now >= this.watchAt) {
      this.watchAt = now + 30_000;
      this.watchInUse();
    }
    this.armDeadman(now);
    // Plans run whether or not Flume quotes: keep the connection open while one runs (and while a hand-placed order works).
    if (this.plans.running().length || this.manual.active()) {
      // Not during a kill's sweep or a stop's cancel: a slice posted again between the cancel and the flatten would rest with nobody watching it.
      if (this.venue?.connected() && !this.cleaning) { if (this.plans.running().length && !this.unread) this.plans.tick(now); }
      else if (!this.venue && !this.opening && now >= this.planOpenAt) {
        this.planOpenAt = now + 10_000;
        void this.open().catch((e) => event(this.userId, 'error', { plans: e instanceof Error ? e.message : String(e) }));
      }
    }
    if (this.listeners.size) {
      const s = this.state();
      for (const cb of this.listeners) cb(s);
    }
  }

  /**
   * Queue one side if it differs enough from what rests on the book. The class comes from the caller, refined here:
   * a cancel is never routine, a live quote now more aggressive than wanted is dangerous (3), a requote chasing price
   * is routine (4), a new quote least urgent (5). Targets are rebuilt every tick, so a request that waited for budget
   * goes out with the newest target, and one no longer needed is simply not sent.
   */
  private plan(wants: Want[], rt: MarketRt, side: Side, target: QuoteTarget | null, halfBps: number, reason: string, prio: Priority, now: number, front: MarketSnapshot | null = null) {
    const live = this.venue!.quote(rt.sym, side);
    let move = shouldRequote(live, target, halfBps, this.spec(rt.sym).priceTick);
    // The target is the front of the book and the live quote has slipped behind it: back to the front once it is clearly
    // behind or buried, not on every tick the best price flickers, because each requote gives up its place in line.
    if (!move && front && live && target) move = touchRequote(live, side, side === 'bid' ? front.bestBid : front.bestAsk, this.aheadUsd(front, side, live), this.cfg(rt.sym));
    if (!move) {
      rt.since[side] = 0;
      rt.held[side] = null;
      return;
    }
    rt.since[side] ||= now;
    if (prio === 3 && target) prio = !live ? 5 : (side === 'bid' ? live.price > target.price : live.price < target.price) ? 3 : 4;
    wants.push({ sym: rt.sym, side, target, prio, since: rt.since[side], reason: target ? reason : `cancel:${reason}` });
  }

  /** Send what the budget allows, most urgent first. Cancels may spend the whole reserve, exits half of it, routine work none. */
  private dispatch(wants: Want[], now: number) {
    if (!this.venue?.connected()) return; // every request would fail at once and only spend budget
    this.turn++;
    for (const w of orderJobs(wants, now, this.policy.markets, this.turn)) {
      const rt = this.rt(w.sym);
      if (rt.inflight[w.side]) {
        rt.held[w.side] = 'confirm';
        continue;
      }
      if (w.target && w.prio >= 4 && now - rt.lastSent[w.side] < MIN_REQUOTE_MS) {
        rt.held[w.side] = 'pace';
        continue;
      }
      const floor = !w.target ? 0 : w.prio <= 2 ? RESERVED_TOKENS / 2 : RESERVED_TOKENS;
      if (this.tokens - 1 < floor) {
        rt.held[w.side] = 'budget';
        continue;
      }
      rt.held[w.side] = null;
      this.send(rt, w, now);
    }
  }

  private send(rt: MarketRt, w: Want, now: number) {
    const v = this.venue!;
    const { sym, side, target } = w;
    const snap = this.deps.driver.feed.snapshot(sym);
    const dataAt = snap?.updatedAt ?? now;
    this.tokens -= 1;
    this.ownRequests++;
    rt.lastSent[side] = now;
    rt.since[side] = 0;
    const action = !target ? 'cancel' : v.quote(sym, side) ? 'change' : 'place';
    const sig = this.deps.collector.signal(sym);
    const ctx = {
      mid: snap?.mid, bestBid: snap?.bestBid, bestAsk: snap?.bestAsk, mark: snap?.mark, hl: hlMid(sym), basisBps: rt.basis.n ? +rt.basis.bps.toFixed(2) : null,
      sigma1mBps: +varToBps(rt.var1m).toFixed(2), book: +rt.book.toFixed(3), S: +sig.S.toFixed(2), z5: +sig.w5.z.toFixed(2), signalAt: sig.at,
      regime: rt.params.regime, reflex: rt.reflex && { side: rt.reflex.side, action: rt.reflex.action, book: !!rt.reflex.book }, stage: rt.stage,
      halfBps: rt.model && +rt.model.halfBps.toFixed(2), waitedMs: now - w.since, tokens: Math.floor(this.tokens),
    };
    const id = Number(insQuote.run(this.userId, sym, side, action, w.prio, target?.price ?? null, target?.size ?? null, w.reason, dataAt, now, JSON.stringify(ctx)).lastInsertRowid);
    // Set once the record is written: a write that throws must not leave this side waiting for an answer for good.
    rt.inflight[side] = true;
    rt.sending[side] = target;
    v.setQuote(sym, side, target, this.policy.maxLeverage)
      .then(() => {
        const done = Date.now();
        this.failures = 0;
        doneQuote.run(done, 1, null, id);
        rt.ackedAt[side] = target ? done : 0;
        rt.resting[side] = target ? id : null;
        // Two latencies: market data to request sent, and to Perpl confirming the change.
        for (const [k, ms] of [['send', now - dataAt], ['venue', done - dataAt]] as const) {
          this.latency[k].push(ms);
          if (this.latency[k].length > 100) this.latency[k].shift();
        }
      })
      .catch((e) => {
        doneQuote.run(Date.now(), 0, e instanceof Error ? e.message.slice(0, 200) : String(e), id);
        this.onOrderError(e);
      })
      .finally(() => {
        rt.inflight[side] = false;
        rt.sending[side] = null;
      });
  }

  private refill(now: number) {
    if (this.budgetRestoreAt && now > this.budgetRestoreAt) {
      this.budget = this.baseBudget;
      this.budgetRestoreAt = 0;
    }
    this.tokens = Math.min(this.budget, this.tokens + ((now - this.lastRefill) / 60_000) * this.budget);
    this.lastRefill = now;
    // Requests the venue sent on its own (retries, keep-alives, cancel sweeps, closes) spend the same rate limit.
    // ponytail: counted a tick late and floored at zero per tick; ask the venue for a per-request hook if that ever matters.
    const sent = this.venue?.requests?.();
    if (sent != null) {
      const extra = sent - this.seenRequests.venue - (this.ownRequests - this.seenRequests.own);
      if (extra > 0) this.tokens = Math.max(0, this.tokens - extra);
      this.seenRequests = { venue: sent, own: this.ownRequests };
    }
  }

  private updateVol(rt: MarketRt, snap: MarketSnapshot, now: number) {
    const minute = Math.floor(now / 60_000);
    if (rt.lastMinute === 0) {
      // Warm up from recent candles so the first quotes are not priced with zero volatility.
      rt.lastMinute = minute;
      rt.lastClose = snap.mark;
      rt.volWaitUntil = now + VOL_WAIT_MS;
      void this.deps.driver.feed.candles(rt.sym, now - 3 * 3_600_000, now).then((cs) => {
        for (let i = 1; i < cs.length; i++) {
          rt.var1m = ewmaVar(rt.var1m, Math.log(cs[i].c / cs[i - 1].c));
          rt.sigmaHist.push(varToBps(rt.var1m));
        }
      }).catch(() => {}).finally(() => { rt.volWaitUntil = 0; });
      return;
    }
    if (minute === rt.lastMinute) return;
    const r = Math.log(snap.mark / rt.lastClose);
    rt.var1m = ewmaVar(rt.var1m, r);
    rt.varLong = ewmaVar(rt.varLong ?? rt.var1m, r, 240);
    // DGrid's ratio, with hysteresis: wide from DGRID.widenAt, back to normal under DGRID.narrowAt.
    const ratio = rt.varLong > 0 ? Math.sqrt(rt.var1m / rt.varLong) : 1;
    rt.volWide = rt.volWide ? (ratio <= DGRID.narrowAt ? null : ratio) : ratio >= DGRID.widenAt ? ratio : null;
    rt.lastMinute = minute;
    rt.lastClose = snap.mark;
    rt.sigmaHist.push(varToBps(rt.var1m));
    if (rt.sigmaHist.length > 1440) rt.sigmaHist.shift();
  }

  /**
   * The usual Perpl premium over Hyperliquid, learned live (EWMA, about 10 minutes), and how far the gap typically
   * strays from it. A steady premium is not mispricing, so the blend leans toward Hyperliquid plus that premium.
   */
  private updateBasis(rt: MarketRt, snap: MarketSnapshot) {
    const hl = hlMid(rt.sym);
    const local = snap.mid ?? snap.mark;
    if (!hl || !local) return;
    const gap = (local / hl - 1) * 1e4;
    if (Math.abs(gap) > DEFAULT_CONFIG.blendMaxBps) return; // a dislocation, not the basis
    const b = rt.basis;
    if (!b.n) Object.assign(b, { bps: gap, dev: 0 });
    b.dev += (Math.abs(gap - b.bps) - b.dev) / 120;
    b.bps += (gap - b.bps) / 600;
    b.gap = gap;
    b.n++;
    rt.gapAlarm = b.n > 300 && Math.abs(gap - b.bps) > Math.max(5, 4 * b.dev);
  }
  private hlReference(rt: MarketRt): number | null {
    const hl = hlMid(rt.sym);
    return hl == null ? null : hl * (1 + rt.basis.bps / 1e4);
  }

  /** Signed move of the mark over the last five minutes (less while the series is shorter), in bps. Zero under a minute of data. */
  /** The 1-minute RSI from the mark the runner samples every 5 s (the last 15 minutes of it). */
  private rsi(rt: MarketRt): number | null {
    const closes: number[] = [];
    for (let i = rt.series.length - 1; i >= 0 && closes.length < 15; i -= 12) closes.unshift(rt.series[i].p);
    return rsiOf(closes, 14);
  }

  /** Inside the policy's daily quoting hours (UTC), or no hours set. */
  private inHours(now: number): boolean {
    const w = this.policy.schedule;
    if (!w) return true;
    const d = new Date(now);
    if (w.days?.length && !w.days.includes(d.getUTCDay())) return false;
    const mins = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
    const at = d.getUTCHours() * 60 + d.getUTCMinutes(), from = mins(w.from), to = mins(w.to);
    return from <= to ? at >= from && at < to : at >= from || at < to; // a window past midnight wraps
  }

  private trendBps(rt: MarketRt, now: number, mark: number): number {
    const s = rt.series; // one sample every 5 s
    if (s.length < 12) return 0;
    const since = now - 5 * 60_000;
    let base = s[0];
    for (const p of s) {
      if (p.t > since) break;
      base = p;
    }
    return base.p > 0 ? (mark / base.p - 1) * 1e4 : 0;
  }

  /** USD resting ahead of one of Flume's quotes on its side. Only the live book shows the quote itself, which is taken out. */
  private aheadUsd(snap: MarketSnapshot, side: Side, q: QuoteTarget): number {
    return depthAhead(side === 'bid' ? snap.bids : snap.asks, side, q.price, isLive(this.deps.driver) ? q.size : 0) * q.price;
  }

  /** Top-of-book imbalance. Only the live book carries Flume's own resting quotes; leave them out so it cannot chase itself. */
  private bookNow(sym: MarketSym, snap: MarketSnapshot): number {
    const tick = this.spec(sym).priceTick;
    const others = (levels: BookLevel[], side: Side) => {
      const q = isLive(this.deps.driver) ? this.venue?.quote(sym, side) : null;
      if (!q) return levels;
      return levels.map((l) => (Math.abs(l.price - q.price) < tick / 2 ? { ...l, size: l.size - q.size } : l)).filter((l) => l.size > 0);
    };
    return bookImbalance(others(snap.bids, 'bid'), others(snap.asks, 'ask'));
  }

  // ---- limits ----
  /** This market's inventory cap: the lowest of the user's policy, the governor and the operator. */
  private capUsd(rt: MarketRt): number {
    return Math.min(this.policy.maxInventoryUsd, rt.params.max_inventory_usd, config.caps?.maxInventoryUsd ?? Infinity);
  }
  private accountCapUsd(): number {
    return Math.min(this.policy.maxInventoryUsd, config.caps?.maxInventoryUsd ?? Infinity) * Math.max(1, this.policy.markets.length);
  }
  /** Worst-case gross exposure outside `sym`: each market's position plus whichever resting or in-flight quote would grow it most. */
  private grossExcept(sym: MarketSym): number {
    const v = this.venue;
    if (!v) return 0;
    let g = 0;
    for (const s of this.syms()) {
      if (s === sym) continue;
      const snap = this.deps.driver.feed.snapshot(s);
      if (!snap) continue;
      const rt = this.m[s];
      const pos = v.position(s).size;
      const bid = Math.max(v.quote(s, 'bid')?.size ?? 0, rt?.sending.bid?.size ?? 0);
      const ask = Math.max(v.quote(s, 'ask')?.size ?? 0, rt?.sending.ask?.size ?? 0);
      g += Math.max(Math.abs(pos + bid), Math.abs(pos - ask)) * snap.mark;
    }
    return g;
  }
  /** How long the current position has been open, from Flume's fills (so a restart keeps the age). */
  private positionAge(rt: MarketRt, size: number, now: number): number {
    if (size === 0) {
      rt.posSince = rt.posSign = 0;
      return 0;
    }
    if (Math.sign(size) !== rt.posSign || !rt.posSince) {
      rt.posSign = Math.sign(size);
      rt.posSince = now;
      // Walk back through the fills until the position was flat or the other way: that fill opened this one.
      let s = size;
      for (const f of db.prepare('select side, size, ts from fills where user_id = ? and sym = ? order by ts desc limit 500').all(this.userId, rt.sym) as { side: Side; size: number; ts: number }[]) {
        const before = s - (f.side === 'bid' ? f.size : -f.size);
        rt.posSince = f.ts;
        if (Math.abs(before) < 1e-9 || Math.sign(before) !== Math.sign(size)) break;
        s = before;
      }
    }
    return now - rt.posSince;
  }

  // ---- reflex and governor ----
  private runReflex(rt: MarketRt, sig: MarketSignal, snap: MarketSnapshot, now: number) {
    const cfg = this.cfg(rt.sym);
    const sym = rt.sym;
    const big = this.deps.collector.recentTrades(sym, Math.max(rt.lastBigTs, now - 60_000)).filter((t) => t.valueUsd >= cfg.bigTradeUsd).sort((a, b) => b.valueUsd - a.valueUsd)[0];
    if (big) rt.lastBigTs = Math.max(rt.lastBigTs, big.ts) + 1;
    const z = sig.stale ? 0 : sig.w5.z;
    const held = rt.reflex && rt.reflex.until > now ? rt.reflex : null;
    const flow = reflexTrigger(z, big ? tradeSign(big) : 0, cfg, held && !held.book && !held.ref && !held.fill ? held : null);
    // Smart-money flow wins; then Flume's own fills, then Hyperliquid, then the book. Each holds for its own time.
    const onFill = fillTrigger(rt.opens, now, cfg);
    // Hyperliquid leads Perpl two ways: a jump over the last seconds, and a level Perpl has not reached yet (its mid past
    // the usual gap; live fills taken while it sat 1.5 bps past ran -7.7 bps at five minutes). The larger one is the move.
    const jump = this.deps.driver.kind === 'sim' ? null : hlMoveBps(sym, cfg.refWindowMs);
    const lead = rt.basis.n >= 120 ? rt.basis.bps - rt.basis.gap : 0; // positive: Hyperliquid above Perpl, net of the usual gap
    const byLevel = jump != null && Math.abs(lead) > Math.abs(jump);
    const move = jump == null ? null : byLevel ? lead : jump;
    const onRef = move == null ? null : refTrigger(move, cfg, held?.ref ? held : null);
    const onBook = bookTrigger(rt.book, cfg, held?.book ? held : null);
    const trig = flow ?? (onFill && { ...onFill, fill: true }) ?? (onRef && { ...onRef, ref: true }) ?? (onBook && { ...onBook, book: true });
    // With no trigger the hold that is running out decides how long its release lasts.
    const kind = trig ? (flow ? 'flow' : onFill ? 'fill' : onRef ? 'ref' : 'book') : rt.reflex?.fill ? 'fill' : rt.reflex?.ref ? 'ref' : rt.reflex?.book ? 'book' : 'flow';
    const holdCfg = kind === 'flow' ? cfg : { ...cfg, reflexHoldMs: kind === 'book' ? cfg.bookHoldMs : cfg.refHoldMs };
    const dir = trig?.side === 'ask' ? 1 : -1;
    const culprits = flow ? this.deps.collector.recentTrades(sym, now - 5 * 60_000).filter((t) => tradeSign(t) === dir).sort((a, b) => b.valueUsd - a.valueUsd).slice(0, 12) : [];
    const { state, changed } = nextReflex(rt.reflex, trig, now, flow ? z : onFill ? 0 : onRef ? move! : rt.book, culprits.map((t) => t.hash), holdCfg);
    const before = rt.reflex;
    rt.reflex = state;
    if (!changed) return;
    if (!state?.book && !state?.ref && !state?.fill) rt.govAsap = true; // book flicker, a few seconds of reference move or one fill are not worth an early governor run
    const holdMin = cfg.reflexHoldMs / 60_000;
    if (state?.released) {
      const what = state.fill ? 'The taker has passed' : state.ref ? `${this.venueName} has had time to catch up with the reference market` : state.book ? 'The book has evened out' : 'Flow has cooled';
      this.logDecision(sym, 'reflex', 'reflex', { widen: state.side, release: true }, `${what}. The ${state.side} is back, still widened for now.`, { z5m: z, bookImbalance: rt.book, hlMoveBps: move, at: now }, null);
    } else if (state?.fill) {
      const what = state.action === 'pull' ? `${cap(state.side)} pulled` : `${cap(state.side)} widened ${cfg.reflexWiden}x`;
      const n = rt.opens[state.side].filter((t) => now - t < cfg.burstWindowMs).length;
      const reason = `Flume's ${sym} ${state.side} was ${n > 1 ? `taken ${n} times inside a minute: a taker is sweeping that side` : 'just taken, and that taker may still be working'}. ${what} for the next ${cfg.fillHoldMs / 1000} seconds.`;
      this.logDecision(sym, 'reflex', 'reflex', { [state.action]: state.side, hold_s: cfg.fillHoldMs / 1000, trigger: 'fill' }, reason, { fills: n, opens: rt.opens[state.side], at: now }, null);
    } else if (state?.ref) {
      const what = state.action === 'pull' ? `${cap(state.side)} pulled` : `${cap(state.side)} widened ${cfg.reflexWiden}x`;
      const led = byLevel ? `The reference market prices ${sym} ${Math.abs(move!).toFixed(1)} bps ${move! >= 0 ? 'above' : 'below'} ${this.venueName}, past their usual gap,` : `The reference market's ${sym} mid moved ${move! >= 0 ? 'up' : 'down'} ${Math.abs(move!).toFixed(1)} bps in ${cfg.refWindowMs / 1000} seconds`;
      const reason = `${led} and ${this.venueName}'s book has not caught up. ${what} for ${cfg.refHoldMs / 1000} seconds.`;
      this.logDecision(sym, 'reflex', 'reflex', { [state.action]: state.side, hold_s: cfg.refHoldMs / 1000, trigger: byLevel ? 'reference gap' : 'reference' }, reason, { hlMoveBps: jump, hlLeadBps: lead, windowMs: cfg.refWindowMs, hlMid: hlMid(sym), perplMid: snap.mid, bestBid: snap.bestBid, bestAsk: snap.bestAsk, at: now }, null);
    } else if (state?.book) {
      const what = state.action === 'pull' ? `${cap(state.side)} pulled` : `${cap(state.side)} widened ${cfg.reflexWiden}x`;
      const heavy = state.side === 'ask' ? 'bids' : 'asks';
      const reason = `${this.venueName}'s ${sym} book is ${Math.round(50 + Math.abs(rt.book) * 50)}% ${heavy} in the top 5 levels. ${what} for ${cfg.bookHoldMs / 1000} seconds.`;
      this.logDecision(sym, 'reflex', 'reflex', { [state.action]: state.side, hold_s: cfg.bookHoldMs / 1000, trigger: 'book' }, reason, { bookImbalance: rt.book, bids: snap.bids.slice(0, 5), asks: snap.asks.slice(0, 5), at: now }, null);
    } else if (state) {
      const verb = state.side === 'ask' ? 'bought' : 'sold';
      const what = state.action === 'pull' ? `${cap(state.side)} pulled` : `${cap(state.side)} widened ${cfg.reflexWiden}x`;
      const reason = big && Math.abs(z) <= cfg.z2
        ? `A single Smart Trader ${state.side === 'ask' ? 'buy' : 'sell'} of ${usdCompact(big.valueUsd)} ${sym} landed. ${what} for ${holdMin} minutes.`
        : `Smart Traders ${verb} ${usdCompact(Math.abs(sig.w5.netUsd))} ${sym} in 5 min (z = ${z.toFixed(1)}). ${what} for ${holdMin} minutes.`;
      const signalAgeMs = now - (culprits[0]?.fetchedAt ?? now);
      this.logDecision(sym, 'reflex', 'reflex', { [state.action]: state.side, hold_min: holdMin }, reason, { z5m: z, netUsd5m: sig.w5.netUsd, smartTraderTx: state.triggerHashes, signalAgeMs, at: now }, null);
    } else if (before) {
      const what = before.fill ? 'The taker has passed' : before.ref ? `${this.venueName} has caught up with the reference market` : before.book ? 'The book has evened out' : 'Flow has cooled';
      this.logDecision(sym, 'reflex', 'reflex', { restore: before.side }, `${what}. The ${before.side} is back to normal.`, { z5m: z, netUsd5m: sig.w5.netUsd, bookImbalance: rt.book, hlMoveBps: move, at: now }, null);
    }
  }

  private context(rt: MarketRt, snap: MarketSnapshot, sig: MarketSignal): GovernorContext {
    const hourAgo = Date.now() - 3_600_000;
    const recent = this.fills.filter((f) => f.sym === rt.sym && f.ts > hourAgo);
    const marks = recent.filter((f) => f.markout1mBps != null).map((f) => f.markout1mBps!);
    const lean = this.deps.k(rt.sym) > 0;
    const base = { market: rt.sym, signal: sig, sigma1mBps: varToBps(rt.var1m), sigmaMedianBps: median(rt.sigmaHist), policy: this.policy, lean, noSmartMoney: !this.deps.collector.hasSource };
    return {
      ...base,
      topTrades: this.deps.collector.recentTrades(rt.sym, hourAgo).sort((a, b) => b.valueUsd - a.valueUsd).slice(0, 5),
      mark: snap.mark, fundingRate: snap.fundingRate,
      inventoryUsd: (this.venue?.position(rt.sym).size ?? 0) * snap.mark, pnlTodayUsd: this.pnlToday(), feesUsd: this.fees,
      avgMarkout1mBps: marks.length ? marks.reduce((a, b) => a + b, 0) / marks.length : null, lossLimitUsedPct: this.lossUsedPct(),
      prev: rt.params, fills1h: recent.length, markoutSamples1h: marks.length, quotedPct1h: this.quotedPct(rt),
      inventoryAgeMin: rt.posSince ? (Date.now() - rt.posSince) / 60_000 : null, inventoryStage: rt.stage, feedAgeMs: Date.now() - snap.updatedAt,
      orderLatencyMs: this.latency.venue.length ? median(this.latency.venue) : null, proposal: rulesProposal(base),
    };
  }

  private runGovernor(rt: MarketRt, snap: MarketSnapshot, sig: MarketSignal, now: number) {
    // Asked before the candles are in, the model is told volatility is zero. Until then the cautious starting parameters hold.
    if (now < rt.volWaitUntil) return;
    const storm = Math.abs(sig.S) >= DEFAULT_CONFIG.z2;
    if (storm && !rt.wasStorm) rt.govAsap = true; // |S| crossed z2: run early
    if (sig.stale !== rt.wasStale && rt.nextGovAt) rt.govAsap = true; // smart-money data went stale or came back
    rt.wasStorm = storm;
    rt.wasStale = sig.stale;
    // Parameters past their time-to-live with no fresh answer: the rules take over until one arrives.
    if (rt.paramsSource === 'governor' && rt.paramsUntil && now > rt.paramsUntil) {
      const f = fallbackDecision(this.context(rt, snap, sig));
      rt.params = f.params;
      rt.paramsSource = 'fallback';
      rt.paramsUntil = 0;
    }
    if (rt.govBusy) return;
    const early = now < rt.nextGovAt;
    if (early && !(rt.govAsap && now - rt.lastGovAt > config.governorEarlyGapMin * 60_000)) return;
    rt.govBusy = true;
    rt.govAsap = false;
    rt.lastGovAt = now;
    const ctx = this.context(rt, snap, sig);
    // Until the LLM answers, the rules already protect the account.
    if (rt.nextGovAt === 0) rt.params = fallbackDecision(ctx).params;
    rt.nextGovAt = now + config.governorIntervalMin * 60_000;
    const policyAtAsk = this.policyHash;
    const evidence = {
      at: now, strategy: STRATEGY_VERSION, policyHash: policyAtAsk, lean: ctx.lean, review: early ? 'early' : 'scheduled',
      signal: { S: sig.S, z5m: sig.w5.z, z15m: sig.w15.z, z60m: sig.w60.z, net5m: sig.w5.netUsd, net15m: sig.w15.netUsd, net60m: sig.w60.netUsd, stale: sig.stale, ageMs: Number.isFinite(this.deps.collector.ageMs) ? this.deps.collector.ageMs : null },
      smartTraderTx: this.deps.collector.recentTrades(rt.sym, now - 15 * 60_000).map((t) => t.hash),
      market: { mark: snap.mark, oracle: snap.oracle, bestBid: snap.bestBid, bestAsk: snap.bestAsk, sigma1mBps: ctx.sigma1mBps, fundingRate: snap.fundingRate, dataAgeMs: ctx.feedAgeMs },
      inventoryUsd: ctx.inventoryUsd, inventoryStage: rt.stage, results1h: { fills: ctx.fills1h, markout1mBps: ctx.avgMarkout1mBps, quotedPct: ctx.quotedPct1h },
      rules: ctx.proposal,
    };
    // The house account is the operator's own: it is nobody's free account.
    void decide(ctx, early, { ledger: this.userId, real: !isVenueLedger(this.userId) || modeOfLedger(this.userId) === 'mainnet' })
      .then((res) => {
        if (this.status !== 'quoting') return;
        // An answer to a question that no longer stands (the policy changed, or it took too long) is not applied.
        if (this.policyHash !== policyAtAsk || Date.now() - now > LATE_DECISION_MS) {
          event(this.userId, 'governor_discarded', { market: rt.sym, late: Date.now() - now, policyChanged: this.policyHash !== policyAtAsk });
          return;
        }
        rt.params = res.params;
        rt.paramsSource = res.source;
        rt.paramsUntil = now + res.params.ttl_min * 60_000;
        rt.nextGovAt = now + Math.min(config.governorIntervalMin, res.params.ttl_min) * 60_000;
        const { reason, ...params } = res.params;
        const adjusted = res.proposed ? Object.keys(params).filter((k) => typeof res.proposed![k] === 'number' && res.proposed![k] !== (params as Record<string, unknown>)[k]) : [];
        this.logDecision(rt.sym, res.source, res.params.regime, params, reason, { ...evidence, proposed: res.proposed ?? null, clamped: adjusted }, res.llmModel, res.ms ?? null, res.costUsd ?? null);
        if (llmEnabled && llmFailures === 3) this.alert('warn', 'The LLM governor failed three times in a row. Rule-based regimes are in control.', 'list', NAG_MS);
      })
      .catch((e) => event(this.userId, 'error', { governor: String(e) }))
      .finally(() => (rt.govBusy = false));
  }

  private onOrderError(e: unknown) {
    const code = e instanceof VenueError ? e.code : 'rejected';
    if (code === 'crosses_book') return; // next tick requotes behind the fresh best price
    if (code === 'revoked' || code === 'bad_signature' || code === 'read_only_key' || code === 'rate_limited' || code === 'fatal' || code === 'disconnected') return this.onVenueError(e as VenueError);
    // Only a quoting agent is killed for failing orders: a request rejected after Stop must not close the positions Stop keeps.
    if (this.status === 'quoting' && ++this.failures >= 3) void this.kill('order_failures');
  }

  private onVenueError(e: unknown) {
    const code = e instanceof VenueError ? e.code : 'fatal';
    event(this.userId, 'error', { code, message: e instanceof Error ? e.message : String(e) });
    if (code === 'revoked' || code === 'bad_signature' || code === 'read_only_key') {
      // The ledger's own key record: the venue account's row (accounts.ts).
      if (isVenueLedger(this.userId)) revokeVenueKey(this.userId);
      this.alert('critical', 'Key revoked, agent stopped. Add a new key to continue.', 'push', NAG_MS);
      if (this.status === 'quoting') void this.kill('key_error');
      else this.dropVenue(); // stopped: nothing to close, and a new key must not inherit a flatten
    } else if (code === 'rate_limited') {
      // PRD 11.6: close code 1008. Back off and halve the request budget for 5 minutes.
      this.budget = Math.max(10, Math.floor(this.baseBudget / 2));
      this.budgetRestoreAt = Date.now() + 5 * 60_000;
      this.tokens = 0;
      this.alert('warn', `${this.venueName} rate limit hit. Request budget halved for 5 minutes.`, 'list', NAG_MS);
    } else if (code === 'disconnected') {
      if (!this.disconnectedAt) this.disconnectedAt = Date.now();
    } else {
      this.alert('critical', `${this.venueName} closed the trading session: ${e instanceof Error ? e.message : e}`, 'push', NAG_MS);
      this.deps.notify(`Flume: ${this.venueName} closed the trading session of ${this.wallet.slice(0, 8)} (${e instanceof Error ? e.message : e}). Reconnecting.`);
      // The venue stopped itself for good. Drop it so tick opens a fresh session and any owed cleanup can land.
      this.dropVenue();
      if (this.status === 'quoting') void this.kill('order_failures');
    }
  }

  // ---- the ledger ----
  /** Book a fill, after any the database would not take before it. Without one: try those again. */
  private book(f?: VenueFill) {
    if (f) this.unbooked.push(f);
    tryWrite(() => {
      for (; this.unbooked.length; this.unbooked.shift()) this.onFill(this.unbooked[0]!);
    });
    this.plans.unbooked = new Set(this.unbooked.map((x) => x.sym));
  }

  /** Flume's records lack fills it knows of or must still read back: cash and results wait for them. */
  private get behind(): boolean {
    return this.unread != null || this.unbooked.length > 0;
  }

  /**
   * A fill is written with the venue's new balance and positions in one transaction, and only once: a message that
   * arrives again changes nothing. Its context links it to the request that placed the order and to what Flume saw.
   */
  private onFill(f: VenueFill) {
    const planId = this.plans.claim(f, this.manual.placed(f));
    // The Trade tab's own order, even one the venue no longer knows as Flume's (it was resting across a restart).
    const manual = planId == null && this.manual.owns(f);
    // The leg of another account's Delta Neutral pair: that pair's fill, not this account's, whoever sent the order (the
    // pair, its band stop, a kill here, the user on the exchange).
    const foreign = planId == null && !manual && ((f.orderKey != null && this.foreignKeys.has(f.orderKey)) || (this.foreignUntil.get(f.sym) ?? 0) > Date.now() || this.hedgedMarkets().includes(f.sym));
    const rt = this.m[f.sym];
    const snap = this.deps.driver.feed.snapshot(f.sym);
    const sig = this.deps.collector.kind === 'none' ? null : this.deps.collector.signal(f.sym);
    const now = Date.now();
    const quoteEventId = rt?.resting[f.side] ?? null;
    const ctx = {
      strategy: STRATEGY_VERSION, policyHash: this.policyHash, decisionId: rt?.lastDecisionId ?? null, quoteEventId,
      quoteAgeMs: rt?.ackedAt[f.side] ? now - rt.ackedAt[f.side] : null, seenAt: now, venueAt: f.ts,
      market: snap && { mid: snap.mid, bestBid: snap.bestBid, bestAsk: snap.bestAsk, mark: snap.mark, oracle: snap.oracle, dataAt: snap.updatedAt, hl: hlMid(f.sym), basisBps: rt?.basis.n ? rt.basis.bps : null, book: rt?.book ?? null, sigma1mBps: rt ? varToBps(rt.var1m) : null },
      signal: sig && { S: sig.S, z5: sig.w5.z, stale: sig.stale, at: sig.at, ageMs: Number.isFinite(this.deps.collector.ageMs) ? this.deps.collector.ageMs : null },
      params: rt && { regime: rt.params.regime, spread_mult: rt.params.spread_mult, size_mult: rt.params.size_mult, source: rt.paramsSource },
      reflex: rt?.reflex ?? null, stage: rt?.stage ?? null, halfBps: rt?.model?.halfBps ?? null,
      // A fill against the position is a close, whatever its PnL (win rate must count the break-even ones too).
      // Before the first look at the positions (a fill read back after a restart), the PnL is all there is to go by.
      reduces: this.expectedPos[f.sym] === undefined ? f.realizedUsd !== 0 : this.expectedPos[f.sym] !== 0 && Math.sign(this.expectedPos[f.sym]!) !== (f.side === 'bid' ? 1 : -1),
      ...(manual ? { manual: 1 } : {}),
      ...(foreign ? { hedge: 1 } : {}),
      // The cash this fill leaves: a crash comes between two snapshots, and the next start goes on from here (cashSince).
      ...(this.cash.expected != null ? { cash: this.cash.expected + f.realizedUsd - f.feeUsd } : {}),
    };
    const regime = rt?.params.regime ?? 'calm';
    // The distance the fill actually had from fair, not the model's half-spread: joining the touch brings a quote inside it.
    const ref = rt?.model?.ref ?? snap?.mid ?? null;
    const distBps = ref ? Math.abs(f.price / ref - 1) * 1e4 : null;
    const inserted = atomically(() => {
      const r = insFill.run(f.id, this.userId, f.sym, f.side, f.price, f.size, f.feeUsd, f.isMaker ? 1 : 0, f.ts, regime, f.realizedUsd, distBps, planId == null && (f.external || manual || foreign) ? 1 : 0, quoteEventId, JSON.stringify(ctx), planId);
      if (r.changes === 0) return false;
      this.venue?.persist?.();
      return true;
    });
    if (!inserted) return;
    if (this.expectedPos[f.sym] !== undefined) {
      // Under half a size step is what adding fractions leaves behind (0.1 + 0.2 - 0.3), not a position: the next fill opens one.
      const held = this.expectedPos[f.sym]! + (f.side === 'bid' ? f.size : -f.size);
      this.expectedPos[f.sym] = Math.abs(held) < (this.spec(f.sym)?.sizeStep ?? 1e-9) / 2 ? 0 : held;
    }
    if (!f.external && !manual && !foreign && planId == null) this.ownSyms.add(f.sym);
    if (this.cash.expected != null) this.cash.expected += f.realizedUsd - f.feeUsd;
    // A plan's fill is the plan's result: in equity like any fill, never in the market maker's.
    if (planId != null) return this.plans.onFill(f, planId);
    // The user's own trade from the Trade tab: in equity and the loss limit, never in the market maker's results.
    if (manual) return this.manual.onFill(f, ctx.reduces);
    if (foreign) {
      this.legFilledAt[f.sym] = now;
      this.legFills.push({ ts: f.ts, usd: f.realizedUsd - f.feeUsd });
      return this.deps.legFill?.(f, ctx.reduces);
    }
    if (f.external) {
      this.alert('info', `A ${f.sym} trade placed outside Flume filled. It counts toward your limits but not toward Flume's results.`, 'list', NAG_MS);
      return;
    }
    // A fill that grew the position arms the fill reflex on its side (fillTrigger); the list is kept to the burst window.
    const fresh = now - f.ts < 60_000; // not one read back long after it was made
    if (rt && !ctx.reduces && fresh) rt.opens[f.side] = [...rt.opens[f.side].filter((t) => now - t < this.cfg(f.sym).burstWindowMs), now];
    const fill: Fill = {
      id: f.id, sym: f.sym, side: f.side, price: f.price, size: f.size, feeUsd: f.feeUsd, isMaker: f.isMaker, ts: f.ts, regime,
      markout1sBps: null, markout5sBps: null, markout10sBps: null, markout1mBps: null, markout5mBps: null,
      realizedUsd: ctx.reduces ? f.realizedUsd : null,
    };
    this.fills.unshift(fill);
    if (this.fills.length > 80) this.fills.pop();
    this.realized += f.realizedUsd;
    this.fees += f.feeUsd;
    if (this.session) {
      this.makerBooked += f.realizedUsd - f.feeUsd;
      this.makerVolume += f.price * f.size;
      if (rt) rt.lastFillPx = f.price;
    }
    if (f.isMaker && fresh) this.pendingMarkouts.push(fill);
  }

  /** After a (re)connect: Perpl's positions are the truth. A difference from Flume's own record is written down and shown. */
  private reconcile() {
    const v = this.venue!;
    for (const sym of new Set([...this.syms(), ...Object.keys(this.expectedPos)])) {
      const actual = v.position(sym).size;
      const mine = this.expectedPos[sym];
      const step = this.spec(sym)?.sizeStep ?? 1e-9;
      if (mine !== undefined && Math.abs(actual - mine) > step / 2) {
        journal(this.userId, 'reconcile', sym, actual - mine, { expected: mine, venue: actual });
        this.alert('warn', `${sym} position on ${this.venueName} (${+actual.toFixed(6)}) differs from Flume's record (${+mine.toFixed(6)}), most likely a trade made elsewhere while disconnected. Flume continues from ${this.venueName}'s.`);
      }
      this.expectedPos[sym] = actual;
    }
  }

  /** The cash as the last thing booked after `ts` left it, a fill or money that moved. Null when nothing was. */
  private cashSince(ts: number): number | null {
    const fill = db.prepare(`select json_extract(ctx, '$.cash') as usd, json_extract(ctx, '$.seenAt') as at from fills
      where user_id = ? and ts >= ? and json_extract(ctx, '$.seenAt') >= ? and json_extract(ctx, '$.cash') is not null order by rowid desc limit 1`)
      .get(this.userId, ts - 7 * 86_400_000, ts) as { usd: number; at: number } | undefined; // a fill read back is recorded late
    const move = db.prepare(`select json_extract(detail, '$.balance') as usd, at from journal
      where user_id = ? and at >= ? and kind in ('deposit', 'withdrawal', 'funding') and json_extract(detail, '$.balance') is not null order by id desc limit 1`)
      .get(this.userId, ts) as { usd: number; at: number } | undefined;
    return (fill && move ? (move.at >= fill.at ? move : fill) : fill ?? move)?.usd ?? null;
  }

  /**
   * Book cash that moved without a fill: deposits and withdrawals are not trading results; small moves are funding.
   * `stopped`: called at Start, for cash that moved while Flume was not trading (or not running). It is booked at once,
   * so the loss limit of the new session never sees a withdrawal made while stopped as a loss.
   */
  private trackCash(now: number, stopped = false) {
    const bal = this.venue!.account().balanceUsd;
    const flat = !this.held().length;
    if (this.cash.expected == null) {
      if (bal > 0) Object.assign(this.cash, { expected: bal, flat });
      return;
    }
    const d = bal - this.cash.expected;
    if (Math.abs(d) < 0.005) {
      Object.assign(this.cash, { since: 0, flat });
      return;
    }
    // A fill's position update still on its way: the balance is off by that position's margin, not by a deposit or a
    // withdrawal. Nothing is booked until it lands (Perpl has been seen 15 s apart, longer than CASH_SETTLE_MS).
    if (this.venue!.settling?.()) {
      Object.assign(this.cash, { drift: d, since: now });
      return;
    }
    if (!stopped && (!this.cash.since || Math.abs(d - this.cash.drift) > 0.005)) {
      Object.assign(this.cash, { drift: d, since: now }); // still moving
      return;
    }
    if (!stopped && now - this.cash.since < CASH_SETTLE_MS) return;
    const kind = Math.abs(d) < DEPOSIT_MIN_USD ? 'funding' : d > 0 ? 'deposit' : 'withdrawal';
    // Stopped with no position, now and when the cash last agreed, a drop can only be a withdrawal (no fill, no
    // liquidation, no funding). A position that closed meanwhile (its stop, while the server was down) may have lost it.
    const idle = kind === 'withdrawal' && (stopped || this.status !== 'quoting') && flat && this.cash.flat;
    journal(this.userId, kind, null, d, { balance: bal, expected: this.cash.expected, ...(idle && { idle: true }) });
    if (idle) this.flows.dayOutIdle += d;
    if (kind === 'funding') this.flows.dayFunding += d;
    else if (kind === 'deposit') {
      this.flows.dayIn += d;
      this.flows.sessionIn += d;
    } else {
      this.flows.dayOut += d;
      this.flows.sessionOut += d;
    }
    if (kind !== 'funding') this.alert('info', `${kind === 'deposit' ? 'Deposit' : 'Withdrawal'} of ${cents(Math.abs(d))} seen. It is not counted as profit or loss.`);
    Object.assign(this.cash, { expected: bal, drift: 0, since: 0, flat });
  }

  // ---- PnL, loss limit, markouts, snapshots ----
  private unrealized(): number {
    let u = 0;
    for (const sym of this.held()) {
      const p = this.venue?.position(sym);
      const snap = this.deps.driver.feed.snapshot(sym);
      if (p && snap && p.size !== 0) u += p.size * (snap.mark - p.entryPrice);
    }
    return u;
  }
  /**
   * Cash as fills and booked deposits, withdrawals and funding explain it, plus unrealised PnL. Not Perpl's balance as
   * read this second: between a fill's cash and position messages that is off by the position's margin, and on
   * 2026-10-12 a $2 dip of that kind stopped Flume three times at a $1 daily limit while the account was up.
   * A move no fill explains (a deposit, a liquidation) counts once it has held CASH_SETTLE_MS (trackCash).
   */
  private equityNow(): number {
    return (this.cash.expected ?? this.venue?.account().balanceUsd ?? 0) + this.unrealized();
  }
  /** Trading PnL today: equity change minus net deposits. Fees and funding are already in equity. */
  private pnlToday(): number {
    return this.dayKey ? this.equityNow() - this.dayStartEquity - this.flows.dayIn - this.flows.dayOut : 0;
  }
  /**
   * What the loss limits see. Deposits are taken out; withdrawals are not, so an unexplained drop in the balance
   * (a liquidation or a fee Flume did not see would look the same) always counts against the limit. Fail closed:
   * pause Flume and close positions before withdrawing.
   */
  private riskPnlToday(): number {
    if (!this.dayKey) return 0;
    return this.equityNow() - this.dayStartEquity - this.flows.dayIn - this.flows.dayOutIdle + this.pairsSince(Date.parse(this.dayKey)) - this.pairsAtDayStart;
  }
  /**
   * What the limits add to equity so that a Delta Neutral pair counts by both its legs, on the account that runs it: the
   * open PnL of its legs on other venues, less that of the legs other accounts' pairs hold here. One leg alone swings
   * with the price.
   */
  private pairsOpen(): number {
    let here = 0;
    for (const sym of this.hedgedMarkets()) {
      const p = this.venue?.position(sym);
      const mark = this.deps.driver.feed.snapshot(sym)?.mark;
      if (p?.size && mark) here += p.size * (mark - p.entryPrice);
    }
    return this.plans.hedgeUnrealizedUsd() - here;
  }
  /** The same with what those legs' fills made since `from`, a leg of a pair that has ended included. */
  private pairsSince(from: number): number {
    return this.plans.hedgeBookedSince(from) - this.legFills.reduce((a, f) => a + (f.ts >= from ? f.usd : 0), 0) + this.pairsOpen();
  }
  /** The market maker's own result this session: its booked fills plus the open PnL of the markets it manages. */
  private makerPnl(): number {
    let u = 0;
    for (const sym of this.managed()) {
      const p = this.venue?.position(sym);
      const snap = this.deps.driver.feed.snapshot(sym);
      if (p && snap && p.size !== 0) u += p.size * (snap.mark - p.entryPrice);
    }
    return this.makerBooked + u;
  }
  private sessionPnl(): number {
    const s = this.session; // its startEquity has the pairs' open PnL of that moment in it
    return s ? this.equityNow() + this.pairsSince(s.startedAt) - s.startEquity - this.flows.sessionIn - this.flows.sessionOut : 0;
  }
  private lossUsedPct(): number {
    return (Math.max(0, -this.riskPnlToday()) / Math.min(this.policy.maxDailyLossUsd, config.caps?.maxDailyLossUsd ?? Infinity)) * 100;
  }
  /** What closing everything now would cost: taker fee plus half the book's spread, per market. */
  private exitCostUsd(): number {
    let c = 0;
    for (const sym of this.held()) {
      const size = this.venue?.position(sym).size ?? 0;
      const snap = this.deps.driver.feed.snapshot(sym);
      if (!size || !snap) continue;
      const half = snap.bestBid && snap.bestAsk ? ((snap.bestAsk - snap.bestBid) / 2 / snap.mark) * 1e4 : 5;
      c += (Math.abs(size) * snap.mark * ((this.spec(sym)?.takerFeeBps ?? 3.45) + half)) / 1e4;
    }
    return c;
  }

  private riskAndBooks(now: number) {
    const equity = this.equityNow();
    // Every limit below would pass: a comparison with a number that is not one is never true. Fail closed.
    if (!Number.isFinite(equity)) return void (this.status === 'quoting' && this.kill('stale_data'));
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.dayKey) {
      this.dayKey = day;
      this.dayStartEquity = equity;
      this.pairsAtDayStart = this.pairsSince(Date.parse(day));
      this.realized = this.fees = 0;
      this.flows.dayIn = this.flows.dayOut = this.flows.dayOutIdle = this.flows.dayFunding = 0;
      this.warned70 = false;
    }
    if (this.venue?.connected()) this.disconnectedAt = 0;
    else if (this.disconnectedAt && now - this.disconnectedAt > 60_000) {
      this.alert('warn', `Trading connection to ${this.venueName} has been down for over a minute. Reconnecting.`, 'push', NAG_MS);
      this.deps.notify(`Flume: trading socket down over 60 s for ${this.wallet.slice(0, 8)}`);
      this.disconnectedAt = now; // re-arm
    }

    // Stop means stop: once stopped Flume checks nothing, and an open position is the user's (the UI says so).
    if (this.status === 'quoting') {
      const used = this.lossUsedPct();
      if (used >= 100) return void this.kill('loss_limit');
      if (used >= 70 && !this.warned70) {
        this.warned70 = true;
        this.alert('warn', `Today's loss has passed 70% of your ${usd(this.policy.maxDailyLossUsd)} limit. Flume is quoting more carefully.`);
        this.deps.notify(`Flume: daily loss above 70% of limit for ${this.wallet.slice(0, 8)}`);
        for (const sym of this.policy.markets) this.rt(sym).govAsap = true;
      }
      // Equity below the margin the policy's full inventory needs: stop before Perpl's maintenance margin, which
      // sits lower at any leverage Perpl allows. Skipped while the account balance is unknown (0).
      if ((this.venue?.account().balanceUsd ?? 0) > 0 && equity < marginFloorUsd(this.policy, this.policy.markets.length)) return void this.kill('margin');
      const s = this.session;
      if (s) {
        const pnl = this.sessionPnl();
        // Like the daily limit, the stop loss does not take a withdrawal out.
        if (s.stopLossUsd != null && pnl + this.flows.sessionOut <= -s.stopLossUsd) return void this.kill('session_loss');
        if (this.winding) {
          // Winding down: done once every position is out, or at its time, when what is left closes at market.
          const flat = this.makerHeld().length === 0;
          if (flat || now >= this.winding.until) return void this.completeRun(this.winding.why, pnl);
        } else {
          const why = s.takeProfitUsd != null && pnl - this.exitCostUsd() >= s.takeProfitUsd ? 'take_profit'
            : s.runMin != null && now >= s.startedAt + s.runMin * 60_000 ? 'time'
            : s.volumeTargetUsd != null && this.makerVolume >= s.volumeTargetUsd ? 'volume' : null;
          if (why && s.cleanup === 'passive' && this.makerHeld().length) {
            const min = s.cleanupMin ?? 10;
            this.winding = { why, until: now + min * 60_000 };
            this.alert('info', `${why === 'take_profit' ? 'Take profit reached' : why === 'time' ? 'Run time is up' : 'Volume target reached'}: working the position out with reduce-only quotes for up to ${min} min, then closing what is left at market.`);
          } else if (why) return void this.completeRun(why, pnl);
        }
      }
    }

    // Markouts after each maker fill: 1, 5 and 10 s (the book reacting) and 1 and 5 min (PRD 11.4 step 7).
    // Ticks are 1 s apart, so a "1 s" markout is read 1 to 2 s after the fill.
    for (const f of this.pendingMarkouts) {
      const snap = this.deps.driver.feed.snapshot(f.sym);
      const ref = snap?.mid ?? snap?.mark;
      if (!ref) continue;
      if (f.markout1sBps == null && now >= f.ts + 1_000) f.markout1sBps = markoutBps(f.side, f.price, ref);
      if (f.markout5sBps == null && now >= f.ts + 5_000) f.markout5sBps = markoutBps(f.side, f.price, ref);
      if (f.markout10sBps == null && now >= f.ts + 10_000) f.markout10sBps = markoutBps(f.side, f.price, ref);
      if (f.markout1mBps == null && now >= f.ts + 60_000) f.markout1mBps = markoutBps(f.side, f.price, ref);
      if (f.markout5mBps == null && now >= f.ts + 300_000) {
        f.markout5mBps = markoutBps(f.side, f.price, ref);
        db.prepare('update fills set markout_1s = ?, markout_5s = ?, markout_10s = ?, markout_1m = ?, markout_5m = ? where id = ?')
          .run(f.markout1sBps, f.markout5sBps, f.markout10sBps, f.markout1mBps, f.markout5mBps, f.id);
      }
    }
    this.pendingMarkouts = this.pendingMarkouts.filter((f) => f.markout5mBps == null);

    const last = this.equity[this.equity.length - 1];
    if (!last || now - last.t >= 10_000) {
      this.equity.push({ t: now, v: equity });
      if (this.equity.length > 8_640) this.equity.shift();
    }
    if (now - this.lastPnlWrite >= 60_000) {
      this.lastPnlWrite = now;
      this.snapshot(now, equity);
    }
  }

  private snapshot(now: number, equity: number) {
    if (this.behind) return; // the last record stays the one from before the missing fills: they are read back from there
    const flat = !this.held().length;
    tryWrite(() => db.prepare('insert or replace into pnl_snapshots (user_id, ts, equity, realized, unrealized, fees, balance, flat, pairs) values (?,?,?,?,?,?,?,?,?)')
      .run(this.userId, now, equity, this.realized, this.unrealized(), this.fees, this.cash.expected ?? this.venue?.account().balanceUsd ?? null, flat ? 1 : 0, this.pairsSince(Date.parse(this.dayKey))));
  }

  // ---- what happened when nothing filled ----
  /** Fold this tick into the market's minute record; write the record when the minute turns. */
  private record(rt: MarketRt, snap: MarketSnapshot, now: number) {
    const k = Math.floor(now / 60_000);
    if (rt.min && rt.min.k !== k) this.flushMinute(rt, rt.min);
    const mid = snap.mid ?? snap.mark;
    const a = (rt.min ??= { k, o: mid, h: mid, l: mid, c: mid, hl: null, spread: 0, spreadN: 0, bid: 0, bidN: 0, ask: 0, askN: 0, both: 0, ticks: 0, why: new Map() });
    a.h = Math.max(a.h, mid);
    a.l = Math.min(a.l, mid);
    a.c = mid;
    a.hl = hlMid(rt.sym) ?? a.hl;
    if (snap.bestBid && snap.bestAsk) {
      a.spread += ((snap.bestAsk - snap.bestBid) / mid) * 1e4;
      a.spreadN++;
    }
    const bq = this.venue?.quote(rt.sym, 'bid'), aq = this.venue?.quote(rt.sym, 'ask');
    if (bq) {
      a.bid += ((mid - bq.price) / mid) * 1e4;
      a.bidN++;
    }
    if (aq) {
      a.ask += ((aq.price - mid) / mid) * 1e4;
      a.askN++;
    }
    if (bq && aq) a.both++;
    a.ticks++;
    if (rt.why) a.why.set(rt.why, (a.why.get(rt.why) ?? 0) + 1);
  }
  private flushMinute(rt: MarketRt, a: MinuteAgg) {
    rt.min = null;
    rt.bothHist.push(a.both / Math.max(1, a.ticks));
    if (rt.bothHist.length > 60) rt.bothHist.shift();
    const tape = tapeOf(this.deps.driver.feed).minutes.get(`${rt.sym}:${a.k}`);
    const why = [...a.why].sort((x, y) => y[1] - x[1])[0]?.[0] ?? null;
    const snap = this.deps.driver.feed.snapshot(rt.sym);
    insMinute.run(
      this.userId, rt.sym, a.k, a.o, a.h, a.l, a.c, tape?.hi ?? null, tape?.lo ?? null, tape?.usd ?? null, a.hl, a.spreadN ? a.spread / a.spreadN : null,
      a.bidN ? a.bid / a.bidN : null, a.askN ? a.ask / a.askN : null, a.bidN, a.askN, a.both, a.ticks,
      (this.venue?.position(rt.sym).size ?? 0) * (snap?.mark ?? 0), rt.params.regime, rt.stage, why,
    );
  }
  private quotedPct(rt: MarketRt): number | null {
    return rt.bothHist.length ? (rt.bothHist.reduce((s, x) => s + x, 0) / rt.bothHist.length) * 100 : null;
  }

  /** One plain sentence on what is keeping this market from trading, or what Flume is waiting for. */
  private whyIdle(rt: MarketRt, snap: MarketSnapshot, posUsd: number): string {
    const v = this.venue!;
    const mid = snap.mid ?? snap.mark;
    const bq = v.quote(rt.sym, 'bid'), aq = v.quote(rt.sym, 'ask');
    const word = { bid: 'Buying', ask: 'Selling' } as const;
    const sideWhy = (side: Side): string | null => {
      const b = rt.block[side];
      if (b?.startsWith('risk:')) return `${word[side]} is blocked because ${GATE_TEXT[b.slice(5) as GateReason]}.`;
      if (b === 'exit') return `Adding to the ${posUsd > 0 ? 'long' : 'short'} is stopped; Flume is working its ${usd(Math.abs(posUsd))} exit${rt.stage === 'urgent' ? ' at the best price' : ''}.`;
      if (b === 'not in policy') return `${rt.sym} is no longer in your policy; Flume only closes what it holds there.`;
      if (b === 'reflex' && rt.reflex) return `${cap(side)} pulled: ${rt.reflex.fill ? `Flume's ${side} was just taken and the taker may still be working` : rt.reflex.ref ? `the reference market just moved ${side === 'ask' ? 'up' : 'down'} and ${this.venueName} has not caught up` : rt.reflex.book ? `${this.venueName}'s book is lopsided toward ${side === 'ask' ? 'buyers' : 'sellers'}` : `Smart Traders are ${side === 'ask' ? 'buying' : 'selling'}`}.`;
      if (b === 'governor') return `The governor turned quoting off: ${rt.params.reason}`;
      if (b === 'size') return `The ${side} rounds to zero size (quote size, volume cap or inventory skew).`;
      if (rt.held[side] === 'budget') return `Waiting for request budget to move the ${side}.`;
      if (rt.held[side] === 'confirm' || rt.inflight[side]) return `Waiting for ${this.venueName} to confirm the ${side}.`;
      return null;
    };
    if (bq && aq) {
      const gap = rt.gapAlarm ? ` ${this.venueName} and the reference market disagree more than usual, so quotes are wider and smaller.` : '';
      // At the front of the book the question is how much is queued ahead; behind it, how far away it sits.
      const where = (side: Side, q: QuoteTarget): string => {
        const best = side === 'bid' ? snap.bestBid : snap.bestAsk;
        const front = best != null && (side === 'bid' ? q.price >= best : q.price <= best);
        const ahead = this.aheadUsd(snap, side, q);
        if (front) return `${side} at the best price${ahead >= 1 ? `, ${usd(ahead, 0)} queued ahead of it` : ', first in line'}`;
        return `${side} ${(Math.abs(q.price - mid) / mid * 1e4).toFixed(1)} bps ${side === 'bid' ? 'below' : 'above'} mid`;
      };
      return `Quoting both sides: ${where('bid', bq)}; ${where('ask', aq)}. Waiting for a taker.${gap}`;
    }
    const reasons = [...new Set([sideWhy('bid'), sideWhy('ask')].filter(Boolean))];
    return reasons.join(' ') || 'Placing quotes.';
  }

  // ---- decisions and alerts ----
  private logDecision(market: MarketSym, source: DecisionSource, regime: Decision['regime'], params: Record<string, unknown>, reason: string, evidence: Record<string, unknown>, llmModel: string | null, llmMs: number | null = null, llmCost: number | null = null) {
    const at = Date.now();
    const paramsHash = hashOf(params);
    const evidenceHash = hashOf(evidence);
    const r = insDecision.run(this.userId, at, market, source, regime, JSON.stringify(params), JSON.stringify(evidence), paramsHash, evidenceHash, reason, llmModel, llmMs, llmCost);
    const d: Decision = { id: Number(r.lastInsertRowid), at, market, source, regime, params, reason, paramsHash, evidenceHash, llmModel, txHash: null, onchainId: null, anchor: chainEnabled ? 'pending' : 'off' };
    if (this.m[market]) this.m[market].lastDecisionId = d.id;
    this.decisions.unshift(d);
    if (this.decisions.length > 60) this.decisions.pop();
    if (!chainEnabled) return;
    const user = (this.deps.owner ?? this.wallet) as Hex;
    if (source === 'kill') enqueue({ kind: 'kill', user, reason: KILL_CODE[params.reason as KillReason], evidenceHash }, d.id);
    else enqueue({ kind: 'decision', user, market: this.spec(market)?.marketId ?? 0, paramsHash, evidenceHash, regime: REGIME_CODE[regime] ?? 0, uri: `${config.apiPublicUrl}/api/decisions/${d.id}` }, d.id);
  }

  /**
   * Show it on the Terminal, and tell the account's owner: `list` puts it under the bell, `push` (a warning or worse,
   * unless said otherwise) also sends it to them. `quiet` is for what they have just done themselves.
   */
  private alert(severity: Alert['severity'], message: string, how: 'quiet' | 'list' | 'push' = severity === 'info' ? 'list' : 'push', everyMs = 0) {
    this.alerts.unshift({ id: `${Date.now()}-${this.alerts.length}`, at: Date.now(), severity, message });
    if (this.alerts.length > 20) this.alerts.pop();
    if (how !== 'quiet') tryWrite(() => this.deps.tell?.(severity, message, how === 'push', everyMs));
  }

  // ---- what the dashboard sees ----
  /** The Hyperliquid mid the engine would blend in, for display. */
  private hlShown(sym: MarketSym, mark: number): number | null {
    const h = hlMid(sym);
    return h != null && Math.abs(h / mark - 1) * 1e4 <= this.cfg(sym).blendMaxBps ? h : null;
  }

  /** LLM spend over 24 h from the decision log, refreshed once a minute. Null when calls ran but none reported a cost. */
  private costs(now: number): DashboardState['costs'] {
    if (now - this.costCache.at > 60_000) {
      const r = db.prepare('select count(*) n, count(llm_cost) costed, sum(llm_cost) usd from decisions where user_id = ? and at >= ? and llm_model is not null').get(this.userId, now - 86_400_000) as { n: number; costed: number; usd: number | null };
      // A total over only some of the calls would read as the whole cost: show it only when every call reported one.
      this.costCache = { at: now, usd: r.n && r.costed === r.n ? r.usd : null, calls: r.n };
    }
    return { llmUsd24h: this.costCache.usd, llmCalls24h: this.costCache.calls, nansenUsd: null, hostingUsd: null, gasUsd: null };
  }

  state(): DashboardState {
    const now = Date.now();
    const feed = this.deps.driver.feed;
    const markets: DashboardState['markets'] = {};
    let worstAge = 0;
    const planned = new Set([...this.plans.trading(), ...this.hedgedMarkets()]);
    // The markets in play (core, policy, plans, positions, the ones a screen views), not all the venue lists: a venue can
    // list hundreds, and the full list is GET /api/markets. inPolicy tells the policy's apart.
    for (const sym of this.shown(now)) {
      const snap = feed.snapshot(sym);
      const spec = this.spec(sym);
      if (!snap || !spec) continue;
      const rt = this.rt(sym);
      const pos = this.venue?.position(sym) ?? { size: 0, entryPrice: 0 };
      const age = now - snap.updatedAt;
      worstAge = Math.max(worstAge, age);
      const quoting = this.status === 'quoting';
      const ageOf = (side: Side) => (this.venue?.quote(sym, side) && rt.ackedAt[side] ? now - rt.ackedAt[side] : null);
      const aheadOf = (side: Side) => {
        const q = this.venue?.quote(sym, side);
        return q ? this.aheadUsd(snap, side, q) : null;
      };
      const day = this.day(sym, now);
      const hour = this.fills.filter((f) => f.sym === sym && f.isMaker && f.ts > now - 3_600_000);
      const marks = hour.filter((f) => f.markout1mBps != null).map((f) => f.markout1mBps!);
      markets[sym] = {
        sym, spec, mark: snap.mark, oracle: snap.oracle, mid: snap.mid, bestBid: snap.bestBid, bestAsk: snap.bestAsk,
        bids: snap.bids.slice(0, 12), asks: snap.asks.slice(0, 12), fundingRate: snap.fundingRate, dataAgeMs: age, sigma1mBps: varToBps(rt.var1m),
        quotes: { bid: this.venue?.quote(sym, 'bid') ?? null, ask: this.venue?.quote(sym, 'ask') ?? null },
        model: quoting && rt.model ? { ref: rt.model.ref, center: rt.model.center, halfBps: rt.model.halfBps, skewInvBps: rt.model.skewInvBps, skewNanBps: rt.model.skewNanBps, skewBookBps: rt.model.skewBookBps, skewTrendBps: rt.model.skewTrendBps, q: rt.model.q, blendBps: rt.model.blendBps, sizeCapUsd: rt.model.sizeCapUsd } : null, book: rt.book,
        trend5mBps: this.trendBps(rt, now, snap.mark),
        hlMid: this.hlShown(sym, snap.mark),
        position: { size: pos.size, entryPrice: pos.entryPrice, notionalUsd: pos.size * snap.mark, marginUsd: pos.marginUsd ?? null, unrealizedUsd: pos.size ? pos.size * (snap.mark - pos.entryPrice) : 0 },
        params: rt.params, paramsSource: rt.paramsSource, reflex: quoting && rt.reflex && rt.reflex.until > now ? rt.reflex : null,
        signal: this.deps.collector.kind === 'none' ? null : this.deps.collector.signal(sym), trades: this.deps.collector.latestTrades(sym, 14),
        inPolicy: this.policy.markets.includes(sym),
        holder: planned.has(sym) ? 'plan' : !pos.size ? null : this.ownSyms.has(sym) || (this.status === 'quoting' && this.policy.markets.includes(sym)) ? 'maker' : 'hand',
        stage: rt.stage, why: rt.why, quotedPct: this.quotedPct(rt), quoteAgeMs: { bid: ageOf('bid'), ask: ageOf('ask') },
        basisBps: rt.basis.n ? rt.basis.bps : null,
        aheadUsd: { bid: aheadOf('bid'), ask: aheadOf('ask') }, tape: tapeOf(feed).prints.get(sym) ?? [],
        day: { volumeUsd: day.hourlyUsd == null ? null : day.hourlyUsd * 24, changePct: day.open ? (snap.mark / day.open - 1) * 100 : null, high: day.high, low: day.low },
        openInterestUsd: snap.openInterest * snap.mark, fills1h: hour.length, markout1mBps: marks.length ? marks.reduce((a, b) => a + b, 0) / marks.length : null,
      };
    }
    const acct = this.venue?.account();
    const step = Math.max(1, Math.ceil(this.equity.length / 300));
    const decisions = this.decisions.slice(0, 40).map((d) => {
      const a = anchorOf(d.id);
      return a ? { ...d, anchor: a.status, txHash: a.tx ?? d.txHash, onchainId: a.onchainId ?? d.onchainId } : d;
    });
    // Full snapshot every second per subscriber, compressed on the socket (api.ts). Send diffs if that stops being enough.
    return {
      at: now, sim: this.deps.driver.kind === 'sim', paper: this.deps.driver.kind === 'paper', status: this.status, killReason: this.killReason,
      closing: this.status === 'quoting' ? null : this.owed === 'close' ? 'flatten' : this.owed, startedAt: this.startedAt, policy: this.policy, // owed is set for the whole of a cleanup
      account: { id: this.accountId, balanceUsd: acct?.balanceUsd ?? 0, equityUsd: this.equityNow() },
      pnl: {
        todayUsd: this.pnlToday(), realizedUsd: this.realized, unrealizedUsd: this.unrealized(), feesUsd: this.fees, lossLimitUsedPct: this.lossUsedPct(),
        depositsUsd: this.flows.dayIn + this.flows.dayOut, fundingUsd: this.flows.dayFunding,
      },
      session: this.session && {
        startedAt: this.session.startedAt, pnlUsd: this.sessionPnl(), makerPnlUsd: this.makerPnl(), stopLossUsd: this.session.stopLossUsd, takeProfitUsd: this.session.takeProfitUsd,
        endsAt: this.session.runMin != null ? this.session.startedAt + this.session.runMin * 60_000 : null, volumeUsd: this.makerVolume,
        volumeTargetUsd: this.session.volumeTargetUsd ?? null, repeat: this.session.repeat ?? 0,
      },
      lastRun: this.lastRun,
      health: {
        marketDataAgeMs: worstAge, signalAgeMs: Number.isFinite(this.deps.collector.ageMs) ? this.deps.collector.ageMs : -1, budgetRemaining: Math.floor(this.tokens),
        budgetPerMin: this.budget, venueConnected: this.venue?.connected() ?? false, llm: llmEnabled, llmFailing: llmEnabled && llmFailures >= 3, chain: chainEnabled && agentAddress !== null,
        hlAgeMs: this.deps.driver.kind === 'sim' ? -1 : hlAgeMs(),
        latencyMs: { send: this.latency.send.length ? median(this.latency.send) : null, venue: this.latency.venue.length ? median(this.latency.venue) : null },
      },
      costs: this.costs(now),
      markets, equity: this.equity.filter((_, i) => i % step === 0 || i === this.equity.length - 1), fills: this.fills.slice(0, 40), decisions, alerts: this.alerts,
      plans: this.plans.views(),
      manual: {
        ...this.manual.views(), freeUsd: this.freeUsd(),
        leverage: Object.fromEntries(this.syms().flatMap((s) => {
          const l = this.manual.leverageOf(s);
          return l ? [[s, l]] : [];
        })),
      },
    };
  }
}

const cap = (s: string) => s[0].toUpperCase() + s.slice(1);
/** Whole dollars when whole, otherwise cents: session limits and take-profit amounts are often small. */
const cents = (n: number) => usd(n, Number.isInteger(n) ? 0 : 2);
