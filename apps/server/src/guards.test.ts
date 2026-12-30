// The whole server as its own process, on the simulated market: what a stranger without an account can do to everybody else.

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

const dir = mkdtempSync(join(tmpdir(), 'guards-'));
const file = join(dir, 'test.sqlite');
let server: ChildProcess;
let port = 0;

// The clock moves on by what the test sends, and the once-a-minute jobs run every 100 ms.
const CLOCK = `let skew = 0; const now = Date.now, every = setInterval; Date.now = () => now() + skew; process.on('message', (ms) => { skew += ms; });
  globalThis.setInterval = (f, ms, ...a) => every(f, ms === 60000 ? 100 : ms, ...a);`;

beforeAll(async () => {
  const probe = createServer();
  await new Promise<void>((ok) => probe.listen(0, ok));
  port = (probe.address() as AddressInfo).port;
  await new Promise((ok) => probe.close(ok));
  server = spawn(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(CLOCK)}`, '--import', 'tsx', join(import.meta.dirname, 'index.ts')], {
    cwd: join(import.meta.dirname, '..'), stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    // Nothing in this test may touch a real database, chain, model or chat, whatever .env says.
    env: { ...process.env, PORT: String(port), VENUE: 'sim', NETWORK: 'testnet', TESTNET_MODE: '', DATABASE_PATH: file, GOVERNOR_LLM_PROVIDER: '', LLM_API_KEY: '', NANSEN_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '' },
  });
  await vi.waitFor(health, { timeout: 30_000, interval: 100 });
}, 40_000);
afterAll(() => {
  server.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
});

const health = async () => (await (await fetch(`http://127.0.0.1:${port}/api/health`)).json()) as { runners: number };
const post = (path: string, ip: string, cookie = '', body: unknown = {}, method = 'POST') =>
  fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-forwarded-for': ip, 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
/** A demo visitor at `ip` with a simulated account: its cookie, and what opening the account answered. */
async function visit(ip: string) {
  const cookie = String((await post('/api/auth/demo', ip)).headers.get('set-cookie')).split(';')[0]!;
  return { cookie, status: (await post('/api/venues/hyperliquid/credentials', ip, cookie)).status };
}

it('no frame from a stranger stops the server', async () => {
  // Each on a socket of its own: only the sender's may close.
  const send = async (frame: string | Buffer) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((ok) => ws.on('open', ok));
    const closed = new Promise<number>((ok) => ws.on('close', ok));
    ws.send(frame);
    ws.send('not json'); // ends the socket if the frame before it did not
    return closed;
  };
  for (const frame of ['null', '1', '"x"', '[]', '{}', '{"type":"auth","ticket":{}}', '']) expect(await send(frame)).toBe(1008);
  expect(await send('x'.repeat(5_000))).toBe(1009); // over the size limit
  expect((await health()).runners).toBe(0);
  expect(server.exitCode).toBeNull();
});

it('simulated accounts are capped per address and in total, and an idle one gives way', async () => {
  const one = [];
  for (let i = 0; i < 31; i++) one.push((await visit('203.0.113.1')).status);
  expect(one.filter((s) => s === 200)).toHaveLength(30);
  expect(one.at(-1)).toBe(429);

  // One that quotes, so it never gives way to a newcomer.
  const maker = await visit('203.0.113.2');
  const limits = { quoteSizeUsd: 5, maxInventoryUsd: 10, minHalfSpreadBps: 10, maxDailyLossUsd: 20, maxLeverage: 3 };
  expect((await post('/api/policy', '203.0.113.2', maker.cookie, { preset: 'custom', markets: ['BTC'], limits }, 'PUT')).status).toBe(200);
  expect((await post('/api/agent/start', '203.0.113.2', maker.cookie)).status).toBe(200);

  for (let i = 31; i < 200; i++) expect((await visit(`203.0.113.${10 + Math.floor(i / 25)}`)).status).toBe(200);
  expect((await health()).runners).toBe(200);
  expect((await visit('203.0.113.3')).status).toBe(503);

  server.send(61_000); // nobody has looked at the others for a minute
  await vi.waitFor(async () => expect((await visit('203.0.113.4')).status).toBe(200));
  expect((await health()).runners).toBe(200);
  expect(stored()).toEqual(['quoting']);

  server.send(3_600_000); // an hour unseen: all go, and the one that quoted is stopped for good, not started again by the next boot
  await vi.waitFor(async () => expect((await health()).runners).toBe(0), { timeout: 5_000 });
  expect(stored()).toEqual(['paused']);
}, 60_000);

/** The stored status of every agent but the house account's. */
function stored(): string[] {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare("select a.status from agents a join users u on u.id = a.user_id where u.wallet like 'venue:%'").all() as { status: string }[]).map((r) => r.status);
  } finally {
    db.close();
  }
}
