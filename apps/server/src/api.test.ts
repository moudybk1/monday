import { afterEach, expect, it, vi } from 'vitest';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
vi.mock('./chain', async (real) => {
  const chain = await real<typeof import('./chain')>();
  return { ...chain, onchainPolicyHash: vi.fn(chain.onchainPolicyHash) }; // what the registry says, for the test that needs one
});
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

/** A demo user with a real Trade tab on two simulated venues: ETH at 1000, `size` on offer at each side of the book. */
async function desks() {
  const { ManualDesk } = await import('./manual');
  const { SimVenue } = await import('./venue/sim');
  const { ledgerOf, venueAccount } = await import('./accounts');
  const { upsertUser } = await import('./db');
  const spec = { sym: 'ETH', marketId: 0, priceTick: 0.1, sizeStep: 0.001, makerFeeBps: 1, takerFeeBps: 4, maxLeverage: 20, maintLeverage: 40 };
  const book = { half: 0.1, size: 50 };
  const feed = {
    specs: () => ({ ETH: spec }), candles: async () => [],
    snapshot: (sym: string) => (sym !== 'ETH' ? null : {
      sym, mark: 1_000, oracle: 1_000, mid: 1_000, bestBid: 1_000 - book.half, bestAsk: 1_000 + book.half, fundingRate: 0, openInterest: 0, updatedAt: Date.now(),
      bids: [{ price: 1_000 - book.half, size: book.size }], asks: [{ price: 1_000 + book.half, size: book.size }],
    }),
  };
  const driver = (venue: string) => ({
    kind: 'paper', venue, feed, minDepositUsd: () => 5, keyFields: [], detectAccount: async () => ({ accountId: 0, balanceUsd: 1_000 }),
    credentialsFrom: (b: { master?: string } | null, wallet: string) => ({ wallet: b?.master ?? wallet, accountId: 0, token: 't', secret: 's' }),
    open: () => ({ connect: async () => ({ accountId: 0, balanceUsd: 1_000, canTrade: true }), close: () => {} }),
  });
  const venues = ['hyperliquid', 'aster'] as const;
  const runners = new Map<number, object>();
  const app = await buildApi({
    driver: driver('hyperliquid') as never, desks: new Map([['paper', new Map(venues.map((v) => [v, driver(v)]))]]) as never, world: null, house: () => null,
    runnerFor: (l: number) => (venueAccount(l)?.status === 'active' ? runners.get(l) ?? null : null) as never, // as index.ts: none for a key that stopped working
    dropRunner: () => {}, health: () => ({ ok: true }),
  });
  const res = await app.inject({ method: 'POST', url: '/api/auth/demo' });
  const headers = { cookie: String(res.headers['set-cookie']).split(';')[0]! }, uid = upsertUser(res.json().wallet);
  const free = { hyperliquid: 1_000, aster: 1_000 };
  const open = async (venue: (typeof venues)[number]) => {
    await app.inject({ method: 'POST', url: `/api/venues/${venue}/credentials`, headers, payload: {} });
    const v = new SimVenue(feed as never, { wallet: venue, accountId: 0, token: 't', secret: 's' }, () => {});
    await v.connect();
    const ledger = ledgerOf(uid, venue, 'paper')!;
    const manual = new ManualDesk(ledger, feed as never, () => v, () => {});
    runners.set(ledger, {
      status: 'idle', feed, manual, view: () => {}, connect: async () => {}, pause: async () => {}, resumeCleanup: async () => {}, committed: () => ({ makerUsd: 0, plansUsd: 0 }), makerMarkets: () => [], takenMarkets: () => [],
      state: () => ({ account: { equityUsd: 1_000 }, pnl: { todayUsd: 0 } }), plans: { running: () => [], markets: () => [] }, freeUsd: () => free[venue], sessionNow: () => v, closeAllByHand: () => manual.closeAll([]),
    });
    return { v, manual, ledger, hold: (side: 'bid' | 'ask', size: number) => v.placeOrder({ sym: 'ETH', side, size, leverage: 5 }) };
  };
  const [hl, aster] = [await open('hyperliquid'), await open('aster')];
  /** The answer; with the clock by hand, it runs on until there is one. */
  const post = async (url: string, payload: object = {}) => {
    let done = !vi.isFakeTimers();
    const out = app.inject({ method: 'POST', url, headers, payload }).then((r) => ((done = true), r));
    while (!done) await vi.advanceTimersByTimeAsync(100);
    return out;
  };
  const get = (url: string) => app.inject({ method: 'GET', url, headers });
  return { app, hl, aster, free, book, post, get, sizes: () => [hl, aster].map((x) => x.v.position('ETH').size) };
}
const byHand = () => vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
afterEach(() => void vi.useRealTimers());

it('polling, the grouped book included, never blocks getting out: cancel, close and a stop loss go through, a new order waits', async () => {
  const t = await desks();
  await t.hl.hold('bid', 0.1);
  for (let i = 0; i < 70; i++) expect((await t.get('/api/book?market=ETH&step=1')).statusCode).toBe(200);
  for (let i = 0; i < 61; i++) await t.get('/api/me');
  const order = { sym: 'ETH', side: 'bid', kind: 'market', size: 0.1, leverage: 5 };
  expect((await t.post('/api/manual/orders', order)).statusCode).toBe(429);
  for (const [url, body] of [['protect', { sym: 'ETH', slPrice: 900 }], ['orders/cancel-all', {}], ['close', { sym: 'ETH' }], ['close-all', {}]] as const) {
    expect([url, (await t.post(`/api/manual/${url}`, body)).statusCode]).toEqual([url, 200]);
  }
  let last = 0;
  for (let i = 0; i < 240; i++) last = (await t.post('/api/manual/orders/cancel-all')).statusCode;
  expect(last).toBe(429); // a budget of their own, not none
  await t.app.close();
});

it('Close and Close All answer what is still open', async () => {
  const t = await desks();
  await t.hl.hold('bid', 0.1);
  t.book.half = 30; // 3% off: past what a close may take
  byHand();
  expect((await t.post('/api/manual/close', { sym: 'ETH' })).json()).toEqual({ ok: true, left: 0.1 });
  expect((await t.post('/api/manual/close-all')).json()).toEqual({ closed: [], left: [{ sym: 'ETH', size: 0.1 }] });
  t.book.half = 0.1;
  expect((await t.post('/api/manual/close-all')).json()).toEqual({ closed: ['ETH'], left: [] });
  expect((await t.post('/api/manual/close', { sym: 'ETH' })).json()).toEqual({ ok: true, left: 0 });
  await t.app.close();
});

it('multi-leg: a leg still settling is waited for, a refused one undoes the other whichever way that moved, and a failed undo is told', async () => {
  const t = await desks();
  byHand();
  const legs = (a: 'bid' | 'ask', size = 0.4) => t.post('/api/multileg', { legs: [{ venue: 'hyperliquid', sym: 'ETH', side: a, size, leverage: 5 }, { venue: 'aster', sym: 'ETH', side: a === 'bid' ? 'ask' : 'bid', size, leverage: 5 }] });
  // Hyperliquid's fill takes four seconds to show in its position, as on GMX.
  const position = t.hl.v.position.bind(t.hl.v), from = Date.now(), settling = () => Date.now() - from < 4_000;
  Object.assign(t.hl.v, { settling, position: (s: string) => (settling() ? { size: 0, entryPrice: 0 } : position(s as never)) });
  expect((await legs('bid')).json().legs).toMatchObject([{ filled: 0.4, unwound: 0, error: null }, { filled: 0.4, unwound: 0, error: null }]);
  expect(t.sizes()).toEqual([0.4, -0.4]);
  // Now the leg on Hyperliquid makes its long smaller, and Aster refuses: the long is put back.
  t.free.aster = 0;
  await t.aster.hold('bid', 0.4);
  expect((await legs('ask', 0.2)).json().legs).toMatchObject([{ filled: 0.2, unwound: 0.2, error: null }, { filled: 0, error: expect.stringMatching(/margin/) }]);
  expect(t.sizes()).toEqual([0.4, 0]);
  // Nothing on offer to undo it with: the user hears that the leg stands alone.
  const send = t.hl.v.placeOrder.bind(t.hl.v);
  t.hl.v.placeOrder = async (o) => (o.side === 'bid' ? '' : send(o));
  expect((await legs('ask', 0.2)).json().legs[0]).toMatchObject({ filled: 0.2, unwound: 0, error: expect.stringMatching(/Only 0 of the 0.2 to cut back was taken/) });
  await t.app.close();
});

it('another account\'s key is refused while an order is stored on one whose key stopped working', async () => {
  const t = await desks();
  const { db } = await import('./db');
  const ice = await t.post('/api/manual/orders', { sym: 'ETH', side: 'bid', kind: 'iceberg', price: 990, size: 0.5, visibleSize: 0.1, leverage: 5 });
  expect(ice.json()).toMatchObject([{ kind: 'iceberg' }]);
  db.prepare("update venue_accounts set status = 'revoked' where ledger = ?").run(t.hl.ledger);
  const res = await t.post('/api/venues/hyperliquid/credentials', { master: '0x00000000000000000000000000000000000000aa' });
  expect([res.statusCode, res.json().error]).toEqual([409, 'plans_running']);
  await t.app.close();
});

it('Route Across Venues: reduce-only closes what each account holds, and exits go in where it opens', async () => {
  const t = await desks();
  const route = (o: object) => t.post('/api/route/order', { sym: 'ETH', side: 'ask', size: 1, leverage: 5, ...o });
  expect((await route({ reduceOnly: true })).json().error).toBe('no_route'); // nobody holds a long
  await t.hl.hold('bid', 0.3);
  await t.aster.hold('ask', 0.2); // the same side as the sell: not closed, not grown
  const quote = (await t.get('/api/route?sym=ETH&side=ask&size=1&reduceOnly=1')).json();
  expect(quote).toMatchObject([{ venue: 'hyperliquid', fillable: 0.3, take: 0.3 }]);
  expect(quote).toHaveLength(1);
  expect((await route({ reduceOnly: true })).json()).toMatchObject({ legs: [{ venue: 'hyperliquid', size: 0.3, ok: true }], unrouted: 0.7 });
  expect(t.sizes()).toEqual([0, -0.2]);
  expect((await route({ reduceOnly: true, slPrice: 1_100 })).json()).toMatchObject({ error: 'invalid_order', field: 'tpPrice' });
  // Without it: 0.1 on offer at each venue, so both open, each with its own exits (Aster's short was 0.2 already).
  t.book.size = 0.1;
  expect((await route({ size: 0.2, slPrice: 1_100, tpPrice: 900 })).json()).toMatchObject({ legs: [{ ok: true }, { ok: true }], unrouted: 0 });
  expect([t.hl, t.aster].map((x) => x.manual.views().orders.map((o) => [o.role, +o.size.toFixed(6)]).sort())).toEqual([[['sl', 0.1], ['tp', 0.1]], [['sl', 0.3], ['tp', 0.3]]]);
  await t.app.close();
});

it('Cancel All says how many orders are still working', async () => {
  const t = await desks();
  for (const price of [990, 980]) await t.post('/api/manual/orders', { sym: 'ETH', side: 'bid', kind: 'limit', size: 0.1, leverage: 5, price });
  const cancel = t.hl.v.cancelOrder.bind(t.hl.v);
  let refused = 0;
  t.hl.v.cancelOrder = async (k) => {
    if (refused++) throw new Error('rate limited');
    return cancel(k);
  };
  expect((await t.post('/api/manual/orders/cancel-all')).json()).toEqual({ cancelled: 1, left: 1 });
  expect((await t.post('/api/manual/orders/cancel', { keys: t.hl.manual.views().orders.map((o) => o.key) })).json()).toEqual({ cancelled: 0, left: 1 });
  t.hl.v.cancelOrder = cancel;
  expect((await t.post('/api/manual/orders/cancel-all')).json()).toEqual({ cancelled: 1, left: 0 });
  await t.app.close();
});

it("a Liquidity Bot's fills show in Performance under their own mode", async () => {
  const { db } = await import('./db');
  const t = await desks();
  const plan = Number(db.prepare("insert into plans (user_id, kind, sym, input, state, status, target_size, created_at) values (?, 'liquidity', 'ETH', '{}', '{}', 'open', 0, ?)").run(t.hl.ledger, Date.now()).lastInsertRowid);
  db.prepare("insert into fills (id, user_id, sym, side, price, size, fee, is_maker, ts, plan_id, ctx) values ('bot-1', ?, 'ETH', 'bid', 1000, 0.1, 0.01, 1, ?, ?, '{}')").run(t.hl.ledger, Date.now(), plan);
  expect((await t.get('/api/analytics?mode=all')).json().byMode.map((b: { key: string; fills: number }) => [b.key, b.fills])).toEqual([['liquidity', 1]]);
  expect((await t.get('/api/fills?mode=liquidity')).json()).toHaveLength(1);
  await t.app.close();
});

it('a policy waiting for its signature is confirmed on the account it was saved for, once the chain shows it', async () => {
  const read = vi.mocked((await import('./chain')).onchainPolicyHash);
  const { db, upsertUser } = await import('./db');
  const { ledgerOf } = await import('./accounts');
  const { privateKeyToAccount, generatePrivateKey } = await import('viem/accounts');
  const { createSiweMessage } = await import('viem/siwe');
  const spec = { sym: 'ETH', marketId: 0, priceTick: 0.1, sizeStep: 0.001, makerFeeBps: 1, takerFeeBps: 4, maxLeverage: 20, maintLeverage: 40 };
  const feed = { specs: () => ({ ETH: spec }), snapshot: () => null, candles: async () => [] };
  const driver = {
    kind: 'paper', venue: 'hyperliquid', feed, minDepositUsd: () => 5, keyFields: [], detectAccount: async () => ({ accountId: 0, balanceUsd: 1_000 }),
    credentialsFrom: (_b: unknown, wallet: string) => ({ wallet, accountId: 0, token: 't', secret: 's' }),
    open: () => ({ connect: async () => ({ accountId: 0, balanceUsd: 1_000, canTrade: true }), close: () => {} }),
  };
  const app = await buildApi({
    driver: driver as never, desks: new Map([['paper', new Map([['hyperliquid', driver]])]]) as never, world: null, house: () => null,
    runnerFor: () => null, dropRunner: () => {}, health: () => ({ ok: true }),
  });
  const account = privateKeyToAccount(generatePrivateKey());
  const nonce = (await app.inject({ method: 'POST', url: '/api/auth/nonce' })).json().nonce as string;
  const message = createSiweMessage({ address: account.address, chainId: config.chain.chainId, domain: new URL(config.webOrigin).host, nonce, uri: config.webOrigin, version: '1' });
  const signed = await app.inject({ method: 'POST', url: '/api/auth/verify', payload: { message, signature: await account.signMessage({ message }) } });
  const headers = { cookie: String(signed.headers['set-cookie']).split(';')[0]! };
  const was = config.chain.registry;
  Object.assign(config.chain, { registry: '0x0000000000000000000000000000000000000001' });
  try {
    db.prepare('insert or ignore into users (wallet, created_at) values (?, ?)').run('someone-else', 1); // so the user's id and the account's ledger differ
    await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers, payload: {} });
    const uid = upsertUser(account.address), ledger = ledgerOf(uid, 'hyperliquid', 'paper')!;
    expect(ledger).not.toBe(uid);
    const saved = (await app.inject({ method: 'PUT', url: '/api/policy', headers, payload: { preset: 'conservative', markets: ['ETH'] } })).json();
    expect([saved.policy, saved.pending.policy.markets]).toEqual([null, ['ETH']]);
    const confirm = () => app.inject({ method: 'POST', url: '/api/policy/confirm', headers, payload: { txHash: `0x${'1'.repeat(64)}` } });
    read.mockResolvedValue(null);
    expect((await confirm()).json().error).toBe('not_confirmed');
    read.mockResolvedValue(saved.pending.policyHash.toLowerCase());
    const done = (await confirm()).json();
    expect([done.policy.markets, done.pending]).toEqual([['ETH'], null]);
    expect((await confirm()).json().error).toBe('nothing_pending');
  } finally {
    Object.assign(config.chain, { registry: was });
    read.mockReset();
    await app.close();
  }
});
