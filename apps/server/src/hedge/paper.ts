// A simulated Hyperliquid account: orders fill at Hyperliquid's real mid plus a little slippage and its taker fee, and
// the band's stops fire when the mid crosses them. In the simulator, where no Hyperliquid prices are read, it trades at
// the simulated Perpl price with Hyperliquid's usual funding.

import { NEUTRAL_RULES, type MarketSym } from '@monday/core';
import { SIM_BALANCE_USD } from '../venue/sim';
import { HL_TAKER_BPS, hlMarket, type HlMarket } from '../hyperliquid';
import type { MarketFeed } from '../venue/types';
import type { HedgeBand, HedgeFill, HedgeOrder, HedgePosition, HedgeVenue } from './types';

/** A taker on Hyperliquid's deep books pays about this past the mid. */
const PAPER_SLIP_BPS = 1;
/** Hyperliquid's resting funding rate: 0.01% every eight hours. */
const BASE_HOURLY = 0.0000125;

interface Leg {
  size: number;
  entryPrice: number;
  leverage: number;
}

export interface HedgeStore {
  load(): { balance: number; positions: Partial<Record<MarketSym, Leg>> } | null;
  save(balance: number, positions: Partial<Record<MarketSym, Leg>>): void;
}

export class PaperHedge implements HedgeVenue {
  readonly kind = 'paper' as const;
  private balance: number;
  private legs: Partial<Record<MarketSym, Leg>>;
  private bands = new Map<MarketSym, HedgeBand>();

  constructor(private feed: MarketFeed, private store?: HedgeStore) {
    const s = store?.load();
    this.balance = s?.balance ?? SIM_BALANCE_USD;
    this.legs = s?.positions ?? {};
  }

  async connect() {}
  connected() {
    return true;
  }
  synced() {
    return true;
  }
  close() {}

  market(sym: MarketSym, maxAgeMs?: number): HlMarket | null {
    const real = hlMarket(sym, maxAgeMs);
    if (real) return real;
    // The simulator: Perpl's simulated price, Hyperliquid's grid guessed from Perpl's.
    const snap = this.feed.snapshot(sym);
    const spec = this.feed.specs()[sym];
    if (!snap || !spec) return null;
    return {
      sym, asset: -1, szDecimals: Math.max(0, Math.round(-Math.log10(spec.sizeStep))), maxLeverage: Math.min(20, spec.maxLeverage), takerFeeBps: HL_TAKER_BPS,
      fundingHourly: BASE_HOURLY, mark: snap.mark, mid: snap.mid ?? snap.mark, at: Date.now(),
    };
  }

  private price(sym: MarketSym) {
    const m = this.market(sym) ?? this.market(sym, Infinity);
    return m?.mid ?? m?.mark ?? 0;
  }

  equityUsd() {
    let u = 0;
    for (const [sym, l] of Object.entries(this.legs) as [MarketSym, Leg][]) u += l.size * (this.price(sym) - l.entryPrice);
    return this.balance + u;
  }

  freeUsd() {
    let used = 0;
    for (const l of Object.values(this.legs)) if (l) used += (Math.abs(l.size) * l.entryPrice) / l.leverage;
    return Math.max(0, this.equityUsd() - used);
  }

  position(sym: MarketSym): HedgePosition {
    const l = this.legs[sym];
    return l ? { size: l.size, entryPrice: l.entryPrice } : { size: 0, entryPrice: 0 };
  }

  async order(o: HedgeOrder): Promise<HedgeFill> {
    const mid = this.price(o.sym);
    if (!(mid > 0)) throw new Error(`No Hyperliquid price for ${o.sym}.`);
    const price = mid * (1 + ((o.buy ? 1 : -1) * Math.min(PAPER_SLIP_BPS, o.slippageBps)) / 1e4);
    const held = this.legs[o.sym]?.size ?? 0;
    let size = o.size;
    if (o.reduceOnly) size = Math.min(size, (o.buy ? held < 0 : held > 0) ? Math.abs(held) : 0);
    if (!(size > 0)) return { size: 0, price, feeUsd: 0 };
    // As Hyperliquid itself does, so a pair too small for it fails on paper first.
    if (!o.reduceOnly && size * price < NEUTRAL_RULES.hlMinOrderUsd) throw new Error(`Order must have minimum value of $${NEUTRAL_RULES.hlMinOrderUsd}.`);
    if (!o.reduceOnly && size * price > o.leverage * this.freeUsd() + 1e-9) throw new Error('Insufficient margin on the paper Hyperliquid account.');
    this.apply(o.sym, o.buy ? size : -size, price, o.leverage);
    const feeUsd = (size * price * HL_TAKER_BPS) / 1e4;
    this.balance -= feeUsd;
    this.save();
    return { size, price, feeUsd };
  }

  /** Add a signed fill to the position; what it closes is realised into the balance. */
  private apply(sym: MarketSym, delta: number, price: number, leverage: number) {
    const l = this.legs[sym] ?? { size: 0, entryPrice: price, leverage };
    const next = l.size + delta;
    if (l.size !== 0 && Math.sign(delta) !== Math.sign(l.size)) {
      const closing = Math.min(Math.abs(delta), Math.abs(l.size));
      this.balance += closing * Math.sign(l.size) * (price - l.entryPrice);
      if (Math.abs(delta) > Math.abs(l.size)) Object.assign(l, { entryPrice: price });
    } else if (next !== 0) {
      l.entryPrice = (l.entryPrice * Math.abs(l.size) + price * Math.abs(delta)) / Math.abs(next);
    }
    l.size = Math.abs(next) < 1e-12 ? 0 : next;
    l.leverage = leverage;
    if (l.size === 0) delete this.legs[sym];
    else this.legs[sym] = l;
  }

  async setBand(sym: MarketSym, band: HedgeBand | null) {
    if (band) this.bands.set(sym, band);
    else this.bands.delete(sym);
  }

  bandResting(sym: MarketSym, size: number) {
    const b = this.bands.get(sym);
    return Boolean(b && Math.abs(b.size - size) < 1e-9 && this.legs[sym]);
  }

  /** The band's stops: the mid crossing either closes the whole position at the mid, as a taker. */
  async refresh() {
    for (const [sym, b] of this.bands) {
      const l = this.legs[sym];
      if (!l) {
        this.bands.delete(sym);
        continue;
      }
      const px = this.price(sym);
      if (px > 0 && (px >= b.up || px <= b.down)) {
        await this.order({ sym, buy: l.size < 0, size: Math.abs(l.size), leverage: l.leverage, slippageBps: 100, reduceOnly: true });
        this.bands.delete(sym);
      }
    }
  }

  private save() {
    this.store?.save(this.balance, this.legs);
  }
}
