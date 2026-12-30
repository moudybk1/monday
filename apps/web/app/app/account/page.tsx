'use client';

import { tone } from '@/components/agent';
import { ClockCounterClockwiseIcon, PlugsConnectedIcon, ShieldCheckIcon, WalletIcon } from '@phosphor-icons/react';
import { ButtonLink, Button, Panel, Tag, cx } from '@/components/ui';
import { accountName, useVenues, venueState } from '@/components/venue-picker';
import { fmtSigned, fmtUsd, shortAddr } from '@/lib/format';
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
  // The accounts that report an equity (a venue not opened yet reports none), added up: all are in the same mode.
  const funded = connected.filter((a) => a.equityUsd != null);
  const total = funded.reduce((s, a) => ({ equityUsd: s.equityUsd + a.equityUsd!, todayUsd: s.todayUsd + (a.todayUsd ?? 0) }), { equityUsd: 0, todayUsd: 0 });

  return (
    // The wallet with safety under it, beside the venue accounts: two columns that end on one line.
    <div className="grid gap-4 lg:grid-cols-2 lg:grid-rows-[auto_1fr]">
      <Panel title="Wallet" icon={<WalletIcon size={14} weight="bold" />}>
        <div className="divide-y divide-line">
          <Row k="Signed in as">{me.demo ? 'Demo Account' : <span className="num break-all">{me.wallet}</span>}</Row>
          <Row k="Network">{cfg ? <>{cfg.networkName}{(cfg.sim || cfg.paper) && <Tag tone="warn" className="ml-2">{cfg.sim ? 'simulated market' : 'paper trading'}</Tag>}</> : '-'}</Row>
          <div className="flex justify-end px-4 py-3"><Button size="sm" variant="ghost" onClick={() => void session.signOut()}>Sign Out</Button></div>
        </div>
      </Panel>

      <Panel title="Venue Accounts" icon={<PlugsConnectedIcon size={14} weight="bold" />} hue="var(--cat-4)" className="lg:col-start-2 lg:row-span-2 lg:row-start-1" aside={<Tag tone={connected.length ? 'bid' : 'neutral'}>{connected.length ? `${connected.length} connected` : 'None connected'}</Tag>}>
        <div className="divide-y divide-line">
          {connected.length === 0 ? (
            <p className="px-4 py-4 text-[14px] text-fg-2">
              Flume trades inside your own account on each venue, through a key that can trade and never withdraw. Add one on the Venues tab.
            </p>
          ) : (
            <table className="w-full text-[14px]">
              <thead>
                <tr className="label h-8 text-left [&>th]:font-normal"><th className="pl-4">Venue</th><th>Account</th><th className="text-right">Equity</th><th className="pr-4 text-right">Today</th></tr>
              </thead>
              <tbody className="num">
                {connected.map((a) => {
                  const v = venues?.venues.find((x) => x.id === a.venue);
                  return (
                    <tr key={`${a.venue}:${a.slot}`} className="h-11 border-t border-line">
                      <td className="pl-4 font-sans"><span className="flex items-center gap-2">{VENUES[a.venue].name}{v && <Tag tone={venueState(v).tone}>{venueState(v).label}</Tag>}</span></td>
                      <td className="text-fg-2" title={a.account ?? undefined}>{(a.label || a.slot > 0) && <span className="mr-2 font-sans text-fg">{accountName(a)}</span>}{v?.paper ? 'Paper' : a.account && a.account.length > 14 ? shortAddr(a.account) : a.account}</td>
                      <td className="text-right">{a.equityUsd == null ? '-' : fmtUsd(a.equityUsd)}</td>
                      <td className={cx('pr-4 text-right', a.todayUsd != null && tone(a.todayUsd))}>{a.todayUsd == null ? '-' : fmtSigned(a.todayUsd)}</td>
                    </tr>
                  );
                })}
              </tbody>
              {funded.length > 1 && (
                <tfoot className="num font-semibold">
                  <tr className="h-11 border-t border-line-2" title={`Equity across ${funded.length}${funded.length < connected.length ? ` of ${connected.length}` : ''} accounts`}>
                    <td colSpan={2} className="pl-4 font-sans">All Venues</td>
                    <td className="text-right">{fmtUsd(total.equityUsd)}</td>
                    <td className={cx('pr-4 text-right', tone(total.todayUsd))}>{fmtSigned(total.todayUsd)}</td>
                  </tr>
                </tfoot>
              )}
            </table>
          )}
          <div className="flex justify-end px-4 py-3"><ButtonLink href="/app/account/venues" size="sm" variant={connected.length ? 'ghost' : 'primary'}>Manage Venues</ButtonLink></div>
        </div>
      </Panel>

      <Panel title="Safety" icon={<ShieldCheckIcon size={14} weight="bold" />} hue="var(--bid)">
        <p className="max-w-[80ch] px-4 py-3 text-[14px] text-fg-2">
          Every key Flume holds can place and cancel orders only, never withdraw or transfer. Revoking it on the venue cuts Flume off at once, whatever runs. Stop cancels Flume&apos;s orders; Kill also closes the positions.
        </p>
      </Panel>

      <KeyLog />
    </div>
  );
}

function Row({ k, children }: { k: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 px-4 py-3 text-[14px] sm:grid-cols-[9rem_1fr]">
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
    <Panel title="Key History" icon={<ClockCounterClockwiseIcon size={14} weight="bold" />} className="lg:col-span-2" aside={<span className="text-[12px] text-fg-3">{rows.length ? `${rows.length} event${rows.length === 1 ? '' : 's'}` : ''}</span>}>
      <div className="divide-y divide-line">
      {!rows.length ? <p className="px-4 py-4 text-[14px] text-fg-3">No key added yet.</p> : rows.slice(0, 20).map((e, i) => (
        <Row key={i} k={new Date(e.at).toLocaleString()}>
          <span><b className="font-medium capitalize">{e.action}</b> · {VENUES[e.venue]?.name ?? e.venue}{e.slot ? ` account ${e.slot + 1}` : ''} · {e.mode}{e.detail && e.action !== 'renamed' ? <span className="num text-fg-3"> · {e.detail}</span> : e.detail ? ` · "${e.detail}"` : ''}</span>
        </Row>
      ))}
      </div>
    </Panel>
  );
}
