// Environment. Everything external is optional: with no .env at all the server
// runs a fully simulated market. Each key you add switches one piece to live.

import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { DEFAULT_VENUE, isVenueId, type AppMode, type VenueId } from '@monday/core';

for (const p of [resolve(process.cwd(), '.env'), resolve(process.cwd(), '../../.env')]) {
  if (existsSync(p)) {
    process.loadEnvFile(p);
    break;
  }
}

const env = (k: string, d = '') => (process.env[k] ?? '').trim() || d;
/** One model's settings from `${prefix}PROVIDER`, `BASE_URL`, `API_KEY`, `MODEL` and `THINKING_OFF`. */
const llmFrom = (prefix: string) => ({
  provider: env(`${prefix}PROVIDER`, 'anthropic') as 'anthropic' | 'openai-compatible' | 'claude-code' | 'jev',
  baseUrl: env(`${prefix}BASE_URL`),
  apiKey: env(`${prefix}API_KEY`),
  model: env(`${prefix}MODEL`),
  // yes: the openai-compatible provider accepts `thinking: { type: 'disabled' }`, sent on quick calls to answer in seconds.
  thinkingOff: env(`${prefix}THINKING_OFF`) === 'yes',
});
const num = (k: string, d: number) => (Number.isFinite(Number(env(k))) && env(k) !== '' ? Number(env(k)) : d);

// One switch picks Monad's network (sign-in, the policy registry, decision anchoring) and every venue's network together:
// testnet everywhere, or mainnet everywhere.
export const NETWORKS = {
  testnet: {
    name: 'Monad testnet', chainId: 10143, rpcUrl: 'https://testnet-rpc.monad.xyz', explorerUrl: 'https://testnet.monadscan.com',
  },
  mainnet: {
    name: 'Monad mainnet', chainId: 143, rpcUrl: 'https://rpc.monad.xyz', explorerUrl: 'https://monadscan.com',
  },
} as const;

const network = env('NETWORK', 'testnet') === 'mainnet' ? 'mainnet' : 'testnet';
const net = NETWORKS[network];
// sim: everything simulated. paper: the venues' real market data, simulated orders. live: live orders on every venue.
// VENUE=perpl named live trading on Perpl, which Flume left on 2026-12-17 (it is winding down).
if (env('VENUE') === 'perpl') throw new Error('VENUE=perpl is gone: Flume no longer trades on Perpl, which is winding down. Use VENUE=live (or paper), and VENUES for the venues.');
const venue = (['live', 'paper'] as const).find((v) => v === env('VENUE', 'sim')) ?? 'sim';
const nansenKey = env('NANSEN_API_KEY');
const prod = env('NODE_ENV') === 'production';
// The only overridable network value: your own RPC endpoint. Its chain id is verified at boot.
const rpcUrl = env('MONAD_RPC_URL', net.rpcUrl);
/** Real orders with real collateral. Everything that guards money keys off this. */
const realFunds = network === 'mainnet' && venue === 'live';
// The venues this server opens besides the default one (Hyperliquid, always open), e.g. VENUES=paradex,aster. Each trades
// the way VENUE says, once its adapter is built; the rest are listed as coming. A typo stops the boot.
const extraVenues = env('VENUES').split(',').map((v) => v.trim().toLowerCase()).filter((v) => v && v !== 'perpl' && v !== DEFAULT_VENUE);
const badVenue = extraVenues.find((v) => !isVenueId(v));
if (badVenue) throw new Error(`VENUES names an unknown venue: ${badVenue}.`);
/** The mode the server boots in: simulated orders are paper; live orders are NETWORK's. */
const baseMode: AppMode = venue === 'live' ? network : 'paper';
// TESTNET_MODE=yes: beside paper, a testnet mode the app can switch to, with real orders on every venue's testnet. Only on
// a server whose own orders are simulated: real funds always run on a server of their own.
const testnetMode = env('TESTNET_MODE') === 'yes';
// A ceiling that cannot be read must not become no ceiling: "2,000" is not a number here.
const CAPS = ['CAP_QUOTE_USD', 'CAP_INVENTORY_USD', 'CAP_DAILY_LOSS_USD'];
const capped = realFunds && CAPS.some((k) => env(k) !== '');
if (capped && !CAPS.every((k) => num(k, 0) > 0)) throw new Error(`${CAPS.join(', ')} must all be plain numbers above zero (2000, not "2,000" or "$2000"), or all be empty.`);
if (testnetMode && venue === 'live') throw new Error('TESTNET_MODE adds testnet beside paper trading. This server trades live (VENUE=live): run testnet on a paper server instead.');

export const config = {
  prod,
  port: num('PORT', 3001),
  webOrigin: env('WEB_ORIGIN', 'http://localhost:3000'),
  // The built-in secret is public: fine for the simulator, never for a venue holding real or testnet keys.
  sessionSecret: env('SESSION_SECRET', prod || venue !== 'sim' ? '' : 'monday-dev-session-secret'),
  masterKey: env('MONDAY_MASTER_KEY'),
  databasePath: env('DATABASE_PATH', venue === 'sim' && !nansenKey ? ':memory:' : resolve(process.cwd(), `data/monday-${venue === 'sim' ? 'sim' : venue === 'paper' ? `paper-${network}` : network}.sqlite`)),

  /** Where a real-funds server next to this one keeps its accounts: each mode has a file of its own, and this one looks into that one at boot. */
  get realFundsPath() {
    return resolve(this.databasePath === ':memory:' ? 'data' : dirname(this.databasePath), 'monday-mainnet.sqlite');
  },
  /** The operator's word that the accounts left there with work unfinished are looked after some other way. */
  leaveRealFunds: env('LEAVE_REAL_FUNDS') === 'yes',

  network: network as 'testnet' | 'mainnet',
  networkName: net.name,
  realFunds,
  /** Agentic Trade and TWAP on real funds only once PLANS_LIVE=yes: off until a minimum-size live test has passed. */
  plansLive: !realFunds || env('PLANS_LIVE') === 'yes',
  /** Delta Neutral on real funds only once NEUTRAL_LIVE=yes, apart from the others: it trades a second venue, whose first live run is its own test. */
  neutralLive: !realFunds || env('NEUTRAL_LIVE') === 'yes',
  venue: venue as 'sim' | 'paper' | 'live',
  venues: [...new Set(extraVenues)] as VenueId[],
  baseMode,
  /** Every mode this server runs: its own, and testnet beside paper when TESTNET_MODE is on. */
  modes: (testnetMode ? [baseMode, 'testnet'] : [baseMode]) as AppMode[],
  budgetPerMin: num('TRADING_REQ_BUDGET_PER_MIN', 40),
  /**
   * Hyperliquid, the hedge venue for Delta Neutral. Live orders follow NETWORK (its testnet with Monad's); paper and the
   * simulator read mainnet's prices and funding and simulate the orders.
   */
  hyperliquid: venue === 'live' && network === 'testnet'
    ? { apiUrl: 'https://api.hyperliquid-testnet.xyz', mainnet: false, appUrl: 'https://app.hyperliquid-testnet.xyz' }
    : { apiUrl: 'https://api.hyperliquid.xyz', mainnet: true, appUrl: 'https://app.hyperliquid.xyz' },

  // Operator ceilings on every user's policy while real money is at stake, only when they are set in .env. Off by
  // default since 2026-10-11, at the owner's call: each user picks their own risk profile, bounded by their balance
  // (balanceNeededUsd), the market's leverage cap, the schema maxima and their stop losses.
  caps: capped ? { quoteSizeUsd: num('CAP_QUOTE_USD', 0), maxInventoryUsd: num('CAP_INVENTORY_USD', 0), maxDailyLossUsd: num('CAP_DAILY_LOSS_USD', 0) } : null,

  // Smart-money source: real Nansen only when SMART_TRADERS=on and a key is set (off since 2026-11-16, the owner's
  // call: entries no longer read Smart Traders); the simulator only when the venue is simulated too. Live orders are
  // never driven by simulated signals. Off, the signal is flat: no flow reflex, the regime rests on volatility alone.
  smartMoney: (nansenKey && env('SMART_TRADERS') === 'on' ? 'nansen' : venue === 'sim' ? 'sim' : 'none') as 'nansen' | 'sim' | 'none',
  nansen: {
    apiUrl: env('NANSEN_API_URL', 'https://api.nansen.ai'),
    apiKey: nansenKey,
    // 5 credits a call: every 10 minutes is about 1,000 credits a day. Known Smart Traders still count live from
    // Hyperliquid's feed in between; a poll mostly finds newly labelled wallets. Paused while no Flume is quoting.
    pollSeconds: num('NANSEN_POLL_SECONDS', 600),
  },

  /** The model that writes text: the setup page's market read and the analytics pages. */
  llm: llmFrom('LLM_'),
  /**
   * The market maker's governor. GOVERNOR_LLM_PROVIDER set: its own model (say Jev picking the regime while DeepSeek
   * writes the pages), from the GOVERNOR_LLM_* keys only. Unset: the same model as the pages.
   */
  governorLlm: env('GOVERNOR_LLM_PROVIDER') ? llmFrom('GOVERNOR_LLM_') : llmFrom('LLM_'),
  governorIntervalMin: num('GOVERNOR_INTERVAL_MIN', 15),
  // An early review (a Smart Trader burst, data going stale) waits at least this long after the last one, and runs with
  // the model's reasoning off: bursts of reviews under two minutes apart were about half of all model calls (2026-10-13).
  governorEarlyGapMin: num('GOVERNOR_EARLY_GAP_MIN', 10),
  /** Model reviews a UTC day pays for, every account together; then the rules decide. One market quoting all day asks for about 100. */
  governorDailyCap: num('GOVERNOR_DAILY_CAP', 2_000),

  chain: {
    rpcUrl,
    chainId: net.chainId,
    registry: env('MONDAY_REGISTRY_ADDRESS') as `0x${string}` | '',
    loggerKey: env('AGENT_LOGGER_PRIVATE_KEY') as `0x${string}` | '',
    explorerUrl: net.explorerUrl,
  },
  apiPublicUrl: env('API_PUBLIC_URL', `http://localhost:${num('PORT', 3001)}`),

  telegram: { token: env('TELEGRAM_BOT_TOKEN'), chatId: env('TELEGRAM_CHAT_ID') },
};

if ((config.venue === 'live' || testnetMode) && !config.masterKey) throw new Error('MONDAY_MASTER_KEY is required when VENUE=live or TESTNET_MODE=yes (it encrypts the stored venue keys).');
// Trading real money must be a deliberate act, not a leftover line in a .env file.
if (realFunds && env('ALLOW_REAL_FUNDS') !== 'yes') {
  throw new Error('NETWORK=mainnet with VENUE=live places real orders with real funds. Set ALLOW_REAL_FUNDS=yes to confirm, or use NETWORK=testnet.');
}
if (!config.sessionSecret) throw new Error('SESSION_SECRET is required outside the simulator: set it in .env (any long random string).');
// Simulated orders only (a server that stores real or testnet keys refuses to start without a key): a fixed development key, so the
// demo keys stored in a paper database still open after a restart. In production a random key dies with the process.
if (!config.masterKey) config.masterKey = prod ? randomBytes(32).toString('base64') : 'monday-dev-master-key-simulated-orders-only';

// Keyed URLs and secrets never reach a log line or an event row. A failed RPC call quotes its URL in the error, and a
// keyed endpoint (QuickNode, BlockVision) carries the key in that URL: without this, one RPC hiccup during Setup wrote
// it to the container log. Scrubbed once here, at the console both processes log through, and in the API's logger.
const SECRETS: [string, string][] = [];
for (const url of new Set([config.chain.rpcUrl].filter(Boolean))) {
  try {
    const u = new URL(url);
    if (u.pathname.length > 1 || u.search || u.username || u.password) SECRETS.push([url.replace(/\/$/, ''), `${u.origin}/…`]);
  } catch {
    // not a URL: nothing to hide
  }
}
for (const s of [config.telegram.token, config.nansen.apiKey, config.llm.apiKey, config.governorLlm.apiKey, config.masterKey, config.sessionSecret]) if (s.length >= 8) SECRETS.push([s, '***']);
export const redact = (text: string): string => SECRETS.reduce((t, [from, to]) => t.replaceAll(from, to), text);
for (const k of ['error', 'warn', 'log'] as const) {
  const write = console[k].bind(console);
  console[k] = (...args: unknown[]) => write(...args.map((a) => (typeof a === 'string' ? redact(a) : a instanceof Error ? redact(a.stack ?? a.message) : a)));
}
