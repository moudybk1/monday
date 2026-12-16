// The live hedge venue: the user's Hyperliquid account, traded through an API wallet ("agent") the user approved on
// Hyperliquid. An agent signs orders for its master account and cannot withdraw or transfer, so, as with the Perpl key,
// the funds never move. Reads use the master address; every write is an L1 action signed by the agent.

import type { MarketSym } from '@monday/core';
import type { Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { hlInfo, hlMarket, type HlMarket } from '../hyperliquid';
import { floatToWire, hlPrice, hlSize, signL1 } from './hl-sign';
import type { HedgeBand, HedgeFill, HedgeOrder, HedgePosition, HedgeVenue } from './types';

export interface HlCredentials {
  /** The account that holds the funds. */
  master: Hex;
  /** The API wallet's private key. */
  agentKey: Hex;
}

interface ClearinghouseState {
  assetPositions: { position: { coin: string; szi: string; entryPx: string | null } }[];
  marginSummary: { accountValue: string };
  withdrawable: string;
}
interface OpenOrder {
  coin: string;
  oid: number;
  isTrigger?: boolean;
  reduceOnly?: boolean;
}
/**
 * Hyperliquid allows 1200 request weight a minute per IP, shared by every user on the server. The account (weight 2) is
 * read every few seconds while a pair runs; its open orders (weight 20) only this often, and whenever a band is set.
 */
const ORDERS_EVERY_MS = 30_000;

type Status = { filled?: { totalSz: string; avgPx: string; oid: number }; resting?: { oid: number }; error?: string } | string;

/** Is this key an API wallet of `master`? Hyperliquid's own answer, before anything is stored. */
export async function checkAgent(apiUrl: string, creds: HlCredentials): Promise<{ equityUsd: number; freeUsd: number }> {
  const agent = privateKeyToAccount(creds.agentKey).address;
  const role = await hlInfo<{ role: string; data?: { user?: string } }>(apiUrl, { type: 'userRole', user: agent });
  if (role.role !== 'agent') {
    throw new Error(role.role === 'missing'
      ? 'Hyperliquid does not know this key as an API wallet. Create one on Hyperliquid (More > API) and approve it, then paste its private key.'
      : 'This is a wallet\'s own key, not an API wallet\'s. Monday only takes an API wallet: it can trade but never withdraw.');
  }
  if (role.data?.user?.toLowerCase() !== creds.master.toLowerCase()) throw new Error('This API wallet was approved by a different Hyperliquid account than the address given.');
  const st = await hlInfo<ClearinghouseState>(apiUrl, { type: 'clearinghouseState', user: creds.master });
  return { equityUsd: Number(st.marginSummary.accountValue) || 0, freeUsd: Number(st.withdrawable) || 0 };
}

export class HyperliquidHedge implements HedgeVenue {
  readonly kind = 'hyperliquid' as const;
  private state: ClearinghouseState | null = null;
  private orders: OpenOrder[] = [];
  private bands = new Map<MarketSym, { oids: number[]; size: number }>();
  private leverageSet = new Map<MarketSym, number>();
  private lastNonce = 0;
  private closed = false;
  /** Bumped as each order or cancel goes out and again as it settles: a read that overlapped one may not show it. */
  private writes = 0;
  /** An order may have gone through without Monday hearing back: the positions here are not to be traded on. */
  private stale = false;
  private ordersAt = 0;

  constructor(private apiUrl: string, private mainnet: boolean, private creds: HlCredentials) {}

  async connect() {
    await this.refresh(true);
  }
  connected() {
    return !this.closed && this.state !== null;
  }
  synced() {
    return !this.stale;
  }
  close() {
    this.closed = true;
  }

  market(sym: MarketSym, maxAgeMs?: number): HlMarket | null {
    return hlMarket(sym, maxAgeMs);
  }

  equityUsd() {
    return Number(this.state?.marginSummary.accountValue) || 0;
  }
  freeUsd() {
    return Number(this.state?.withdrawable) || 0;
  }

  position(sym: MarketSym): HedgePosition {
    const p = this.state?.assetPositions.find((a) => a.position.coin === sym)?.position;
    return p ? { size: Number(p.szi) || 0, entryPrice: Number(p.entryPx) || 0 } : { size: 0, entryPrice: 0 };
  }

  /** The account, and its open orders when `withOrders` or once they are ORDERS_EVERY_MS old. */
  async refresh(withOrders = false) {
    const gen = this.writes;
    const readOrders = withOrders || Date.now() - this.ordersAt >= ORDERS_EVERY_MS;
    const [st, orders] = await Promise.all([
      hlInfo<ClearinghouseState>(this.apiUrl, { type: 'clearinghouseState', user: this.creds.master }),
      readOrders ? hlInfo<OpenOrder[]>(this.apiUrl, { type: 'frontendOpenOrders', user: this.creds.master }) : null,
    ]);
    // An order went out or settled while this read was on its way: it may predate the fill, and taking it would make the
    // position look smaller than it is (and the next hedge too big). The next read settles it.
    if (gen !== this.writes) return;
    this.state = st;
    if (orders) Object.assign(this, { orders, ordersAt: Date.now() });
    this.stale = false;
  }

  /** A fill Hyperliquid confirmed, added to the position held here, so it counts even if the read after it fails. */
  private applyFill(sym: MarketSym, delta: number, price: number) {
    if (!this.state) return;
    const list = this.state.assetPositions;
    const i = list.findIndex((a) => a.position.coin === sym);
    const size = i >= 0 ? Number(list[i].position.szi) || 0 : 0;
    const entry = i >= 0 ? Number(list[i].position.entryPx) || price : price;
    const next = size + delta;
    if (Math.abs(next) < 1e-12) {
      if (i >= 0) list.splice(i, 1);
      return;
    }
    // Opened or flipped: the fill's price; added to: the average; reduced: the entry stays.
    const entryPx = size === 0 || Math.sign(next) !== Math.sign(size) ? price : Math.sign(delta) === Math.sign(size) ? (entry * Math.abs(size) + price * Math.abs(delta)) / Math.abs(next) : entry;
    const position = { coin: sym, szi: String(next), entryPx: String(entryPx) };
    if (i >= 0) list[i] = { ...list[i], position: { ...list[i].position, ...position } };
    else list.push({ position });
  }

  /** The reduce-only triggers resting on this market: the band's stops, this connection's or left from before a restart. */
  private triggers(sym: MarketSym): number[] {
    return this.orders.filter((o) => o.coin === sym && o.isTrigger && o.reduceOnly).map((o) => o.oid);
  }

  private need(sym: MarketSym): HlMarket {
    const m = this.market(sym);
    if (!m) throw new Error(`No Hyperliquid market data for ${sym} yet.`);
    return m;
  }

  /** Send one signed action; the statuses of an order or cancel, or throw with Hyperliquid's reason. */
  private async exchange(action: Record<string, unknown>): Promise<Status[]> {
    if (this.closed) throw new Error('The Hyperliquid connection is closed.');
    const nonce = (this.lastNonce = Math.max(Date.now(), this.lastNonce + 1));
    const signature = await signL1(this.creds.agentKey, action as never, nonce, this.mainnet);
    this.writes++;
    try {
      const res = await fetch(`${this.apiUrl}/exchange`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action, nonce, signature, vaultAddress: null, expiresAfter: null }), signal: AbortSignal.timeout(10_000),
      }).catch((e: unknown) => {
        // A timeout or a dropped connection: the order may have gone through. Read the account before trusting it.
        this.stale = true;
        throw new Error(`No answer from Hyperliquid (${e instanceof Error ? e.message : e})`);
      });
      const body = (await res.json().catch(() => null)) as { status: string; response: { data?: { statuses?: Status[] } } | string } | null;
      if (!body) this.stale = true;
      if (!res.ok || !body || body.status !== 'ok') throw new Error(`Hyperliquid refused it: ${typeof body?.response === 'string' ? body.response : res.status}`);
      return typeof body.response === 'object' ? body.response.data?.statuses ?? [] : [];
    } finally {
      this.writes++;
    }
  }

  /** Isolated margin at the plan's leverage, once per market per connection. */
  private async leverage(m: HlMarket, leverage: number) {
    if (this.leverageSet.get(m.sym) === leverage) return;
    await this.exchange({ type: 'updateLeverage', asset: m.asset, isCross: false, leverage });
    this.leverageSet.set(m.sym, leverage);
  }

  async order(o: HedgeOrder): Promise<HedgeFill> {
    // Stale prices still let a reduce-only order out (a pair closing), its limit set from the caller's price.
    const fresh = this.market(o.sym);
    const m = fresh ?? (o.reduceOnly ? this.market(o.sym, Infinity) : null) ?? this.need(o.sym);
    const ref = fresh ? fresh.mid ?? fresh.mark : o.refPrice ?? m.mid ?? m.mark;
    const size = hlSize(o.size, m.szDecimals);
    if (!(size > 0)) return { size: 0, price: ref, feeUsd: 0 };
    if (!o.reduceOnly) await this.leverage(m, o.leverage);
    const px = hlPrice(ref * (1 + ((o.buy ? 1 : -1) * o.slippageBps) / 1e4), m.szDecimals, o.buy);
    const [st] = await this.exchange({
      type: 'order',
      orders: [{ a: m.asset, b: o.buy, p: floatToWire(px), s: floatToWire(size), r: Boolean(o.reduceOnly), t: { limit: { tif: 'Ioc' } } }],
      grouping: 'na',
    });
    const filled = typeof st === 'object' ? Number(st.filled?.totalSz) || 0 : 0;
    const price = typeof st === 'object' ? Number(st.filled?.avgPx) || ref : ref;
    if (filled > 0) this.applyFill(o.sym, o.buy ? filled : -filled, price);
    await this.refresh().catch(() => {});
    if (typeof st === 'string') throw new Error(`Hyperliquid: ${st}`);
    if (st?.error) throw new Error(`Hyperliquid: ${st.error}`);
    return { size: filled, price, feeUsd: (filled * price * m.takerFeeBps) / 1e4 };
  }

  async setBand(sym: MarketSym, band: HedgeBand | null) {
    // Taking the band away only needs the asset index, which stale numbers still carry.
    const m = band ? this.need(sym) : this.market(sym, Infinity);
    if (!m) return;
    // Clear what rests first: this connection's stops, and any left on the market by the process before a restart or
    // deploy, which knew their ids only in memory. Placing a new band must not stack it on an old one; taking the band
    // away (the pair is closing) goes ahead even if Hyperliquid cannot be reached.
    const read = this.refresh(true);
    if (band) await read;
    else await read.catch(() => {});
    const stale = [...new Set([...(this.bands.get(sym)?.oids ?? []), ...this.triggers(sym)])];
    if (stale.length) {
      const cancel = this.exchange({ type: 'cancel', cancels: stale.map((o) => ({ a: m.asset, o })) });
      if (band) await cancel;
      else await cancel.catch(() => {});
    }
    this.bands.delete(sym);
    const held = this.position(sym).size;
    if (!band || !held) return;
    const size = hlSize(Math.min(band.size, Math.abs(held)), m.szDecimals);
    // Closing a long sells, a short buys. The stop is on the losing side, the target on the other; both close at market,
    // with up to a tenth of the price as room on a thin moment.
    const buy = held < 0;
    const leg = (triggerPx: number, tpsl: 'tp' | 'sl') => ({
      a: m.asset, b: buy, p: floatToWire(hlPrice(triggerPx * (buy ? 1.1 : 0.9), m.szDecimals, buy)), s: floatToWire(size), r: true,
      t: { trigger: { isMarket: true, triggerPx: floatToWire(hlPrice(triggerPx, m.szDecimals, !buy)), tpsl } },
    });
    const orders = buy ? [leg(band.up, 'sl'), leg(band.down, 'tp')] : [leg(band.down, 'sl'), leg(band.up, 'tp')];
    const statuses = await this.exchange({ type: 'order', orders, grouping: 'na' });
    // A trigger may be answered with a word ("waitingForTrigger") rather than its id: only an error is one.
    const err = statuses.find((s) => typeof s === 'object' && s.error);
    await this.refresh(true).catch(() => {});
    // The ids from the answer, and the triggers Hyperliquid now lists on this market, whichever carries them.
    const oids = [...new Set([...statuses.flatMap((s) => (typeof s === 'object' && s.resting ? [s.resting.oid] : [])), ...this.triggers(sym)])];
    this.bands.set(sym, { oids, size });
    if (err && typeof err === 'object') throw new Error(`Hyperliquid band: ${err.error}`);
  }

  bandResting(sym: MarketSym, size: number) {
    const b = this.bands.get(sym);
    const m = this.market(sym);
    if (!b || b.oids.length < 2 || !m) return false;
    return Math.abs(b.size - hlSize(size, m.szDecimals)) < 1e-9 && b.oids.every((oid) => this.orders.some((o) => o.oid === oid));
  }
}
