'use client';

import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { VENUES, type TradeMode, type VenueView } from '@monday/core';
import { Button, Notice, Skeleton, Tag, cx } from '@/components/ui';
import { VenueConnect } from '@/components/venue-connect';
import { useVenues, venueState } from '@/components/venue-picker';
import { api } from '@/lib/api';
import { fmtUsd } from '@/lib/format';
import { keyPath, switchVenue, useVenue } from '@/lib/venue';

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
      <p className="max-w-[62ch] text-[14px] text-fg-2">
        Each venue is a separate account with its own key, policy, plans and results. Show picks the one the app shows; on the terminal, the venue's name under the market does the same.
        Flume only takes keys that can trade and can never withdraw.
      </p>
      {q.data.venues.map((v) => (
        <VenueCard key={v.id} v={v} current={v.id === venue} account={accounts.get(v.id)} />
      ))}
    </div>
  );
}

function VenueCard({ v, current, account }: { v: VenueView; current: boolean; account?: { connected: boolean; account: string | null; equityUsd: number | null; todayUsd: number | null } }) {
  const st = venueState(v);
  const qc = useQueryClient();
  const [msg, setMsg] = useState<string | null>(null);
  const remove = async () => {
    if (!confirm(`Remove the ${v.name} key from Flume? Flume stops trading there until you add a key again. Your funds stay on ${v.name}.`)) return;
    setMsg(null);
    try {
      await api(keyPath(v.id), { method: 'DELETE' });
      await Promise.all([qc.invalidateQueries({ queryKey: ['venues'] }), qc.invalidateQueries({ queryKey: ['me'] })]);
    } catch (e) {
      setMsg(e instanceof Error ? e.message.split('\n')[0] : 'Could not remove the key.');
    }
  };
  const missing = (Object.keys(MODE_NAMES) as TradeMode[]).filter((m) => !v.modes.includes(m));
  return (
    <section className={cx('rounded-xl bg-raised shadow-[inset_0_0_0_1px_var(--line)]', current && 'shadow-[inset_0_0_0_1px_var(--accent)]')}>
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-5 py-3">
        <div className="min-w-0">
          <h2 className="text-[15px] font-semibold">{v.name}{current && <span className="ml-2 text-[12px] font-normal text-accent">showing</span>}</h2>
          <p className="text-[12px] text-fg-3">{v.chain}</p>
        </div>
        <div className="flex items-center gap-2">
          <Tag tone={st.tone}>{st.label}</Tag>
          {v.enabled && !current && <Button size="sm" variant="ghost" onClick={() => switchVenue(v.id)}>Show</Button>}
        </div>
      </header>
      <dl className="divide-y divide-line text-[14px]">
        <Row k="Key Flume asks for">{v.key}</Row>
        <Row k="Modes">
          {v.modes.map((m) => MODE_NAMES[m]).join(', ')}
          {missing.length > 0 && <span className="text-fg-3"> · not {missing.map((m) => MODE_NAMES[m]).join(', ')}</span>}
        </Row>
        {v.notes.length > 0 && (
          <Row k="Good to know">
            <ul className="grid gap-1">{v.notes.map((n) => <li key={n}>{n}</li>)}</ul>
          </Row>
        )}
        <Row k="Your account">
          {account?.connected ? (
            <span className="grid gap-2">
              <span>
                <span className="num break-all">{v.paper ? 'Paper account' : account.account}</span>
                {account.equityUsd != null && <span className="text-fg-3"> · equity {fmtUsd(account.equityUsd)}{account.todayUsd != null && `, today ${fmtUsd(account.todayUsd)}`}</span>}
              </span>
              <span><Button size="sm" variant="ghost" onClick={() => void remove()}>Remove Key</Button></span>
              {msg && <span role="alert" className="text-[13px] text-ask-fg">{msg}</span>}
            </span>
          ) : v.enabled ? (
            // Any open venue's key can be added here, not only the one the tab shows: Delta Neutral's other leg needs one too.
            <VenueConnect v={v} />
          ) : (
            <span className="text-fg-3">{v.status === 'pending' ? 'Keys are not taken until the venue answers.' : 'Keys can be added once Flume opens this venue.'}</span>
          )}
        </Row>
        <Row k="Links">
          <span className="flex flex-wrap gap-x-4 gap-y-1">
            <a href={v.appUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-fg">{VENUES[v.id].name} app <ArrowSquareOutIcon size={12} /></a>
            <a href={v.docsUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2 hover:text-fg">API docs <ArrowSquareOutIcon size={12} /></a>
          </span>
        </Row>
      </dl>
    </section>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 px-5 py-3 sm:grid-cols-[10rem_1fr]">
      <dt className="text-fg-3">{k}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}
