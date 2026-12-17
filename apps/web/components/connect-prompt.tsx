'use client';

// Where every setup path (the market maker, Agentic Trade, TWAP, Delta Neutral) starts when the venue the tab shows has
// no key yet: that venue's own key form (or, on paper, its one-click paper account).

import { DEFAULT_VENUE } from '@monday/core';
import { Skeleton, cx } from '@/components/ui';
import { useMe } from '@/lib/wallet';
import { VenueConnectPrompt } from './venue-connect';
import { useVenues } from './venue-picker';

/** The account on the venue the tab shows, as GET /api/account reads it. */
export interface VenueAccountInfo {
  exists: boolean; accountId: number | null; balanceUsd: number | null; minDepositUsd: number; depositUrl: string;
  /** Still free for a new plan: the balance less what the market maker and the running plans hold. */
  availableUsd: number | null;
  /** Still free for the market maker: the balance less what the running plans hold. */
  makerAvailableUsd: number | null;
}

export function Heading({ title, children, compact = false }: { title: string; children: React.ReactNode; compact?: boolean }) {
  return (
    <>
      {compact ? <h3 className="text-[17px] font-semibold tracking-tight">{title}</h3> : <h1 className="display text-3xl md:text-4xl">{title}</h1>}
      <p className={cx('max-w-[60ch] text-fg-2', compact ? 'mt-1.5 text-[14px]' : 'mt-3')}>{children}</p>
    </>
  );
}

/** The key form of the venue the tab shows, full page. `next` is kept for callers; the page re-renders once the key is in. */
export function ConnectPrompt({ what = 'trade' }: { next?: string; what?: string }) {
  const me = useMe().data;
  const venues = useVenues().data;
  const v = venues?.venues.find((x) => x.id === (me?.venue ?? DEFAULT_VENUE));
  if (!v) return <div className="mx-auto grid max-w-[36rem] gap-3 py-24"><Skeleton className="h-10 w-72" /><Skeleton className="h-24 w-full" /></div>;
  return <VenueConnectPrompt v={v} what={what} />;
}
