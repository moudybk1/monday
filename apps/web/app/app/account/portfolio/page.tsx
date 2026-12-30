'use client';

import { useQuery } from '@tanstack/react-query';
import { VENUES, type PortfolioView } from '@monday/core';
import { Notice, Skeleton, Tag, cx } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtSigned, fmtUsd } from '@/lib/format';
import { switchSlot } from '@/lib/venue';

/**
 * Account → Portfolio: every account the user has in this mode (each venue, each account on it) summed up. The net
 * column is the directional bias: a Delta Neutral pair's two legs cancel out there, a lone position does not.
 */
export default function Portfolio() {
  const q = useQuery({ queryKey: ['portfolio'], queryFn: () => api<PortfolioView>('/portfolio'), refetchInterval: 15_000 });
  if (q.isLoading) return <Skeleton className="h-96" />;
  if (q.isError || !q.data) return <Notice tone="warn">Could not load the portfolio. This page tries again on its own.</Notice>;
  const p = q.data;
  const t = p.totals;
  const name = (venue: keyof typeof VENUES, slot: number) => {
    const a = p.accounts.find((x) => x.venue === venue && x.slot === slot);
    const several = p.accounts.filter((x) => x.venue === venue).length > 1;
    return `${VENUES[venue].name}${a?.label ? ` · ${a.label}` : several ? ` · ${slot + 1}` : ''}`;
  };
  if (!p.accounts.length) return <Notice>No account connected in this mode yet. Add a key on the Venues tab and it shows here.</Notice>;
  return (
    <div className="grid gap-6">
      <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-xl bg-line shadow-[inset_0_0_0_1px_var(--line)] sm:grid-cols-4">
        <Stat k="Equity" v={fmtUsd(t.equityUsd)} sub={`${p.accounts.length} account${p.accounts.length === 1 ? '' : 's'}`} />
        <Stat k="Today" v={fmtSigned(t.todayUsd)} tone={t.todayUsd} sub="since 00:00 UTC" />
        <Stat k="Open PnL" v={fmtSigned(t.unrealizedUsd)} tone={t.unrealizedUsd} sub={`${p.positions.length} position${p.positions.length === 1 ? '' : 's'}`} />
        <Stat k="Gross / Net" v={`${fmtUsd(t.grossUsd)}`} sub={`net ${t.netUsd >= 0 ? 'long' : 'short'} ${fmtUsd(Math.abs(t.netUsd))}`} />
      </dl>

      <Section title="Accounts">
        <table className="w-full text-[13px]">
          <thead><tr className="label h-8 border-b border-line text-left [&>th]:px-4 [&>th]:font-normal"><th>Account</th><th className="!text-right">Equity</th><th className="!text-right">Today</th><th className="!text-right">Open PnL</th><th className="!text-right">Positions</th><th>Agent</th></tr></thead>
          <tbody className="num">
            {p.accounts.map((a) => (
              <tr key={`${a.venue}:${a.slot}`} className="border-t border-line">
                <td className="px-4 py-2 font-sans"><button type="button" className="underline-offset-2 hover:underline" onClick={() => switchSlot(a.slot, a.venue)} title="Show this account">{name(a.venue, a.slot)}</button></td>
                <td className="px-4 py-2 text-right">{a.equityUsd == null ? '-' : fmtUsd(a.equityUsd)}</td>
                <td className={cx('px-4 py-2 text-right', tone(a.todayUsd))}>{a.todayUsd == null ? '-' : fmtSigned(a.todayUsd)}</td>
                <td className={cx('px-4 py-2 text-right', tone(a.unrealizedUsd))}>{fmtSigned(a.unrealizedUsd)}</td>
                <td className="px-4 py-2 text-right">{a.positions}</td>
                <td className="px-4 py-2 font-sans"><Tag tone={a.status === 'quoting' ? 'bid' : a.status === 'killed' ? 'ask' : 'neutral'}>{a.status}</Tag></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Section>

      <Section title="Exposure by Market" note="Long positive. A hedged pair's legs cancel out in the net column.">
        {p.byMarket.length ? (
          <table className="w-full text-[13px]">
            <thead><tr className="label h-8 border-b border-line text-left [&>th]:px-4 [&>th]:font-normal"><th>Market</th><th className="!text-right">Net</th><th className="!text-right">Gross</th><th className="!text-right">Venues</th></tr></thead>
            <tbody className="num">
              {p.byMarket.map((m) => (
                <tr key={m.sym} className="border-t border-line">
                  <td className="px-4 py-2 font-sans font-semibold">{m.sym}</td>
                  <td className={cx('px-4 py-2 text-right', tone(m.netUsd))}>{fmtSigned(m.netUsd)}</td>
                  <td className="px-4 py-2 text-right">{fmtUsd(m.grossUsd)}</td>
                  <td className="px-4 py-2 text-right">{m.venues}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : <p className="px-4 py-3 text-[13px] text-fg-3">No open position.</p>}
      </Section>

      {p.positions.length > 0 && (
        <Section title="Positions">
          <table className="w-full text-[13px]">
            <thead><tr className="label h-8 border-b border-line text-left [&>th]:px-4 [&>th]:font-normal"><th>Account</th><th>Market</th><th className="!text-right">Size</th><th className="!text-right">Entry</th><th className="!text-right">Mark</th><th className="!text-right">Value</th><th className="!text-right">Open PnL</th></tr></thead>
            <tbody className="num">
              {p.positions.map((x) => (
                <tr key={`${x.venue}:${x.slot}:${x.sym}`} className="border-t border-line">
                  <td className="px-4 py-2 font-sans">{name(x.venue, x.slot)}</td>
                  <td className="px-4 py-2 font-sans font-semibold">{x.sym}</td>
                  <td className={cx('px-4 py-2 text-right', x.size > 0 ? 'text-bid-fg' : 'text-ask-fg')}>{x.size > 0 ? '+' : ''}{+x.size.toFixed(6)}</td>
                  <td className="px-4 py-2 text-right">{x.entryPrice.toLocaleString('en-US', { maximumSignificantDigits: 7 })}</td>
                  <td className="px-4 py-2 text-right">{x.mark.toLocaleString('en-US', { maximumSignificantDigits: 7 })}</td>
                  <td className="px-4 py-2 text-right">{fmtUsd(Math.abs(x.notionalUsd))}</td>
                  <td className={cx('px-4 py-2 text-right', tone(x.unrealizedUsd))}>{fmtSigned(x.unrealizedUsd)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </Section>
      )}
    </div>
  );
}

const tone = (v: number | null) => (v == null || Math.abs(v) < 0.005 ? '' : v > 0 ? 'text-bid-fg' : 'text-ask-fg');

function Stat({ k, v, sub, tone: t }: { k: string; v: string; sub?: string; tone?: number }) {
  return (
    <div className="bg-raised px-4 py-3">
      <dt className="label">{k}</dt>
      <dd className={cx('num mt-1.5 text-[20px] font-medium leading-none tracking-tight', t != null && tone(t))}>{v}</dd>
      {sub && <dd className="mt-1.5 text-[12px] text-fg-3">{sub}</dd>}
    </div>
  );
}

function Section({ title, note, children }: { title: string; note?: string; children: React.ReactNode }) {
  return (
    <section className="overflow-x-auto rounded-xl bg-raised shadow-[inset_0_0_0_1px_var(--line)]">
      <header className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line px-4 py-3">
        <h2 className="text-[15px] font-semibold">{title}</h2>
        {note && <span className="text-[12px] text-fg-3">{note}</span>}
      </header>
      {children}
    </section>
  );
}
