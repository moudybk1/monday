// The server as its own process: what it finds, when it starts, of the one that ran before it.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, expect, it, vi } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'boot-'));
// This process stands in for the real-funds server that ran here: its database is the one it left. Nothing else is real.
const quiet = { GOVERNOR_LLM_PROVIDER: '', LLM_PROVIDER: '', LLM_API_KEY: '', NANSEN_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' };
Object.assign(process.env, quiet, { VENUE: 'sim', DATABASE_PATH: join(dir, 'monday-mainnet.sqlite') });
const { saveVenueKey } = await import('./accounts');
const { db, seal, upsertUser } = await import('./db');

const running = new Set<ChildProcess>();
afterAll(() => {
  for (const p of running) p.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const file = join(dir, 'paper.sqlite');
/** Start a server on simulated orders beside that database: it answers, or why it did not start. */
async function boot(env: Record<string, string> = {}) {
  const probe = createServer();
  await new Promise<void>((ok) => probe.listen(0, ok));
  const { port } = probe.address() as AddressInfo;
  await new Promise((ok) => probe.close(ok));
  const server = spawn(process.execPath, ['--import', 'tsx', join(import.meta.dirname, 'index.ts')], {
    cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, ...quiet, PORT: String(port), VENUE: 'sim', NETWORK: 'testnet', TESTNET_MODE: '', LEAVE_REAL_FUNDS: '', DATABASE_PATH: file, ...env },
  });
  running.add(server);
  let said = '';
  server.stderr!.on('data', (d) => void (said += d));
  const gone = new Promise<string>((ok) => server.on('exit', () => ok(said)));
  const up = vi.waitFor(async () => void (await fetch(`http://127.0.0.1:${port}/api/health`)), { timeout: 30_000, interval: 100 }).then(() => 'up');
  return { answer: await Promise.race([gone, up.catch(() => 'no answer')]), stop: () => (server.kill('SIGKILL'), gone) };
}

it('a server without real funds does not start over work a real-funds one left unfinished, unless told that it is looked after', async () => {
  const ledger = saveVenueKey(upsertUser('0x1'), 'paradex', 'mainnet', { wallet: '0x1', accountId: 0, token: 't', secret: 's' });
  db.prepare("insert into agents (user_id, status, owed) values (?, 'killed', 'flatten')").run(ledger);
  expect((await boot()).answer).toMatch(/Real-funds accounts on Paradex still have .* LEAVE_REAL_FUNDS=yes/s);
  const told = await boot({ LEAVE_REAL_FUNDS: 'yes' });
  expect(told.answer).toBe('up');
  await told.stop();
  db.prepare('update agents set owed = null').run(); // finished there
  const settled = await boot();
  expect(settled.answer).toBe('up');
  await settled.stop();
}, 60_000);

it('one that was away for long stops its market makers and tells their owners', async () => {
  const paper = new DatabaseSync(file);
  const now = Date.now();
  try {
    expect((paper.prepare('select alive_at from server').get() as { alive_at: number }).alive_at).toBeGreaterThan(now - 60_000); // written at boot
    const user = Number(paper.prepare("insert into users (wallet, created_at) values ('0x2', ?)").run(now).lastInsertRowid);
    const ledger = Number(paper.prepare("insert into users (wallet, created_at) values ('venue:hyperliquid:paper:0x2', ?)").run(now).lastInsertRowid);
    paper.prepare("insert into venue_accounts (user_id, venue, mode, ledger, wallet, enc, iv, tag, created_at, updated_at) values (?, 'hyperliquid', 'paper', ?, '0x2', x'00', x'00', x'00', ?, ?)").run(user, ledger, now, now);
    paper.prepare("insert into agents (user_id, status) values (?, 'quoting')").run(ledger);
    paper.prepare('update server set alive_at = ?').run(now - 2 * 3_600_000);
    const server = await boot();
    expect(server.answer).toBe('up');
    await server.stop();
    expect(paper.prepare('select status from agents where user_id = ?').get(ledger)).toEqual({ status: 'paused' });
    expect(paper.prepare("select message from alerts where user_id = ? and message like 'Flume was away for over an hour%'").all(ledger)).toHaveLength(1);
  } finally {
    paper.close();
  }
}, 60_000);

it('hand orders Flume works itself go on after a restart, with nobody opening the app', async () => {
  const paper = new DatabaseSync(file);
  const now = Date.now();
  try {
    const user = Number(paper.prepare("insert into users (wallet, created_at) values ('0x3', ?)").run(now).lastInsertRowid);
    const ledger = Number(paper.prepare("insert into users (wallet, created_at) values ('venue:hyperliquid:paper:0x3', ?)").run(now).lastInsertRowid);
    const key = seal(JSON.stringify({ token: 't', secret: 's' }));
    paper.prepare("insert into venue_accounts (user_id, venue, mode, ledger, wallet, enc, iv, tag, created_at, updated_at) values (?, 'hyperliquid', 'paper', ?, '0x3', ?, ?, ?, ?, ?)").run(user, ledger, key.enc, key.iv, key.tag, now, now);
    // A trailing stop whose position is gone: whoever watches it lets go of it.
    const trail = { key: 'flume:trail:1', sym: 'BTC', side: 'ask', kind: 'trailing', role: 'close', size: 0.01, price: null, triggerPrice: null, reduceOnly: true, leverage: 5, placedAt: now, managed: true, callbackPct: 1 };
    paper.prepare('insert into manual_orders (user_id, key, json, placed_at) values (?, ?, ?, ?)').run(ledger, trail.key, JSON.stringify(trail), now);
    const server = await boot();
    expect(server.answer).toBe('up');
    await vi.waitFor(() => expect(paper.prepare('select key from manual_orders where user_id = ?').all(ledger)).toEqual([]), { timeout: 20_000, interval: 200 });
    await server.stop();
  } finally {
    paper.close();
  }
}, 60_000);
