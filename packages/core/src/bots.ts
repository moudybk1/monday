import type { MarketSym } from './types';
import type { PlanInput, PlanOutcome, PlanStatus } from './plan';

/** One plan in the bot analytics: what it made, what it traded, and how well it executed. */
export interface BotRow {
  id: number;
  kind: PlanInput['kind'];
  sym: MarketSym;
  status: PlanStatus;
  outcome: PlanOutcome | null;
  createdAt: number;
  endedAt: number | null;
  pnlUsd: number;
  volumeUsd: number;
  /** Share of its volume that rested as maker, 0..100; null when not known. */
  makerPct: number | null;
  /** TWAP: its entry against the arrival price plus fees, bps (positive is worse). */
  costBps: number | null;
  /** TWAP: how much of the size it filled, 0..100. */
  completionPct: number | null;
  /** 0..100 (see executionScore); null when nothing traded. */
  score: number | null;
}

export interface BotSummary {
  kind: PlanInput['kind'];
  runs: number;
  /** Of the runs that ended, the share that made money, 0..100; null before one has ended. */
  winRatePct: number | null;
  pnlUsd: number;
  volumeUsd: number;
  avgScore: number | null;
}

/**
 * An execution score, 0..100: the average of what is known among cost (0 bps or better is 100, 50 bps or worse is 0),
 * the maker share, and completion. A plain average so anyone can check it; null when none is known.
 */
export function executionScore(x: { costBps?: number | null; makerPct?: number | null; completionPct?: number | null }): number | null {
  const parts: number[] = [];
  if (x.costBps != null && Number.isFinite(x.costBps)) parts.push(Math.min(100, Math.max(0, 100 - Math.max(0, x.costBps) * 2)));
  if (x.makerPct != null && Number.isFinite(x.makerPct)) parts.push(Math.min(100, Math.max(0, x.makerPct)));
  if (x.completionPct != null && Number.isFinite(x.completionPct)) parts.push(Math.min(100, Math.max(0, x.completionPct)));
  return parts.length ? Math.round(parts.reduce((a, b) => a + b, 0) / parts.length) : null;
}

/** Bots ranked: the best score first, then the most made. */
export function rankBots(rows: BotRow[]): BotRow[] {
  return [...rows].sort((a, b) => (b.score ?? -1) - (a.score ?? -1) || b.pnlUsd - a.pnlUsd);
}

export function botSummaries(rows: BotRow[]): BotSummary[] {
  const by = new Map<PlanInput['kind'], BotRow[]>();
  for (const r of rows) by.set(r.kind, [...(by.get(r.kind) ?? []), r]);
  return [...by.entries()].map(([kind, rs]) => {
    const ended = rs.filter((r) => r.status === 'done' && r.volumeUsd > 0);
    const scored = rs.filter((r) => r.score != null);
    return {
      kind, runs: rs.length,
      winRatePct: ended.length ? (100 * ended.filter((r) => r.pnlUsd > 0).length) / ended.length : null,
      pnlUsd: rs.reduce((a, r) => a + r.pnlUsd, 0), volumeUsd: rs.reduce((a, r) => a + r.volumeUsd, 0),
      avgScore: scored.length ? Math.round(scored.reduce((a, r) => a + r.score!, 0) / scored.length) : null,
    };
  });
}

/**
 * The chance the price reaches a take profit `tpPct` away before a stop loss `slPct` away, for a price with no drift:
 * sl / (tp + sl). It is the odds with no edge at all, the line a strategy has to beat, never a forecast.
 */
export function winProbability(tpPct: number, slPct: number): number | null {
  if (!(tpPct > 0) || !(slPct > 0)) return null;
  return slPct / (tpPct + slPct);
}
