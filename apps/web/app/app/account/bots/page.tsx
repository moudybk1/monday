'use client';

import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { KIND_LABEL, OUTCOME_LABEL, usdCompact, type BotRow, type BotSummary, type PlanInput } from '@monday/core';
import { Notice, Panel, Skeleton, Tag, cx } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtBps, fmtSigned } from '@/lib/format';

// The Bots tab of Account: every plan this account ran (Agentic Trade, TWAP, Delta Neutral, Liquidity Bot), each kind's
// totals, and every run ranked by its execution score (GET /api/bots).

type Kind = PlanInput['kind'];
const SCORE_TIP = 'Execution score, 0 to 100: the plain average of what is known among cost (0 bps or better scores 100, 50 bps or worse 0), the maker share and completion. Blank when nothing traded.';
const STATUS_LABEL: Record<BotRow['status'], string> = { waiting: 'Waiting', entering: 'Entering', open: 'Open', done: 'Done' };
const tone = (n: number) => (n > 0.004 ? 'text-bid-fg' : n < -0.004 ? 'text-ask-fg' : 'text-fg');
const pct = (n: number | null) => (n == null ? '-' : `${Math.round(n)}%`);
const started = (t: number) => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });

/** The score as a small badge: teal from 70, amber from 40, vermilion under. */
function Score({ v }: { v: number | null }) {
  if (v == null) return <span className="text-fg-3">-</span>;
  return <Tag tone={v >= 70 ? 'bid' : v >= 40 ? 'warn' : 'ask'} className="num min-w-[2.25rem] justify-center">{v}</Tag>;
}

export default function BotsPage() {
  const [kind, setKind] = useState<Kind | 'all'>('all');
  const q = useQuery({ queryKey: ['bots'], queryFn: () => api<{ rows: BotRow[]; summary: BotSummary[] }>('/bots'), refetchInterval: 30_000 });
  useEffect(() => {
    document.title = 'Bots - Flume';
  }, []);
  if (q.isLoading) return <div className="grid gap-3"><Skeleton className="h-24" /><Skeleton className="h-64" /></div>;
  if (q.isError || !q.data) return <Notice tone="warn">Could not load your bots. {q.error instanceof Error ? q.error.message : ''}</Notice>;
  const { rows, summary } = q.data;
  if (!rows.length) return <Notice>No bot has run on this account yet. Start an Agentic Trade, a TWAP, a Delta Neutral pair or a Liquidity Bot from New on the terminal.</Notice>;
  const shown = kind === 'all' ? rows : rows.filter((r) => r.kind === kind);

  return (
    <div className="grid gap-3">
      <div className="panel grid grid-cols-1 gap-px bg-line sm:grid-cols-2 xl:grid-cols-4" role="tablist" aria-label="Bots by kind">
        {summary.map((s) => {
          const on = kind === s.kind;
          return (
            <button key={s.kind} type="button" role="tab" aria-selected={on} onClick={() => setKind(on ? 'all' : s.kind)} className={cx('grid gap-2 bg-canvas px-3 py-2.5 text-left transition-colors hover:bg-raised', on && 'bg-raised-2 shadow-[inset_0_-2px_0_var(--accent)]')}>
              <span className="flex items-center justify-between gap-2">
                <span className="label">{KIND_LABEL[s.kind]}</span>
                <span title={SCORE_TIP}><Score v={s.avgScore} /></span>
              </span>
              <span className={cx('num text-[19px] font-medium leading-none tracking-tight', tone(s.pnlUsd))}>{fmtSigned(s.pnlUsd)}</span>
              <dl className="num grid grid-cols-3 gap-2 text-[12px]">
                <div><dt className="font-sans text-fg-3">Runs</dt><dd>{s.runs}</dd></div>
                <div><dt className="font-sans text-fg-3" title="Of the runs that ended and traded, the share that made money">Win Rate</dt><dd>{pct(s.winRatePct)}</dd></div>
                <div><dt className="font-sans text-fg-3">Volume</dt><dd>{usdCompact(s.volumeUsd)}</dd></div>
              </dl>
            </button>
          );
        })}
      </div>

      <Panel
        title="Ranked by Score" info={SCORE_TIP}
        aside={<span>{kind === 'all' ? `${rows.length} run${rows.length === 1 ? '' : 's'}` : <button type="button" className="text-accent hover:underline" onClick={() => setKind('all')}>{KIND_LABEL[kind]} only · show all</button>}</span>}
      >
        <div className="overflow-x-auto">
          <table className="w-full min-w-[860px] text-[13px]">
            <thead>
              <tr className="label h-7 text-left [&>th]:px-2 [&>th]:font-normal [&>th:first-child]:pl-2.5 [&>th:last-child]:pr-2.5">
                <th>#</th><th>Kind</th><th>Market</th><th>Status</th><th>Started</th>
                <th className="!text-right">PnL</th><th className="!text-right">Volume</th>
                <th className="!text-right" title="Share of its volume that rested as maker">Maker</th>
                <th className="!text-right" title="Its entry against the arrival price, fees in, bps: positive is worse">Cost</th>
                <th className="!text-right" title="How much of the size it filled">Done</th>
                <th className="!text-right" title={SCORE_TIP}>Score</th>
              </tr>
            </thead>
            <tbody className="num">
              {shown.map((r, i) => (
                <tr key={r.id} className="h-[28px] border-t border-line [&>td]:px-2 [&>td:first-child]:pl-2.5 [&>td:last-child]:pr-2.5">
                  <td className="text-fg-3">{i + 1}</td>
                  <td className="font-sans">{KIND_LABEL[r.kind]}</td>
                  <td className="font-sans font-semibold">{r.sym}</td>
                  <td className="font-sans">
                    {r.status === 'done'
                      ? <span className="text-fg-2">{r.outcome ? OUTCOME_LABEL[r.outcome] : 'Done'}</span>
                      : <Tag tone={r.status === 'open' ? 'bid' : r.status === 'entering' ? 'accent' : 'neutral'}>{STATUS_LABEL[r.status]}</Tag>}
                  </td>
                  <td className="text-fg-2">{started(r.createdAt)}</td>
                  <td className={cx('text-right', tone(r.pnlUsd))}>{fmtSigned(r.pnlUsd)}</td>
                  <td className="text-right text-fg-2">{usdCompact(r.volumeUsd)}</td>
                  <td className="text-right text-fg-2">{pct(r.makerPct)}</td>
                  <td className={cx('text-right', r.costBps == null ? 'text-fg-3' : r.costBps > 0.05 ? 'text-ask-fg' : r.costBps < -0.05 ? 'text-bid-fg' : undefined)}>{r.costBps == null ? '-' : `${fmtBps(r.costBps)} bps`}</td>
                  <td className="text-right text-fg-2">{pct(r.completionPct)}</td>
                  <td className="text-right" title={SCORE_TIP}><Score v={r.score} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Panel>
      <p className="text-[12px] text-fg-3">PnL is realised less fees plus anything still open. Cost and completion are known for TWAPs; maker share wherever Flume knows how each fill rested.</p>
    </div>
  );
}
