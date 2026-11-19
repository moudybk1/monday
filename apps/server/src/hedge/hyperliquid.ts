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
}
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

  constructor(private apiUrl: string, private mainnet: boolean, private creds: HlCredentials) {}

  async connect() {
    await this.refresh();
  }
  connected() {
    return !this.closed && this.state !== null;
  }
  close() {
    this.closed = true;
  }

  market(sym: MarketSym): HlMarket | null {
    return hlMarket(sym);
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

  async refresh() {
    const [st, orders] = await Promise.all([
      hlInfo<ClearinghouseState>(this.apiUrl, { type: 'clearinghouseState', user: this.creds.master }),
      hlInfo<OpenOrder[]>(this.apiUrl, { type: 'frontendOpenOrders', user: this.creds.master }),
    ]);
    this.state = st;
    this.orders = orders;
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
    const res = await fetch(`${this.apiUrl}/exchange`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ action, nonce, signature, vaultAddress: null, expiresAfter: null }), signal: AbortSignal.timeout(10_000),
    });
    const body = (await res.json().catch(() => null)) as { status: string; response: { data?: { statuses?: Status[] } } | string } | null;
    if (!res.ok || !body || body.status !== 'ok') throw new Error(`Hyperliquid refused it: ${typeof body?.response === 'string' ? body.response : res.status}`);
    return typeof body.response === 'object' ? body.response.data?.statuses ?? [] : [];
  }

  /** Isolated margin at the plan's leverage, once per market per connection. */
  private async leverage(m: HlMarket, leverage: number) {
    if (this.leverageSet.get(m.sym) === leverage) return;
    await this.exchange({ type: 'updateLeverage', asset: m.asset, isCross: false, leverage });
    this.leverageSet.set(m.sym, leverage);
  }

  async order(o: HedgeOrder): Promise<HedgeFill> {
    const m = this.need(o.sym);
    const ref = m.mid ?? m.mark;
    const size = hlSize(o.size, m.szDecimals);
    if (!(size > 0)) return { size: 0, price: ref, feeUsd: 0 };
    if (!o.reduceOnly) await this.leverage(m, o.leverage);
    const px = hlPrice(ref * (1 + ((o.buy ? 1 : -1) * o.slippageBps) / 1e4), m.szDecimals, o.buy);
    const [st] = await this.exchange({
      type: 'order',
      orders: [{ a: m.asset, b: o.buy, p: floatToWire(px), s: floatToWire(size), r: Boolean(o.reduceOnly), t: { limit: { tif: 'Ioc' } } }],
      grouping: 'na',
    });
    await this.refresh().catch(() => {});
    if (typeof st === 'string') throw new Error(`Hyperliquid: ${st}`);
    if (st?.error) throw new Error(`Hyperliquid: ${st.error}`);
    const filled = Number(st?.filled?.totalSz) || 0;
    const price = Number(st?.filled?.avgPx) || ref;
    return { size: filled, price, feeUsd: (filled * price * m.takerFeeBps) / 1e4 };
  }

  async setBand(sym: MarketSym, band: HedgeBand | null) {
    const m = this.need(sym);
    const old = this.bands.get(sym);
    if (old?.oids.length) {
      await this.exchange({ type: 'cancel', cancels: old.oids.map((o) => ({ a: m.asset, o })) }).catch(() => {});
      this.bands.delete(sym);
    }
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
    const oids = statuses.flatMap((s) => (typeof s === 'object' && s.resting ? [s.resting.oid] : []));
    const err = statuses.find((s) => typeof s === 'string' || s.error);
    this.bands.set(sym, { oids, size });
    await this.refresh().catch(() => {});
    if (err) throw new Error(`Hyperliquid band: ${typeof err === 'string' ? err : err.error}`);
  }

  bandResting(sym: MarketSym, size: number) {
    const b = this.bands.get(sym);
    const m = this.market(sym);
    if (!b || b.oids.length < 2 || !m) return false;
    return Math.abs(b.size - hlSize(size, m.szDecimals)) < 1e-9 && b.oids.every((oid) => this.orders.some((o) => o.oid === oid));
  }
}
