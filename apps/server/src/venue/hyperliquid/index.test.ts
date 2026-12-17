// The driver's key form, credentials and account lookup, and the shared account socket's routing, offline.

import { afterEach, describe, expect, it, vi } from 'vitest';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { VenueError } from '../types';
import unifiedFixture from './fixtures/unified-account.json';
import standardFixture from './fixtures/ws-user-standard.json';

const sock = vi.hoisted(() => ({
  handlers: null as null | { open(): void; frame(m: unknown): void; closed(code: number, reason: string): boolean },
  sent: [] as any[],
  stopped: 0,
}));
vi.mock('../../link', () => ({
  openLink: (_url: string, h: typeof sock.handlers) => {
    sock.handlers = h;
    return { send: (f: unknown) => (sock.sent.push(f), true), bounce() {}, ok() {}, stop: () => void sock.stopped++ };
  },
}));
const { createHyperliquidDriver, credentialsFrom, detectAccount, KEY_FIELDS } = await import('./index');
const { HL_NETWORKS } = await import('./rest');
const { UserHub } = await import('./user');

afterEach(() => vi.unstubAllGlobals());

const rejected = (field: RegExp) => (e: unknown) => e instanceof VenueError && e.code === 'rejected' && field.test(e.message);

describe('credentialsFrom', () => {
  const key = generatePrivateKey();
  const agent = privateKeyToAccount(key).address.toLowerCase();
  const master = `0x${'Ab'.repeat(20)}`;

  it('reads exactly the key form\'s fields: the account, and the API wallet key whose address becomes the token', () => {
    expect(KEY_FIELDS.map((f) => [f.name, Boolean(f.secret)])).toEqual([['master', false], ['agentKey', true]]);
    expect(credentialsFrom({ master: ` ${master} `, agentKey: key })).toEqual({ wallet: master.toLowerCase(), accountId: 0, token: agent, secret: key });
    expect(credentialsFrom({ master, agentKey: key.slice(2).toUpperCase() }).secret).toBe(key); // no 0x, any case
  });

  it('names the field that is wrong', () => {
    for (const [body, field] of [
      [{ master: '0x123', agentKey: key }, /^Account address/],
      [{ master, agentKey: 'abc' }, /^API wallet private key/],
      [{ master }, /^API wallet private key/],
      [null, /Hyperliquid key|Account address/],
      [{ master, agentKey: `0x${'0'.repeat(64)}` }, /^API wallet private key: not a valid/],
    ] as const) {
      let err: unknown;
      try {
        credentialsFrom(body);
      } catch (e) {
        err = e;
      }
      expect(err).toSatisfy(rejected(field));
    }
  });

  it('refuses the account\'s own key outright: it would sign withdrawals', () => {
    const own = privateKeyToAccount(key).address;
    expect(() => credentialsFrom({ master: own, agentKey: key })).toThrow(/own key, which can withdraw/);
  });
});

describe('detectAccount', () => {
  function answers(byType: Record<string, unknown>) {
    vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => new Response(JSON.stringify(byType[JSON.parse(init.body).type])));
  }
  const net = HL_NETWORKS.mainnet;
  const empty = { assetPositions: [], marginSummary: { accountValue: '0.0' }, time: 1 };

  it('an address that never deposited has no account; a bad address is not looked up', async () => {
    answers({ userAbstraction: 'default', clearinghouseState: empty, spotClearinghouseState: { balances: [] } });
    expect(await detectAccount(net, `0x${'1'.repeat(40)}`)).toBeNull();
    expect(await detectAccount(net, 'not-an-address')).toBeNull();
  });

  it('reports cash: perp account value less unrealised PnL, or a unified account\'s USDC less it', async () => {
    const st = (standardFixture as { channel: string; data: any }[]).find((f) => f.channel === 'clearinghouseState')!.data.clearinghouseState;
    answers({ userAbstraction: 'disabled', clearinghouseState: st, spotClearinghouseState: { balances: [] } });
    const upnl = st.assetPositions.reduce((a: number, p: any) => a + Number(p.position.unrealizedPnl), 0);
    expect((await detectAccount(net, `0x${'2'.repeat(40)}`))?.balanceUsd).toBeCloseTo(Number(st.marginSummary.accountValue) - upnl, 6);
    const u = unifiedFixture as { perp: any; spot: any };
    answers({ userAbstraction: 'unifiedAccount', clearinghouseState: u.perp, spotClearinghouseState: u.spot });
    const uupnl = u.perp.assetPositions.reduce((a: number, p: any) => a + Number(p.position.unrealizedPnl), 0);
    expect(await detectAccount(net, `0x${'3'.repeat(40)}`)).toEqual({ accountId: 0, balanceUsd: expect.closeTo(Number(u.spot.balances[0].total) - uupnl, 6) });
    // Funds only in spot (standard mode): the account exists, with nothing on the perp side yet.
    answers({ userAbstraction: 'disabled', clearinghouseState: empty, spotClearinghouseState: { balances: [{ coin: 'USDC', total: '50.0' }] } });
    expect(await detectAccount(net, `0x${'4'.repeat(40)}`)).toEqual({ accountId: 0, balanceUsd: 0 });
  });

  it('the driver is a live Hyperliquid driver with the documented minimum deposit', async () => {
    const d = await createHyperliquidDriver({ network: 'testnet' });
    expect([d.kind, d.venue, d.minDepositUsd(), d.keyFields]).toEqual(['live', 'hyperliquid', 5, KEY_FIELDS]);
  });
});

describe('UserHub', () => {
  const handlers = () => {
    const h = { live: [] as boolean[], states: 0, orders: [] as unknown[][], fills: [] as [unknown[], boolean][], spot: 0 };
    return {
      h,
      x: {
        state: () => void h.states++,
        spot: () => void h.spot++,
        orders: (o: unknown[]) => void h.orders.push(o),
        fills: (f: unknown[], snap: boolean) => void h.fills.push([f, snap]),
        live: (on: boolean) => void h.live.push(on),
      },
    };
  };
  const A = `0x${'a'.repeat(40)}`, B = `0x${'b'.repeat(40)}`, C = `0x${'c'.repeat(40)}`;
  const push = (channel: string, user: string, extra: object = {}) => sock.handlers!.frame({ channel, data: { user, ...extra } });

  it('subscribes four user streams per account, routes by user, and is live once all four delivered', () => {
    sock.sent = [];
    const hub = new UserHub('wss://x', 2);
    const a = handlers(), b = handlers();
    expect(hub.watch(A.toUpperCase().replace('0X', '0x'), a.x)).toBe(true);
    expect(hub.watch(B, b.x)).toBe(true);
    expect(hub.watch(C, handlers().x)).toBe(false); // over the cap: that venue polls
    sock.sent = [];
    sock.handlers!.open(); // the socket opens after the first watch: both accounts are (re)subscribed
    expect(sock.sent.filter((f) => f.subscription.user === A).map((f) => f.subscription.type).sort()).toEqual(['clearinghouseState', 'openOrders', 'spotState', 'userFills']);
    push('clearinghouseState', A, { clearinghouseState: {} });
    push('openOrders', A, { orders: [1] });
    push('spotState', A, { spotState: {} });
    expect(a.h.live).toEqual([]);
    push('userFills', A, { isSnapshot: true, fills: [2] });
    expect(a.h).toMatchObject({ live: [true], states: 1, spot: 1, orders: [[1]], fills: [[[2], true]] });
    expect(b.h.states).toBe(0); // not B's
    expect(sock.handlers!.closed(1006, '')).toBe(true); // dropped: everyone polls until resubscribed
    expect(a.h.live).toEqual([true, false]);
  });

  it('an account the server refuses moves to polling; the last unwatch closes the socket', () => {
    sock.sent = [];
    sock.stopped = 0;
    const hub = new UserHub('wss://x');
    const a = handlers();
    hub.watch(A, a.x);
    sock.handlers!.frame({ channel: 'error', data: `Cannot track more than 10 total users. {"method":"subscribe","subscription":{"type":"userFills","user":"${A}"}}` });
    expect(sock.sent.filter((f) => f.method === 'unsubscribe')).toHaveLength(4);
    expect(hub.watch(A, handlers().x)).toBe(false); // still refused until its venue lets go
    hub.unwatch(A, a.x);
    expect(hub.watch(A, a.x)).toBe(true);
    hub.unwatch(A, a.x);
    expect(sock.stopped).toBe(1);
  });
});
