// Environment. Everything external is optional: with no .env at all the server
// runs a fully simulated market. Each key you add switches one piece to live.

import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';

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

// One switch picks the chain and every Perpl address together, so they cannot disagree.
// Values checked against Perpl's live /pub/context for each network.
export const NETWORKS = {
  testnet: {
    name: 'Monad testnet', chainId: 10143, rpcUrl: 'https://testnet-rpc.monad.xyz', explorerUrl: 'https://testnet.monadscan.com',
    perplApi: 'https://testnet.perpl.xyz/api', perplWs: 'wss://testnet.perpl.xyz', perplApp: 'https://testnet.perpl.xyz',
    exchange: '0x1964c32f0be608e7d29302aff5e61268e72080cc',
  },
  mainnet: {
    name: 'Monad mainnet', chainId: 143, rpcUrl: 'https://rpc.monad.xyz', explorerUrl: 'https://monadscan.com',
    perplApi: 'https://app.perpl.xyz/api', perplWs: 'wss://app.perpl.xyz', perplApp: 'https://app.perpl.xyz',
    exchange: '0x34b6552d57a35a1d042ccae1951bd1c370112a6f',
  },
} as const;

const network = env('NETWORK', 'testnet') === 'mainnet' ? 'mainnet' : 'testnet';
const net = NETWORKS[network];
// sim: everything simulated. paper: Perpl's real market data, simulated orders. perpl: live orders.
const venue = (['perpl', 'paper'] as const).find((v) => v === env('VENUE', 'sim')) ?? 'sim';
const nansenKey = env('NANSEN_API_KEY');
const prod = env('NODE_ENV') === 'production';
// The only overridable network value: your own RPC endpoint. Its chain id is verified at boot.
const rpcUrl = env('MONAD_RPC_URL', net.rpcUrl);
/** Real orders with real collateral. Everything that guards money keys off this. */
const realFunds = network === 'mainnet' && venue === 'perpl';

export const config = {
  prod,
  port: num('PORT', 3001),
  webOrigin: env('WEB_ORIGIN', 'http://localhost:3000'),
  // The built-in secret is public: fine for the simulator, never for a venue holding real or testnet keys.
  sessionSecret: env('SESSION_SECRET', prod || venue !== 'sim' ? '' : 'monday-dev-session-secret'),
  masterKey: env('MONDAY_MASTER_KEY'),
  databasePath: env('DATABASE_PATH', venue === 'sim' && !nansenKey ? ':memory:' : resolve(process.cwd(), `data/monday-${venue === 'sim' ? 'sim' : venue === 'paper' ? `paper-${network}` : network}.sqlite`)),

  network: network as 'testnet' | 'mainnet',
  networkName: net.name,
  realFunds,
  /** Agentic Trade and TWAP on real funds only once PLANS_LIVE=yes: off until a minimum-size Perpl test has passed. */
  plansLive: !realFunds || env('PLANS_LIVE') === 'yes',
  /** Delta Neutral on real funds only once NEUTRAL_LIVE=yes, apart from the others: it trades a second venue, whose first live run is its own test. */
  neutralLive: !realFunds || env('NEUTRAL_LIVE') === 'yes',
  venue: venue as 'sim' | 'paper' | 'perpl',
  perpl: { apiUrl: net.perplApi, wsUrl: net.perplWs, chainId: net.chainId, rpcUrl, exchangeAddress: net.exchange as `0x${string}`, appUrl: net.perplApp },
  budgetPerMin: num('TRADING_REQ_BUDGET_PER_MIN', 40),
  /**
   * Hyperliquid, the hedge venue for Delta Neutral. Live orders follow NETWORK (its testnet with Monad's); paper and the
   * simulator read mainnet's prices and funding and simulate the orders.
   */
  hyperliquid: venue === 'perpl' && network === 'testnet'
    ? { apiUrl: 'https://api.hyperliquid-testnet.xyz', mainnet: false, appUrl: 'https://app.hyperliquid-testnet.xyz' }
    : { apiUrl: 'https://api.hyperliquid.xyz', mainnet: true, appUrl: 'https://app.hyperliquid.xyz' },

  // Operator ceilings on every user's policy while real money is at stake, only when all three are set in .env. Off by
  // default since 2026-10-11, at the owner's call: each user picks their own risk profile, bounded by their balance
  // (balanceNeededUsd), the market's leverage cap, the schema maxima and their stop losses.
  caps: realFunds && ['CAP_QUOTE_USD', 'CAP_INVENTORY_USD', 'CAP_DAILY_LOSS_USD'].every((k) => env(k) !== '')
    ? { quoteSizeUsd: num('CAP_QUOTE_USD', Infinity), maxInventoryUsd: num('CAP_INVENTORY_USD', Infinity), maxDailyLossUsd: num('CAP_DAILY_LOSS_USD', Infinity) }
    : null,

  // Smart-money source: real Nansen only when SMART_TRADERS=on and a key is set (off since 2026-11-16, the owner's
  // call: entries no longer read Smart Traders); the simulator only when the venue is simulated too. Live orders are
  // never driven by simulated signals. Off, the signal is flat: no flow reflex, the regime rests on volatility alone.
  smartMoney: (nansenKey && env('SMART_TRADERS') === 'on' ? 'nansen' : venue === 'sim' ? 'sim' : 'none') as 'nansen' | 'sim' | 'none',
  nansen: {
    apiUrl: env('NANSEN_API_URL', 'https://api.nansen.ai'),
    apiKey: nansenKey,
    // 5 credits a call: every 10 minutes is about 1,000 credits a day. Known Smart Traders still count live from
    // Hyperliquid's feed in between; a poll mostly finds newly labelled wallets. Paused while no Monday is quoting.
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

  chain: {
    rpcUrl,
    chainId: net.chainId,
    registry: env('MONDAY_REGISTRY_ADDRESS') as `0x${string}` | '',
    loggerKey: env('AGENT_LOGGER_PRIVATE_KEY') as `0x${string}` | '',
    explorerUrl: net.explorerUrl,
  },
  apiPublicUrl: env('API_PUBLIC_URL', `http://localhost:${num('PORT', 3001)}`),

  telegram: { token: env('TELEGRAM_BOT_TOKEN'), chatId: env('TELEGRAM_CHAT_ID') },

  // Public Perpl stats pages. Mainnet by default, whatever network Monday itself trades on: that is where Perpl's users are.
  stats: {
    network: (env('STATS_NETWORK', 'mainnet') === 'testnet' ? 'testnet' : 'mainnet') as 'testnet' | 'mainnet',
    // Envio HyperSync (app.envio.dev/api-tokens): full event history in minutes. Without it the indexer follows the chain
    // from a few hours back over plain RPC.
    envioToken: env('ENVIO_API_TOKEN'),
    // The indexer's own RPC (BlockVision, say): it follows the head while HyperSync is rate-limited and, without an Envio
    // token, fills the history's holes. Contract reads stay on MONAD_RPC_URL: about 35k a day, too many for a free plan.
    rpcUrl: env('STATS_RPC_URL'),
    // Blocks per eth_getLogs call: Monad's public RPC allows 100.
    rpcLogBlocks: num('STATS_RPC_LOG_BLOCKS', 100),
    // Model answers the public pages may ask for in a UTC day (Ask Monday, wallet summaries); then the rules answer.
    llmDailyCap: num('STATS_LLM_DAILY_CAP', 300),
  },
};

if (config.venue === 'perpl' && !config.masterKey) throw new Error('MONDAY_MASTER_KEY is required when VENUE=perpl (it encrypts stored Perpl keys).');
// Trading real money must be a deliberate act, not a leftover line in a .env file.
if (realFunds && env('ALLOW_REAL_FUNDS') !== 'yes') {
  throw new Error('NETWORK=mainnet with VENUE=perpl places real orders with real funds. Set ALLOW_REAL_FUNDS=yes to confirm, or use NETWORK=testnet.');
}
if (!config.sessionSecret) throw new Error('SESSION_SECRET is required outside the simulator: set it in .env (any long random string).');
// Simulated orders only (never the live venue, which refuses to start without a key): a fixed development key, so the
// demo keys stored in a paper database still open after a restart. In production a random key dies with the process.
if (!config.masterKey) config.masterKey = prod ? randomBytes(32).toString('base64') : 'monday-dev-master-key-simulated-orders-only';

// Keyed URLs and secrets never reach a log line or an event row. A failed RPC call quotes its URL in the error, and a
// keyed endpoint (QuickNode, BlockVision) carries the key in that URL: without this, one RPC hiccup during Setup wrote
// it to the container log. Scrubbed once here, at the console both processes log through, and in the API's logger.
const SECRETS: [string, string][] = [];
for (const url of new Set([config.chain.rpcUrl, config.stats.rpcUrl].filter(Boolean))) {
  try {
    const u = new URL(url);
    if (u.pathname.length > 1 || u.search || u.username || u.password) SECRETS.push([url.replace(/\/$/, ''), `${u.origin}/…`]);
  } catch {
    // not a URL: nothing to hide
  }
}
for (const s of [config.telegram.token, config.nansen.apiKey, config.llm.apiKey, config.governorLlm.apiKey, config.stats.envioToken, config.masterKey, config.sessionSecret]) if (s.length >= 8) SECRETS.push([s, '***']);
export const redact = (text: string): string => SECRETS.reduce((t, [from, to]) => t.replaceAll(from, to), text);
for (const k of ['error', 'warn', 'log'] as const) {
  const write = console[k].bind(console);
  console[k] = (...args: unknown[]) => write(...args.map((a) => (typeof a === 'string' ? redact(a) : a instanceof Error ? redact(a.stack ?? a.message) : a)));
}
