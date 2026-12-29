'use client';

import { ArrowSquareOutIcon, CaretDownIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { VENUES, type TradeMode, type VenueView } from '@monday/core';
import { tone } from '@/components/agent';
import { Button, Notice, Skeleton, Tag, cx } from '@/components/ui';
import { VenueConnect } from '@/components/venue-connect';
import { useVenues, venueState } from '@/components/venue-picker';
import { api } from '@/lib/api';
import { fmtSigned, fmtUsd, shortAddr } from '@/lib/format';
import { keyPath, useVenue } from '@/lib/venue';
import { useSwitchAccount } from '@/lib/wallet';

const MODE_NAMES: Record<TradeMode, string> = { maker: 'Market Maker', trade: 'Agentic Trade', twap: 'TWAP', neutral: 'Delta Neutral', manual: 'Trade tab' };

/**
 * Account → Venues: every exchange Flume trades on or is being built for, where each stands on this server, the key it
 * asks for (one that trades and never withdraws), and the account the user has there.
 */
export default function Venues() {
  const q = useVenues();
  const venue = useVenue();
  if (q.isLoading) return <Skeleton className="h-96" />;
  if (q.isError || !q.data) return <Notice tone="warn">Could not load the venues. This page tries again when you reload it.</Notice>;
  const accounts = new Map(q.data.accounts.map((a) => [a.venue, a]));
  return (
    <div className="grid gap-4">
      <p className="max-w-[80ch] text-[14px] text-fg-2">
        Each venue is a separate account with its own key, policy, plans and results. Switch moves the app to that venue; so does picking it over the list of markets on the terminal.
        Flume only takes keys that can trade and can never withdraw.
      </p>
      {/* Every card is as tall as one with an account while it is folded, and one that opens does not stretch the rest. */}
      <div className="grid items-start gap-4 md:grid-cols-2 2xl:grid-cols-3">
        {q.data.venues.map((v) => (
          <VenueCard key={v.id} v={v} current={v.id === venue} account={accounts.get(v.id)} />
        ))}
      </div>
    </div>
  );
}

/** One venue: where it stands and the account the user has there, with its controls. What Flume needs and does there folds away under it. */
function VenueCard({ v, current, account }: { v: VenueView; current: boolean; account?: { connected: boolean; revoked: boolean; account: string | null; equityUsd: number | null; todayUsd: number | null } }) {
  const st = venueState(v);
  const switchTo = useSwitchAccount();
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const remove = async () => {
    if (!confirm(`Remove the ${v.name} key from Flume? Flume stops trading there until you add a key again. Your funds stay on ${v.name}.${account?.revoked ? ` Plans still running there end, and what they hold stays open, both legs of a Delta Neutral pair included.` : ''}`)) return;
    setMsg(null);
    try {
      await api(keyPath(v.id), { method: 'DELETE' });
      await Promise.all([qc.invalidateQueries({ queryKey: ['venues'] }), qc.invalidateQueries({ queryKey: ['me'] })]);
    } catch (e) {
      setMsg(e instanceof Error ? e.message.split('\n')[0] : 'Could not remove the key.');
    }
  };
  const show = v.enabled && !current && <Button size="sm" variant="ghost" onClick={() => void switchTo({ venue: v.id })}>Switch</Button>;
  const missing = (Object.keys(MODE_NAMES) as TradeMode[]).filter((m) => !v.modes.includes(m));
  return (
    <section className="panel">
      <header className="flex items-start justify-between gap-3 px-4 pt-3.5">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold leading-5">{v.name}</h2>
          <p className="text-[12px] text-fg-3">{v.chain}</p>
        </div>
        <div className="flex flex-none items-center gap-1.5">
          {current && <Tag tone="accent">Current</Tag>}
          <Tag tone={current && st.tone === 'accent' ? 'neutral' : st.tone}>{st.label}</Tag>
        </div>
      </header>
      <div className="flex min-h-[4.75rem] flex-col justify-end gap-3 px-4 pb-3.5 pt-4">
        {account?.connected ? (
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="min-w-0">
              <p className="num truncate text-[13px] text-fg-2" title={account.account ?? undefined}>{v.paper ? 'Paper account' : account.account && account.account.length > 14 ? shortAddr(account.account) : account.account}</p>
              <p className="num mt-1.5 flex items-baseline gap-2 text-[20px] font-medium leading-none tracking-tight">
                {account.equityUsd == null ? '-' : fmtUsd(account.equityUsd)}
                {account.todayUsd != null && <span className={cx('text-[13px] font-normal tracking-normal', tone(account.todayUsd))}>{fmtSigned(account.todayUsd)} today</span>}
              </p>
            </div>
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => void remove()}>Remove Key</Button>
              {show}
            </div>
          </div>
        ) : !v.enabled ? (
          <p className="text-[13px] text-fg-3">{v.status === 'pending' ? 'Keys are not taken until the venue answers.' : 'Keys can be added once Flume opens this venue.'}</p>
        ) : v.paper ? (
          <div className="flex flex-wrap items-center justify-between gap-2"><VenueConnect v={v} inCard />{show}</div>
        ) : (
          // Any open venue's key can be added here, not only the one the tab shows: Delta Neutral's other leg needs one too.
          <>
            {account?.revoked && <p className="text-[13px] text-fg-2">{v.name} stopped accepting this key. Add a new one, or remove it.</p>}
            <div className="flex justify-end gap-2">
              {account?.revoked && <Button size="sm" variant="ghost" onClick={() => void remove()}>Remove Key</Button>}
              {show}
            </div>
            <details className="smooth group/key">
              <summary className="flex h-7 w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm border border-line-2 px-2.5 text-[13px] font-medium hover:bg-raised-2 [&::-webkit-details-marker]:hidden">Add a Key<CaretDownIcon size={11} weight="bold" className="text-fg-3 transition-transform group-open/key:rotate-180" /></summary>
              <div className="pt-4"><VenueConnect v={v} /></div>
            </details>
          </>
        )}
        {msg && <p role="alert" className="text-[13px] text-ask-fg">{msg}</p>}
      </div>
      <details className="smooth group/about border-t border-line">
        <summary className="flex h-9 cursor-pointer list-none items-center justify-between px-4 text-[13px] text-fg-2 hover:text-fg [&::-webkit-details-marker]:hidden">Key, Modes and Links<CaretDownIcon size={12} weight="bold" className="text-fg-3 transition-transform group-open/about:rotate-180" /></summary>
        <dl className="grid gap-3 px-4 pb-4 pt-1 text-[13px]">
          <Row k="Key Flume Asks For">{v.key}</Row>
          <Row k="Modes">
            {v.modes.map((m) => MODE_NAMES[m]).join(', ')}
            {missing.length > 0 && <span className="text-fg-3"> · not {missing.map((m) => MODE_NAMES[m]).join(', ')}</span>}
          </Row>
          {v.notes.length > 0 && <Row k="Good to Know"><ul className="grid gap-1">{v.notes.map((n) => <li key={n}>{n}</li>)}</ul></Row>}
          <Row k="Links">
            <span className="flex flex-wrap gap-x-4 gap-y-1">
              <a href={v.appUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-fg">{VENUES[v.id].name} app <ArrowSquareOutIcon size={12} /></a>
              <a href={v.docsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-fg">API docs <ArrowSquareOutIcon size={12} /></a>
            </span>
          </Row>
        </dl>
      </details>
    </section>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-fg-3">{k}</dt>
      <dd className="mt-0.5 min-w-0 text-fg-2">{children}</dd>
    </div>
  );
}
