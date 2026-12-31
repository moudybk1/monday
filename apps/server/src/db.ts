// System of record. SQLite through node:sqlite keeps the hackathon deploy to one
// process and one file; table names follow PRD section 14.
// Single-writer SQLite. Move to Postgres when runners span more than one process.

import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { config, redact } from './config';
import { SIM_BALANCE_USD, type SimStore } from './venue/sim';

if (config.databasePath !== ':memory:') mkdirSync(dirname(config.databasePath), { recursive: true });
export const db = new DatabaseSync(config.databasePath);

// synchronous = normal: in WAL mode a commit no longer waits for the disk, only checkpoints do. Under the default (full)
// every write fsynced on the main thread: 5 ms typical and 76 ms at worst on the VPS disk when idle, seconds when the
// stats indexer or a backup kept it busy, which stalled the event loop 1 to 2.6 s (2026-10-13). A crash of the process
// loses nothing; only the machine losing power could drop the last moments of writes.
db.exec(`
pragma journal_mode = wal;
pragma synchronous = normal;
pragma busy_timeout = 2000;
create table if not exists users (
  id integer primary key, wallet text unique not null, created_at integer not null
);
create table if not exists perpl_credentials (
  user_id integer primary key references users(id), chain_id integer not null, account_id integer not null,
  enc blob not null, iv blob not null, tag blob not null, status text not null default 'active', created_at integer not null
);
create table if not exists policies (
  user_id integer primary key references users(id), version integer not null, json text,
  policy_hash text, onchain_tx text, pending_json text, pending_hash text, updated_at integer not null
);
create table if not exists agents (
  user_id integer primary key references users(id), status text not null, kill_reason text, started_at integer
);
create table if not exists nansen_trades (
  hash text not null, sym text not null, action text not null, amount real not null, side text, value_usd real,
  price_usd real, type text, trader text not null, label text, ts integer not null, fetched_at integer not null,
  primary key (hash, sym, action, amount)
);
create index if not exists nansen_trades_sym_ts on nansen_trades (sym, ts desc);
create table if not exists decisions (
  id integer primary key autoincrement, user_id integer not null, at integer not null, market text not null,
  source text not null, regime text not null, params text not null, evidence text not null, params_hash text not null,
  evidence_hash text not null, reason text, llm_model text, onchain_id integer, tx_hash text
);
create index if not exists decisions_user on decisions (user_id, id desc);
create table if not exists fills (
  id text primary key, user_id integer not null, sym text not null, side text not null, price real not null,
  size real not null, fee real not null, is_maker integer not null, ts integer not null, regime text,
  markout_1m real, markout_5m real, realized real
);
create index if not exists fills_user on fills (user_id, ts desc);
create table if not exists pnl_snapshots (
  user_id integer not null, ts integer not null, equity real, realized real, unrealized real, fees real,
  primary key (user_id, ts)
);
create table if not exists agent_events (
  id integer primary key autoincrement, user_id integer, kind text not null, detail text, created_at integer not null
);
-- Account journal: money moving in or out and anything that changes what the account holds without a fill of Flume's
-- (deposit, withdrawal, funding, reconcile), plus session start and stop. Fills have their own table.
create table if not exists journal (
  id integer primary key autoincrement, user_id integer not null, at integer not null, kind text not null,
  sym text, amount real, detail text
);
create index if not exists journal_user on journal (user_id, at);
-- Simulated accounts (sim and paper venues): balance, positions and resting orders, written in the same transaction as each fill.
create table if not exists paper_accounts (
  key text primary key, balance real not null, positions text not null, updated_at integer not null
);
-- Every order request Flume sends: what, why, the market it saw, and when the venue confirmed it.
create table if not exists quote_events (
  id integer primary key autoincrement, user_id integer not null, sym text not null, side text not null, action text not null,
  prio integer, price real, size real, reason text, data_at integer, sent_at integer not null, done_at integer, ok integer,
  error text, ctx text
);
create index if not exists quote_events_user on quote_events (user_id, sent_at);
-- One row per runner, market and minute, fills or not: where the market went and where Flume's quotes stood.
create table if not exists market_minutes (
  user_id integer not null, sym text not null, minute integer not null, mid_o real, mid_h real, mid_l real, mid_c real,
  tape_hi real, tape_lo real, tape_usd real, hl real, spread_bps real, bid_bps real, ask_bps real, bid_s integer, ask_s integer,
  both_s integer, ticks integer, pos_usd real, regime text, stage text, why text,
  primary key (user_id, sym, minute)
);
-- Monad anchoring jobs: pending -> submitted -> confirmed, or failed. Survives restarts; the tx hash is stored as soon
-- as it is known so a retry checks the first send before sending again.
create table if not exists chain_jobs (
  id integer primary key autoincrement, decision_id integer, kind text not null, payload text not null, status text not null,
  tx_hash text, attempts integer not null default 0, error text, created_at integer not null, updated_at integer not null
);
create index if not exists chain_jobs_status on chain_jobs (status, id);
-- Agentic Trade and TWAP plans: what the user asked for (input), how far it got (state), and how it ended.
create table if not exists plans (
  id integer primary key autoincrement, user_id integer not null references users(id), kind text not null, sym text not null,
  input text not null, state text not null, status text not null, outcome text, target_size real not null,
  created_at integer not null, ended_at integer
);
create index if not exists plans_user on plans (user_id, status);
-- When a server last ran on this file: one that was away for long does not pick up by itself what it was doing (accounts.ts).
create table if not exists server (
  id integer primary key check (id = 1), alive_at integer not null
);
-- What Flume told the account's owner (alerts.ts). push: it also went out of the app.
create table if not exists alerts (
  id integer primary key autoincrement, user_id integer not null references users(id), at integer not null, severity text not null, message text not null, push integer not null
);
create index if not exists alerts_user on alerts (user_id, id desc);
-- Delta Neutral's hedge venue: a Hyperliquid API wallet (it trades, never withdraws) and the account it trades for.
create table if not exists hedge_credentials (
  user_id integer primary key references users(id), venue text not null, master text not null,
  enc blob not null, iv blob not null, tag blob not null, created_at integer not null
);
create table if not exists manual_leverage (
  user_id integer not null, sym text not null, leverage real not null, primary key (user_id, sym)
);
create table if not exists manual_orders (
  user_id integer not null, key text not null, json text not null, placed_at integer not null, primary key (user_id, key)
);
`);
// A user's account on a venue other than Perpl, and the trade-only key Flume holds for it (see accounts.ts). `ledger` is
// the users row its records are kept under, so a row is never deleted: removing a key wipes it and keeps the row, and a
// new key for the same venue lands on the same ledger with its history. A first draft of this table (never released)
// had no ledger column: it held only demo keys and is replaced.
if (db.prepare("select 1 from sqlite_master where type = 'table' and name = 'venue_accounts'").get()
  && !(db.prepare('pragma table_info(venue_accounts)').all() as { name: string }[]).some((c) => c.name === 'ledger')) db.exec('drop table venue_accounts');
db.exec(`
create table if not exists venue_accounts (
  id integer primary key autoincrement, user_id integer not null references users(id), venue text not null,
  mode text not null, slot integer not null default 0, label text, ledger integer not null unique references users(id),
  wallet text not null, account_id integer not null default 0, enc blob not null, iv blob not null, tag blob not null,
  status text not null default 'active', created_at integer not null, updated_at integer not null,
  unique (user_id, venue, mode, slot)
);
`);
// The second draft (never released) had one account per venue, before paper and testnet could run side by side. Its
// rows are accounts in the mode this server boots in. Rebuilt, since the unique key changes; in one transaction, here and
// below, or a server stopped halfway would come back with an empty table and every account in the old one.
if (!(db.prepare('pragma table_info(venue_accounts)').all() as { name: string }[]).some((c) => c.name === 'mode')) {
  atomically(() => db.exec(`
alter table venue_accounts rename to venue_accounts_v2;
create table venue_accounts (
  id integer primary key autoincrement, user_id integer not null references users(id), venue text not null,
  mode text not null, ledger integer not null unique references users(id),
  wallet text not null, account_id integer not null default 0, enc blob not null, iv blob not null, tag blob not null,
  status text not null default 'active', created_at integer not null, updated_at integer not null,
  unique (user_id, venue, mode)
);
insert into venue_accounts (id, user_id, venue, mode, ledger, wallet, account_id, enc, iv, tag, status, created_at, updated_at)
  select id, user_id, venue, '${config.baseMode}', ledger, wallet, account_id, enc, iv, tag, status, created_at, updated_at from venue_accounts_v2;
drop table venue_accounts_v2;
`));
}
// Several accounts on one venue (2026-12-18): a slot per account (0 is the first) and a label the user gives it. The
// unique key changes, so the table is rebuilt; every existing account becomes slot 0.
if (!(db.prepare('pragma table_info(venue_accounts)').all() as { name: string }[]).some((c) => c.name === 'slot')) {
  atomically(() => db.exec(`
alter table venue_accounts rename to venue_accounts_v3;
create table venue_accounts (
  id integer primary key autoincrement, user_id integer not null references users(id), venue text not null,
  mode text not null, slot integer not null default 0, label text, ledger integer not null unique references users(id),
  wallet text not null, account_id integer not null default 0, enc blob not null, iv blob not null, tag blob not null,
  status text not null default 'active', created_at integer not null, updated_at integer not null,
  unique (user_id, venue, mode, slot)
);
insert into venue_accounts (id, user_id, venue, mode, slot, label, ledger, wallet, account_id, enc, iv, tag, status, created_at, updated_at)
  select id, user_id, venue, mode, 0, null, ledger, wallet, account_id, enc, iv, tag, status, created_at, updated_at from venue_accounts_v3;
drop table venue_accounts_v3;
`));
}
// What happened to each key, for the user to audit: added, replaced, removed, revoked by the venue.
db.exec(`
create table if not exists key_events (
  id integer primary key autoincrement, user_id integer not null references users(id), ledger integer not null,
  venue text not null, mode text not null, slot integer not null, action text not null, detail text, at integer not null
);
create index if not exists key_events_user on key_events (user_id, at);
`);
// Columns added after the first deploy. SQLite has no "add column if not exists".
const added = [
  ['fills', 'markout_1s', 'real'], ['fills', 'markout_5s', 'real'], ['fills', 'markout_10s', 'real'], ['fills', 'half_bps', 'real'],
  ['fills', 'external', 'integer'], ['fills', 'quote_event_id', 'integer'], ['fills', 'ctx', 'text'],
  ['agents', 'session_sl', 'real'], ['agents', 'session_tp', 'real'], ['agents', 'session_run_min', 'real'], ['agents', 'session_volume_target', 'real'], ['agents', 'session_repeat', 'integer'], ['agents', 'session_equity', 'real'], ['agents', 'owed', 'text'], ['agents', 'own_orders', 'text'],
  ['decisions', 'llm_ms', 'real'], ['decisions', 'llm_cost', 'real'], ['pnl_snapshots', 'balance', 'real'], ['pnl_snapshots', 'flat', 'integer'], ['pnl_snapshots', 'pairs', 'real'], ['users', 'signed_out_at', 'integer'],
  // A plan's fill: the plan's result, never the market maker's.
  ['fills', 'plan_id', 'integer'],
  // The newest alert the user has seen, and the Telegram chat they linked.
  ['users', 'alerts_seen', 'integer'], ['users', 'telegram_chat', 'text'],
  // A simulated account's resting orders, so a restart keeps its stop losses and limits.
  ['paper_accounts', 'orders', 'text'],
];
for (const [table, col, type] of added) {
  try {
    db.exec(`alter table ${table} add column ${col} ${type}`);
  } catch {
    // already there
  }
}

/** Run `fn` in one transaction: every write lands, or none does. */
export function atomically<T>(fn: () => T): T {
  db.exec('begin');
  try {
    const out = fn();
    db.exec('commit');
    return out;
  } catch (e) {
    db.exec('rollback');
    throw e;
  }
}

/**
 * A write that must never stop what it records (a kill, a Stop, a cancel): with a full disk or a locked database it is
 * logged, not thrown. False when it did not land.
 */
export function tryWrite(write: () => void): boolean {
  try {
    write();
    return true;
  } catch (e) {
    console.error(JSON.stringify({ service: 'db', event: 'write_failed', error: e instanceof Error ? e.message : String(e) }));
    return false;
  }
}

export function journal(userId: number, kind: string, sym: string | null, amount: number | null, detail: unknown = {}) {
  db.prepare('insert into journal (user_id, at, kind, sym, amount, detail) values (?,?,?,?,?,?)').run(userId, Date.now(), kind, sym, amount, JSON.stringify(detail));
}

// ---- credentials vault: AES-256-GCM, fresh IV per record (PRD 17.2) ----
const key = Buffer.from(config.masterKey, 'base64');
if (key.length !== 32) throw new Error('MONDAY_MASTER_KEY must be 32 bytes, base64 encoded. Generate one with: openssl rand -base64 32');

export function seal(plain: string) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return { enc, iv, tag: c.getAuthTag() };
}
export function unseal(row: { enc: Uint8Array; iv: Uint8Array; tag: Uint8Array }): string {
  const d = createDecipheriv('aes-256-gcm', key, row.iv);
  d.setAuthTag(row.tag);
  return Buffer.concat([d.update(row.enc), d.final()]).toString('utf8');
}

/** A log line, so it never throws: most of its callers are on the way out of a failure. */
export function event(userId: number | null, kind: string, detail: unknown = {}) {
  tryWrite(() => db.prepare('insert into agent_events (user_id, kind, detail, created_at) values (?, ?, ?, ?)').run(userId, kind, redact(JSON.stringify(detail)), Date.now()));
}

export function upsertUser(wallet: string): number {
  const w = wallet.toLowerCase();
  db.prepare('insert or ignore into users (wallet, created_at) values (?, ?)').run(w, Date.now());
  return (db.prepare('select id from users where wallet = ?').get(w) as { id: number }).id;
}

/** Simulated accounts (sim and paper) in SQLite, so a restart keeps their balance, positions and orders. */
export const simStore: SimStore = {
  load(wallet) {
    const r = db.prepare('select balance, positions, orders from paper_accounts where key = ?').get(wallet.toLowerCase()) as { balance: number; positions: string; orders: string | null } | undefined;
    return r ? { balance: r.balance, positions: JSON.parse(r.positions), orders: r.orders ? JSON.parse(r.orders) : [] } : null;
  },
  save(wallet, balance, positions, orders) {
    db.prepare('insert into paper_accounts (key, balance, positions, orders, updated_at) values (?,?,?,?,?) on conflict(key) do update set balance = excluded.balance, positions = excluded.positions, orders = excluded.orders, updated_at = excluded.updated_at')
      .run(wallet.toLowerCase(), balance, JSON.stringify(positions), JSON.stringify(orders), Date.now());
  },
  saveOrders(wallet, orders) {
    // No row yet: an account with no fill booked, so it is still as it was opened.
    db.prepare('insert into paper_accounts (key, balance, positions, orders, updated_at) values (?,?,?,?,?) on conflict(key) do update set orders = excluded.orders, updated_at = excluded.updated_at')
      .run(wallet.toLowerCase(), SIM_BALANCE_USD, '{}', JSON.stringify(orders), Date.now());
  },
};
