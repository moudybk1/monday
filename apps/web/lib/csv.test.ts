import { expect, it } from 'vitest';
import type { FillRow, TwapExecRow } from '@monday/core';
import { fillsCsv, toCsv, twapsCsv } from './csv';

const fill = (o: Partial<FillRow> = {}): FillRow => ({
  sym: 'BTC', side: 'bid', price: 60_000.1, size: 0.00027, fee: 0.0073, isMaker: true, ts: Date.UTC(2026, 11, 22, 7, 5, 9, 412), regime: null, realized: null, closes: false, halfBps: null,
  markouts: [null, null, null, null, null], mode: 'twap', venue: 'hyperliquid', plan: 12, ...o,
});
/** The file as rows of cells; none of these cells holds a comma. */
const read = (csv: string) => csv.trimEnd().split('\r\n').map((l) => l.split(','));

it('quotes what a comma, a quote or a line break would split, and writes numbers without float noise', () => {
  expect(toCsv([{ a: 'x, "y"', b: 0.1 + 0.2 }, { a: 'two\nlines', b: null }])).toBe('a,b\r\n"x, ""y""",0.3\r\n"two\nlines",\r\n');
});

it('exports fills whose net column adds up, funding included as a row that is no trade', () => {
  const [head, ...rows] = read(fillsCsv([fill(), fill({ side: 'ask', isMaker: false, realized: 1.5, fee: 0.5, mode: 'maker', plan: null }), fill({ mode: 'neutral', funding: true, price: 0, size: 0, fee: 0, realized: 0.25, venue: undefined })]));
  expect(rows[0]).toEqual(['2026-12-22 07:05:09', 'Hyperliquid', 'BTC', 'TWAP', '12', 'trade', 'buy', '60000.1', '0.00027', '16.200027', 'maker', '0', '0.0073', '-0.0073']);
  expect(rows[1].slice(3, 7)).toEqual(['Market Maker', '', 'trade', 'sell']);
  expect(rows[2].slice(5)).toEqual(['funding', '', '', '', '', '', '0.25', '0', '0.25']);
  expect(rows.reduce((a, r) => a + Number(r[head.indexOf('net_pnl_usd')]), 0)).toBeCloseTo(1 + 0.25 - 0.0073, 9);
});

it('exports the TWAP report with an empty cell for what was not measured', () => {
  const row: TwapExecRow = {
    id: 7, sym: 'ETH', bias: 'short', exit: true, startedAt: Date.UTC(2026, 11, 22), endedAt: null, notionalUsd: 500, trajectory: 'even', style: 'passive', makerPct: 100,
    exec: { arrivalBps: 1.25, vwapBps: null, marketVwap: null, vwapByVolume: false, feeBps: 1.5, participationPct: null, moveBps: -3, departureBps: null },
  };
  const [head, cells] = read(twapsCsv([row], 'aster'));
  expect(Object.fromEntries(head.map((k, i) => [k, cells[i]]))).toMatchObject({ started_utc: '2026-12-22 00:00:00', ended_utc: '', venue: 'Aster', side: 'sell', purpose: 'close', arrival_cost_bps: '1.25', vwap_cost_bps: '', market_move_bps: '-3', maker_pct: '100' });
});
