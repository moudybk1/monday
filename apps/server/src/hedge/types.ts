// The hedge leg of a Delta Neutral pair: the user's account on another venue, in the same mode (paper or testnet), traded
// through that account's own session (venue.ts). Its key trades and never withdraws, like every key Flume holds.

import type { HedgeMarket, MarketSym, VenueId } from '@monday/core';

/** A hedge venue's market: its funding per hour, size grid and prices, read from its feed. */
export interface HedgeMarketNow extends HedgeMarket {
  /** The venue's size step, base units: hedge sizes are rounded to it. */
  sizeStep: number;
  /** The venue's smallest order, USD; absent where it has none. */
  minNotionalUsd?: number;
  mid: number | null;
  at: number;
}

export interface HedgePosition {
  /** Signed base units, long positive. */
  size: number;
  entryPrice: number;
}

/** What an IOC order did. `size` is what is known to have filled, possibly zero: `synced` says whether that is all of it. */
export interface HedgeFill {
  size: number;
  price: number;
  feeUsd: number;
}

export interface HedgeOrder {
  sym: MarketSym;
  buy: boolean;
  /** Base units, on the market's grid. */
  size: number;
  leverage: number;
  /** The worst price, this far from the mid. */
  slippageBps: number;
  reduceOnly?: boolean;
  /** The price to set the limit from when the venue's own prices are stale (only a reduce-only order goes ahead then). */
  refPrice?: number;
}

/** Reduce-only stops above and below the price, for the position's whole size. They close it with nobody watching. */
export interface HedgeBand {
  up: number;
  down: number;
  size: number;
}

/** A band as it rests: its orders above and below ('' where one is not placed), and older ones whose cancel did not go through. */
export interface RestingBand extends HedgeBand {
  keys: string[];
  stale: string[];
}

export interface HedgeVenue {
  /** The venue the leg is on, and whether its orders are simulated (paper). */
  venue: VenueId;
  paper: boolean;
  connect(): Promise<void>;
  connected(): boolean;
  /**
   * The position in `sym` can be trusted to size an order from: false after an order whose outcome is not known (a
   * timeout) or not shown in it yet, until the account has been read again.
   */
  synced(sym: MarketSym): boolean;
  /** Account value: collateral plus the positions' results. */
  equityUsd(): number;
  /** What a new isolated position may still take as margin. */
  freeUsd(): number;
  position(sym: MarketSym): HedgePosition;
  /** What else trades `sym` on the hedge account (its market maker, a plan), or null when the market is free there. */
  busy?(sym: MarketSym): string | null;
  /** The market's numbers, null when older than `maxAgeMs` (default: two minutes). */
  market(sym: MarketSym, maxAgeMs?: number): HedgeMarketNow | null;
  /** An IOC order at most `slippageBps` from the mid. Throws with the venue's reason. */
  order(o: HedgeOrder): Promise<HedgeFill>;
  /**
   * Make the band on `sym` equal this (null cancels it, and throws while an order of it still rests). `was`: what the pair
   * last knew to rest there, for after a restart; `resting` hears of every change to that as it happens, to be saved.
   */
  setBand(sym: MarketSym, band: HedgeBand | null, was?: RestingBand | null, resting?: (b: RestingBand | null) => void): Promise<void>;
  /** The band on `sym` rests on the venue, for this size. */
  bandResting(sym: MarketSym, size: number): boolean;
  /** Read back what an order not accounted for yet has filled. */
  refresh(): Promise<void>;
  close(): void;
}
