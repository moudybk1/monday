import { expect, it } from 'vitest';

// Before config loads: nothing in this test may touch a real database, chain or LLM.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', TESTNET_MODE: 'yes', MONDAY_MASTER_KEY: Buffer.alloc(32, 7).toString('base64'), DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', TELEGRAM_BOT_TOKEN: '', ENVIO_API_TOKEN: '' });
const { buildApi } = await import('./api');
const { ledgerOf, legsOn, saveVenueKey, venueAccount, venuesAtWork } = await import('./accounts');
const { db, upsertUser } = await import('./db');
const { openBase, scopedStore, venueViews } = await import('./venues');

const feedOf = (sym: string, funding = 0) => ({
  specs: () => ({ [sym]: { sym, priceTick: 0.1, sizeStep: 0.001, maxLeverage: 20, takerFeeBps: 4, fundingIntervalSec: 3600 } }),
  snapshot: (s: string) => (s === sym ? { sym, mark: 100, mid: 100, fundingRate: funding, updatedAt: Date.now(), bids: [], asks: [] } : null),
  candles: async () => [],
  fundingDay: async () => [funding],
});
/** A venue whose key is `{ master, key }`, checked by opening a session that says whether it can trade. */
const venueDriver = (venue: string, sym: string, canTrade = true, kind = 'paper', funding = 0) => ({
  kind, venue, feed: feedOf(sym, funding), minDepositUsd: () => 5,
  detectAccount: async () => ({ accountId: 0, balanceUsd: 1_000 }),
  credentialsFrom: (body: { master?: string; key?: string }, wallet: string) => ({ wallet: body.master ?? wallet, accountId: 0, token: 'agent', secret: body.key ?? '' }),
  open: () => ({ connect: async () => ({ accountId: 0, balanceUsd: 1_000, canTrade }), close: () => {} }),
});

/** The API over Hyperliquid (the default venue), GMX and Aster on paper, and Hyperliquid and Paradex on testnet beside them. */
async function harness(runners?: (ledger: number) => object | null) {
  const ledgers: number[] = [];
  const runner = {
    status: 'idle', lastSeenAt: 0, owes: false, pause: async () => {}, kill: async () => {}, resumeCleanup: async () => {},
    state: () => ({ account: { equityUsd: 1_000 }, pnl: { todayUsd: 2 } }), subscribe: () => () => {}, makerMarkets: () => [],
    committed: () => ({ makerUsd: 0, plansUsd: 0 }), plans: { running: () => [], markets: () => [] }, setPolicy: () => {}, hedgedMarkets: () => [], view: () => {}, manual: { active: () => false, tended: () => false },
  };
  const hl = venueDriver('hyperliquid', 'ETH', true, 'paper', 0.00002);
  const paper = new Map<string, never>([['hyperliquid', hl as never], ['gmx', venueDriver('gmx', 'ETH', true, 'paper', 0.00005) as never], ['aster', venueDriver('aster', 'BTC', false) as never]]);
  const testnet = new Map<string, never>([['hyperliquid', venueDriver('hyperliquid', 'BTC', true, 'live') as never], ['paradex', venueDriver('paradex', 'BTC', true, 'live') as never]]);
  const app = await buildApi({
    driver: hl as never, desks: new Map([['paper', paper], ['testnet', testnet]]) as never, world: null, house: () => null,
    runnerFor: (l: number) => (ledgers.push(l), (runners?.(l) ?? runner) as never), dropRunner: () => {}, health: () => ({ ok: true }),
  });
  const signIn = async () => {
    const res = await app.inject({ method: 'POST', url: '/api/auth/demo' });
    return { cookie: String(res.headers['set-cookie']).split(';')[0], wallet: res.json().wallet as string };
  };
  const as = (cookie: string, venue?: string, mode?: string) => ({ cookie, ...(venue ? { 'x-flume-venue': venue } : {}), ...(mode ? { 'x-flume-mode': mode } : {}) });
  return { app, ledgers, signIn, as };
}
const uidOf = (wallet: string) => upsertUser(wallet);

it('config describes the venue the tab names, Hyperliquid by default, and lists every venue with whether it is open', async () => {
  const { app } = await harness();
  const def = (await app.inject({ method: 'GET', url: '/api/config' })).json();
  expect(def.venue).toBe('hyperliquid');
  const gmx = (await app.inject({ method: 'GET', url: '/api/config', headers: { 'x-flume-venue': 'gmx' } })).json();
  expect(gmx.venue).toBe('gmx');
  // A venue this server does not open falls back to the default venue's markets, and says so.
  const pdx = (await app.inject({ method: 'GET', url: '/api/config', headers: { 'x-flume-venue': 'paradex' } })).json();
  expect(pdx.venue).toBe('hyperliquid');
  const enabled = Object.fromEntries((def.venues as { id: string; enabled: boolean }[]).map((v) => [v.id, v.enabled]));
  expect(enabled).toMatchObject({ hyperliquid: true, gmx: true, aster: true, paradex: false, dydx: false, lighter: false, edgex: false });
  expect(enabled).not.toHaveProperty('perpl'); // Flume left Perpl, which is winding down
  expect(enabled).not.toHaveProperty('drift'); // closed for good on 2026-12-31
  expect(def).not.toHaveProperty('perplAppUrl');
  await app.close();
});

it('every account is a venue account with its own ledger; the venue header picks which one a request acts on', async () => {
  const { app, ledgers, signIn, as } = await harness();
  const { cookie, wallet } = await signIn();
  const uid = uidOf(wallet);
  // Before a key there is no account to act on, on the default venue too.
  expect((await app.inject({ method: 'POST', url: '/api/agent/pause', headers: as(cookie) })).json().error).toBe('not_onboarded');
  expect((await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers: as(cookie), payload: { master: '0xabc', key: 'k1' } })).json())
    .toMatchObject({ venue: 'hyperliquid', connected: true, account: '0xabc' });
  await app.inject({ method: 'POST', url: '/api/venues/gmx/credentials', headers: as(cookie), payload: { key: 'g' } });
  const hl = ledgerOf(uid, 'hyperliquid')!;
  const gmx = ledgerOf(uid, 'gmx')!;
  expect(new Set([hl, gmx, uid]).size).toBe(3); // neither is the user id
  ledgers.length = 0;
  await app.inject({ method: 'POST', url: '/api/agent/pause', headers: as(cookie, 'gmx') });
  await app.inject({ method: 'POST', url: '/api/agent/pause', headers: as(cookie) });
  expect(ledgers).toEqual([gmx, hl]);
  // The account's records land under its ledger, which the tables' foreign keys accept (SQLite enforces them).
  const policy = await app.inject({ method: 'PUT', url: '/api/policy', headers: as(cookie), payload: { preset: 'conservative', markets: ['ETH'] } });
  expect(policy.statusCode).toBe(200);
  // The key is sealed: neither part is stored in the clear.
  expect(Buffer.from(venueAccount(hl)!.enc).toString()).not.toContain('k1');
  // The classic Perpl key route is gone.
  expect((await app.inject({ method: 'POST', url: '/api/credentials', headers: as(cookie), payload: { apiKeyToken: 't', apiKeySecret: 's' } })).statusCode).toBe(404);
  await app.close();
});

it('one market\'s books come from every venue open in the tab\'s mode that lists it, and do not count against the request limit', async () => {
  const { app } = await harness();
  const books = async (market: string, mode?: string) => (await app.inject({ method: 'GET', url: `/api/books?market=${market}`, headers: mode ? { 'x-flume-mode': mode } : {} })).json();
  expect(await books('ETH')).toEqual(['hyperliquid', 'gmx'].map((venue) => ({ venue, mid: 100, takerFeeBps: 4, bids: [], asks: [] })));
  expect((await books('BTC', 'testnet')).map((b: { venue: string }) => b.venue)).toEqual(['hyperliquid', 'paradex']);
  for (let i = 0; i < 70; i++) await books('ETH');
  expect((await app.inject({ method: 'GET', url: '/api/book?market=ETH&step=1' })).statusCode).toBe(200);
  await app.close();
});

it('Delta Neutral rates pair the tab\'s venue with another open one, never with itself', async () => {
  const { app, signIn, as } = await harness();
  const { cookie } = await signIn();
  const rates = await app.inject({ method: 'GET', url: '/api/neutral/rates?hedge=gmx', headers: as(cookie) });
  expect(rates.statusCode).toBe(200);
  const eth = rates.json().find((r: { sym: string }) => r.sym === 'ETH');
  expect(eth).toMatchObject({ venueHourly: 0.00002, best: 'long' }); // long on Hyperliquid, short on GMX, which pays more
  expect(eth.hedgeHourly).toBeCloseTo(0.00005, 12);
  expect(eth.longAprPct).toBeGreaterThan(0);
  expect((await app.inject({ method: 'GET', url: '/api/neutral/rates?hedge=hyperliquid', headers: as(cookie) })).statusCode).toBe(400);
  expect((await app.inject({ method: 'GET', url: '/api/neutral/rates?hedge=paradex', headers: as(cookie) })).json().error).toBe('venue_off');
  await app.close();
});

it('removing a venue key keeps its ledger, so a new key finds the account history where it left it', async () => {
  const { app, signIn, as } = await harness();
  const { cookie, wallet } = await signIn();
  const uid = uidOf(wallet);
  await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers: as(cookie), payload: { key: 'k1' } });
  const first = ledgerOf(uid, 'hyperliquid');
  expect((await app.inject({ method: 'DELETE', url: '/api/venues/hyperliquid/credentials', headers: as(cookie) })).statusCode).toBe(200);
  expect(venueAccount(first!)!.status).toBe('removed');
  expect((await app.inject({ method: 'GET', url: '/api/me', headers: as(cookie) })).json()).toMatchObject({ venue: 'hyperliquid', hasKey: false });
  await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers: as(cookie), payload: { key: 'k2' } });
  expect(ledgerOf(uid, 'hyperliquid')).toBe(first);
  await app.close();
});

it('the account that holds the second leg of a running pair keeps its key, and its venue must open at boot', async () => {
  const { app, signIn, as } = await harness();
  const { cookie, wallet } = await signIn();
  const uid = uidOf(wallet);
  for (const venue of ['hyperliquid', 'gmx']) await app.inject({ method: 'POST', url: `/api/venues/${venue}/credentials`, headers: as(cookie), payload: { key: 'k' } });
  const pair = (ledger: number) => db.prepare("insert into plans (user_id, kind, sym, input, state, status, target_size, created_at) values (?, 'neutral', 'ETH', ?, '{}', 'open', 1, 0)")
    .run(ledger, JSON.stringify({ kind: 'neutral', sym: 'ETH', hedgeVenue: 'gmx' })).lastInsertRowid;
  const id = pair(ledgerOf(uid, 'hyperliquid')!);
  expect([legsOn(uid, 'gmx', 'paper'), legsOn(uid, 'gmx', 'testnet'), legsOn(uid, 'hyperliquid', 'paper')]).toEqual([['ETH'], [], []]);
  const remove = () => app.inject({ method: 'DELETE', url: '/api/venues/gmx/credentials', headers: as(cookie) });
  const refused = await remove();
  expect([refused.statusCode, refused.json().error]).toEqual([409, 'hedge_market']);
  expect(venueAccount(ledgerOf(uid, 'gmx')!)!.status).toBe('active');
  expect((await app.inject({ method: 'POST', url: '/api/venues/gmx/credentials', headers: as(cookie), payload: { key: 'new' } })).statusCode).toBe(200); // a key that stopped working can be replaced
  const other = await app.inject({ method: 'POST', url: '/api/venues/gmx/credentials', headers: as(cookie), payload: { master: '0xother', key: 'k' } });
  expect([other.statusCode, other.json().error]).toEqual([409, 'plans_running']); // but not by another account's: the leg is on this one
  // Pairs hedge on the first account there: a second one holds no leg, and comes and goes as its owner likes.
  expect((await app.inject({ method: 'POST', url: '/api/venues/gmx/credentials', headers: as(cookie), payload: { master: '0xsecond', key: 'k', slot: 1 } })).statusCode).toBe(200);
  const second = ledgerOf(uid, 'gmx', 'paper', 1)!;
  expect(legsOn(uid, 'gmx', 'paper', 1)).toEqual([]);
  expect((await app.inject({ method: 'DELETE', url: '/api/venues/gmx/credentials?slot=1', headers: { ...as(cookie), 'x-flume-slot': '1' } })).statusCode).toBe(200);
  expect([venueAccount(second)!.status, venueAccount(ledgerOf(uid, 'gmx')!)!.status]).toEqual(['removed', 'active']);
  db.prepare("update plans set status = 'done' where id = ?").run(id);
  expect((await remove()).statusCode).toBe(200);

  expect(venuesAtWork()).toEqual([]); // paper rests nowhere
  const creds = { wallet: '0x1', accountId: 0, token: 't', secret: 's' };
  const own = saveVenueKey(uid, 'paradex', 'mainnet', creds);
  saveVenueKey(uid, 'gmx', 'mainnet', creds);
  saveVenueKey(uid, 'aster', 'mainnet', creds);
  pair(own);
  expect(venuesAtWork().map((x) => x.venue).sort()).toEqual(['gmx', 'paradex']);
  // A plain resting order is the exchange's to keep; a trailing stop follows the price only while Flume watches.
  const byHand = (o: object) => db.prepare('insert into manual_orders (user_id, key, json, placed_at) values (?, ?, ?, 0)').run(ledgerOf(uid, 'aster', 'mainnet')!, JSON.stringify(o), JSON.stringify(o));
  byHand({ kind: 'limit' });
  expect(venuesAtWork()).toHaveLength(2);
  byHand({ kind: 'trailing', managed: true });
  expect(venuesAtWork().map((x) => x.venue).sort()).toEqual(['aster', 'gmx', 'paradex']);
  await app.close();
});

it('a key stays while a hand order works only through Flume, and one that stopped working takes such orders with it', async () => {
  const { app, signIn, as } = await harness();
  const { cookie, wallet } = await signIn();
  const call = (method: 'POST' | 'DELETE', payload?: object) => app.inject({ method, url: '/api/venues/hyperliquid/credentials', headers: { ...as(cookie), 'x-flume-slot': '1' }, payload });
  await call('POST', { master: '0xsub', key: 'k', slot: 1 });
  const ledger = ledgerOf(uidOf(wallet), 'hyperliquid', 'paper', 1)!;
  const stored = () => (db.prepare('select key from manual_orders where user_id = ? order by key').all(ledger) as { key: string }[]).map((r) => r.key);
  for (const [key, o] of [['ice', { managed: true }], ['oto', { then: { tpPrice: 1, slPrice: null } }], ['plain', { then: null }]] as const) {
    db.prepare('insert into manual_orders (user_id, key, json, placed_at) values (?, ?, ?, 0)').run(ledger, key, JSON.stringify(o));
  }
  const refused = await call('DELETE');
  expect([refused.statusCode, refused.json().error, venueAccount(ledger)!.status]).toEqual([409, 'orders_working', 'active']);
  db.prepare("update venue_accounts set status = 'revoked' where ledger = ?").run(ledger);
  expect((await app.inject({ method: 'GET', url: '/api/venues', headers: as(cookie) })).json().accounts.find((a: { slot: number }) => a.slot === 1)).toMatchObject({ connected: false, revoked: true });
  expect((await call('DELETE')).statusCode).toBe(200);
  expect([venueAccount(ledger)!.status, stored()]).toEqual(['removed', ['plain']]);
  await app.close();
});

it('work left on a key that stopped working is never handed to another account: its key is removed first, and the work ends with it', async () => {
  const { app, signIn, as } = await harness();
  const { cookie, wallet } = await signIn();
  const call = (method: 'POST' | 'DELETE', payload?: object) => app.inject({ method, url: '/api/venues/hyperliquid/credentials', headers: as(cookie), payload });
  await call('POST', { master: '0xold', key: 'k' });
  const ledger = ledgerOf(uidOf(wallet), 'hyperliquid')!;
  const seen = async () => (await app.inject({ method: 'GET', url: '/api/venues', headers: as(cookie) })).json().accounts[0];
  const plan = () => db.prepare("insert into plans (user_id, kind, sym, input, state, status, target_size, created_at) values (?, 'twap', 'ETH', '{}', '{}', 'open', 1, 0)").run(ledger).lastInsertRowid;
  const kill = () => db.prepare("insert or replace into agents (user_id, status, owed) values (?, 'killed', 'flatten')").run(ledger);
  const revoke = () => db.prepare("update venue_accounts set status = 'revoked' where ledger = ?").run(ledger);
  const other = async () => {
    const res = await call('POST', { master: '0xnew', key: 'k' });
    return [res.statusCode, res.json().error];
  };
  const id = plan();
  revoke();
  expect(await seen()).toMatchObject({ connected: false, revoked: true });
  expect(await other()).toEqual([409, 'plans_running']);
  expect((await call('POST', { master: '0xold', key: 'k2' })).statusCode).toBe(200); // the same account's new key carries on with it
  expect(db.prepare('select status from plans where id = ?').get(id)).toEqual({ status: 'open' });
  expect((await call('DELETE')).json().error).toBe('plans_running'); // it works: the user can close the plan

  db.prepare("update plans set status = 'done' where id = ?").run(id);
  kill();
  expect((await call('DELETE')).json().error).toBe('cleanup_pending');
  revoke();
  expect(await other()).toEqual([409, 'cleanup_pending']); // that Kill would close every position on the new account

  const second = plan();
  expect((await call('DELETE')).statusCode).toBe(200);
  expect(db.prepare('select status, outcome from plans where id = ?').get(second)).toEqual({ status: 'done', outcome: 'cancelled' });
  expect(db.prepare('select status, owed from agents where user_id = ?').get(ledger)).toEqual({ status: 'idle', owed: null });
  expect(await other()).toEqual([200, undefined]);
  await app.close();
});

it('refuses a venue the server does not open, a key that cannot trade, a mode the venue cannot carry, and Perpl', async () => {
  const { app, signIn, as } = await harness();
  const { cookie } = await signIn();
  expect((await app.inject({ method: 'POST', url: '/api/venues/paradex/credentials', headers: as(cookie), payload: {} })).json().error).toBe('venue_off');
  expect((await app.inject({ method: 'POST', url: '/api/agent/pause', headers: as(cookie, 'paradex') })).json().error).toBe('venue_off');
  // /api/me never fails on such a venue: the picker must be able to show it, and switch back.
  expect((await app.inject({ method: 'GET', url: '/api/me', headers: as(cookie, 'paradex') })).json()).toMatchObject({ venue: 'paradex', hasKey: false });
  expect((await app.inject({ method: 'POST', url: '/api/venues/aster/credentials', headers: as(cookie), payload: { key: 'ro' } })).json().error).toBe('read_only_key');
  expect((await app.inject({ method: 'POST', url: '/api/venues/drift/credentials', headers: as(cookie), payload: {} })).statusCode).toBe(404);
  expect((await app.inject({ method: 'POST', url: '/api/venues/perpl/credentials', headers: as(cookie), payload: {} })).statusCode).toBe(404);
  // GMX has no order book: no market maker there, whatever the policy says.
  await app.inject({ method: 'POST', url: '/api/venues/gmx/credentials', headers: as(cookie), payload: { key: 'g' } });
  expect((await app.inject({ method: 'PUT', url: '/api/policy', headers: as(cookie, 'gmx'), payload: { preset: 'balanced', markets: ['SOL'] } })).json().error).toBe('venue_mode');
  expect((await app.inject({ method: 'POST', url: '/api/agent/start', headers: as(cookie, 'gmx'), payload: {} })).json().error).toBe('venue_mode');
  await app.close();
});

it('lists the venues and, once signed in, the account on each venue the user has used, the default venue first', async () => {
  const { app, signIn, as } = await harness();
  expect((await app.inject({ method: 'GET', url: '/api/venues' })).json().accounts).toEqual([]);
  const { cookie } = await signIn();
  await app.inject({ method: 'POST', url: '/api/venues/gmx/credentials', headers: as(cookie), payload: { key: 'g' } });
  const { accounts } = (await app.inject({ method: 'GET', url: '/api/venues', headers: as(cookie) })).json();
  expect(accounts.map((a: { venue: string }) => a.venue)).toEqual(['hyperliquid', 'gmx']);
  expect(accounts[0]).toMatchObject({ connected: false });
  expect(accounts[1]).toMatchObject({ connected: true, equityUsd: 1_000, todayUsd: 2 });
  // Signed out (in another tab): the old cookie still gets the public list, just no accounts.
  await app.inject({ method: 'POST', url: '/api/auth/logout', headers: as(cookie) });
  const out = await app.inject({ method: 'GET', url: '/api/venues', headers: as(cookie) });
  expect(out.statusCode).toBe(200);
  expect(out.json().accounts).toEqual([]);
  await app.close();
});

it('testnet beside paper: its own accounts and keys per venue, and paper never sees them', async () => {
  const { app, ledgers, signIn, as } = await harness();
  const { cookie, wallet } = await signIn();
  const uid = uidOf(wallet);
  const cfg = (await app.inject({ method: 'GET', url: '/api/config', headers: as(cookie, 'paradex', 'testnet') })).json();
  expect(cfg).toMatchObject({ mode: 'testnet', modes: ['paper', 'testnet'], baseMode: 'paper', venue: 'paradex', paper: false, realFunds: false, plansLive: true });
  expect(cfg.venues.find((v: { id: string }) => v.id === 'gmx').enabled).toBe(false); // not opened on testnet here
  await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers: as(cookie), payload: { key: 'paper' } });
  await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers: as(cookie, undefined, 'testnet'), payload: { master: '0x1', key: 't' } });
  const paperLedger = ledgerOf(uid, 'hyperliquid', 'paper')!;
  const testLedger = ledgerOf(uid, 'hyperliquid', 'testnet')!;
  expect(testLedger).not.toBe(paperLedger);
  expect(venueAccount(testLedger)).toMatchObject({ mode: 'testnet', wallet: '0x1' });
  ledgers.length = 0;
  await app.inject({ method: 'POST', url: '/api/agent/pause', headers: as(cookie, 'hyperliquid', 'testnet') });
  await app.inject({ method: 'POST', url: '/api/agent/pause', headers: as(cookie, 'hyperliquid') });
  expect(ledgers).toEqual([testLedger, paperLedger]);
  expect((await app.inject({ method: 'GET', url: '/api/me', headers: as(cookie, 'hyperliquid', 'testnet') })).json()).toMatchObject({ mode: 'testnet', hasKey: true });
  const testAccounts = (await app.inject({ method: 'GET', url: '/api/venues', headers: as(cookie, undefined, 'testnet') })).json().accounts;
  expect(testAccounts.map((a: { venue: string; mode: string }) => `${a.venue}:${a.mode}`)).toEqual(['hyperliquid:testnet']);
  // A mode the server does not run reads as its own.
  expect((await app.inject({ method: 'GET', url: '/api/config', headers: as(cookie, undefined, 'mainnet') })).json().mode).toBe('paper');
  await app.close();
});

it('opens the default venue first (it must open), the others when they have an adapter, on paper over mainnet data unless live', async () => {
  const started: string[] = [];
  const nets: string[] = [];
  const fake = (venue: string) => async ({ network }: { network: string }) => (nets.push(`${venue}:${network}`), {
    kind: 'live', venue, keyFields: [{ name: 'agentKey', label: 'Key', secret: true }], feed: { start: async () => void started.push(venue) },
  }) as never;
  const store = { load: () => null, save: () => {}, saveOrders: () => {} };
  const adapters = { hyperliquid: fake('hyperliquid'), paradex: fake('paradex') };
  const paper = await openBase(null, ['paradex', 'aster'], store, false, 'testnet', adapters);
  expect([...paper.keys()]).toEqual(['hyperliquid', 'paradex']); // aster has no adapter here
  expect(started).toEqual(['hyperliquid', 'paradex']);
  expect(nets).toEqual(['hyperliquid:mainnet', 'paradex:mainnet']); // paper reads mainnet's real book whatever NETWORK says
  const hl = paper.get('hyperliquid')!;
  expect(hl.kind).toBe('paper');
  expect(hl.credentialsFrom!({}, '0xme')).toMatchObject({ wallet: '0xme' }); // no key on paper
  expect(Object.fromEntries(venueViews(paper).map((v) => [v.id, v])).hyperliquid).toMatchObject({ enabled: true, paper: true, keyFields: [] });
  // Live: the adapters' own drivers and key forms, on NETWORK.
  const live = await openBase(null, ['paradex'], store, true, 'testnet', adapters);
  expect(nets.slice(2)).toEqual(['hyperliquid:testnet', 'paradex:testnet']);
  expect(venueViews(live, 'testnet').find((v) => v.id === 'hyperliquid')).toMatchObject({ enabled: true, paper: false, keyFields: [{ name: 'agentKey' }], appUrl: 'https://app.hyperliquid-testnet.xyz' });
  // Without the default venue's adapter the server cannot boot.
  await expect(openBase(null, [], store, false, 'mainnet', {})).rejects.toThrow(/default venue/);
  const saved: string[] = [];
  const scoped = scopedStore({ load: () => null, save: (w) => void saved.push(w), saveOrders: (w) => void saved.push(w) }, 'aster');
  scoped.save('0xabc', 1, {}, []);
  scoped.saveOrders('0xabc', []);
  expect(saved).toEqual(['aster:0xabc', 'aster:0xabc']);
});

it('several accounts on one venue: each its own slot and ledger, picked by the slot header, renamed, audited and summed', async () => {
  const { app, ledgers, signIn, as } = await harness();
  const { cookie, wallet } = await signIn();
  const uid = uidOf(wallet);
  await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers: as(cookie), payload: { key: 'a' } });
  const second = (await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers: as(cookie), payload: { key: 'b', slot: 'new', label: 'Scalps' } })).json();
  expect(second).toMatchObject({ venue: 'hyperliquid', slot: 1, label: 'Scalps', connected: true });
  const first = ledgerOf(uid, 'hyperliquid', 'paper', 0)!;
  const other = ledgerOf(uid, 'hyperliquid', 'paper', 1)!;
  expect(other).not.toBe(first);
  ledgers.length = 0;
  await app.inject({ method: 'POST', url: '/api/agent/pause', headers: { ...as(cookie), 'x-flume-slot': '1' } });
  await app.inject({ method: 'POST', url: '/api/agent/pause', headers: as(cookie) });
  expect(ledgers).toEqual([other, first]);
  expect((await app.inject({ method: 'GET', url: '/api/me', headers: { ...as(cookie), 'x-flume-slot': '1' } })).json()).toMatchObject({ slot: 1, label: 'Scalps', hasKey: true });
  const renamed = (await app.inject({ method: 'PATCH', url: '/api/venues/hyperliquid/account', headers: { ...as(cookie), 'x-flume-slot': '1' }, payload: { label: 'Grid' } })).json();
  expect(renamed).toMatchObject({ slot: 1, label: 'Grid' });
  const list = (await app.inject({ method: 'GET', url: '/api/venues', headers: as(cookie) })).json().accounts;
  expect(list.map((a: { venue: string; slot: number }) => `${a.venue}:${a.slot}`)).toEqual(['hyperliquid:0', 'hyperliquid:1']);
  // Removing the second key leaves the first alone.
  await app.inject({ method: 'DELETE', url: '/api/venues/hyperliquid/credentials', headers: { ...as(cookie), 'x-flume-slot': '1' } });
  expect(venueAccount(other)!.status).toBe('removed');
  expect(venueAccount(first)!.status).toBe('active');
  const events = (await app.inject({ method: 'GET', url: '/api/venues/events', headers: as(cookie) })).json();
  expect(events.map((e: { action: string; slot: number }) => `${e.action}:${e.slot}`)).toEqual(['removed:1', 'renamed:1', 'added:1', 'added:0']);
  const p = (await app.inject({ method: 'GET', url: '/api/portfolio', headers: as(cookie) })).json();
  expect(p.accounts.map((a: { slot: number }) => a.slot)).toEqual([0]);
  expect(p.totals.equityUsd).toBe(1_000);
  await app.close();
});

it('lists every market the venue has, and refuses one it does not list', async () => {
  const { app, signIn, as } = await harness();
  const markets = (await app.inject({ method: 'GET', url: '/api/markets' })).json();
  expect(markets).toEqual([expect.objectContaining({ sym: 'ETH', core: true, fundingRate: 0.00002 })]);
  const { cookie } = await signIn();
  await app.inject({ method: 'POST', url: '/api/venues/hyperliquid/credentials', headers: as(cookie), payload: { key: 'a' } });
  const bad = await app.inject({ method: 'PUT', url: '/api/policy', headers: as(cookie), payload: { preset: 'conservative', markets: ['DOGE'] } });
  expect(bad.statusCode).toBe(404);
  expect(bad.json().error).toBe('no_market');
  expect((await app.inject({ method: 'POST', url: '/api/view', headers: as(cookie), payload: { sym: 'ETH' } })).json()).toEqual({ ok: true });
  await app.close();
});

it('a leg whose venue gave no answer is watched for its fill before the other legs are cut back', async () => {
  const { VenueError } = await import('./venue/types');
  const sent: string[] = [];
  const leg = (name: string, sym: string, place: (at: { size: number }) => Promise<void>) => {
    const at = { size: 0 };
    return {
      feed: feedOf(sym), connect: async () => {}, resumeCleanup: async () => {}, state: () => ({ account: { equityUsd: 1_000 }, pnl: { todayUsd: 0 } }),
      sessionNow: () => ({ position: () => at }), freeUsd: () => 1_000, takenMarkets: () => [],
      manual: { active: () => false, place: async (o: { reduceOnly?: boolean }) => (sent.push(`${name}${o.reduceOnly ? ' cut' : ''}`), o.reduceOnly ? undefined : place(at)) },
    };
  };
  const quick = leg('hyperliquid', 'ETH', async (at) => void (at.size = 1));
  // The venue took it, the answer got lost, and the position says so only two seconds later.
  const silent = leg('gmx', 'ETH', async (at) => {
    setTimeout(() => void (at.size = -1), 2_000);
    throw new VenueError('unconfirmed', 'no answer');
  });
  let uid = 0;
  const { app, signIn, as } = await harness((l) => (l === ledgerOf(uid, 'gmx') ? silent : l === ledgerOf(uid, 'hyperliquid') ? quick : null));
  const { cookie, wallet } = await signIn();
  for (const venue of ['hyperliquid', 'gmx']) await app.inject({ method: 'POST', url: `/api/venues/${venue}/credentials`, headers: as(cookie), payload: { key: 'k' } });
  uid = uidOf(wallet);
  const res = await app.inject({ method: 'POST', url: '/api/multileg', headers: as(cookie), payload: { legs: [
    { venue: 'hyperliquid', sym: 'ETH', side: 'bid', size: 1, leverage: 2 }, { venue: 'gmx', sym: 'ETH', side: 'ask', size: 1, leverage: 2 },
  ] } });
  expect(res.json().legs).toMatchObject([{ filled: 1, unwound: 0, error: null }, { filled: 1, unwound: 0, error: 'no answer' }]);
  expect(sent).toEqual(['hyperliquid', 'gmx']);
  await app.close();
}, 15_000);
