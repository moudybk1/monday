// Venue accounts and their ledgers.
//
// Everything Flume records for an account (its policy, agent, plans, fills, decisions, journal) is keyed by one number,
// the `user_id` column of those tables, which references users(id) (SQLite enforces it). Each account, one venue in one
// mode (paper or testnet, see AppMode), gets a users row of its own, its ledger, so the same runner, plans and analytics
// serve every venue without a venue column in every table, and the foreign keys hold. A user may hold several accounts on
// one venue (subaccounts, or separate accounts), each a slot (0 is the first) with its own ledger. A ledger row's wallet
// is `venue:<venue>:<mode>:<user id>` (with `:<slot>` past the first): never an address, so no one can sign in as it. (Until 2026-12-17 a user's Perpl
// account was keyed by the user id itself; Flume left Perpl, and those records are no longer read.)

import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_VENUE, type AppMode, type ManualOrderView, type MarketSym, type VenueId } from '@monday/core';
import { config } from './config';
import { atomically, db, seal } from './db';
import type { VenueCredentials } from './venue/types';

export interface VenueAccountRow {
  id: number;
  user_id: number;
  venue: VenueId;
  mode: AppMode;
  /** Which of the user's accounts on this venue, in this mode: 0 is the first. */
  slot: number;
  /** The user's name for it ("Main", "Scalps"), or null. */
  label: string | null;
  /** The users row the account's records are kept under. */
  ledger: number;
  wallet: string;
  account_id: number;
  enc: Uint8Array;
  iv: Uint8Array;
  tag: Uint8Array;
  status: string;
  created_at: number;
  updated_at: number;
}

/** A stored hand order that works only while Flume watches it (ManualDesk.tended): an iceberg, a trailing stop, an entry whose take profit and stop loss come later. */
const TENDED = "(json_extract(json, '$.managed') = 1 or json_extract(json, '$.then') is not null)";

const rowOf = (userId: number, venue: VenueId, mode: AppMode, slot = 0) =>
  db.prepare('select * from venue_accounts where user_id = ? and venue = ? and mode = ? and slot = ?').get(userId, venue, mode, slot) as VenueAccountRow | undefined;

/** How many accounts one user may keep on one venue in one mode. */
export const MAX_SLOTS = 10;

/** The slot a new account on this venue takes: the first free one, or null when all are used. */
export function freeSlot(userId: number, venue: VenueId, mode: AppMode): number | null {
  const used = new Set((db.prepare('select slot from venue_accounts where user_id = ? and venue = ? and mode = ?').all(userId, venue, mode) as { slot: number }[]).map((r) => r.slot));
  for (let i = 0; i < MAX_SLOTS; i++) if (!used.has(i)) return i;
  return null;
}

/** Note what happened to a key, for the user's audit list (key_events). */
export function keyEvent(a: Pick<VenueAccountRow, 'user_id' | 'ledger' | 'venue' | 'mode' | 'slot'>, action: 'added' | 'replaced' | 'removed' | 'revoked' | 'renamed', detail: string | null = null): void {
  db.prepare('insert into key_events (user_id, ledger, venue, mode, slot, action, detail, at) values (?,?,?,?,?,?,?,?)').run(a.user_id, a.ledger, a.venue, a.mode, a.slot, action, detail, Date.now());
}

/**
 * The account the user's on-chain policy speaks for: the default venue in the server's own mode. The registry holds one
 * policy per wallet, so only one account's market maker can be bound to it.
 */
export const isPrimary = (venue: VenueId, mode: AppMode) => venue === DEFAULT_VENUE && mode === config.baseMode;

/** The venue account behind a ledger, or undefined for any other number. */
export function venueAccount(ledger: number): VenueAccountRow | undefined {
  return db.prepare('select * from venue_accounts where ledger = ?').get(ledger) as VenueAccountRow | undefined;
}

export const isVenueLedger = (ledger: number) => venueAccount(ledger) !== undefined;

/** The ledger of a user's account on a venue in a mode (slot 0 by default): it exists from the first key added there. */
export function ledgerOf(userId: number, venue: VenueId, mode: AppMode = config.baseMode, slot = 0): number | null {
  return rowOf(userId, venue, mode, slot)?.ledger ?? null;
}

/** The user a ledger belongs to. */
export function ownerOf(ledger: number): number | null {
  return venueAccount(ledger)?.user_id ?? null;
}

export function modeOfLedger(ledger: number): AppMode {
  return venueAccount(ledger)?.mode ?? config.baseMode;
}

/**
 * Store a venue key (sealed) for a user and return the account's ledger. The first key on a venue opens the ledger; a new
 * key for a venue the user already used keeps it, so the account's history and policy carry over.
 */
export function saveVenueKey(userId: number, venue: VenueId, mode: AppMode, creds: VenueCredentials, slot = 0, label: string | null = null): number {
  const sealed = seal(JSON.stringify({ token: creds.token, secret: creds.secret }));
  const now = Date.now();
  const had = rowOf(userId, venue, mode, slot);
  if (had) {
    db.prepare("update venue_accounts set wallet = ?, account_id = ?, enc = ?, iv = ?, tag = ?, status = 'active', label = coalesce(?, label), updated_at = ? where id = ?")
      .run(creds.wallet, creds.accountId, sealed.enc, sealed.iv, sealed.tag, label, now, had.id);
    keyEvent(had, had.status === 'active' ? 'replaced' : 'added', creds.wallet);
    return had.ledger;
  }
  db.exec('begin');
  try {
    const ledger = Number(db.prepare('insert into users (wallet, created_at) values (?, ?)').run(`venue:${venue}:${mode}:${userId}${slot ? `:${slot}` : ''}`, now).lastInsertRowid);
    db.prepare(`insert into venue_accounts (user_id, venue, mode, slot, label, ledger, wallet, account_id, enc, iv, tag, status, created_at, updated_at)
      values (?,?,?,?,?,?,?,?,?,?,?,'active',?,?)`).run(userId, venue, mode, slot, label, ledger, creds.wallet, creds.accountId, sealed.enc, sealed.iv, sealed.tag, now, now);
    keyEvent({ user_id: userId, ledger, venue, mode, slot }, 'added', creds.wallet);
    db.exec('commit');
    return ledger;
  } catch (e) {
    db.exec('rollback');
    throw e;
  }
}

/**
 * Forget a venue key: the sealed secret is overwritten, the row (and so the ledger and its history) stays. What a key that
 * stopped working left running or owed ends here: it was for that exchange account, and the next key may be for another.
 */
export function removeVenueKey(userId: number, venue: VenueId, mode: AppMode, slot = 0): void {
  const had = rowOf(userId, venue, mode, slot);
  if (!had) return;
  const blank = seal('{}');
  const now = Date.now();
  atomically(() => {
    db.prepare("update venue_accounts set enc = ?, iv = ?, tag = ?, status = 'removed', updated_at = ? where id = ?").run(blank.enc, blank.iv, blank.tag, now, had.id);
    db.prepare("update agents set status = 'idle', owed = null where user_id = ?").run(had.ledger);
    db.prepare("update plans set status = 'done', outcome = 'cancelled', ended_at = ?, state = json_set(state, '$.note', ?) where user_id = ? and status != 'done'")
      .run(now, 'Ended when its key was removed. What it held is still open on the exchange, both legs of a pair included.', had.ledger);
    // Hand orders Flume works itself; the exchange's own rest there, known again if the same account's key comes back.
    db.prepare(`delete from manual_orders where user_id = ? and ${TENDED}`).run(had.ledger);
    if (had.status !== 'removed') keyEvent(had, 'removed');
  });
}

/** Rename an account (the label the app shows). */
export function renameVenueAccount(userId: number, venue: VenueId, mode: AppMode, slot: number, label: string | null): void {
  const had = rowOf(userId, venue, mode, slot);
  if (!had) return;
  db.prepare('update venue_accounts set label = ?, updated_at = ? where id = ?').run(label, Date.now(), had.id);
  keyEvent(had, 'renamed', label);
}

/** What Flume still has to do on an account, as stored: one whose key was revoked may have no runner to ask. */
export function unfinishedOn(ledger: number): { plans: boolean; owed: boolean; orders: boolean } {
  return {
    plans: db.prepare("select 1 from plans where user_id = ? and status != 'done'").get(ledger) !== undefined,
    owed: db.prepare('select 1 from agents where user_id = ? and owed is not null').get(ledger) !== undefined,
    orders: db.prepare(`select 1 from manual_orders where user_id = ? and ${TENDED}`).get(ledger) !== undefined,
  };
}

/** A key the venue stopped accepting: the account stays, its key is marked revoked until a new one is added. */
export function revokeVenueKey(ledger: number): void {
  const had = venueAccount(ledger);
  db.prepare("update venue_accounts set status = 'revoked', updated_at = ? where ledger = ?").run(Date.now(), ledger);
  if (had && had.status !== 'revoked') keyEvent(had, 'revoked');
}

/** The user's key history, newest first. */
export function keyEventsOf(userId: number, limit = 100): { venue: VenueId; mode: AppMode; slot: number; action: string; detail: string | null; at: number }[] {
  return db.prepare('select venue, mode, slot, action, detail, at from key_events where user_id = ? order by at desc, id desc limit ?').all(userId, limit) as never;
}

/** Every venue account a user has opened in a mode, connected or not. */
export function venueAccountsOf(userId: number, mode: AppMode): VenueAccountRow[] {
  return db.prepare('select * from venue_accounts where user_id = ? and mode = ? order by venue, slot').all(userId, mode) as unknown as VenueAccountRow[];
}

const legs = db.prepare(`select distinct p.sym from venue_accounts o join plans p on p.user_id = o.ledger
  where o.user_id = ? and o.mode = ? and p.status != 'done' and p.kind = 'neutral' and json_extract(p.input, '$.hedgeVenue') = ?`);
/**
 * The markets in which running Delta Neutral pairs on the user's other accounts, in the same mode, have their second leg on
 * `venue`. Pairs hedge on the first account there (hedgeOf in index.ts): any other holds none of their legs.
 */
export function legsOn(userId: number, venue: VenueId, mode: AppMode, slot = 0): MarketSym[] {
  return slot ? [] : (legs.all(userId, mode, venue) as { sym: MarketSym }[]).map((r) => r.sym);
}

/** The venues real-funds accounts need watched: a market maker that quotes, cleanup owed, a plan running, the second leg of one, or a hand order Flume works itself. */
export function venuesAtWork(from: DatabaseSync = db): { venue: VenueId; mode: AppMode }[] {
  return from.prepare(`select distinct va.venue, va.mode from venue_accounts va where va.status = 'active' and va.mode = 'mainnet' and (
    exists (select 1 from agents a where a.user_id = va.ledger and (a.status = 'quoting' or a.owed is not null))
    or exists (select 1 from plans p where p.user_id = va.ledger and p.status != 'done')
    or exists (select 1 from manual_orders m where m.user_id = va.ledger and ${TENDED})
    or exists (select 1 from plans p join venue_accounts o on o.ledger = p.user_id where p.status != 'done' and p.kind = 'neutral'
      and o.user_id = va.user_id and o.mode = va.mode and json_extract(p.input, '$.hedgeVenue') = va.venue))`).all() as unknown as { venue: VenueId; mode: AppMode }[];
}

/**
 * The venues with real-funds work unfinished in `file`, the database a real-funds server keeps beside this one's: a server
 * that boots in another mode opens its own file and would never see it.
 */
export function leftOnRealFunds(file: string): VenueId[] {
  if (!existsSync(file) || resolve(file) === resolve(config.databasePath)) return [];
  const other = new DatabaseSync(file, { readOnly: true });
  try {
    // A file from before venue accounts holds nothing a server would still resume.
    const has = other.prepare("select 1 from pragma_table_info('venue_accounts') where name = 'mode'").get();
    return has ? venuesAtWork(other).map((r) => r.venue) : [];
  } finally {
    other.close();
  }
}

/** Picking up by itself what it was doing is for a server that restarts, not for one that was away for longer than this. */
const RESUME_WITHIN_MS = 3_600_000;
export const AWAY_NOTE = 'Ended: Flume was away for over an hour, and opens nothing new by itself after that.';
const AWAY_PAUSED = 'Paused: Flume was away for over an hour. Resume to carry on.';

/** This server is running: called at boot and once a minute. */
export const stillHere = (now = Date.now()) => void db.prepare('insert or replace into server (id, alive_at) values (1, ?)').run(now);

/** Every stored iceberg becomes the clip it was showing, as a plain limit order; one with no clip on the book ends. */
function icebergsToLimits(): { user_id: number }[] {
  const rows = db.prepare(`select user_id, key, json, placed_at from manual_orders where json_extract(json, '$.kind') = 'iceberg' and user_id in (select ledger from venue_accounts)`).all() as { user_id: number; key: string; json: string; placed_at: number }[];
  for (const r of rows) {
    db.prepare('delete from manual_orders where user_id = ? and key = ?').run(r.user_id, r.key);
    const { child, clipStart, total: _total, managed: _managed, ...o } = JSON.parse(r.json) as ManualOrderView;
    if (!child) continue;
    const clip: ManualOrderView = { ...o, key: child, kind: 'limit', filled: Math.max(0, (o.filled ?? 0) - (clipStart ?? 0)) };
    db.prepare('insert or replace into manual_orders (user_id, key, json, placed_at) values (?,?,?,?)').run(r.user_id, child, JSON.stringify(clip), r.placed_at);
  }
  return rows;
}

/**
 * Boot, before any account's runner. After a restart everything goes on where it was. After longer (an outage, or weeks
 * in which the server ran in another mode) the account may have been traded since, so nothing new is opened until its
 * owner says so: a market maker is stopped, a TWAP still entering is paused as of when the server left, a session takes no
 * new scalp, a pair no new chunk, and what had opened nothing yet ends (a plan due at a time still ahead is kept). A Kill
 * or a run's end that had not finished only cancels Flume's own orders. A Liquidity Bot lays no more orders, and an iceberg
 * shows no further clip: the one on the book stays as a plain limit. What holds a position is watched as before.
 * Returns the accounts it changed.
 */
export function standDown(now = Date.now()): number[] {
  const { at } = db.prepare('select coalesce((select alive_at from server), (select max(ts) from pnl_snapshots), 0) as at').get() as { at: number };
  if (now - at <= RESUME_WITHIN_MS) return [];
  const running = "status != 'done' and user_id in (select ledger from venue_accounts) returning user_id";
  const changed = atomically(() => [
    ...db.prepare(`update agents set status = case status when 'quoting' then 'paused' else status end, owed = 'cancel', session_equity = null
      where (status = 'quoting' or owed in ('flatten', 'close')) and user_id in (select ledger from venue_accounts) returning user_id`).all(),
    // Nothing open: a session between scalps, a pair before its first chunk, a bot before its first order, a TWAP waiting for
    // a price or conditions that may have come and gone.
    ...db.prepare(`update plans set status = 'done', outcome = 'cancelled', ended_at = ?, state = json_set(state, '$.note', ?)
      where (kind = 'trade' and json_extract(state, '$.scalp') is null or kind = 'neutral' and status = 'waiting' or kind = 'liquidity' and json_extract(state, '$.liq') is null
        or kind = 'twap' and status = 'waiting' and (json_extract(input, '$.startPrice') is not null or coalesce(json_array_length(input, '$.startWhen'), 0) > 0))
        and coalesce(json_extract(state, '$.scheduledFor'), 0) <= ? and ${running}`).all(now, AWAY_NOTE, now),
    // The scalp still open runs to its own target or stop, as after a plain Stop.
    ...db.prepare(`update plans set state = json_set(state, '$.ending', 'cancelled', '$.endClose', json('false'))
      where kind = 'trade' and json_extract(state, '$.ending') is null and json_extract(state, '$.scheduledFor') is null and ${running}`).all(),
    // A Liquidity Bot pulls its orders and ends once flat; what it holds stays under its loss limit.
    ...db.prepare(`update plans set state = json_set(state, '$.liq.away', json('true')) where kind = 'liquidity' and json_extract(state, '$.liq') is not null and ${running}`).all(),
    ...db.prepare(`update plans set state = json_set(state, '$.userPaused', json('true'), '$.pausedSince', coalesce(json_extract(state, '$.pausedSince'), ?), '$.sliceEnds', null, '$.note', ?)
      where kind = 'twap' and status = 'entering' and not coalesce(json_extract(state, '$.closing'), 0) and ${running}`).all(at, AWAY_PAUSED),
    // A pair stops entering once it has had its chunks: what is in stays hedged and watched.
    ...db.prepare(`update plans set state = json_set(state, '$.chunksDone', 1e9) where kind = 'neutral' and status = 'entering' and ${running}`).all(),
    ...icebergsToLimits(),
  ] as { user_id: number }[]);
  return [...new Set(changed.map((r) => r.user_id))];
}
