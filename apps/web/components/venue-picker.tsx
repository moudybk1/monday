'use client';

import { useQuery } from '@tanstack/react-query';
import { VENUES, type AppConfig, type AppMode, type MarketSym, type VenueAccountView, type VenueId, type VenueView } from '@monday/core';
import { api } from '@/lib/api';
import { switchMode, switchVenue, useVenue } from '@/lib/venue';
import { CONTROL, cx } from './ui';

export interface VenuesReply {
  venues: VenueView[];
  accounts: VenueAccountView[];
}
export const useVenues = () => useQuery({ queryKey: ['venues'], queryFn: () => api<VenuesReply>('/venues'), staleTime: 30_000 });

/** How a venue stands on this server, in a word or two and a tone. */
export function venueState(v: VenueView): { label: string; tone: 'bid' | 'accent' | 'neutral' | 'warn' } {
  if (v.enabled) return v.status === 'live' ? { label: 'Live', tone: 'bid' } : { label: 'Open', tone: 'accent' };
  return v.status === 'pending' ? { label: 'Waiting on venue', tone: 'warn' } : { label: 'In progress', tone: 'neutral' };
}

const LOOK = {
  form: { box: 'h-9 rounded-sm border border-line-2', item: 'flex-auto border-l border-line-2 px-1.5 text-[12px] first:border-l-0 sm:px-3 sm:text-[13px]', on: 'bg-accent/12 text-accent' },
  tabs: { box: 'h-10', item: 'flex-none px-2 text-[13px] first:pl-3 sm:px-3', on: 'text-fg shadow-[inset_0_-2px_0_var(--accent)]' },
  pills: { box: 'rounded-sm border border-line-2 p-px', item: 'h-[22px] flex-auto rounded-[3px] px-1.5 text-[12px] sm:px-2', on: 'bg-fg text-canvas' },
};

/**
 * The venues this server opens, side by side, the one the page trades on lit: one click switches. `look`: a form's
 * segmented control, the tabs at the head of the market menu above the chart, or the pills of a row of filters. `sym` is
 * the market to stay on. Until the server lists them (or when it cannot), the current one alone. Switching reloads the
 * page onto that venue's account (lib/venue). Not in the navbar, at the user's word; a venue that is not open yet is on
 * Account › Venues only.
 */
export function VenueRow({ look = 'form', sym }: { look?: keyof typeof LOOK; sym?: MarketSym }) {
  const venue = useVenue();
  const q = useVenues();
  const linked = new Set(q.data?.accounts.filter((a) => a.connected).map((a) => a.venue));
  const venues: { id: VenueId; name: string }[] = q.data?.venues.filter((v) => v.enabled) ?? [VENUES[venue]];
  const pick = (v: VenueId) => {
    if (sym) history.replaceState(null, '', `?m=${sym}`);
    switchVenue(v);
  };
  return (
    <div role="group" aria-label="Venue" className={cx('no-bar flex min-w-0 overflow-x-auto', LOOK[look].box)}>
      {venues.map((v) => {
        const on = v.id === venue;
        return (
          <button
            key={v.id} type="button" aria-pressed={on} onClick={() => !on && pick(v.id)}
            title={`${on ? 'You are on' : 'Switch to'} ${v.name}. ${linked.has(v.id) ? 'Your account there is connected.' : 'No account there yet.'}`}
            className={cx('flex items-center justify-center whitespace-nowrap transition-colors duration-150', LOOK[look].item, on ? cx('font-semibold', LOOK[look].on) : cx('text-fg-2 hover:text-fg', look !== 'pills' && 'hover:bg-raised-2'))}
          >
            {v.name}
          </button>
        );
      })}
    </div>
  );
}

export const MODE_NAMES: Record<AppMode, string> = { paper: 'Paper', testnet: 'Testnet', mainnet: 'Mainnet' };

/**
 * Paper or Testnet, on a server that runs both (TESTNET_MODE): a two-way switch beside the venue. Each mode is its own
 * set of accounts; switching reloads onto them (lib/venue). Nothing shows on a server with one mode.
 */
export function ModePicker({ cfg }: { cfg: AppConfig }) {
  if (cfg.modes.length < 2) return null;
  return (
    <span role="group" aria-label="Mode" className={cx(CONTROL, 'flex items-stretch overflow-hidden font-mono text-[12px] font-semibold uppercase tracking-[0.04em]')}>
      {cfg.modes.map((m) => {
        const on = m === cfg.mode;
        return (
          <button
            key={m} type="button" aria-pressed={on} onClick={() => !on && switchMode(m)}
            title={m === 'paper' ? 'Real prices and order books, simulated orders.' : m === 'testnet' ? "Real orders on each venue's testnet, with test money and testnet keys." : 'Real orders with real funds.'}
            className={cx('px-2.5 transition-colors duration-150', on ? (m === 'testnet' ? 'bg-accent/15 text-accent' : 'bg-warn/12 text-warn') : 'text-fg-3 hover:bg-raised hover:text-fg')}
          >
            {MODE_NAMES[m]}
          </button>
        );
      })}
    </span>
  );
}
