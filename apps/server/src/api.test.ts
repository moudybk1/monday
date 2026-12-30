import { expect, it } from 'vitest';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
const { buildApi } = await import('./api');
const { config } = await import('./config');

/** The API with a scripted runner behind every user: it records what it was told to do. */
async function harness() {
  const calls: string[] = [];
  const runner = { status: 'quoting', lastSeenAt: 0, kill: async () => void calls.push('kill'), pause: async () => void calls.push('pause'), state: () => ({}), subscribe: () => () => {}, makerMarkets: () => [], committed: () => ({ makerUsd: 0, plansUsd: 0 }), resumeCleanup: async () => {}, view: () => {}, hedgedMarkets: () => [] };
  // The default venue on paper: one click opens a simulated account, which every signed-in user here has.
  const driver = {
    kind: 'paper', venue: 'hyperliquid', feed: { specs: () => ({}), snapshot: () => null, candles: async () => [] }, minDepositUsd: () => 10,
    keyFields: [], credentialsFrom: (_b: unknown, wallet: string) => ({ wallet, accountId: 0, token: 'paper', secret: 'paper' }),
    open: () => ({ connect: async () => ({ accountId: 0, balanceUsd: 1_000, canTrade: true }), close: () => {} }),
  } as never;
  const app = await buildApi({
    driver, desks: new Map([['paper', new Map([['hyperliquid', driver]])]]) as never,
    world: null, house: () => null, runnerFor: () => runner as never, dropRunner: () => {}, health: () => ({ ok: true }),
  });
  const signIn = async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/demo' });
    const cookie = String(res.headers['set-cookie']).split(';')[0];
    await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers: { cookie }, payload: {} });
    return { cookie, wallet: res.json().wallet as string };
  };
  return { app, calls, signIn };
}

it('Stop and Kill still go through after polling has used up the request budget', async () => {
  const { app, calls, signIn } = await harness();
  const { cookie } = await signIn();
  let last = 0;
  for (let i = 0; i < 61; i++) last = (await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).statusCode;
  expect(last).toBe(429); // the ordinary budget is spent
  expect((await app.inject({ method: 'POST', url: '/api/agent/pause', headers: { cookie } })).statusCode).toBe(200);
  expect((await app.inject({ method: 'POST', url: '/api/agent/kill', headers: { cookie } })).statusCode).toBe(200);
  expect(calls).toEqual(['pause', 'kill']);
  await app.close();
});

it('one address gets 60 sign-ins a minute, whatever session it already has and however it spells the path', async () => {
  const { app } = await harness();
  const demo = (url: string, remoteAddress: string, cookie = '') => app.inject({ method: 'POST', url, remoteAddress, headers: { cookie } });
  const first = await demo('/api/auth/demo', '2001:db8:1:2::1');
  const cookie = String(first.headers['set-cookie']).split(';')[0]!;
  for (let i = 0; i < 59; i++) expect((await demo('/api/auth/demo', `2001:db8:1:2::${i + 2}`, cookie)).statusCode).toBe(200);
  expect((await demo('/api/auth/demo', '2001:db8:1:2:a:b:c:d', cookie)).statusCode).toBe(429); // the same /64
  expect((await demo('/%61pi/auth/demo', '2001:db8:1:2::1')).statusCode).toBe(429);
  expect((await demo('/api/auth/demo', '2001:db8:1:3::1')).statusCode).toBe(200); // the network next door
  await app.close();
});

it('a tab still showing account A cannot stop account B, who signed in from another tab', async () => {
  const { app, calls, signIn } = await harness();
  const a = await signIn();
  const b = await signIn(); // the shared cookie now belongs to B
  const stale = await app.inject({ method: 'POST', url: '/api/agent/pause', headers: { cookie: b.cookie, 'x-monday-account': a.wallet } });
  expect(stale.statusCode).toBe(409);
  expect(stale.json().error).toBe('account_changed');
  expect(calls).toEqual([]); // nobody was stopped
  const fresh = await app.inject({ method: 'POST', url: '/api/agent/pause', headers: { cookie: b.cookie, 'x-monday-account': b.wallet.toLowerCase() } });
  expect(fresh.statusCode).toBe(200);
  expect(calls).toEqual(['pause']);
  await app.close();
});

it('signing out ends that account\'s live stream', async () => {
  const { app, signIn } = await harness();
  const { WebSocket } = await import('ws');
  const url = await app.listen({ port: 0, host: '127.0.0.1' }); // a real socket: the stream counts them by address
  const { cookie } = await signIn();
  const { ticket } = (await app.inject({ method: 'GET', url: '/api/ws-ticket', headers: { cookie } })).json();
  const ws = new WebSocket(`${url.replace('http', 'ws')}/ws`);
  await new Promise((ok) => ws.on('open', ok));
  const closed = new Promise<number>((ok) => ws.on('close', ok));
  ws.send(JSON.stringify({ type: 'auth', ticket }));
  await new Promise((ok) => ws.once('message', ok)); // subscribed: the first state arrives
  await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
  expect(await closed).toBe(4401);
  await app.close();
});

it('SIWE: fresh unrelated nonces, the message\'s own validity window, and signing out voids a copied cookie', async () => {
  const { app } = await harness();
  const { privateKeyToAccount, generatePrivateKey } = await import('viem/accounts');
  const { createSiweMessage } = await import('viem/siwe');
  const { config } = await import('./config');
  const account = privateKeyToAccount(generatePrivateKey());
  const nonce = async () => (await app.inject({ method: 'POST', url: '/api/auth/nonce' })).json().nonce as string;
  const signIn = async (extra: Partial<Parameters<typeof createSiweMessage>[0]> = {}) => {
    const message = createSiweMessage({
      address: account.address, chainId: config.chain.chainId, domain: new URL(config.webOrigin).host, nonce: await nonce(),
      uri: config.webOrigin, version: '1', ...extra,
    });
    return app.inject({ method: 'POST', url: '/api/auth/verify', payload: { message, signature: await account.signMessage({ message }) } });
  };
  const [a, b] = [await nonce(), await nonce()];
  expect(a.slice(1)).not.toBe(b.slice(0, -1)); // viem's nonces overlapped like this
  expect((await signIn({ expirationTime: new Date(Date.now() - 1000) })).json().error).toBe('bad_time');
  expect((await signIn({ notBefore: new Date(Date.now() + 60_000) })).json().error).toBe('bad_time');
  expect((await signIn({ issuedAt: new Date('2020-01-01') })).json().error).toBe('bad_time');
  const first = await signIn();
  expect(first.statusCode).toBe(200);
  const cookie = String(first.headers['set-cookie']).split(';')[0];
  expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).statusCode).toBe(200);
  await app.inject({ method: 'POST', url: '/api/auth/logout', headers: { cookie } });
  // The browser dropped it; a copy kept elsewhere must not work either.
  expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie } })).statusCode).toBe(401);
  expect((await app.inject({ method: 'GET', url: '/api/ws-ticket', headers: { cookie } })).statusCode).toBe(401);
  await new Promise((ok) => setTimeout(ok, 2)); // a new cookie is issued after the sign-out, not in the same millisecond
  const again = String((await signIn()).headers['set-cookie']).split(';')[0];
  expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie: again } })).statusCode).toBe(200);
  await app.close();
});

it("the alerts are the signed-in user's own, and a TWAP exit is checked before it reaches the account", async () => {
  const { app, signIn } = await harness();
  const { tell } = await import('./alerts');
  const { ledgerOf } = await import('./accounts');
  const { upsertUser } = await import('./db');
  expect((await app.inject({ method: 'GET', url: '/api/alerts' })).statusCode).toBe(401);
  const [a, b] = [await signIn(), await signIn()];
  tell(ledgerOf(upsertUser(a.wallet), 'hyperliquid', 'paper')!, 'info', 'TWAP long BTC: done', true);
  const get = async (cookie: string) => (await app.inject({ method: 'GET', url: '/api/alerts', headers: { cookie } })).json();
  const mine = await get(a.cookie);
  expect(mine).toMatchObject({ seen: 0, telegram: 'off', alerts: [{ message: 'TWAP long BTC: done', venue: 'hyperliquid', mode: 'paper', push: true }] });
  expect((await get(b.cookie)).alerts).toEqual([]);
  await app.inject({ method: 'POST', url: '/api/alerts/seen', headers: { cookie: a.cookie }, payload: { id: mine.alerts[0].id } });
  expect((await get(a.cookie)).seen).toBe(mine.alerts[0].id);
  expect((await app.inject({ method: 'POST', url: '/api/alerts/telegram', headers: { cookie: a.cookie } })).json().error).toBe('telegram_off');
  const res = await app.inject({ method: 'POST', url: '/api/plans/exit', headers: { cookie: a.cookie }, payload: { sym: 'BTC', sharePct: 100, durationMin: 1, style: 'balanced', limitPrice: null } });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ field: 'durationMin', message: 'Duration must be at least 5.' });
  await app.close();
});

it("the fills to export are the signed-in user's own, one row per fill, and add up to the page's Net PnL", async () => {
  const { app, signIn } = await harness();
  const { ledgerOf } = await import('./accounts');
  const { db, journal, upsertUser } = await import('./db');
  const [a, b] = [await signIn(), await signIn()];
  const ledger = ledgerOf(upsertUser(a.wallet), 'hyperliquid', 'paper')!;
  const plan = (kind: string, state: object) => Number(db.prepare("insert into plans (user_id, kind, sym, input, state, status, target_size, created_at, ended_at) values (?,?,'BTC','{}',?,'done',1,?,?)").run(ledger, kind, JSON.stringify(state), Date.now(), Date.now()).lastInsertRowid);
  const [twap, pair] = [plan('twap', {}), plan('neutral', { fundingUsd: 0.4 })];
  const fill = (id: string, o: { fee: number; realized?: number; external?: number; ctx?: object; plan?: number; ts?: number }) =>
    db.prepare("insert into fills (id, user_id, sym, side, price, size, fee, is_maker, ts, realized, external, ctx, plan_id) values (?,?,'BTC','bid',60000,0.01,?,1,?,?,?,?,?)")
      .run(id, ledger, o.fee, o.ts ?? Date.now(), o.realized ?? null, o.external ?? 0, o.ctx ? JSON.stringify(o.ctx) : null, o.plan ?? null);
  fill('maker', { fee: 0.1, realized: 1 });
  fill('twap', { fee: 0.2, plan: twap });
  fill('hand', { fee: 0.3, external: 1, ctx: { manual: 1 } });
  fill('elsewhere', { fee: 5, external: 1 }); // placed on the exchange itself: not Flume's
  fill('old', { fee: 7, ts: Date.now() - 40 * 86_400_000 });
  journal(ledger, 'hedge_fill', 'BTC', 600, { plan: pair, venue: 'aster', buy: false, size: 0.01, price: 60_000, fee: 0.25, realized: 0 });
  const get = async (path: string, cookie = a.cookie) => (await app.inject({ method: 'GET', url: `/api${path}`, headers: { cookie } })).json();
  const rows = await get('/fills?days=30&mode=all');
  expect(rows.map((r: { mode: string; venue?: string; plan: number | null; funding?: boolean }) => [r.mode, r.venue, r.plan, Boolean(r.funding)]).sort()).toEqual([
    ['maker', 'hyperliquid', null, false], ['manual', 'hyperliquid', null, false], ['neutral', undefined, pair, true], ['neutral', 'aster', pair, false], ['twap', 'hyperliquid', twap, false],
  ]);
  const net = rows.reduce((s: number, r: { realized: number | null; fee: number }) => s + (r.realized ?? 0) - r.fee, 0);
  expect(net).toBeCloseTo((await get('/analytics?days=30&mode=all')).summary.netUsd, 9);
  expect(net).toBeCloseTo(1 + 0.4 - 0.1 - 0.2 - 0.3 - 0.25, 9);
  expect((await get('/fills?days=30&mode=twap')).map((r: { plan: number }) => r.plan)).toEqual([twap]);
  expect(await get('/fills?days=30&mode=all', b.cookie)).toEqual([]);
  expect((await app.inject({ method: 'GET', url: '/api/fills' })).statusCode).toBe(401);
  await app.close();
});

it('the TWAP report dates each TWAP by when it started, not when it was scheduled', async () => {
  const { app, signIn } = await harness();
  const { ledgerOf } = await import('./accounts');
  const { db, upsertUser } = await import('./db');
  const a = await signIn();
  const ledger = ledgerOf(upsertUser(a.wallet), 'hyperliquid', 'paper')!;
  const DAY = 86_400_000, now = Date.now();
  const add = (createdAt: number, startedAt?: number) => db.prepare("insert into plans (user_id, kind, sym, input, state, status, target_size, created_at) values (?,'twap','BTC',?,?,'open',1,?)")
    .run(ledger, JSON.stringify({ kind: 'twap', bias: 'long', style: 'passive' }), JSON.stringify({ arrival: 60_000, filled: 0.01, cost: 600, startedAt }), createdAt);
  add(now - 12 * DAY, now - 6 * DAY); // scheduled before the last 7 days, started within them
  add(now - 2 * DAY); // from before a TWAP could start later
  add(now - 12 * DAY);
  const rows = (await app.inject({ method: 'GET', url: '/api/plans/execution?days=7', headers: { cookie: a.cookie } })).json();
  expect(rows.map((r: { startedAt: number }) => r.startedAt)).toEqual([now - 2 * DAY, now - 6 * DAY]);
  await app.close();
});

it('refuses a leverage that is not a whole number, and says which field', async () => {
  const { app, signIn } = await harness();
  const { cookie } = await signIn();
  const res = await app.inject({
    method: 'PUT', url: '/api/policy', headers: { cookie },
    payload: { preset: 'custom', markets: ['BTC'], limits: { quoteSizeUsd: 10, maxInventoryUsd: 100, minHalfSpreadBps: 4, maxDailyLossUsd: 10, maxLeverage: 2.5 } },
  });
  expect(res.statusCode).toBe(400);
  expect(res.json()).toMatchObject({ error: 'invalid_request', field: 'limits.maxLeverage', message: 'Max leverage: must be a whole number, like 3x' });
  await app.close();
});

it('the grouped book reads every level the feed holds, buckets bids down and asks up, and caps the rows', async () => {
  const depths: (number | undefined)[] = [];
  // 300 bid and ask levels 0.1 apart: far more than the 15 a default snapshot keeps.
  const lv = (from: number, dir: 1 | -1) => Array.from({ length: 300 }, (_, i) => ({ price: Math.round((from + dir * i * 0.1) * 10) / 10, size: 1 }));
  const feed = {
    specs: () => ({ BTC: { priceTick: 0.1 } }),
    snapshot: (_: string, depth?: number) => (depths.push(depth), { bids: lv(65_000, -1), asks: lv(65_000.1, 1) }),
    candles: async () => [],
  };
  const driver = { kind: 'sim', feed, minDepositUsd: () => 10 } as never;
  const app = await buildApi({
    driver, desks: new Map([['paper', new Map([['hyperliquid', driver]])]]) as never,
    world: null, house: () => null, runnerFor: () => null as never, dropRunner: () => {}, health: () => ({ ok: true }),
  });
  const res = await app.inject({ method: 'GET', url: '/api/book?market=BTC&step=10&rows=3' });
  expect(res.statusCode).toBe(200);
  expect(depths).toEqual([Infinity]);
  expect(res.json()).toEqual({
    bids: [{ price: 65_000, size: 1 }, { price: 64_990, size: 100 }, { price: 64_980, size: 100 }],
    asks: [{ price: 65_010, size: 100 }, { price: 65_020, size: 100 }, { price: 65_030, size: 100 }],
  });
  expect((await app.inject({ method: 'GET', url: '/api/book?market=BTC&step=0' })).statusCode).toBe(400);
});

it('a page drawn for paper, and its session, do nothing on a server that has moved to real funds', async () => {
  const { app, calls, signIn } = await harness();
  const { cookie } = await signIn();
  const was = { baseMode: config.baseMode, modes: config.modes, realFunds: config.realFunds };
  const stop = async (cookie: string, headers: Record<string, string> = {}, query = '') => {
    const res = await app.inject({ method: 'POST', url: `/api/agent/pause${query}`, headers: { cookie, ...headers } });
    return [res.statusCode, res.json().error];
  };
  expect(await stop(cookie)).toEqual([200, undefined]); // paper: a page that names no mode means the server's own
  expect(await stop(cookie, { 'x-flume-mode': 'testnet' })).toEqual([409, 'mode_changed']); // which this one does not run
  expect(await stop(cookie, {}, '?mode=mainnet')).toEqual([409, 'mode_changed']);
  expect(await stop(cookie, { 'x-flume-venue': 'perpl' })).toEqual([409, 'mode_changed']); // nor may an unknown venue mean the default one
  calls.length = 0;
  try {
    Object.assign(config, { baseMode: 'mainnet', modes: ['mainnet'], realFunds: true });
    expect((await app.inject({ method: 'GET', url: '/api/me', headers: { cookie, 'x-flume-mode': 'mainnet' } })).statusCode).toBe(401); // signed in on paper
    for (const headers of [{}, { 'x-flume-mode': 'paper' }, { 'x-flume-mode': 'testnet' }]) expect(await stop(cookie, headers as never)).toEqual([409, 'mode_changed']);
    expect(await stop(cookie, { 'x-flume-mode': 'mainnet' })).toEqual([401, 'unauthorized']);
    expect(calls).toEqual([]);
  } finally {
    Object.assign(config, was);
  }
  expect(await stop(cookie, { 'x-flume-mode': 'paper' })).toEqual([200, undefined]);
  await app.close();
});
