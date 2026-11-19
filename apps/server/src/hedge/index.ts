// One hedge venue per user, opened on first use: the paper one wherever Perpl's orders are simulated, else the user's
// Hyperliquid account through the API wallet they connected. None without one.

import type { Hex } from 'viem';
import { config } from '../config';
import { db, unseal } from '../db';
import type { MarketFeed } from '../venue/types';
import { HyperliquidHedge } from './hyperliquid';
import { PaperHedge } from './paper';
import type { HedgeVenue } from './types';

const open = new Map<number, HedgeVenue>();

export const hedgeLive = () => config.venue === 'perpl';

/** The connected API wallet's master address, or null. */
export function hedgeAccount(userId: number): { master: string; createdAt: number } | null {
  const r = db.prepare('select master, created_at from hedge_credentials where user_id = ?').get(userId) as { master: string; created_at: number } | undefined;
  return r ? { master: r.master, createdAt: r.created_at } : null;
}

export function hedgeFor(userId: number, feed: MarketFeed): HedgeVenue | null {
  const hit = open.get(userId);
  if (hit) return hit;
  let v: HedgeVenue;
  if (!hedgeLive()) {
    const key = `hl:${userId}`;
    v = new PaperHedge(feed, {
      load: () => {
        const r = db.prepare('select balance, positions from paper_accounts where key = ?').get(key) as { balance: number; positions: string } | undefined;
        return r ? { balance: r.balance, positions: JSON.parse(r.positions) } : null;
      },
      save: (balance, positions) => db.prepare('insert into paper_accounts (key, balance, positions, updated_at) values (?,?,?,?) on conflict(key) do update set balance = excluded.balance, positions = excluded.positions, updated_at = excluded.updated_at')
        .run(key, balance, JSON.stringify(positions), Date.now()),
    });
  } else {
    const r = db.prepare('select master, enc, iv, tag from hedge_credentials where user_id = ?').get(userId) as { master: Hex; enc: Uint8Array; iv: Uint8Array; tag: Uint8Array } | undefined;
    if (!r) return null;
    // Decrypted only here, in memory, as the Perpl key is.
    v = new HyperliquidHedge(config.hyperliquid.apiUrl, config.hyperliquid.mainnet, { master: r.master, agentKey: unseal(r) as Hex });
  }
  open.set(userId, v);
  return v;
}

/** The key changed or went: the next use opens a fresh connection. */
export function dropHedge(userId: number) {
  open.get(userId)?.close();
  open.delete(userId);
}
