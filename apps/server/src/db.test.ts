// A database an earlier version made, opened by this one: accounts and their sealed keys come over whole, or stay as they were.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, it, vi } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'db-'));
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** This version opening `file`, as a boot does. */
const open = async (file: string) => {
  process.env.DATABASE_PATH = file;
  vi.resetModules();
  return (await import('./db')).db;
};
type Row = Record<string, unknown>;
const all = (db: DatabaseSync, sql: string) => (db.prepare(sql).all() as Row[]).map((r) => ({ ...r }));

/** A database whose venue_accounts is the table an earlier version kept, with three accounts in it, `wallets` their addresses. */
async function earlier(name: string, mode: boolean, wallets: (string | null)[]) {
  const file = join(dir, name);
  const now = await open(file);
  now.exec(`drop table venue_accounts;
    create table venue_accounts (id integer primary key autoincrement, user_id integer not null references users(id), venue text not null,
      ${mode ? 'mode text not null,' : ''} ledger integer not null unique references users(id), wallet text, account_id integer not null default 0,
      enc blob not null, iv blob not null, tag blob not null, status text not null default 'active', created_at integer not null, updated_at integer not null,
      unique (user_id, venue${mode ? ', mode' : ''}))`);
  const user = now.prepare('insert into users (wallet, created_at) values (?, 0)');
  wallets.forEach((w, i) => {
    const [owner, ledger] = [user.run(`0x${i}`), user.run(`venue:${i}`)].map((r) => Number(r.lastInsertRowid));
    now.prepare(`insert into venue_accounts (user_id, venue, ${mode ? 'mode, ' : ''}ledger, wallet, enc, iv, tag, status, created_at, updated_at)
      values (?, 'gmx', ${mode ? "'testnet', " : ''}?, ?, x'0${i}', x'00', x'00', ?, 1, 2)`).run(owner, ledger, w, i ? 'active' : 'removed');
  });
  now.close();
  return file;
}
const accounts = 'select id, ledger, wallet, enc, status from venue_accounts order by id';
const tables = "select name from sqlite_master where type = 'table' and name like 'venue_accounts%'";

it.each([[true, 'testnet'], [false, 'paper']])('accounts from before there were several per venue become the first there (with a mode: %s)', async (mode, now) => {
  const file = await earlier(`whole-${mode}.sqlite`, mode, ['0xa', '0xb', '0xc']);
  const old = new DatabaseSync(file);
  const before = all(old, accounts);
  old.close();
  const db = await open(file);
  expect(before).toHaveLength(3);
  expect(all(db, accounts)).toEqual(before);
  expect(all(db, 'select distinct mode, slot, label from venue_accounts')).toEqual([{ mode: now, slot: 0, label: null }]);
  expect(all(db, tables)).toEqual([{ name: 'venue_accounts' }]);
  db.close();
});

it.each([true, false])('an upgrade that stops halfway leaves every account where it was, and the next start does it (with a mode: %s)', async (mode) => {
  const file = await earlier(`cut-${mode}.sqlite`, mode, ['0xa', '0xb', null]); // the third cannot be copied
  await expect(open(file)).rejects.toThrow(/NOT NULL/);
  const old = new DatabaseSync(file);
  expect(all(old, tables)).toEqual([{ name: 'venue_accounts' }]);
  expect(all(old, accounts)).toHaveLength(3);
  old.exec("update venue_accounts set wallet = '0xc' where wallet is null");
  old.close();
  const db = await open(file);
  expect(all(db, 'select wallet from venue_accounts order by id')).toEqual([{ wallet: '0xa' }, { wallet: '0xb' }, { wallet: '0xc' }]);
  db.close();
});
