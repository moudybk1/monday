// Venue accounts and their ledgers.
//
// Everything Flume records for an account (its policy, agent, plans, fills, decisions, journal) is keyed by one number,
// the `user_id` column of those tables, which references users(id) (SQLite enforces it). Each account, one venue in one
// mode (paper or testnet, see AppMode), gets a users row of its own, its ledger, so the same runner, plans and analytics
// serve every venue without a venue column in every table, and the foreign keys hold. A ledger row's wallet is
// `venue:<venue>:<mode>:<user id>`: never an address, so no one can sign in as it. (Until 2026-12-17 a user's Perpl
// account was keyed by the user id itself; Flume left Perpl, and those records are no longer read.)

import { DEFAULT_VENUE, type AppMode, type VenueId } from '@monday/core';
import { config } from './config';
import { db, seal } from './db';
import type { VenueCredentials } from './venue/types';

export interface VenueAccountRow {
  id: number;
  user_id: number;
  venue: VenueId;
  mode: AppMode;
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

const rowOf = (userId: number, venue: VenueId, mode: AppMode) =>
  db.prepare('select * from venue_accounts where user_id = ? and venue = ? and mode = ?').get(userId, venue, mode) as VenueAccountRow | undefined;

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

/** The ledger of a user's account on a venue in a mode: it exists from the first key the user adds there. */
export function ledgerOf(userId: number, venue: VenueId, mode: AppMode = config.baseMode): number | null {
  return rowOf(userId, venue, mode)?.ledger ?? null;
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
export function saveVenueKey(userId: number, venue: VenueId, mode: AppMode, creds: VenueCredentials): number {
  const sealed = seal(JSON.stringify({ token: creds.token, secret: creds.secret }));
  const now = Date.now();
  const had = rowOf(userId, venue, mode);
  if (had) {
    db.prepare("update venue_accounts set wallet = ?, account_id = ?, enc = ?, iv = ?, tag = ?, status = 'active', updated_at = ? where id = ?")
      .run(creds.wallet, creds.accountId, sealed.enc, sealed.iv, sealed.tag, now, had.id);
    return had.ledger;
  }
  db.exec('begin');
  try {
    const ledger = Number(db.prepare('insert into users (wallet, created_at) values (?, ?)').run(`venue:${venue}:${mode}:${userId}`, now).lastInsertRowid);
    db.prepare(`insert into venue_accounts (user_id, venue, mode, ledger, wallet, account_id, enc, iv, tag, status, created_at, updated_at)
      values (?,?,?,?,?,?,?,?,?,'active',?,?)`).run(userId, venue, mode, ledger, creds.wallet, creds.accountId, sealed.enc, sealed.iv, sealed.tag, now, now);
    db.exec('commit');
    return ledger;
  } catch (e) {
    db.exec('rollback');
    throw e;
  }
}

/** Forget a venue key: the sealed secret is overwritten, the row (and so the ledger and its history) stays. */
export function removeVenueKey(userId: number, venue: VenueId, mode: AppMode): void {
  const blank = seal('{}');
  db.prepare("update venue_accounts set enc = ?, iv = ?, tag = ?, status = 'removed', updated_at = ? where user_id = ? and venue = ? and mode = ?")
    .run(blank.enc, blank.iv, blank.tag, Date.now(), userId, venue, mode);
}

/** A key the venue stopped accepting: the account stays, its key is marked revoked until a new one is added. */
export function revokeVenueKey(ledger: number): void {
  db.prepare("update venue_accounts set status = 'revoked', updated_at = ? where ledger = ?").run(Date.now(), ledger);
}

/** Every venue account a user has opened in a mode, connected or not. */
export function venueAccountsOf(userId: number, mode: AppMode): VenueAccountRow[] {
  return db.prepare('select * from venue_accounts where user_id = ? and mode = ? order by id').all(userId, mode) as unknown as VenueAccountRow[];
}
