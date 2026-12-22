// The Performance page's tables as CSV files, for a spreadsheet: one line of column names, times in UTC, plain numbers.

import { KIND_LABEL, STYLE_LABEL, TRAJECTORY_LABEL, VENUES, type FillRow, type TradeMode, type TwapExecRow, type VenueId } from '@monday/core';

type Cell = string | number | null | undefined;

/** Rows as CSV (RFC 4180). The first row's keys are the column names; null is an empty cell. */
export function toCsv(rows: Record<string, Cell>[]): string {
  const cell = (v: Cell) => {
    const s = v == null ? '' : typeof v === 'number' ? String(+v.toPrecision(12)) : v; // 0.1 + 0.2 is 0.3 here
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  const cols = Object.keys(rows[0] ?? {});
  return [cols, ...rows.map((r) => cols.map((c) => r[c]))].map((r) => `${r.map(cell).join(',')}\r\n`).join('');
}

/** A time as every spreadsheet reads it. */
const utc = (t: number) => new Date(t).toISOString().slice(0, 19).replace('T', ' ');

const MODE: Record<TradeMode, string> = { maker: 'Market Maker', ...KIND_LABEL, manual: 'Manual' };

/** `net_pnl_usd` adds up to the page's Net PnL: a Delta Neutral pair's funding is a row of its own, and no trade. */
export const fillsCsv = (rows: FillRow[]) => toCsv(rows.map((r) => ({
  time_utc: utc(r.ts), venue: r.venue && VENUES[r.venue].name, market: r.sym, mode: r.mode && MODE[r.mode], plan_id: r.plan, type: r.funding ? 'funding' : 'trade',
  side: r.funding ? null : r.side === 'bid' ? 'buy' : 'sell', price: r.funding ? null : r.price, size: r.funding ? null : r.size, value_usd: r.funding ? null : r.price * r.size,
  liquidity: r.funding ? null : r.isMaker ? 'maker' : 'taker', realized_pnl_usd: r.realized ?? 0, fee_usd: r.fee, net_pnl_usd: (r.realized ?? 0) - r.fee,
})));

/** Costs are bps, as on the page: positive cost you. */
export const twapsCsv = (rows: TwapExecRow[], venue: VenueId) => toCsv(rows.map((r) => ({
  started_utc: utc(r.startedAt), ended_utc: r.endedAt && utc(r.endedAt), plan_id: r.id, venue: VENUES[venue].name, market: r.sym, side: r.bias === 'long' ? 'buy' : 'sell',
  purpose: r.exit ? 'close' : 'open', schedule: TRAJECTORY_LABEL[r.trajectory], style: STYLE_LABEL[r.style], traded_usd: r.notionalUsd,
  arrival_cost_bps: r.exec.arrivalBps, vwap_cost_bps: r.exec.vwapBps, departure_cost_bps: r.exec.departureBps, market_move_bps: r.exec.moveBps, fee_bps: r.exec.feeBps,
  maker_pct: r.makerPct, share_of_volume_pct: r.exec.participationPct, market_vwap: r.exec.marketVwap,
})));

/** Save something the page made as a file. */
export function saveFile(name: string, data: Blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(data);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
export const saveCsv = (name: string, csv: string) => saveFile(`flume-${name}-${utc(Date.now()).slice(0, 10)}.csv`, new Blob([csv], { type: 'text/csv' }));
