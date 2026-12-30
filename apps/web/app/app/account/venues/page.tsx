'use client';

import { ArrowSquareOutIcon, CaretDownIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { VENUES, type TradeMode, type VenueAccountView, type VenueView } from '@monday/core';
import { tone } from '@/components/agent';
import { Button, INPUT, Notice, Skeleton, Tag, cx } from '@/components/ui';
import { VenueConnect } from '@/components/venue-connect';
import { useVenues, venueState } from '@/components/venue-picker';
import { api } from '@/lib/api';
import { fmtSigned, fmtUsd, shortAddr } from '@/lib/format';
import { currentSlot, keyPath, useAccountKey, useVenue } from '@/lib/venue';
import { useSwitchAccount } from '@/lib/wallet';

const MODE_NAMES: Record<TradeMode, string> = { maker: 'Market Maker', trade: 'Agentic Trade', twap: 'TWAP', neutral: 'Delta Neutral', manual: 'Trade tab' };

/**
 * Account → Venues: every exchange Flume trades on or is being built for, where each stands on this server, the key it
 * asks for (one that trades and never withdraws), and the account the user has there.
 */
export default function Venues() {
  const q = useVenues();
  const venue = useVenue();
  useAccountKey(); // the account shown can change while the venue stays
  if (q.isLoading) return <Skeleton className="h-96" />;
  if (q.isError || !q.data) return <Notice tone="warn">Could not load the venues. This page tries again when you reload it.</Notice>;
  const accountsOf = (v: string) => q.data!.accounts.filter((a) => a.venue === v);
  return (
    <div className="grid gap-4">
      <p className="max-w-[80ch] text-[14px] text-fg-2">
        Each venue is a separate account with its own key, policy, plans and results. Switch moves the app to that venue; so does picking it over the list of markets on the terminal.
        Flume only takes keys that can trade and can never withdraw.
      </p>
      {/* Every card is as tall as one with an account while it is folded, and one that opens does not stretch the rest. */}
      <div className="grid items-start gap-4 md:grid-cols-2 2xl:grid-cols-3">
        {q.data.venues.map((v) => (
          <VenueCard key={v.id} v={v} current={v.id === venue} accounts={accountsOf(v.id)} />
        ))}
      </div>
    </div>
  );
}

/** One venue: where it stands and the accounts the user has there, each with its controls. What Flume needs and does there folds away under it. */
function VenueCard({ v, current, accounts }: { v: VenueView; current: boolean; accounts: VenueAccountView[] }) {
  const st = venueState(v);
  const switchTo = useSwitchAccount();
  const qc = useQueryClient();
  const [adding, setAdding] = useState(false);
  const [label, setLabel] = useState('');
  const show = v.enabled && !current && <Button size="sm" variant="ghost" onClick={() => void switchTo({ venue: v.id })}>Switch</Button>;
  const missing = (Object.keys(MODE_NAMES) as TradeMode[]).filter((m) => !v.modes.includes(m));
  const linked = accounts.filter((a) => a.connected || a.revoked);
  const refresh = () => Promise.all([qc.invalidateQueries({ queryKey: ['venues'] }), qc.invalidateQueries({ queryKey: ['me'] })]);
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
        {linked.length ? (
          <>
            {linked.map((a) => <AccountLine key={a.slot} v={v} a={a} showing={current && a.slot === currentSlot()} several={linked.length > 1} refresh={refresh} />)}
            {!adding ? (
              <button type="button" onClick={() => setAdding(true)} className="w-fit text-[12px] text-fg-3 underline underline-offset-2 hover:text-fg">Add another {v.name} account</button>
            ) : (
              <div className="grid gap-3 border-t border-line pt-3">
                <p className="text-[13px] text-fg-2">Another account or subaccount on {v.name}, with its own key: Flume trades it as a separate account, with its own policy, plans and results.</p>
                <input className={INPUT} value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Name it (optional): Scalps, Sub 1" maxLength={32} aria-label="Account name" />
                <VenueConnect v={v} extra={{ slot: 'new', ...(label.trim() ? { label: label.trim() } : {}) }} done={() => { setAdding(false); setLabel(''); void refresh(); }} />
                <div><Button size="sm" variant="quiet" onClick={() => setAdding(false)}>Cancel</Button></div>
              </div>
            )}
          </>
        ) : !v.enabled ? (
          <p className="text-[13px] text-fg-3">{v.status === 'pending' ? 'Keys are not taken until the venue answers.' : 'Keys can be added once Flume opens this venue.'}</p>
        ) : v.paper ? (
          <div className="flex flex-wrap items-center justify-between gap-2"><VenueConnect v={v} inCard />{show}</div>
        ) : (
          // Any open venue's key can be added here, not only the one the tab shows: Delta Neutral's other leg needs one too.
          <>
            {show && <div className="flex justify-end">{show}</div>}
            <details className="smooth group/key">
              <summary className="flex h-7 w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm border border-line-2 px-2.5 text-[13px] font-medium hover:bg-raised-2 [&::-webkit-details-marker]:hidden">Add a Key<CaretDownIcon size={11} weight="bold" className="text-fg-3 transition-transform group-open/key:rotate-180" /></summary>
              <div className="pt-4"><VenueConnect v={v} /></div>
            </details>
          </>
        )}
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

/** One account on a venue: what it trades for, its equity, and its controls (show, rename, remove its key). */
function AccountLine({ v, a, showing, several, refresh }: { v: VenueView; a: VenueAccountView; showing: boolean; several: boolean; refresh: () => Promise<unknown> }) {
  const switchTo = useSwitchAccount();
  const [msg, setMsg] = useState<string | null>(null);
  const name = a.label ?? (several ? `Account ${a.slot + 1}` : null);
  const remove = async () => {
    if (!confirm(`Remove the key of ${name ?? `your ${v.name} account`} from Flume? Flume stops trading it until you add a key again. Your funds stay on ${v.name}.${a.revoked ? ' Plans still running there end, and what they hold stays open, both legs of a Delta Neutral pair included.' : ''}`)) return;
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
    <div>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <p className="num truncate text-[13px] text-fg-2" title={a.account ?? undefined}>
            {name && <span className="mr-2 font-sans font-medium text-fg">{name}</span>}
            {a.revoked ? 'Key no longer accepted' : v.paper ? 'Paper account' : a.account && a.account.length > 14 ? shortAddr(a.account) : a.account}
            {showing && several && <span className="ml-2 font-sans text-[12px] text-accent">showing</span>}
          </p>
          <p className="num mt-1.5 flex items-baseline gap-2 text-[20px] font-medium leading-none tracking-tight">
            {a.equityUsd == null ? '-' : fmtUsd(a.equityUsd)}
            {a.todayUsd != null && <span className={cx('text-[13px] font-normal tracking-normal', tone(a.todayUsd))}>{fmtSigned(a.todayUsd)} today</span>}
          </p>
        </div>
        <div className="flex gap-2">
          <Button size="sm" variant="ghost" onClick={() => void rename()}>Rename</Button>
          <Button size="sm" variant="ghost" onClick={() => void remove()}>Remove Key</Button>
          {!showing && v.enabled && <Button size="sm" variant="ghost" onClick={() => void switchTo({ venue: v.id, slot: a.slot })}>Switch</Button>}
        </div>
      </div>
      {a.revoked && (
        <>
          <p className="mt-2 text-[13px] text-fg-2">{v.name} stopped accepting this key. Add a new one, or remove it.</p>
          {v.enabled && (
            <details className="smooth group/key mt-3">
              <summary className="flex h-7 w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm border border-line-2 px-2.5 text-[13px] font-medium hover:bg-raised-2 [&::-webkit-details-marker]:hidden">Add a Key<CaretDownIcon size={11} weight="bold" className="text-fg-3 transition-transform group-open/key:rotate-180" /></summary>
              <div className="pt-4"><VenueConnect v={v} extra={{ slot: a.slot }} done={() => void refresh()} /></div>
            </details>
          )}
        </>
      )}
      {msg && <p role="alert" className="mt-2 text-[13px] text-ask-fg">{msg}</p>}
    </div>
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
