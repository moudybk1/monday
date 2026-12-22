'use client';

import { tone } from '@/components/agent';
import { PlugsConnectedIcon, ShieldCheckIcon, WalletIcon } from '@phosphor-icons/react';
import { ButtonLink, Button, Panel, Tag, cx } from '@/components/ui';
import { useVenues, venueState } from '@/components/venue-picker';
import { fmtSigned, fmtUsd } from '@/lib/format';
import { useAppConfig, useMe, useSession } from '@/lib/wallet';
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
    // The wallet and the venue accounts side by side; safety is a note under both, not a third column.
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Panel title="Wallet" icon={<WalletIcon size={14} weight="bold" />}>
        <div className="divide-y divide-line">
          <Row k="Signed in as">{me.demo ? 'Demo Account' : <span className="num break-all">{me.wallet}</span>}</Row>
          <Row k="Network">{cfg ? <>{cfg.networkName}{(cfg.sim || cfg.paper) && <Tag tone="warn" className="ml-2">{cfg.sim ? 'simulated market' : 'paper trading'}</Tag>}</> : '-'}</Row>
          <div className="flex justify-end px-4 py-3"><Button size="sm" variant="ghost" onClick={() => void session.signOut()}>Sign Out</Button></div>
        </div>
      </Panel>

      <Panel title="Venue Accounts" icon={<PlugsConnectedIcon size={14} weight="bold" />} hue="var(--cat-4)" aside={<Tag tone={connected.length ? 'bid' : 'neutral'}>{connected.length ? `${connected.length} connected` : 'None connected'}</Tag>}>
        <div className="divide-y divide-line">
          {connected.length === 0 && (
            <p className="px-4 py-4 text-[14px] text-fg-2">
              Flume trades inside your own account on each venue, through a key that can trade and never withdraw. Add one on the Venues tab.
            </p>
          )}
          {funded.length > 1 && (
            <Row k="All Venues">
              <span className="flex flex-wrap items-center gap-2">
                <span className="num font-semibold">{fmtUsd(total.equityUsd)}</span>
                <span className="text-fg-3">equity across {funded.length}{funded.length < connected.length ? ` of ${connected.length}` : ''} accounts</span>
                <span className={cx('num', tone(total.todayUsd))}>{fmtSigned(total.todayUsd)} today</span>
              </span>
            </Row>
          )}
          {connected.map((a) => {
            const v = venues?.venues.find((x) => x.id === a.venue);
            return (
              <Row key={a.venue} k={VENUES[a.venue].name}>
                <span className="flex flex-wrap items-center gap-2">
                  <span className="num break-all">{v?.paper ? 'Paper account' : a.account}</span>
                  {a.equityUsd != null && <span className="text-fg-3">equity <span className="num text-fg">{fmtUsd(a.equityUsd)}</span></span>}
                  {a.todayUsd != null && <span className={cx('num', tone(a.todayUsd))}>{fmtSigned(a.todayUsd)} today</span>}
                  {v && <Tag tone={venueState(v).tone}>{venueState(v).label}</Tag>}
                </span>
              </Row>
            );
          })}
          <div className="flex justify-end px-4 py-3"><ButtonLink href="/app/account/venues" size="sm" variant={connected.length ? 'ghost' : 'primary'}>Manage Venues</ButtonLink></div>
        </div>
      </Panel>

      <Panel title="Safety" icon={<ShieldCheckIcon size={14} weight="bold" />} hue="var(--bid)" className="lg:col-span-2">
        <p className="max-w-[80ch] px-4 py-3 text-[14px] text-fg-2">
          Every key Flume holds can place and cancel orders only, never withdraw or transfer. Revoking it on the venue cuts Flume off at once, whatever runs. Stop cancels Flume&apos;s orders; Kill also closes the positions.
        </p>
      </Panel>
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
