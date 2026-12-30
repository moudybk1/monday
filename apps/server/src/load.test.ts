// What one visitor may take of the things everybody shares: sign-in, live streams, memory and the venues' request limits.

import { afterEach, expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import WebSocket from 'ws';

// Before config loads: nothing in this test may touch a real database, chain, model or chat.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '' });
const { buildApi } = await import('./api');
const { config } = await import('./config');

afterEach(() => vi.useRealTimers());

/** The API over one venue that takes real keys, with a house account whose state the test pushes. */
async function server() {
  const asked = { candles: 0, keys: 0, fail: false };
  const viewers = new Set<(s: never) => void>();
  const driver = {
    kind: 'live', venue: 'hyperliquid', minDepositUsd: () => 10, keyFields: [],
    feed: { specs: () => ({ BTC: {}, ETH: {}, SOL: {}, HYPE: {} }), snapshot: () => null, candles: async () => { asked.candles++; if (asked.fail) throw new Error('down'); return [{ t: 0, o: 1, h: 1, l: 1, c: 1, v: 1 }]; } },
    credentialsFrom: (_: unknown, wallet: string) => ({ wallet, accountId: 0, token: 't', secret: 's' }),
    open: () => ({ connect: async () => { asked.keys++; throw new Error('not a key'); }, close: () => {} }),
  } as never;
  const house = { state: () => ({}), subscribe: (f: (s: never) => void) => (viewers.add(f), () => viewers.delete(f)) } as never;
  const app = await buildApi({
    driver, desks: new Map([['paper', new Map([['hyperliquid', driver], ['aster', driver]])]]) as never,
    world: null, house: () => house, runnerFor: () => null, dropRunner: () => {}, health: () => ({ ok: true }),
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const port = (app.server.address() as { port: number }).port;
  const call = (method: 'GET' | 'POST', url: string, ip: string, cookie = '', payload?: object) => app.inject({ method, url, remoteAddress: ip, headers: { cookie }, payload });
  const demo = async (ip: string) => String((await call('POST', '/api/auth/demo', ip)).headers['set-cookie']).split(';')[0]!;
  /** A live stream from `ip`: resolves once open, `closed` with the code it ends with. */
  const stream = async (ip: string, hello?: object) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { 'x-forwarded-for': ip } });
    const closed = new Promise<number>((ok) => ws.on('close', ok));
    await new Promise((ok, no) => ws.on('open', ok).on('error', no));
    if (hello) ws.send(JSON.stringify(hello));
    return { ws, closed };
  };
  return { app, asked, viewers, call, demo, stream };
}

it('one address has a ceiling over all the wallets it signs in with, and its neighbour does not feel it', async () => {
  const { app, call, demo } = await server();
  const answers: number[] = [];
  for (let w = 0; w < 11; w++) {
    const cookie = await demo('203.0.113.1');
    for (let i = 0; i < 60; i++) answers.push((await call('GET', '/api/me', '203.0.113.1', cookie)).statusCode);
  }
  expect(answers.filter((s) => s === 200)).toHaveLength(600);
  expect((await call('GET', '/api/me', '203.0.113.2', await demo('203.0.113.2'))).statusCode).toBe(200);
  await app.close();
});

it('nobody can use up the sign-in nonces: any number handed out leaves the next visitor theirs, good once and for ten minutes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { app, call } = await server();
  // 60 a minute from each of 200 addresses, more than the server once remembered.
  for (let a = 0; a < 200; a++) for (let i = 0; i < 60; i++) if ((await call('POST', '/api/auth/nonce', `198.51.${a}.1`)).statusCode !== 200) throw new Error(`refused at ${a * 60 + i}`);
  const account = privateKeyToAccount(generatePrivateKey());
  const signed = async (nonce: string) => {
    const message = createSiweMessage({ address: account.address, chainId: config.chain.chainId, domain: new URL(config.webOrigin).host, nonce, uri: config.webOrigin, version: '1' });
    return { message, signature: await account.signMessage({ message }) };
  };
  const nonce = async () => (await call('POST', '/api/auth/nonce', '203.0.113.9')).json().nonce as string;
  const verify = async (body: { message: string; signature: string }) => (await call('POST', '/api/auth/verify', '203.0.113.9', '', body)).statusCode;

  const mine = await signed(await nonce());
  expect(await verify({ ...mine, signature: `0x${'1'.repeat(130)}` })).toBe(401); // someone else's guess does not spend it
  expect((await Promise.all([verify(mine), verify(mine)])).sort()).toEqual([200, 400]); // once, however close together
  expect(await verify(mine)).toBe(400);
  const n = await nonce();
  expect(await verify(await signed(`${n[0] === 'a' ? 'b' : 'a'}${n.slice(1)}`))).toBe(400); // not one of ours
  expect(await verify(await signed('a'.repeat(n.length)))).toBe(400);
  const late = await signed(await nonce());
  vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
  expect(await verify(late)).toBe(400);
  await app.close();
}, 30_000);

it('one address holds a share of the live streams, and a socket that watches nothing or stops answering is dropped', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const { app, viewers, stream } = await server();
  const idle = await Promise.all(Array.from({ length: 50 }, () => stream('203.0.113.1')));
  expect(await (await stream('203.0.113.1')).closed).toBe(1013);
  const watching = await stream('203.0.113.2', { type: 'public' });
  const gone = await stream('203.0.113.3', { type: 'public' });
  await vi.waitFor(() => expect(viewers.size).toBe(2));

  const answered = new Promise((ok) => watching.ws.on('ping', ok));
  gone.ws.pause(); // asleep, or the network went away: it never sees the ping
  vi.advanceTimersByTime(15_000);
  await Promise.all([answered, ...idle.map((s) => s.closed)]);
  await stream('203.0.113.1').then((s) => s.ws.terminate()); // its places are free again
  await new Promise((ok) => setTimeout(ok, 250)); // the answer to the ping arrives
  vi.advanceTimersByTime(15_000);
  await vi.waitFor(() => expect(viewers.size).toBe(1));
  expect(watching.ws.readyState).toBe(WebSocket.OPEN);
  watching.ws.terminate();
  await app.close();
});

it('a viewer that stops reading is dropped before its frames pile up, and one that reads is not', async () => {
  const { app, viewers, stream } = await server();
  const [reads, stalls] = [await stream('203.0.113.1', { type: 'public' }), await stream('203.0.113.2', { type: 'public' })];
  await vi.waitFor(() => expect(viewers.size).toBe(2));
  let got = 0;
  reads.ws.on('message', () => got++);
  stalls.ws.pause();
  const { randomBytes } = await import('node:crypto');
  let sent = 0;
  while (viewers.size === 2 && sent < 200) {
    const state = { noise: randomBytes(75_000).toString('base64') } as never; // ~100 KB that does not compress away
    for (const push of [...viewers]) push(state);
    sent++;
    await vi.waitFor(() => expect(got).toBe(sent), { interval: 2 });
  }
  expect(sent).toBeLessThan(200); // 20 MB would have been waiting by then
  expect(viewers.size).toBe(1);
  expect(reads.ws.readyState).toBe(WebSocket.OPEN);
  for (const s of [reads, stalls]) s.ws.terminate();
  await app.close();
}, 20_000);

it('charts ask a venue only so often, whoever asks and whether or not it answers', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const { app, asked, call } = await server();
  const chart = async (market: string, res: number, venue = 'hyperliquid') => (await call('GET', `/api/candles?market=${market}&res=${res}&venue=${venue}`, '203.0.113.1')).statusCode;
  const all = async () => {
    const out: number[] = [];
    for (const m of ['BTC', 'ETH', 'SOL', 'HYPE']) for (const r of [60, 300, 900, 3600, 14_400, 86_400]) out.push(await chart(m, r));
    return out;
  };
  const first = await all();
  expect([asked.candles, first.filter((s) => s === 200).length, first.filter((s) => s === 503).length]).toEqual([12, 12, 12]);
  expect(await chart('BTC', 60, 'aster')).toBe(200); // another venue has its own
  vi.setSystemTime(Date.now() + 40_000);
  expect(await chart('BTC', 60)).toBe(200); // spent: a chart a little behind, not an error
  expect(asked.candles).toBe(13);
  vi.setSystemTime(Date.now() + 6 * 60_000);
  asked.fail = true;
  await all();
  expect(asked.candles).toBe(25);
  await app.close();
});

it('a venue is asked about only a few new keys a minute, and one address cannot take them all', async () => {
  const { app, asked, call, demo } = await server();
  const add = async (ip: string) => (await call('POST', '/api/venues/hyperliquid/credentials', ip, await demo(ip), {})).statusCode;
  const one: number[] = [];
  for (let i = 0; i < 20; i++) one.push(await add('203.0.113.1'));
  expect([asked.keys, one.filter((s) => s === 429).length]).toEqual([2, 18]);
  expect(await add('203.0.113.2')).not.toBe(429);
  expect(await add('203.0.113.3')).toBe(429);
  expect(asked.keys).toBe(3);
  await app.close();
});

it('one address brings only so many markets to life, a venue is asked for only so many markets\' bars, and the core ones never wait', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const syms = [...Array.from({ length: 60 }, (_, i) => `ALT${i}`), 'BTC'];
  const watched = new Set<string>();
  let bars = 0;
  const driver = {
    kind: 'paper', venue: 'hyperliquid', minDepositUsd: () => 10, keyFields: [],
    feed: {
      specs: () => Object.fromEntries(syms.map((sym) => [sym, { sym, priceTick: 0.1, sizeStep: 0.1, maxLeverage: 5, takerFeeBps: 4 }])), snapshot: () => null, watch: (s: string) => void watched.add(s),
      candles: async () => (bars++, Array.from({ length: 30 }, (_, i) => ({ t: i * 3_600_000, o: 1, h: 1, l: 1, c: 1, v: 1 }))),
    },
  } as never;
  const app = await buildApi({ driver, desks: new Map([['paper', new Map([['hyperliquid', driver]])]]) as never, world: null, house: () => null, runnerFor: () => null, dropRunner: () => {}, health: () => ({}) });
  const call = async (method: 'GET' | 'POST', url: string, ip: string, cookie = '', payload?: object) => (await app.inject({ method, url, remoteAddress: ip, headers: { cookie }, payload })).statusCode;
  // Through the cached read that no request limit covers, then the other two ways to say what a screen shows.
  for (const m of syms) expect(await call('GET', `/api/books?market=${m}`, '203.0.113.1')).toBe(200);
  expect([watched.size, watched.has('BTC')]).toEqual([41, true]);
  expect(await call('POST', '/api/view', '203.0.113.1', '', { sym: 'ALT59' })).toBe(200);
  expect(await call('GET', '/api/book?market=ALT58&step=1', '203.0.113.1')).toBe(200);
  expect([watched.has('ALT59'), watched.has('ALT58')]).toEqual([false, false]);
  watched.clear();
  await call('POST', '/api/view', '203.0.113.1', '', { sym: 'ALT0' }); // one it looks at already stays live
  await call('POST', '/api/view', '203.0.113.2', '', { sym: 'ALT59' }); // and its neighbour has a share of its own
  expect([...watched]).toEqual(['ALT0', 'ALT59']);

  const cookie = String((await app.inject({ method: 'POST', url: '/api/auth/demo' })).headers['set-cookie']).split(';')[0]!;
  const read = (sym: string) => call('GET', `/api/plans/read?sym=${sym}`, '203.0.113.1', cookie);
  const answers: number[] = [];
  for (let i = 0; i < 20; i++) answers.push(await read(`ALT${i}`));
  expect([bars, answers.filter((s) => s === 503).length]).toEqual([18, 11]); // D1 and H4 for nine of them
  expect([await read('ALT0'), await read('BTC')]).toEqual([200, 200]);
  vi.setSystemTime(Date.now() + 61_000);
  expect(await read('ALT15')).toBe(200);
  await app.close();
});
