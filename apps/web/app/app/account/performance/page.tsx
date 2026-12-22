'use client';

import { useMutation, useQuery } from '@tanstack/react-query';
import { motion, useReducedMotion } from 'motion/react';
import { useEffect, useId, useState, type ReactNode } from 'react';
import { VENUES, STYLE_LABEL, TRAJECTORY_LABEL, type Analytics, type AppConfig, type Bucket, type FillRow, type Me, type TwapExecRow } from '@monday/core';
import { SignedBars } from '@/components/charts';
import { Button, ButtonLink, Info, Notice, Panel, Skeleton, Tag, cx } from '@/components/ui';
import { ApiError, api } from '@/lib/api';
import { fillsCsv, saveCsv, twapsCsv } from '@/lib/csv';
import { fmtBps, fmtSigned, fmtUsd, fmtWhen, shortAddr } from '@/lib/format';
import { currentVenue } from '@/lib/venue';

// The Performance tab of Account (was My Flume under analytics). A view over Flume's own fills: is the spread paying for the adverse selection,
// and under which conditions (market, regime, quoted width, hour of day)?

const RANGES = [7, 30, 90] as const;
const MODES = [['all', 'All'], ['maker', 'Market Maker'], ['trade', 'Agentic Trade'], ['twap', 'TWAP'], ['neutral', 'Delta Neutral'], ['manual', 'Manual']] as const;
type Mode = (typeof MODES)[number][0];
const MODE_NAME: Record<string, string> = Object.fromEntries(MODES);
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const HORIZON: Record<string, string> = { '1s': '1 s', '5s': '5 s', '10s': '10 s', '1m': '1 min', '5m': '5 min' };
const tone = (n: number | null) => (n == null ? 'text-fg-3' : n > 0.004 ? 'text-bid-fg' : n < -0.004 ? 'text-ask-fg' : 'text-fg');
const pct = (n: number | null) => (n == null ? 'n/a' : `${Math.round(n * 100)}%`);
const compact = (n: number) => (Math.abs(n) >= 1e9 ? `$${(n / 1e9).toFixed(2)}B` : Math.abs(n) >= 1e6 ? `$${(n / 1e6).toFixed(2)}M` : Math.abs(n) >= 1e4 ? `$${(n / 1e3).toFixed(1)}k` : fmtUsd(n, 0));

export default function PerformancePage() {
  const [days, setDays] = useState<(typeof RANGES)[number]>(30);
  const [mode, setMode] = useState<Mode>('all');
  // Whose numbers these are, fetched with the numbers: this layout has no Auth listener, so after a wallet switch in
  // another tab a separate `me` would keep naming the old account over the new one's fills. Together they always agree.
  const q = useQuery({
    queryKey: ['analytics', days, mode],
    queryFn: async () => {
      const [me, a] = await Promise.all([api<Me>('/me'), api<Analytics>(`/analytics?days=${days}&mode=${mode}`)]);
      return { me, a };
    },
    refetchInterval: 60_000, refetchOnWindowFocus: true, retry: false,
  });
  useEffect(() => {
    document.title = 'Performance - Flume';
  }, []);
  const signedOut = q.error instanceof ApiError && q.error.status === 401;
  const me = q.isError ? undefined : q.data?.me; // a failed refresh hides the numbers, so it hides their owner too
  const save = useMutation({
    mutationFn: async () => saveCsv(`${currentVenue()}-${mode}-fills-${days}d`, fillsCsv(await api<FillRow[]>(`/fills?days=${days}&mode=${mode}`))),
  });
  const cfg = useQuery({ queryKey: ['config'], queryFn: () => api<AppConfig>('/config'), staleTime: 60_000 });

  return (
    <div className="perf grid gap-3">
      {/* Whose fills these are on the left, the range on the right; what the numbers mean is one hover away. */}
      <div className="panel flex-row flex-wrap items-center gap-x-3 gap-y-2 overflow-visible px-4 py-3 text-[13px] text-fg-2" aria-label="Account">
        <span className="flex items-center gap-1.5 font-semibold text-fg">
          {me ? (me.hasKey ? `${VENUES[me.venue].name} account` : `No ${VENUES[me.venue].name} account yet`) : 'Your agent\'s fills'}
          <Info>Net is realised PnL after fees, per dollar traded. Markout is how price moved after a fill: positive means the fill was good for you. By UTC day, from Flume&apos;s own records of its fills.</Info>
        </span>
        {me && <span className={me.demo ? undefined : 'font-mono'}>{me.demo ? 'Demo account' : shortAddr(me.wallet)}</span>}
        {cfg.data && (
          <Tag tone={cfg.data.realFunds ? 'bid' : cfg.data.sim || cfg.data.paper ? 'warn' : 'neutral'}>
            {cfg.data.realFunds ? cfg.data.networkName : cfg.data.sim ? 'Simulated market' : cfg.data.paper ? 'Paper trading' : cfg.data.networkName}
          </Tag>
        )}
        <span className="ml-auto flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <Segments label="Mode" value={mode} onChange={setMode} options={MODES} />
          <Segments label="Range" value={days} onChange={setDays} options={RANGES.map((d) => [d, `${d}D`] as const)} />
        </span>
      </div>
      {save.isError && <Notice tone="warn">Could not export the fills. {save.error.message}</Notice>}
      {q.isLoading ? (
        <div className="grid gap-3"><Skeleton className="h-16" /><Skeleton className="h-64" /><Skeleton className="h-48" /></div>
      ) : signedOut ? (
        <Notice action={<ButtonLink href="/app?next=/app/account/performance" size="sm">Sign In</ButtonLink>}>Sign in to Flume to see how your own agent has traded.</Notice>
      ) : q.isError || !q.data ? (
        <Notice tone="warn">Could not load your analytics. {q.error instanceof Error ? q.error.message : ''}</Notice>
      ) : q.data.a.summary.fills === 0 && q.data.a.byMode.length === 0 ? (
        <Notice>No trades in the last {days} days. Numbers appear here once the market maker, an Agentic Trade, a TWAP or the Trade tab fills.</Notice>
      ) : (
        <>
          <ModeTable rows={q.data.a.byMode} mode={mode} onPick={setMode}>
            <Button size="xs" variant="ghost" onClick={() => save.mutate()} disabled={save.isPending || !q.data.a.summary.fills} title="Every fill of the mode and range above, as a CSV file">Export Fills</Button>
          </ModeTable>
          {q.data.a.summary.fills === 0
            ? <Notice>No {MODE_NAME[mode]} fills in the last {days} days.</Notice>
            : <Body a={q.data.a} />}
          {(mode === 'all' || mode === 'twap') && <TwapReport days={days} />}
        </>
      )}
    </div>
  );
}

function Body({ a }: { a: Analytics }) {
  const s = a.summary;
  const m1 = a.markouts.find((m) => m.horizon === '1m');
  const cells: [string, string, string, number | null][] = [
    ['Volume', compact(s.volumeUsd), `${s.fills} fills, ${pct(s.makerPct)} maker`, null],
    ['Net PnL', fmtSigned(s.netUsd), `${fmtBps(s.netBps, 2)} bps per dollar traded`, s.netUsd],
    ['Realised', fmtSigned(s.realizedUsd), 'before fees', s.realizedUsd],
    ['Fees', fmtUsd(s.feesUsd), `${s.feeBps.toFixed(2)} bps of volume`, null],
    ['Win Rate', pct(s.winRate), `of ${s.closes} position-reducing fills`, null],
    ['Markout 1 min', m1?.bps == null ? 'n/a' : `${fmtBps(m1.bps)} bps`, `over ${m1?.n ?? 0} maker fills`, m1?.bps ?? null],
  ];

  return (
    <div className="grid gap-3">
      <dl className="panel grid grid-cols-2 gap-px bg-line md:grid-cols-3 xl:grid-cols-6">
        {cells.map(([k, v, hint, t]) => (
          <div key={k} className="bg-canvas px-3 py-2.5">
            <dt className="label">{k}</dt>
            <dd className={cx('num mt-1.5 text-[19px] font-medium leading-none tracking-tight', t == null ? 'text-fg' : tone(t))}>{v}</dd>
            <dd className="mt-1.5 text-[12px] text-fg-3">{hint}</dd>
          </div>
        ))}
      </dl>

      <div className="grid gap-3 lg:grid-cols-2">
        <Panel title="Markout After a Maker Fill" aside={<span>average, bps</span>} bodyClassName="p-2.5">
          {a.markouts.every((m) => m.bps == null) ? (
            <p className="flex h-[200px] items-center justify-center text-[13px] text-fg-3">Markouts are saved five minutes after each maker fill.</p>
          ) : <SignedBars
            height={200} label="Average markout after a maker fill, by horizon" format={(v) => fmtBps(v)} lowLabel="1 s after" highLabel="5 min after"
            data={a.markouts.filter((m) => m.bps != null).map((m) => ({ key: m.horizon, v: m.bps!, tip: `${HORIZON[m.horizon]} after the fill: ${fmtBps(m.bps!, 2)} bps over ${m.n} fills` }))}
          />}
          <p className="mt-2 text-[13px] text-fg-3">Falling below zero means takers knew where price was going. Wider quotes or a faster reflex are the fix.</p>
        </Panel>
        <Panel title="Net PnL per Day" aside={<span>UTC</span>} bodyClassName="p-2.5">
          <SignedBars
            height={200} label="Net PnL per day" format={(v) => fmtUsd(v, a.daily.some((d) => Math.abs(d.netUsd) >= 10) ? 0 : 2)} lowLabel={a.daily[0]?.day.slice(5) ?? ''} highLabel={a.daily.at(-1)?.day.slice(5) ?? ''}
            data={a.daily.map((d) => ({ key: d.day, v: d.netUsd, tip: `${d.day}: ${fmtSigned(d.netUsd)} net on ${compact(d.volumeUsd)} traded` }))}
          />
        </Panel>
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <Buckets title="By Market" rows={a.byMarket} />
        <Buckets title="By Regime" rows={a.byRegime} />
        <Buckets title="By Distance From Fair at Fill" unit=" bps" rows={a.bySpread} />
      </div>

      <Heatmap cells={a.hourly} />
    </div>
  );
}

/** Every mode side by side: what each part of Flume made over the window. A row opens that mode's figures below. */
function ModeTable({ rows, mode, onPick, children }: { rows: Bucket[]; mode: Mode; onPick: (m: Mode) => void; children: ReactNode }) {
  const total = rows.reduce((a, r) => ({ fills: a.fills + r.fills, volumeUsd: a.volumeUsd + r.volumeUsd, netUsd: a.netUsd + r.netUsd }), { fills: 0, volumeUsd: 0, netUsd: 0 });
  return (
    <Panel title="By Mode" aside={<span className="flex items-center gap-3"><span className="hidden sm:inline">net is realised PnL after fees</span>{children}</span>}>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[520px] text-[13px]">
          <thead>
            <tr className="label h-6 text-left [&>th]:font-normal">
              <th className="pl-2.5">Mode</th><th className="text-right">Fills</th><th className="text-right">Volume</th><th className="text-right">Net PnL</th><th className="text-right">Net bps</th><th className="pr-2.5 text-right">Win</th>
            </tr>
          </thead>
          <tbody className="num">
            {rows.map((r) => (
              <tr key={r.key} onClick={() => onPick(r.key as Mode)} className={cx('h-[26px] cursor-pointer border-t border-line hover:bg-raised', mode === r.key && 'bg-raised-2')}>
                <td className="pl-2.5 font-sans font-medium">{MODE_NAME[r.key] ?? r.key}</td>
                <td className="text-right text-fg-2">{r.fills}</td>
                <td className="text-right text-fg-2">{compact(r.volumeUsd)}</td>
                <td className={cx('text-right', tone(r.netUsd))}>{fmtSigned(r.netUsd)}</td>
                <td className={cx('text-right', tone(r.netBps))}>{fmtBps(r.netBps, 2)}</td>
                <td className="pr-2.5 text-right">{pct(r.winRate)}</td>
              </tr>
            ))}
          </tbody>
          {rows.length > 1 && (
            <tfoot className="num">
              <tr onClick={() => onPick('all')} className={cx('h-[26px] cursor-pointer border-t border-line-2 hover:bg-raised', mode === 'all' && 'bg-raised-2')}>
                <td className="pl-2.5 font-sans font-semibold">All</td>
                <td className="text-right text-fg-2">{total.fills}</td>
                <td className="text-right text-fg-2">{compact(total.volumeUsd)}</td>
                <td className={cx('text-right', tone(total.netUsd))}>{fmtSigned(total.netUsd)}</td>
                <td className={cx('text-right', tone(total.volumeUsd ? (total.netUsd / total.volumeUsd) * 1e4 : 0))}>{fmtBps(total.volumeUsd ? (total.netUsd / total.volumeUsd) * 1e4 : 0, 2)}</td>
                <td className="pr-2.5" />
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </Panel>
  );
}

function Buckets({ title, rows, unit = '' }: { title: string; rows: Bucket[]; unit?: string }) {
  return (
    <Panel title={title} className="min-w-0">
      <div className="overflow-x-auto">
        <table className="w-full min-w-[340px] text-[13px]">
          <thead>
            <tr className="label h-6 text-left [&>th]:font-normal">
              <th className="pl-2.5" />
              <th className="text-right">Volume</th><th className="text-right">Net bps</th><th className="text-right">1m Mark</th><th className="pr-2.5 text-right">Win</th>
            </tr>
          </thead>
          <tbody className="num">
            {rows.map((r) => (
              <tr key={r.key} className="h-[24px] border-t border-line">
                <td className="pl-2.5 font-sans font-medium">{r.key}{r.key !== 'unknown' && unit}</td>
                <td className="text-right text-fg-2">{compact(r.volumeUsd)}</td>
                <td className={cx('text-right', tone(r.netBps))}>{fmtBps(r.netBps, 2)}</td>
                <td className={cx('text-right', tone(r.markout1mBps))}>{r.markout1mBps == null ? 'n/a' : fmtBps(r.markout1mBps)}</td>
                <td className="pr-2.5 text-right text-fg-2">{pct(r.winRate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}

/** Net bps by UTC hour and weekday. Colour is the sign, strength is the size; empty cells had no fills. */
function Heatmap({ cells }: { cells: Analytics['hourly'] }) {
  const max = Math.max(1, ...cells.filter((c) => c.fills).map((c) => Math.abs(c.netBps)));
  return (
    <Panel title="When Flume Makes or Loses Money" aside={<span>net bps by hour, UTC</span>}>
      <div className="overflow-x-auto p-2.5">
        <div className="grid min-w-[300px] grid-cols-[2.25rem_repeat(24,minmax(0,1fr))] sm:grid-cols-[2.5rem_repeat(24,minmax(0,1fr))] gap-px text-[12px]">
          <span />
          {Array.from({ length: 24 }, (_, h) => <span key={h} className="num text-center text-fg-3">{h % 3 === 0 ? String(h).padStart(2, '0') : ''}</span>)}
          {DAYS.map((d, dow) => (
            <Row key={d} day={d} cells={cells.filter((c) => c.dow === dow)} max={max} />
          ))}
        </div>
        <p className="mt-2 text-[13px] text-fg-3">Teal hours made money after fees, vermilion hours lost it, blank hours had no fills. Hover a cell for the numbers.</p>
      </div>
    </Panel>
  );
}

function Row({ day, cells, max }: { day: string; cells: Analytics['hourly']; max: number }) {
  return (
    <>
      <span className="flex items-center text-fg-3">{day}</span>
      {cells.map((c) => {
        const k = Math.round(15 + (Math.min(1, Math.abs(c.netBps) / max)) * 70);
        return (
          <span
            key={c.hour}
            title={c.fills ? `${day} ${String(c.hour).padStart(2, '0')}:00 UTC: ${c.fills} fills, ${fmtBps(c.netBps, 2)} bps net` : `${day} ${String(c.hour).padStart(2, '0')}:00 UTC: no fills`}
            className="h-5 rounded-[2px] bg-raised"
            style={c.fills ? { background: `color-mix(in oklab, var(${c.netBps >= 0 ? '--bid' : '--ask'}) ${k}%, var(--raised))` } : undefined}
          />
        );
      })}
    </>
  );
}

/** A row of choices with one filled pill that slides to the chosen one. */
function Segments<T extends string | number>({ value, options, onChange, label }: { value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void; label: string }) {
  const id = useId();
  const reduce = useReducedMotion();
  return (
    <div role="tablist" aria-label={label} className="no-bar flex max-w-full overflow-x-auto rounded-sm border border-line-2 p-px">
      {options.map(([v, text]) => (
        <button key={String(v)} role="tab" aria-selected={v === value} onClick={() => onChange(v)} className={cx('num relative h-[22px] flex-none whitespace-nowrap px-2 text-[12px] transition-colors duration-200', v === value ? 'text-canvas' : 'text-fg-2 hover:text-fg')}>
          {v === value && <motion.span layoutId={`${id}-p`} aria-hidden className="absolute inset-0 rounded-[3px] bg-fg" transition={reduce ? { duration: 0 } : { type: 'spring', stiffness: 600, damping: 45 }} />}
          <span className="relative">{text}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * Every TWAP of the range, its entry (or its exit, for one that closed a position) against the market: the arrival price
 * (the mark when it started), the market's VWAP while it ran, the mark when its slices ended (departure), and fees, all
 * side-adjusted bps where positive is worse. The totals weigh each by its notional.
 */
function TwapReport({ days }: { days: number }) {
  const q = useQuery({ queryKey: ['twap-execution', days], queryFn: () => api<TwapExecRow[]>(`/plans/execution?days=${days}`), refetchInterval: 60_000 });
  const rows = q.data ?? [];
  if (!rows.length) return null;
  const total = rows.reduce((a, r) => a + r.notionalUsd, 0);
  const avg = (pick: (r: TwapExecRow) => number | null) => {
    const has = rows.filter((r) => pick(r) != null);
    const w = has.reduce((a, r) => a + r.notionalUsd, 0);
    return w ? has.reduce((a, r) => a + pick(r)! * r.notionalUsd, 0) / w : null;
  };
  const cost = (v: number | null) => <span className={v == null ? 'text-fg-3' : v > 0.05 ? 'text-ask-fg' : v < -0.05 ? 'text-bid-fg' : undefined}>{v == null ? 'n/a' : fmtBps(v, 1)}</span>;
  const cells: [string, ReactNode, string][] = [
    // The server sends the latest 200.
    ['Traded', compact(total), `${rows.length === 200 ? 'latest ' : ''}${rows.length} TWAP${rows.length === 1 ? '' : 's'}`],
    ['Arrival Cost', cost(avg((r) => r.exec.arrivalBps)), 'bps against the mark at the start'],
    ['VWAP Cost', cost(avg((r) => r.exec.vwapBps)), 'bps against the market while it ran'],
    ['Departure Cost', cost(avg((r) => r.exec.departureBps)), 'bps against the mark at the end'],
    ['Fees', cost(avg((r) => r.exec.feeBps)), 'bps of the notional'],
    ['Maker Share', avg((r) => r.makerPct) != null ? `${Math.round(avg((r) => r.makerPct)!)}%` : 'n/a', 'of the size traded'],
  ];
  return (
    <Panel
      title="TWAP Execution"
      aside={<span className="flex items-center gap-3"><span className="hidden sm:inline">positive bps cost you, negative beat the benchmark</span><Button size="xs" variant="ghost" onClick={() => saveCsv(`${currentVenue()}-twap-execution-${days}d`, twapsCsv(rows, currentVenue()))} title="This table with every figure of each TWAP, as a CSV file">Export CSV</Button></span>}
    >
      <dl className="grid grid-cols-2 gap-px bg-line sm:grid-cols-3 lg:grid-cols-6">
        {cells.map(([k, v, sub]) => (
          <div key={k} className="bg-canvas px-3 py-2.5">
            <dt className="text-[12px] text-fg-3">{k}</dt>
            <dd className="num mt-0.5 text-[16px] font-semibold">{v}</dd>
            <dd className="text-[12px] text-fg-3">{sub}</dd>
          </div>
        ))}
      </dl>
      <div className="scroll overflow-x-auto">
        <table className="num w-full min-w-[640px] text-[13px]">
          <thead>
            <tr className="label h-7 text-left [&>th]:px-2.5 [&>th]:font-normal">
              <th>Started</th><th>Market</th><th>Schedule</th><th className="!text-right">Traded</th><th className="!text-right">Arrival</th><th className="!text-right">VWAP</th><th className="!text-right">Departure</th><th className="!text-right">Fees</th><th className="!text-right">Maker</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-line [&>td]:px-2.5 [&>td]:py-1.5">
                <td className="whitespace-nowrap">{fmtWhen(r.startedAt)}</td>
                <td className="font-sans"><span className="font-semibold">{r.sym}</span> <span className={r.bias === 'long' ? 'text-bid-fg' : 'text-ask-fg'}>{r.bias === 'long' ? 'Buy' : 'Sell'}</span>{r.exit && <span className="text-fg-3"> to close</span>}</td>
                <td className="font-sans text-fg-2">{TRAJECTORY_LABEL[r.trajectory]}, {STYLE_LABEL[r.style].toLowerCase()}</td>
                <td className="text-right">{compact(r.notionalUsd)}</td>
                <td className="text-right">{cost(r.exec.arrivalBps)}</td>
                <td className="text-right">{cost(r.exec.vwapBps)}</td>
                <td className="text-right">{cost(r.exec.departureBps)}</td>
                <td className="text-right">{cost(r.exec.feeBps)}</td>
                <td className="text-right">{r.makerPct != null ? `${Math.round(r.makerPct)}%` : '-'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Panel>
  );
}
