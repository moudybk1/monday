'use client';

import { ButtonLink, Button, Notice, Tag } from '@/components/ui';
import { useVenues, venueState } from '@/components/venue-picker';
import { fmtUsd } from '@/lib/format';
import { useAppConfig, useMe, useSession } from '@/lib/wallet';
import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { VENUES } from '@monday/core';

/**
 * Account Settings (the Settings tab of Account): the wallet that signed in, and the accounts Flume trades on each venue.
 * Keys are added, replaced and removed per venue on the Venues tab; signing in only needs the wallet.
 */
export default function Account() {
  const me = useMe().data!;
  const cfg = useAppConfig().data;
  const session = useSession();
  const venues = useVenues().data;
  const accounts = venues?.accounts ?? [];
  const connected = accounts.filter((a) => a.connected);

  return (
    <div className="grid max-w-[46rem] gap-8">
      <Section title="Wallet">
        <Row k="Signed in as">{me.demo ? 'Demo Account' : <span className="num break-all">{me.wallet}</span>}</Row>
        <Row k="Network">{cfg ? <>{cfg.networkName}{(cfg.sim || cfg.paper) && <Tag tone="warn" className="ml-2">{cfg.sim ? 'simulated market' : 'paper trading'}</Tag>}</> : '-'}</Row>
        <div className="flex justify-end px-5 py-3"><Button size="sm" variant="ghost" onClick={() => void session.signOut()}>Sign Out</Button></div>
      </Section>

      <Section title="Venue Accounts" aside={<Tag tone={connected.length ? 'bid' : 'neutral'}>{connected.length ? `${connected.length} connected` : 'None connected'}</Tag>}>
        {connected.length === 0 && (
          <p className="px-5 py-4 text-[14px] text-fg-2">
            Flume trades inside your own account on each venue, through a key that can trade and never withdraw. Add one on the Venues tab.
          </p>
        )}
        {connected.map((a) => {
          const v = venues?.venues.find((x) => x.id === a.venue);
          return (
            <Row key={a.venue} k={VENUES[a.venue].name}>
              <span className="flex flex-wrap items-center gap-2">
                <span className="num break-all">{v?.paper ? 'Paper account' : a.account}</span>
                {a.equityUsd != null && <span className="text-fg-3">equity {fmtUsd(a.equityUsd)}</span>}
                {v && <Tag tone={venueState(v).tone}>{venueState(v).label}</Tag>}
              </span>
            </Row>
          );
        })}
        <div className="flex justify-end px-5 py-3"><ButtonLink href="/app/account/venues" size="sm" variant={connected.length ? 'ghost' : 'primary'}>Manage Venues</ButtonLink></div>
      </Section>

      <KeyLog />

      <Section title="Safety">
        <div className="px-5 py-4">
          <Notice>
            Every key Flume holds can place and cancel orders only, never withdraw or transfer. Revoking it on the venue cuts Flume off at once, whatever runs. Stop cancels Flume&apos;s orders; Kill also closes the positions.
          </Notice>
        </div>
      </Section>
    </div>
  );
}

function Section({ title, aside, children }: { title: string; aside?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-xl bg-raised shadow-[inset_0_0_0_1px_var(--line)]">
      <header className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 className="text-[15px] font-semibold">{title}</h2>
        {aside}
      </header>
      <div className="divide-y divide-line">{children}</div>
    </section>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 px-5 py-3 text-[14px] sm:grid-cols-[10rem_1fr]">
      <span className="text-fg-3">{k}</span>
      <span>{children}</span>
    </div>
  );
}

/** Every key added, replaced, removed or revoked: the user's own audit of what Flume holds. */
function KeyLog() {
  const q = useQuery({ queryKey: ['key-events'], queryFn: () => api<{ venue: keyof typeof VENUES; mode: string; slot: number; action: string; detail: string | null; at: number }[]>('/venues/events') });
  const rows = q.data ?? [];
  return (
    <Section title="Key History" aside={<span className="text-[12px] text-fg-3">{rows.length ? `${rows.length} event${rows.length === 1 ? '' : 's'}` : ''}</span>}>
      {!rows.length ? <p className="px-5 py-4 text-[14px] text-fg-3">No key added yet.</p> : rows.slice(0, 20).map((e, i) => (
        <Row key={i} k={new Date(e.at).toLocaleString()}>
          <span><b className="font-medium capitalize">{e.action}</b> · {VENUES[e.venue]?.name ?? e.venue}{e.slot ? ` account ${e.slot + 1}` : ''} · {e.mode}{e.detail && e.action !== 'renamed' ? <span className="num text-fg-3"> · {e.detail}</span> : e.detail ? ` · "${e.detail}"` : ''}</span>
        </Row>
      ))}
    </Section>
  );
}
