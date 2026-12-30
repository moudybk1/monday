'use client';

import { ArrowSquareOutIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { VENUES, type TradeMode, type VenueAccountView, type VenueView } from '@monday/core';
import { Button, INPUT, Notice, Skeleton, Tag, cx } from '@/components/ui';
import { VenueConnect } from '@/components/venue-connect';
import { useVenues, venueState } from '@/components/venue-picker';
import { api } from '@/lib/api';
import { fmtUsd } from '@/lib/format';
import { currentSlot, keyPath, switchSlot, switchVenue, useVenue } from '@/lib/venue';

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
  const accountsOf = (v: string) => q.data!.accounts.filter((a) => a.venue === v);
  return (
    <div className="grid gap-4">
      <p className="max-w-[62ch] text-[14px] text-fg-2">
        Each venue is a separate account with its own key, policy, plans and results. Pick the one a page shows from the Venue menu in the header.
        Flume only takes keys that can trade and can never withdraw.
      </p>
      {q.data.venues.map((v) => (
        <VenueCard key={v.id} v={v} current={v.id === venue} accounts={accountsOf(v.id)} />
      ))}
    </div>
  );
}

function VenueCard({ v, current, accounts }: { v: VenueView; current: boolean; accounts: VenueAccountView[] }) {
  const st = venueState(v);
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const missing = (Object.keys(MODE_NAMES) as TradeMode[]).filter((m) => !v.modes.includes(m));
  const linked = accounts.filter((a) => a.connected);
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['venues'] }), qc.invalidateQueries({ queryKey: ['me'] })]);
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
        <Row k={linked.length > 1 ? 'Your accounts' : 'Your account'}>
          {!v.enabled ? (
            <span className="text-fg-3">{v.status === 'pending' ? 'Keys are not taken until the venue answers.' : 'Keys can be added once Flume opens this venue.'}</span>
          ) : (
            <span className="grid gap-3">
              {linked.map((a) => <AccountLine key={a.slot} v={v} a={a} showing={current && a.slot === currentSlot()} several={linked.length > 1} refresh={refresh} />)}
              {/* Any open venue's key can be added here, not only the one the tab shows: Delta Neutral's other leg needs one too. */}
              {!linked.length && <VenueConnect v={v} done={() => void refresh()} />}
              {linked.length > 0 && !adding && <span><Button size="sm" variant="ghost" onClick={() => setAdding(true)}>Add Another {v.name} Account</Button></span>}
              {adding && (
                <span className="grid gap-3 rounded-sm border border-line-2 p-3">
                  <span className="text-[13px] text-fg-2">Another account or subaccount on {v.name}, with its own key: Flume trades it as a separate account, with its own policy, plans and results.</span>
                  <input className={INPUT} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name it (optional): Scalps, Sub 1" maxLength={32} aria-label="Account name" />
                  <VenueConnect v={v} extra={{ slot: 'new', ...(label.trim() ? { label: label.trim() } : {}) }} done={() => { setAdding(false); setLabel(''); void refresh(); }} />
                  <span><Button size="sm" variant="quiet" onClick={() => setAdding(false)}>Cancel</Button></span>
                </span>
              )}
            </span>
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

/** One account on a venue: what it trades for, its equity, and its controls (show, rename, remove its key). */
function AccountLine({ v, a, showing, several, refresh }: { v: VenueView; a: VenueAccountView; showing: boolean; several: boolean; refresh: () => Promise<unknown> }) {
  const [msg, setMsg] = useState<string | null>(null);
  const name = a.label ?? (several ? `Account ${a.slot + 1}` : null);
  const remove = async () => {
    if (!confirm(`Remove the key of ${name ?? `your ${v.name} account`} from Flume? Flume stops trading it until you add a key again. Your funds stay on ${v.name}.`)) return;
    setMsg(null);
    try {
      await api(keyPath(v.id), { method: 'DELETE', venue: v.id, slot: a.slot });
      await refresh();
    } catch (e) {
      setMsg(e instanceof Error ? e.message.split('\n')[0] : 'Could not remove the key.');
    }
  };
  const rename = async () => {
    const label = prompt('Name this account', a.label ?? '');
    if (label == null) return;
    try {
      await api(`/venues/${v.id}/account`, { method: 'PATCH', venue: v.id, slot: a.slot, body: { label } });
      await refresh();
    } catch (e) {
      setMsg(e instanceof Error ? e.message.split('\n')[0] : 'Could not rename it.');
    }
  };
  return (
    <span className="grid gap-1.5">
      <span>
        {name && <span className="mr-2 font-medium">{name}</span>}
        <span className="num break-all">{v.paper ? 'Paper account' : a.account}</span>
        {a.equityUsd != null && <span className="text-fg-3"> · equity {fmtUsd(a.equityUsd)}{a.todayUsd != null && `, today ${fmtUsd(a.todayUsd)}`}</span>}
        {showing && <span className="ml-2 text-[12px] text-accent">showing</span>}
      </span>
      <span className="flex flex-wrap gap-2">
        {!showing && v.enabled && <Button size="sm" variant="ghost" onClick={() => switchSlot(a.slot, v.id)}>Show</Button>}
        <Button size="sm" variant="ghost" onClick={() => void rename()}>Rename</Button>
        <Button size="sm" variant="ghost" onClick={() => void remove()}>Remove Key</Button>
      </span>
      {msg && <span role="alert" className="text-[13px] text-ask-fg">{msg}</span>}
    </span>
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
