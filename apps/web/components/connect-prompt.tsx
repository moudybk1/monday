'use client';

// Where every setup path (the market maker, Agentic Trade, TWAP, Delta Neutral) starts when the venue the tab shows has
// no key yet: that venue's own key form (or, on paper, its one-click paper account).

import { DEFAULT_VENUE } from '@monday/core';
import { Skeleton } from '@/components/ui';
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

/** The key form of the venue the tab shows, full page. `next` is kept for callers; the page re-renders once the key is in. */
export function ConnectPrompt({ what = 'trade' }: { next?: string; what?: string }) {
  const me = useMe().data;
  const venues = useVenues().data;
  const v = venues?.venues.find((x) => x.id === (me?.venue ?? DEFAULT_VENUE));
  if (!v) return <div className="mx-auto grid min-h-[calc(100dvh-3.5rem-1px)] max-w-[32rem] content-start gap-5 py-10 md:content-center"><Skeleton className="h-10 w-72" /><Skeleton className="h-24" /></div>;
  return <VenueConnectPrompt v={v} what={what} />;
}
