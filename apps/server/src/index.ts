// Boot. One process hosts the collector, the runners and the API.
// The PRD splits these into three services. Split when one box is not enough.

import { DEFAULT_VENUE, PRESETS, VENUES, isVenueId, type AppMode, type MarketSym, type Policy, type VenueId } from '@monday/core';
import { ledgerOf, leftOnRealFunds, legsOn, modeOfLedger, standDown, stillHere, venueAccount, venueAccountsOf, venuesAtWork, type VenueAccountRow } from './accounts';
import { sendTelegram, tell } from './alerts';
import { VenueHedge } from './hedge/venue';
import { buildApi } from './api';
import { chainEnabled, queueDepth, resumeChainLog, verifyRpc } from './chain';
import { Collector } from './collector';
import { config } from './config';
import { db, simStore, tryWrite, unseal, upsertUser } from './db';
import { computeEvidence, evidence, evidenceIncomplete, nansenK } from './evidence';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { hlAgeMs, startHyperliquid } from './hyperliquid';
import { llmEnabled } from './governor';
import { Runner } from './runner';
import { SimWorld } from './venue/sim';
import type { VenueDriver, VenueFill } from './venue/types';
import { openBase, openTestnet, venueViews, type Desks, type Drivers } from './venues';

// Simulated accounts keep their balance and positions in SQLite, so a restart does not reset them to $1,000.
const world = config.venue === 'sim' ? new SimWorld(undefined, simStore) : null;
// Demo accounts and the quoting house account exist wherever orders are simulated.
const simulatedOrders = config.venue !== 'live';
const collector = new Collector(world);
// Anything that touches the chain must be on the chain NETWORK names.
if (!world || chainEnabled) await verifyRpc();
// Every venue this server trades: the default venue (Hyperliquid; the simulator stands in for it on VENUE=sim), which
// must open, and the venues VENUES switches on that have an adapter.
const drivers = await openBase(world, config.venues, simStore, config.venue === 'live', config.network);
/** The default venue's driver: the house account quotes on it, and the landing's preview and the evidence study read it. */
const driver: VenueDriver = drivers.get(DEFAULT_VENUE)!;
// Each mode's venues. Testnet beside paper (TESTNET_MODE) opens in the background: it never holds up the paper server.
const desks: Desks = new Map<AppMode, Drivers>([
  [config.baseMode, drivers],
  ...(config.modes.includes('testnet') && config.baseMode !== 'testnet' ? [['testnet', openTestnet(config.venues, simStore)] as [AppMode, Drivers]] : []),
]);
// A real-funds account on a venue this boot could not open, with quotes that may still rest there, cleanup owed, a plan
// running or the second leg of one, would be left with nobody watching it. Fail closed, as a default-venue outage at boot
// does: the restart tries again. (Paper orders rest nowhere, and testnet money is not real, so those boot regardless.)
const unwatched = venuesAtWork().filter((r) => isVenueId(r.venue) && !desks.get(r.mode)?.has(r.venue)).map((r) => r.venue);
if (unwatched.length) {
  throw new Error(`Cannot watch running accounts on ${unwatched.map((v) => VENUES[v].name).join(', ')}: ${unwatched.length > 1 ? 'these venues are' : 'this venue is'} not open (check VENUES and the network, then restart).`);
}
// The same for the accounts of a real-funds server that ran here before this one: they are in a database this one does not open.
const left = config.realFunds || config.leaveRealFunds ? [] : leftOnRealFunds(config.realFundsPath);
if (left.length) {
  throw new Error(`Real-funds accounts on ${left.map((v) => VENUES[v].name).join(', ')} still have a market maker, a plan, a hand order Flume works itself or a Kill unfinished in ${config.realFundsPath}, and this server does not trade real funds. Finish or stop them on the real-funds server first, or set LEAVE_REAL_FUNDS=yes if that server still runs beside this one or they are looked after some other way.`);
}
for (const ledger of standDown()) {
  tell(ledger, 'warn', 'Flume was away for over an hour, so it opens nothing new by itself: the market maker is stopped, TWAPs are paused, Agentic Trade, Delta Neutral and Liquidity Bots take on nothing more, icebergs show no further clip, and a Kill that had not finished only cancels Flume\'s own orders. Plans still watch the positions they hold. Check what is open, then start again what you still want.', true);
}
stillHere();
setInterval(() => tryWrite(() => stillHere()), 60_000).unref();

/** To the operator's own chat; an account's owner hears through `tell` (alerts.ts). */
const notify = (text: string) => void sendTelegram(config.telegram.chatId, text);

const runners = new Map<number, Runner>();
const HOUSE_WALLET = '0x00000000000000000000000000000000000da7a0';
let house: Runner | null = null;

// Every runner costs the one event loop work every second, and a simulated account is free to open, so simulated servers
// hold only so many. ponytail: a fixed number, sized for all of them quoting; split the runners into workers to raise it.
const MAX_SIMULATED = 200;
/** A simulated account nobody has looked at for `ms`, with no plan or hand-placed order of its own (Flume works icebergs and trailing stops itself) and no leg of another account's pair on it. */
const unseen = (ledger: number, r: Runner, ms: number) =>
  Date.now() - r.lastSeenAt > ms && modeOfLedger(ledger) === 'paper' && !r.plans.running().length && !r.manual.active() && !r.hedgedMarkets().length;
/** Room for one more simulated account: when full, the idle one unseen longest gives way (its next visit brings it back). */
function hasRoom(): boolean {
  if (runners.size < MAX_SIMULATED) return true;
  const idle = [...runners].filter(([l, r]) => r.status !== 'quoting' && !r.owes && unseen(l, r, 60_000)).sort((a, b) => a[1].lastSeenAt - b[1].lastSeenAt)[0];
  if (idle) dropRunner(idle[0]);
  return idle !== undefined;
}

/**
 * A runner exists once an account has an active key. Without a market-maker policy it quotes nothing (and cannot be
 * started), but it carries the account's Agentic Trade and TWAP plans.
 *
 * Runners are keyed by ledger (accounts.ts): each venue account (one venue, one mode) has its own, and runs on its
 * venue's driver.
 */
const NO_MAKER: Policy = { mode: 'paused', markets: [], preset: 'conservative', ...PRESETS.conservative };
function runnerFor(ledger: number): Runner | null {
  const hit = runners.get(ledger);
  if (hit) return hit;
  const r = venueRunner(ledger);
  if (r) runners.set(ledger, r);
  return r;
}
function venueRunner(ledger: number): Runner | null {
  const a = venueAccount(ledger);
  const d = a && a.status === 'active' ? desks.get(a.mode)?.get(a.venue) : undefined;
  if (!a || !d) return null; // no key, or a venue this server does not open
  if (a.mode === 'paper' && !hasRoom()) return null;
  const p = db.prepare('select json from policies where user_id = ?').get(ledger) as { json: string | null } | undefined;
  const owner = (db.prepare('select wallet from users where id = ?').get(a.user_id) as { wallet: string } | undefined)?.wallet;
  return new Runner(ledger, a.wallet, a.account_id, p?.json ? (JSON.parse(p.json) as Policy) : NO_MAKER, {
    // A simulated account is anyone's to open and stop again: its owner is told, the operator's chat is not.
    driver: d, collector, k: nansenK, notify: a.mode === 'paper' ? () => {} : notify, owner, tell: (...a) => tell(ledger, ...a), hedge: (venue) => hedgeOf(ledger, venue), hedged: () => legsOn(a.user_id, a.venue, a.mode, a.slot),
    legFill: (f, reduces) => legFill(a, f, reduces), endPairs: () => void (a.slot === 0 && booksBeside(a).forEach((b) => b.onKill(a.venue))),
    creds: () => ({ wallet: a.wallet, accountId: a.account_id, slot: a.slot, ...(JSON.parse(unseal(a)) as { token: string; secret: string }) }),
  });
}
/**
 * A Delta Neutral pair's hedge leg: the same user's first account on `venue`, in the same mode as the pair's account, traded
 * through that account's own runner and session (hedge/venue.ts). Null without a connected account there.
 */
const hedges = new Map<string, { runner: Runner; hedge: VenueHedge }>();
function hedgeOf(ledger: number, venue: VenueId): VenueHedge | null {
  const a = venueAccount(ledger);
  const other = a ? ledgerOf(a.user_id, venue, a.mode) : null;
  const r = other != null && other !== ledger ? runnerFor(other) : null;
  if (!r) return null;
  const key = `${ledger}:${venue}`;
  const hit = hedges.get(key);
  if (hit?.runner === r) return hit.hedge;
  const hedge = new VenueHedge(r, a!.mode === 'paper');
  hedges.set(key, { runner: r, hedge });
  return hedge;
}

/** The plans of the same user's other accounts in the same mode: a pair there may have its second leg on account `a`. */
const booksBeside = (a: VenueAccountRow) =>
  venueAccountsOf(a.user_id, a.mode).flatMap((x) => (x.ledger !== a.ledger && runners.get(x.ledger)?.plans) || []);
/** A fill of a pair's leg on account `a`: the running pair's, else (one that lands late) the last one's there. */
function legFill(a: VenueAccountRow, f: VenueFill, reduces: boolean) {
  const books = booksBeside(a);
  for (const live of [true, false]) if (books.some((b) => b.onHedgeFill(a.venue, f, reduces, live))) return;
}

function dropRunner(ledger: number) {
  runners.get(ledger)?.dispose();
  runners.delete(ledger);
}

// Nansen is called only while some Flume quotes: it is the one signal that costs credits, and nothing else reads it.
collector.pauseWhen(() => house?.status !== 'quoting' && ![...runners.values()].some((r) => r.status === 'quoting'));
await collector.start();
if (!world) startHyperliquid((t) => collector.onHyperliquidTrade(t)); // mids for the blend, and the smart-money tape
// A stalled event loop misses the venues' pings and drops their trading sockets. Say so when it happens.
const loopLag = monitorEventLoopDelay({ resolution: 50 });
loopLag.enable();
setInterval(() => {
  const maxMs = loopLag.max / 1e6;
  if (maxMs > 1_000) console.error(JSON.stringify({ service: 'monday', event: 'event_loop_stall', maxMs: Math.round(maxMs) }));
  loopLag.reset();
}, 30_000).unref();

if (simulatedOrders) {
  // The house account quotes from boot so the landing page shows a live agent (on the real book in paper mode).
  const uid = upsertUser(HOUSE_WALLET);
  const policy: Policy = { mode: 'maker', markets: ['BTC', 'ETH', 'SOL'] as MarketSym[], preset: 'balanced', ...PRESETS.balanced };
  house = new Runner(uid, HOUSE_WALLET, 1, policy, { driver, collector, k: nansenK, notify, creds: () => ({ wallet: HOUSE_WALLET, accountId: 1, token: 'house', secret: 'house' }) });
  await house.start();
} else {
  // Live: an idle runner still assembles book and signal for the public preview; it never trades.
  const policy: Policy = { mode: 'paused', markets: ['BTC', 'ETH', 'SOL'] as MarketSym[], preset: 'balanced', ...PRESETS.balanced };
  house = new Runner(0, HOUSE_WALLET, 0, policy, { driver, collector, k: nansenK, notify, creds: () => { throw new Error('preview runner has no credentials'); } });
}

// Never leave quotes resting on a book nobody is watching: on a stop or a crash, cancel first, then exit. Installed
// before any agent resumes, so a signal during boot cancels too. Run real funds with `npm start`, not a watcher:
// `tsx watch` force-kills 5 s after its SIGTERM, which can cut a cancel short.
let ticker: ReturnType<typeof setInterval> | undefined;
let stopping = false;
function stop(code: number) {
  if (stopping) return;
  stopping = true;
  clearInterval(ticker);
  setTimeout(() => process.exit(code), 10_000).unref(); // a cancel waits for in-flight requests, which end within Perpl's order TTL
  void Promise.allSettled([...runners.values(), ...(house ? [house] : [])].map((r) => r.shutdown())).then(() => process.exit(code));
}
// SIGHUP: the terminal running the server was closed (or the app hosting it quit). Cancel first then too.
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => stop(0));
process.on('uncaughtException', (e) => {
  console.error(JSON.stringify({ service: 'monday', event: 'crash', error: e.stack ?? String(e) }));
  stop(1);
});
// A stray rejection (an RPC read, a fetch) is logged, not a reason to drop every runner's book.
process.on('unhandledRejection', (e) => console.error(JSON.stringify({ service: 'monday', event: 'unhandled_rejection', error: e instanceof Error ? e.stack : String(e) })));

// Agents that were quoting when the process last stopped, unless that was long ago (standDown): creating the runner is
// enough. Its tick resumes it (reconcile, then quote) and keeps retrying every 10 s while Perpl is unreachable, until it
// works or the user stops it.
for (const a of db.prepare("select user_id from agents where status = 'quoting'").all() as { user_id: number }[]) runnerFor(a.user_id);
// A kill or pause whose cancel or flatten never reached Perpl is still owed: finish it, whatever the restart interrupted.
for (const a of db.prepare("select user_id from agents where owed is not null and status != 'quoting'").all() as { user_id: number }[]) {
  void runnerFor(a.user_id)?.resumeCleanup();
}
// Running plans pick up where they were: the runner reconnects and each plan checks its orders and position.
for (const p of db.prepare("select distinct user_id from plans where status != 'done'").all() as { user_id: number }[]) runnerFor(p.user_id);
// Hand orders too: a trailing stop follows the price, and an iceberg shows its next clip, only while its runner ticks.
for (const o of db.prepare('select distinct user_id from manual_orders').all() as { user_id: number }[]) runnerFor(o.user_id);
resumeChainLog();

// Request and minute records are for tracing and replay, alerts for catching up; two weeks is plenty.
const prune = () => {
  const cut = Date.now() - 14 * 86_400_000;
  db.prepare('delete from quote_events where sent_at < ?').run(cut);
  db.prepare('delete from market_minutes where minute < ?').run(Math.floor(cut / 60_000));
  db.prepare('delete from alerts where at < ?').run(cut);
};
prune();
setInterval(prune, 6 * 3_600_000).unref();

// One runner's bug must not stop the others. A quoting runner whose tick throws is killed: fail closed.
ticker = setInterval(() => {
  for (const r of [house, ...runners.values()]) {
    try {
      r?.tick();
    } catch (e) {
      console.error(JSON.stringify({ service: 'runner', user: r?.userId, event: 'tick_failed', error: e instanceof Error ? e.stack : String(e) }));
      if (r?.status === 'quoting') void r.kill('order_failures').catch(() => {});
    }
  }
}, 1000);

// Demo runners live in memory; evict the ones nobody has looked at for an hour. Never a testnet account's: its orders
// are real ones on the venue, and dropping the runner would leave them unwatched. One that still quotes is stopped first
// and leaves at the next sweep: dropped as it is, it would stay stored as quoting and every boot would start it again.
setInterval(() => {
  if (!simulatedOrders) return;
  for (const [uid, r] of runners) {
    if (!unseen(uid, r, 3_600_000)) continue;
    if (r.status === 'quoting') void r.pause().then(() => tell(uid, 'info', 'Market maker stopped: nobody opened this simulated account for an hour. Start it again from Setup.', false));
    else dropRunner(uid);
  }
}, 60_000).unref();

// Hourly; five minutes after a run that failed or had to keep an older study for a market. One run at a time: an hourly
// run landing on a retry would otherwise double the requests Perpl is already refusing.
let evidenceRunning = false;
const refreshEvidence = (): void => {
  if (evidenceRunning) return;
  evidenceRunning = true;
  void computeEvidence(driver, collector)
    .then(() => evidenceIncomplete() && setTimeout(refreshEvidence, 5 * 60_000).unref())
    .catch((e) => {
      console.error(JSON.stringify({ service: 'evidence', event: 'failed', error: String(e) }));
      setTimeout(refreshEvidence, 5 * 60_000).unref();
    })
    .finally(() => (evidenceRunning = false));
};
setTimeout(refreshEvidence, world ? 50 : 20_000);
setInterval(refreshEvidence, 3_600_000).unref();

const app = await buildApi({
  driver, desks, world, house: () => house, runnerFor, dropRunner,
  health: () => ({
    ok: true, at: Date.now(), network: config.network, realFunds: config.realFunds, venue: driver.kind, venues: venueViews(drivers).filter((v) => v.enabled).map((v) => v.id), smartMoney: collector.kind, signalAgeMs: Number.isFinite(collector.ageMs) ? collector.ageMs : null, signalStale: collector.stale, smartMoneyLive: collector.liveSeen,
    collectorError: collector.lastError, hyperliquidAgeMs: world ? null : hlAgeMs(), marketDataAgeMs: Date.now() - (driver.feed.snapshot('BTC')?.updatedAt ?? 0), runners: runners.size, llm: llmEnabled,
    chainLog: chainEnabled, chainQueue: queueDepth(), evidenceAt: evidence()?.at ?? null,
  }),
});
await app.listen({ port: config.port, host: '0.0.0.0' });
// On a VPS nobody watches the terminal: a start you did not cause is a crash or a reboot, and agents that were quoting resume.
notify(`Flume server started on ${config.networkName}${config.realFunds ? ' with real funds' : ''}. Agents that were quoting resume.`);
console.log(JSON.stringify({ service: 'monday', event: 'listening', port: config.port, network: config.network, venue: driver.kind, realFunds: config.realFunds, caps: config.caps, smartMoney: collector.kind, llm: llmEnabled, chainLog: chainEnabled }));

