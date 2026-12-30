// Shared domain types. The web app and the server both import these, so the
// wire format has one definition.

import type { PlanView } from './plan';
import type { AppMode, VenueId, VenueView } from './venues';

// Flume's first eleven markets (the ones Perpl listed on mainnet, 2026-10-12). Every venue now trades every market it
// lists (MarketFeed.specs); these stay the default live watch list, the simulator's markets and the on-chain policy
// bitmap's order (MARKET_BIT, by position: never reorder them).
export const CORE_MARKETS = ['BTC', 'ETH', 'SOL', 'MON', 'HYPE', 'ZEC', 'LIT', 'VVV', 'PUMP', 'NEAR', 'UNI'] as const;
/**
 * A market as Flume names it: the venue's base asset for a perp ("BTC", "kPEPE"), the same name on every venue that lists
 * it, so a Delta Neutral pair or a route can match markets across venues. Which ones exist is the venue's to say.
 */
export type MarketSym = string;
/** A plausible market name; whether the venue lists it is checked against its specs. */
export const isMarketSym = (s: unknown): s is MarketSym => typeof s === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/.test(s);
/** A stable 32-bit id for a market name (FNV-1a), for venues without numeric market ids (MarketSpec.marketId). */
export function symId(sym: MarketSym): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < sym.length; i++) h = Math.imul(h ^ sym.charCodeAt(i), 0x01000193) >>> 0;
  return h;
}
export type Side = 'bid' | 'ask';
export type Regime = 'calm' | 'active' | 'storm' | 'stale';
export type Mode = 'paused' | 'maker';
export type PresetName = 'conservative' | 'balanced' | 'active' | 'high' | 'custom';
export type AgentStatus = 'idle' | 'quoting' | 'paused' | 'killed';
export type KillReason = 'manual' | 'loss_limit' | 'stale_data' | 'order_failures' | 'key_error' | 'session_loss' | 'margin';
export type DecisionSource = 'governor' | 'fallback' | 'reflex' | 'kill';

export interface PolicyLimits {
  quoteSizeUsd: number;
  maxInventoryUsd: number;
  minHalfSpreadBps: number;
  maxDailyLossUsd: number;
  maxLeverage: number;
}

/**
 * The reference price modes that Flume's engine implements (see quotingFor and computeQuotes). mid: the venue's own mid.
 * grid: half way to the reference market (the default). blend: the reference market's share chosen. anchor: around the
 * last fill while a position is held (a grid that re-anchors on each fill). rgrid: around the position's average entry.
 * dgrid: grid, wider while short-term volatility runs above the longer-term (volatility ratio). signal: grid, leaning
 * against the 1-minute RSI.
 */
export type RefMode = 'mid' | 'grid' | 'blend' | 'anchor' | 'rgrid' | 'dgrid' | 'signal';
/** Participation presets: how big each quote may be against the market's volume. */
export type Participation = 'aggressive' | 'normal' | 'passive';

export interface Policy extends PolicyLimits {
  mode: Mode;
  markets: MarketSym[];
  preset: PresetName;
  /** Missing in policies saved before 2026-10-11, which quoted as grid with normal participation. */
  refMode?: RefMode;
  /** Blend mode only: Hyperliquid's share of the reference price, 0 to 1. */
  blendWeight?: number;
  participation?: Participation;
  /** Directional bias: leans both quotes this many bps (+ toward buying, so the book builds a long), -20..20. */
  biasBps?: number;
  /** Target net position in dollars (long positive): inventory skews toward it instead of toward flat. */
  targetUsd?: number;
  /** Anchor and RGrid: once the market has moved this many bps from the anchor, quote around the market again (soft reset). */
  resetBps?: number;
  /** Quote only inside this window each day (UTC, "HH:MM"), on these weekdays (0 Sunday); outside it, quotes are pulled. */
  schedule?: { from: string; to: string; days?: number[] } | null;
}

// PRD 5.2. Quote sizes are a tenth of max inventory: the replay's losses scaled linearly with size, so quote small
// until live markouts are positive.
export const PRESETS: Record<Exclude<PresetName, 'custom'>, PolicyLimits> = {
  conservative: { quoteSizeUsd: 25, maxInventoryUsd: 250, minHalfSpreadBps: 6, maxDailyLossUsd: 25, maxLeverage: 2 },
  balanced: { quoteSizeUsd: 50, maxInventoryUsd: 500, minHalfSpreadBps: 4, maxDailyLossUsd: 50, maxLeverage: 3 },
  active: { quoteSizeUsd: 100, maxInventoryUsd: 1000, minHalfSpreadBps: 3, maxDailyLossUsd: 100, maxLeverage: 3 },
  // Balanced sizes on a fifth of the collateral. 10x fits every market's cap on both networks (testnet SOL stops at 10x).
  high: { quoteSizeUsd: 50, maxInventoryUsd: 500, minHalfSpreadBps: 4, maxDailyLossUsd: 50, maxLeverage: 10 },
};

/** Margin the policy's full inventory ties up at its leverage. Equity below this is a margin kill (runner). */
export const marginFloorUsd = (l: PolicyLimits, markets: number) => (l.maxInventoryUsd * markets) / l.maxLeverage;

/**
 * Collateral a policy needs (FR-POL-2): the margin floor plus the whole daily loss, so the loss limit fires while
 * the margin is still intact. Perpl liquidates at its maintenance margin, which sits below the initial margin of any
 * leverage it allows, so on this budget Flume's kill always comes first (gaps aside).
 */
export const balanceNeededUsd = (l: PolicyLimits, markets: number) => marginFloorUsd(l, markets) + l.maxDailyLossUsd;

/**
 * A preset shrunk, in proportion, until the balance can carry it and it sits under the operator's caps, so any deposit
 * can start. Returns `base` itself when it already fits. Whole dollars, rounded down, never below $1.
 */
export function fitLimits(base: PolicyLimits, balanceUsd: number, markets: number, caps?: Pick<PolicyLimits, 'quoteSizeUsd' | 'maxInventoryUsd' | 'maxDailyLossUsd'> | null): PolicyLimits {
  const f = Math.max(0, Math.min(
    balanceUsd / balanceNeededUsd(base, markets),
    ...(caps ? [caps.quoteSizeUsd / base.quoteSizeUsd, caps.maxInventoryUsd / base.maxInventoryUsd, caps.maxDailyLossUsd / base.maxDailyLossUsd] : []),
  ));
  if (f >= 1) return base;
  const down = (v: number) => Math.max(1, Math.floor(v * f));
  return { ...base, quoteSizeUsd: down(base.quoteSizeUsd), maxInventoryUsd: down(base.maxInventoryUsd), maxDailyLossUsd: down(base.maxDailyLossUsd) };
}

/**
 * Sizing: commit `marginUsd` at `leverage`. A tenth of the margin is the daily loss limit; the rest carries
 * inventory at that leverage, split across markets and quoted a tenth at a time. Needs exactly `marginUsd` (rounded down).
 */
export function limitsFromMargin(marginUsd: number, leverage: number, markets: number, minHalfSpreadBps = 4): PolicyLimits {
  const maxDailyLossUsd = Math.max(1, Math.floor(marginUsd * 0.1));
  const maxInventoryUsd = Math.max(0, Math.floor(((marginUsd - maxDailyLossUsd) * leverage) / markets));
  return { quoteSizeUsd: Math.floor(maxInventoryUsd / 10), maxInventoryUsd, minHalfSpreadBps, maxDailyLossUsd, maxLeverage: leverage };
}

// PRD 10.4 output schema. Snake case on purpose: this is the object that gets
// hashed and anchored on-chain, and the LLM is prompted with the same keys.
export interface GovernorParams {
  market: MarketSym;
  enabled: boolean;
  spread_mult: number;
  skew_bias_bps: number;
  size_mult: number;
  max_inventory_usd: number;
  ttl_min: number;
  regime: Regime;
  reason: string;
}

export interface MarketSpec {
  sym: MarketSym;
  marketId: number;
  priceTick: number;
  sizeStep: number;
  makerFeeBps: number;
  takerFeeBps: number;
  maxLeverage: number;
  /** The leverage at which Perpl liquidates (its maintenance margin, as leverage): 25 means 4% of the notional. */
  maintLeverage?: number;
  /** Seconds between funding payments; `fundingRate` is per this interval. Perpl's is 2580 (43 minutes). */
  fundingIntervalSec?: number;
  /**
   * The smallest order the venue takes, in USD (Hyperliquid, Paradex and Lighter: $10). Below it the venue rejects the
   * order, and three rejections in a row would kill the market maker, so nothing smaller is ever sent. Absent: no minimum.
   */
  minNotionalUsd?: number;
}

export interface BookLevel {
  price: number;
  size: number;
}

export interface SmartTrade {
  hash: string;
  sym: MarketSym;
  action: string; // Nansen: Open | Add | Reduce | Close (read with side). Simulator: "Buy - Open Long"
  side: 'Long' | 'Short';
  valueUsd: number;
  priceUsd: number;
  amount: number;
  type: string; // Market | Limit
  trader: string;
  label: string;
  ts: number; // block timestamp, ms
  fetchedAt: number;
}

export interface WindowSignal {
  netUsd: number;
  grossUsd: number;
  imbalance: number; // -1..1
  z: number;
  n: number;
}

export interface MarketSignal {
  sym: MarketSym;
  at: number;
  stale: boolean;
  S: number;
  w5: WindowSignal;
  w15: WindowSignal;
  w60: WindowSignal;
}

export interface QuoteTarget {
  price: number;
  size: number;
}

export interface ReflexState {
  side: Side; // the side smart money is hitting, i.e. the side Flume protects
  action: 'pull' | 'widen';
  until: number;
  z: number;
  triggerHashes: string[];
  /** Perpl's own order book triggered it, not smart-money flow. */
  book?: boolean;
  /** A move in the reference price (Hyperliquid's mid) triggered it. */
  ref?: boolean;
  /** One of Flume's own quotes was just taken (a fill that grew the position). */
  fill?: boolean;
  /** A pull that ran out and stepped down to a widen before letting go. */
  released?: boolean;
}

export interface Fill {
  id: string;
  sym: MarketSym;
  side: Side;
  price: number;
  size: number;
  feeUsd: number;
  isMaker: boolean;
  ts: number;
  regime: Regime;
  markout1sBps: number | null;
  markout5sBps: number | null;
  markout10sBps: number | null;
  markout1mBps: number | null;
  markout5mBps: number | null;
  /** PnL this fill closed, before its fee. Null when the fill opened or added to the position. */
  realizedUsd: number | null;
  /** Not one of Flume's orders: a trade the user placed on Perpl by hand. Counted for risk, left out of Flume's results. */
  external?: boolean;
}

/** Monad anchoring of a decision: off (no registry), pending (queued or sent, no receipt yet), confirmed, failed. */
export type AnchorStatus = 'off' | 'pending' | 'confirmed' | 'failed';

export interface Decision {
  id: number;
  at: number;
  market: MarketSym;
  source: DecisionSource;
  regime: Regime | 'reflex' | 'killed';
  params: Record<string, unknown>;
  reason: string;
  paramsHash: string;
  evidenceHash: string;
  llmModel: string | null;
  txHash: string | null;
  onchainId: number | null;
  anchor: AnchorStatus;
}

export interface DecisionRecord extends Decision {
  wallet: string;
  evidence: Record<string, unknown>;
}

export interface MarketState {
  sym: MarketSym;
  spec: MarketSpec;
  mark: number;
  oracle: number;
  mid: number | null;
  bestBid: number | null;
  bestAsk: number | null;
  bids: BookLevel[];
  asks: BookLevel[];
  fundingRate: number;
  dataAgeMs: number;
  sigma1mBps: number;
  quotes: { bid: QuoteTarget | null; ask: QuoteTarget | null };
  model: { ref: number; center: number; halfBps: number; skewInvBps: number; skewNanBps: number; skewBookBps: number; skewTrendBps: number; q: number; blendBps: number; sizeCapUsd: number | null } | null;
  /** Signed move of the mark over the last five minutes, in bps. */
  trend5mBps: number;
  /** Hyperliquid mid for the blended reference, null when off, stale or too far from Perpl to trust. */
  hlMid: number | null;
  /** Smoothed top-5-level size imbalance of Perpl's book, -1 (asks) to +1 (bids), Flume's own quotes excluded. */
  book: number;
  /** marginUsd: the collateral Perpl holds for the position; null until it reports one, and on simulated venues. */
  position: { size: number; entryPrice: number; notionalUsd: number; marginUsd: number | null; unrealizedUsd: number };
  params: GovernorParams;
  paramsSource: DecisionSource;
  reflex: ReflexState | null;
  signal: MarketSignal | null;
  trades: SmartTrade[];
  /** False for a market dropped from the policy that still holds a position: Flume only works the exit there. */
  inPolicy: boolean;
  /** Who holds this market's position: the market maker, a running plan, or the user by hand (Trade tab or Perpl). Null when flat. */
  holder: 'maker' | 'plan' | 'hand' | null;
  stage: 'normal' | 'reduce' | 'urgent';
  /** One plain sentence: what is keeping Flume from trading, or what it is waiting for. */
  why: string;
  /** Share of the last hour with both quotes resting. Null before the first full minute. */
  quotedPct: number | null;
  /** How long each resting quote has stood since Perpl last confirmed it. */
  quoteAgeMs: { bid: number | null; ask: number | null };
  /** Usual Perpl premium over Hyperliquid, learned live; the blend leans toward Hyperliquid plus this. */
  basisBps: number | null;
  /** USD resting ahead of each of Flume's quotes in line: better prices plus the rest of its own level. Null without a quote. */
  aheadUsd: { bid: number | null; ask: number | null };
  /** The last real prints in this market, newest first. */
  tape: TapePrint[];
  /** 24-hour figures from the candles: traded notional (null where the feed reports none), change from the open, high and low. */
  day: { volumeUsd: number | null; changePct: number | null; high: number | null; low: number | null };
  openInterestUsd: number;
  /** Flume's own maker fills here in the last hour, and their average 1-minute markout where known. */
  fills1h: number;
  markout1mBps: number | null;
}

export interface TapePrint {
  price: number;
  size: number;
  /** The taker's side. */
  side: 'buy' | 'sell';
  ts: number;
}

export interface Alert {
  id: string;
  at: number;
  severity: 'info' | 'warn' | 'critical';
  message: string;
}

/** An alert in the list behind the bell: kept on the server, from any of the user's accounts. */
export interface AlertView {
  id: number;
  at: number;
  severity: Alert['severity'];
  message: string;
  /** Worth finding the user for: it also goes to their Telegram and browser. */
  push: boolean;
  venue: VenueId;
  mode: AppMode;
}
export interface AlertFeed {
  alerts: AlertView[];
  /** The newest one the user has seen. */
  seen: number;
  /** off: this server has no bot. */
  telegram: 'off' | 'unlinked' | 'linked';
}

export interface DashboardState {
  at: number;
  sim: boolean;
  /** Real Perpl market data, simulated orders. */
  paper: boolean;
  status: AgentStatus;
  killReason: KillReason | null;
  /** Cleanup still owed to Perpl after a stop ('cancel') or a kill or take profit ('flatten'). Null while quoting. */
  closing: 'cancel' | 'flatten' | null;
  startedAt: number | null;
  policy: Policy;
  account: { id: number; balanceUsd: number; equityUsd: number };
  /**
   * todayUsd is trading PnL: equity change since the start of the UTC day minus net deposits. Fees and funding are
   * already inside equity and are not taken off again. realized and fees cover Flume's own fills only.
   */
  pnl: { todayUsd: number; realizedUsd: number; unrealizedUsd: number; feesUsd: number; lossLimitUsedPct: number; depositsUsd: number; fundingUsd: number };
  /**
   * Since the last Start: per-run stop loss and take profit, on top of the daily loss limit. pnlUsd is the whole
   * account's equity change since Start (what the session stop and target watch), plans included; makerPnlUsd is the
   * market maker's own fills and the open PnL of its markets only.
   */
  session: {
    startedAt: number; pnlUsd: number; makerPnlUsd: number; stopLossUsd: number | null; takeProfitUsd: number | null;
    /** When the run ends on its own, by its time or its volume target; null for either: until stopped. */
    endsAt: number | null;
    /** The market maker's own traded notional this run, and the target that ends it. */
    volumeUsd: number;
    volumeTargetUsd: number | null;
    /** Runs that follow this one once it ends on its own. */
    repeat: number;
  } | null;
  /** The last market maker run that ended (Stop, Kill or take profit) since the server started: its window, why it ended and the maker's own PnL. */
  lastRun: { startedAt: number; endedAt: number; why: string; pnlUsd: number } | null;
  health: {
    marketDataAgeMs: number; signalAgeMs: number; budgetRemaining: number; budgetPerMin: number; venueConnected: boolean; llm: boolean; llmFailing: boolean; chain: boolean;
    /** Age of the last Hyperliquid frame (mids and the live smart-money tape), -1 when it is off. */
    hlAgeMs: number;
    /** Median over the last 100 requests: market data to request sent, and to Perpl confirming the change. */
    latencyMs: { send: number | null; venue: number | null };
  };
  /** What running Flume costs. Null means not recorded, never zero. */
  costs: { llmUsd24h: number | null; llmCalls24h: number; nansenUsd: null; hostingUsd: null; gasUsd: null };
  markets: Partial<Record<MarketSym, MarketState>>;
  equity: { t: number; v: number }[];
  fills: Fill[];
  decisions: Decision[];
  alerts: Alert[];
  /** Agentic Trade and TWAP plans: the running ones and the last few that ended. */
  plans: PlanView[];
  /** Orders the user placed by hand from the Trade tab, still working, and their latest fills. */
  manual: {
    orders: ManualOrderView[]; fills: Fill[]; /** Collateral a new hand-placed order can use, as the server checks it. */ freeUsd: number;
    /** The leverage the Trade tab last sent for each market: a hand position's leverage until the venue reports its margin. */
    leverage: Partial<Record<MarketSym, number>>;
  };
}

/** How a hand-placed order works: at the market (IOC), a limit that rests (post-only) or takes at once (IOC), or waits for a trigger. */
/**
 * market, limit, stop (a stop-market, or a stop-limit with a limit price), trailing (a reduce-only stop that follows the
 * price at a distance and Flume sends when it retraces) and iceberg (a large limit shown a clip at a time, Flume posting
 * the next clip as each fills).
 */
export type ManualKind = 'market' | 'limit' | 'stop' | 'trailing' | 'iceberg';
/**
 * How long a limit works: post (rests only, never takes), gtc (takes what it can, rests the rest), ioc (takes what it
 * can, drops the rest), fok (all at once or nothing: Flume checks the book holds the whole size first, then sends IOC),
 * gtd (as gtc, cancelled at expiresAt).
 */
export type ManualTif = 'post' | 'gtc' | 'ioc' | 'fok' | 'gtd';
/** Why the order exists: the entry itself, or the take profit / stop loss placed with it. */
export type ManualRole = 'entry' | 'tp' | 'sl' | 'close';

export interface ManualOrderView {
  key: string;
  sym: MarketSym;
  side: Side;
  kind: ManualKind;
  role: ManualRole;
  size: number;
  /** Limit price; null for a market order and a stop that goes in at the market. */
  price: number | null;
  /** Mark price that sends a stop, take profit or stop loss to the book. */
  triggerPrice: number | null;
  reduceOnly: boolean;
  leverage: number;
  placedAt: number;
  /** How long a limit works (ManualTif). */
  tif?: ManualTif | null;
  /** gtd: when Flume cancels it. */
  expiresAt?: number | null;
  /** The direction the trigger fires in (stops, take profits, stop losses), to place the order again on an amend. */
  when?: 'gte' | 'lte' | null;
  /** Flume works this order itself (trailing, iceberg): no single venue order stands for it. */
  managed?: boolean;
  /** iceberg: the whole size (size is the clip shown), how much has filled, and the clip working on the venue now. */
  total?: number | null;
  filled?: number | null;
  child?: string | null;
  /** iceberg: what had filled when the working clip went in (a clip gone with nothing more filled was refused or cancelled). */
  clipStart?: number | null;
  /** A resting entry's take profit and stop loss (one-triggers-other): placed for what filled once the entry is done. */
  then?: { tpPrice: number | null; slPrice: number | null } | null;
  /** trailing: the distance in percent, the price it starts following from, and the best mark since it started. */
  callbackPct?: number | null;
  activationPrice?: number | null;
  extreme?: number | null;
}

export const REGIME_CODE: Record<string, number> = { calm: 0, active: 1, storm: 2, stale: 3, reflex: 4 };
// The registry knows codes 0-4; the session stop loss and the margin floor are loss limits too.
export const KILL_CODE: Record<KillReason, number> = { manual: 0, loss_limit: 1, stale_data: 2, order_failures: 3, key_error: 4, session_loss: 1, margin: 1 };
/** On-chain policy bits: the core markets only, by position (the registry's uint32). Other markets have none. */
export const MARKET_BIT: Readonly<Record<string, number>> = Object.fromEntries(CORE_MARKETS.map((m, i) => [m, i]));

// Human-readable ABI of MondayRegistry (PRD 13.1). Each app runs it through viem's parseAbi.
export const REGISTRY_ABI = [
  'struct Policy { bytes32 policyHash; uint32 marketsBitmap; uint64 maxInventoryUsd; uint64 maxDailyLossUsd; uint16 maxLeverageX100; uint8 mode; uint64 updatedAt; }',
  'function setPolicy(Policy p)',
  'function authorizeAgent(address agent)',
  'function revokeAgent()',
  'function logDecision(address user, uint32 market, bytes32 paramsHash, bytes32 evidenceHash, uint8 regime, string uri)',
  'function logKill(address user, uint8 reason, bytes32 evidenceHash)',
  'function policyOf(address user) view returns (Policy)',
  'function agentOf(address user) view returns (address)',
  'function decisionCount(address user) view returns (uint256)',
  'event PolicySet(address indexed user, bytes32 policyHash, uint32 marketsBitmap, uint64 maxInventoryUsd, uint64 maxDailyLossUsd, uint16 maxLeverageX100, uint8 mode)',
  'event AgentAuthorized(address indexed user, address indexed agent)',
  'event DecisionLogged(address indexed user, uint32 indexed market, uint256 indexed decisionId, bytes32 paramsHash, bytes32 evidenceHash, uint8 regime, string uri)',
  'event KillLogged(address indexed user, uint8 reason, bytes32 evidenceHash)',
] as const;

// ---- evidence: the Smart Trader study that decides the lean (PRD 19) ----
export interface EventStudy {
  sym: MarketSym;
  samples: number;
  /** Spearman correlation of the z-score over `window` minutes against the forward return over `horizon` minutes. */
  grid: { window: number; horizon: number; rho: number; lo: number; hi: number; n: number }[];
  /** 15-minute z-score deciles against the next 15 minutes of return. */
  deciles: { decile: number; meanZ: number; meanRetBps: number; n: number }[];
  hit: { n: number; rate: number };
  skewEnabled: boolean;
}

export interface ReplayArm {
  pnlUsd: number;
  feesUsd: number;
  fills: number;
  markout1mBps: number;
  markout5mBps: number;
  adverseUsd: number;
  inventoryStdUsd: number;
  maxDrawdownUsd: number;
  quotedPct: number;
  curve: { t: number; v: number }[];
}

export interface Replay {
  sym: MarketSym;
  from: number;
  to: number;
  naive: ReplayArm;
  monday: ReplayArm;
  reflexPulls: number;
}

export interface Evidence {
  at: number;
  synthetic: boolean;
  smartMoneySource: string;
  priceSource: string;
  lagMs: number;
  policy: PolicyLimits;
  studies: Partial<Record<MarketSym, EventStudy>>;
  replays: Partial<Record<MarketSym, Replay>>;
}

export interface AppConfig {
  sim: boolean;
  /** Real market data, simulated orders: demo accounts on real prices. */
  paper: boolean;
  network: 'testnet' | 'mainnet';
  networkName: string;
  /** Mainnet with the live venue: real orders, real collateral. */
  realFunds: boolean;
  /** Agentic Trade and TWAP can start: always off real funds, on real funds once the operator turns them on. */
  plansLive: boolean;
  /** Delta Neutral can start: always off real funds, on real funds once the operator turns it on, apart from the others. */
  neutralLive: boolean;
  /** Operator ceilings on policies while real funds are at stake. */
  caps: Pick<PolicyLimits, 'quoteSizeUsd' | 'maxInventoryUsd' | 'maxDailyLossUsd'> | null;
  smartMoney: 'nansen' | 'sim' | 'none';
  chainId: number;
  registry: string | null;
  agentAddress: string | null;
  explorerUrl: string;
  minDepositUsd: number;
  llm: boolean;
  /** The markets of the venue the request named (the default venue when it named none). */
  specs: Partial<Record<MarketSym, MarketSpec>>;
  /** The venue `specs` and `minDepositUsd` describe. */
  venue: VenueId;
  /** Every venue Flume knows, and whether this server can open it in `mode`. */
  venues: VenueView[];
  /** The mode this answer describes (the tab's), the modes this server runs, and the one it booted in. */
  mode: AppMode;
  modes: AppMode[];
  baseMode: AppMode;
}

export interface Me {
  wallet: string;
  demo: boolean;
  accountId: number | null;
  hasKey: boolean;
  keyStatus: string | null;
  policy: Policy | null;
  policyHash: string | null;
  policyTx: string | null;
  /** A changed policy is waiting for the wallet-signed Monad transaction. */
  policyPending: boolean;
  status: AgentStatus;
  /** Markets the market maker holds, which a plan cannot trade: none once a kill has closed everything. */
  makerMarkets: MarketSym[];
  /** The venue every field above describes: the one the tab is showing. */
  venue: VenueId;
  /** The mode the tab is showing. */
  mode: AppMode;
  /** Which of the user's accounts on that venue: 0 is the first. */
  slot: number;
  /** Its label, or null. */
  label: string | null;
}
