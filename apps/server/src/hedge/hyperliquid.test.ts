import { afterEach, describe, expect, it, vi } from 'vitest';
import { generatePrivateKey } from 'viem/accounts';

// The live hedge venue against a stand-in Hyperliquid: reads through hlInfo, writes through fetch to /exchange.
const info = vi.hoisted(() => ({ handler: (_body: { type: string }): Promise<unknown> => Promise.reject(new Error('no info handler')) }));
vi.mock('../hyperliquid', () => ({
  hlInfo: (_url: string, body: { type: string }) => info.handler(body),
  hlMarket: (sym: string) => (sym === 'BTC'
    ? { sym, asset: 0, szDecimals: 5, maxLeverage: 40, takerFeeBps: 4.5, fundingHourly: 0.0000125, mark: 60_000, mid: 60_000, at: Date.now() }
    : null),
}));
const { HyperliquidHedge } = await import('./hyperliquid');

type Pos = { coin: string; szi: string; entryPx: string };
type Ord = { coin: string; oid: number; isTrigger?: boolean; reduceOnly?: boolean };

/** One Hyperliquid account: what its reads return, and every action sent to /exchange. */
function venue(start: { positions?: Pos[]; orders?: Ord[] } = {}) {
  const acct = { positions: start.positions ?? [], orders: start.orders ?? [], infoDown: false };
  const sent: { type: string; [k: string]: unknown }[] = [];
  info.handler = async (body) => {
    if (acct.infoDown) throw new Error('429');
    if (body.type === 'clearinghouseState') return { assetPositions: acct.positions.map((position) => ({ position })), marginSummary: { accountValue: '1000' }, withdrawable: '900' };
    if (body.type === 'frontendOpenOrders') return acct.orders;
    throw new Error(`unexpected ${body.type}`);
  };
  let exchange = async (action: { type: string; [k: string]: unknown }): Promise<unknown> => {
    if (action.type === 'order') {
      const orders = action.orders as { s: string; b: boolean; t: { limit?: unknown } }[];
      return { status: 'ok', response: { type: 'order', data: { statuses: orders.map((o, i) => (o.t.limit ? { filled: { totalSz: o.s, avgPx: '60000', oid: 900 + i } } : { resting: { oid: 500 + i } })) } } };
    }
    return { status: 'ok', response: { type: action.type, data: { statuses: ['success'] } } };
  };
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    const { action } = JSON.parse(init.body) as { action: { type: string } };
    sent.push(action);
    const body = await exchange(action);
    return { ok: true, status: 200, json: async () => body };
  });
  const h = new HyperliquidHedge('https://hl.test', false, { master: '0x1111111111111111111111111111111111111111', agentKey: generatePrivateKey() });
  return { h, acct, sent, setExchange: (f: typeof exchange) => void (exchange = f) };
}

const buy = (size: number) => ({ sym: 'BTC' as const, buy: true, size, leverage: 2, slippageBps: 30 });

afterEach(() => vi.unstubAllGlobals());

describe('HyperliquidHedge', () => {
  it('reads the open orders (weight 20) every 30 s, the account (weight 2) every time', async () => {
    const t = venue();
    const seen: string[] = [];
    const plain = info.handler;
    info.handler = (body) => (seen.push(body.type), plain(body));
    await t.h.connect();
    await t.h.refresh();
    await t.h.refresh();
    expect(seen.filter((x) => x === 'clearinghouseState').length).toBe(3);
    expect(seen.filter((x) => x === 'frontendOpenOrders').length).toBe(1);
  });

  it('counts a fill even when the read after it fails, so the next hedge is not sent again', async () => {
    const t = venue();
    await t.h.connect();
    t.acct.infoDown = true; // rate limited from here on
    const f = await t.h.order(buy(0.001));
    expect(f.size).toBe(0.001);
    expect(t.h.position('BTC')).toEqual({ size: 0.001, entryPrice: 60_000 });
    await t.h.order(buy(0.001));
    expect(t.h.position('BTC').size).toBeCloseTo(0.002, 9);
  });

  it('drops a read that overlapped an order: it may predate the fill', async () => {
    const t = venue();
    await t.h.connect();
    let release!: () => void;
    const before = { assetPositions: [], marginSummary: { accountValue: '1000' }, withdrawable: '900' };
    const slow = new Promise<void>((r) => (release = r));
    const plain = info.handler;
    info.handler = async (body) => (body.type === 'clearinghouseState' ? (await slow, before) : plain(body));
    const stale = t.h.refresh(); // sent before the order, answered after it
    info.handler = plain;
    t.acct.infoDown = true;
    await t.h.order(buy(0.001));
    release();
    await stale;
    expect(t.h.position('BTC').size).toBe(0.001);
  });

  it('after an order with no answer, is not trusted until the account is read again', async () => {
    const t = venue();
    await t.h.connect();
    t.setExchange(() => Promise.reject(new Error('timeout')));
    await expect(t.h.order(buy(0.001))).rejects.toThrow(/No answer from Hyperliquid/);
    expect(t.h.synced()).toBe(false);
    t.acct.positions = [{ coin: 'BTC', szi: '0.001', entryPx: '60000' }]; // it had gone through
    await t.h.refresh();
    expect(t.h.synced()).toBe(true);
    expect(t.h.position('BTC').size).toBe(0.001);
  });

  it('a new band cancels the stops a previous process left on the market before placing its own', async () => {
    const t = venue({
      positions: [{ coin: 'BTC', szi: '0.002', entryPx: '60000' }],
      orders: [
        { coin: 'BTC', oid: 11, isTrigger: true, reduceOnly: true },
        { coin: 'BTC', oid: 12, isTrigger: true, reduceOnly: true },
        { coin: 'BTC', oid: 13, isTrigger: false, reduceOnly: false }, // the user's own limit order
        { coin: 'ETH', oid: 14, isTrigger: true, reduceOnly: true }, // another market
      ],
    });
    await t.h.connect(); // a fresh process: it knows no band ids
    await t.h.setBand('BTC', { up: 70_000, down: 50_000, size: 0.002 });
    const cancel = t.sent.find((a) => a.type === 'cancel');
    expect((cancel!.cancels as { o: number }[]).map((c) => c.o).sort()).toEqual([11, 12]);
    expect(t.sent.findIndex((a) => a.type === 'cancel')).toBeLessThan(t.sent.findIndex((a) => a.type === 'order'));
  });

  it('taking the band away cancels what rests even without the ids, and a worded answer counts as placed', async () => {
    const t = venue({ positions: [{ coin: 'BTC', szi: '-0.002', entryPx: '60000' }] });
    await t.h.connect();
    // Hyperliquid answers the triggers with a word, and lists them as resting.
    t.setExchange(async (a) => {
      if (a.type === 'order') {
        t.acct.orders = [{ coin: 'BTC', oid: 21, isTrigger: true, reduceOnly: true }, { coin: 'BTC', oid: 22, isTrigger: true, reduceOnly: true }];
        return { status: 'ok', response: { type: 'order', data: { statuses: ['waitingForTrigger', 'waitingForTrigger'] } } };
      }
      return { status: 'ok', response: { type: 'cancel', data: { statuses: ['success', 'success'] } } };
    });
    await t.h.setBand('BTC', { up: 70_000, down: 50_000, size: 0.002 });
    expect(t.h.bandResting('BTC', 0.002)).toBe(true);

    const fresh = venue({ positions: [], orders: t.acct.orders }); // after a restart, the pair closing
    await fresh.h.connect();
    await fresh.h.setBand('BTC', null);
    const cancel = fresh.sent.find((a) => a.type === 'cancel');
    expect((cancel!.cancels as { o: number }[]).map((c) => c.o).sort()).toEqual([21, 22]);
  });
});
