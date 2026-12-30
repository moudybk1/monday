'use client';

import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { VENUES, type AppConfig, type AppMode, type MarketSym, type VenueAccountView, type VenueId, type VenueView } from '@monday/core';
import { api } from '@/lib/api';
import { currentSlot, useAccountKey, useVenue } from '@/lib/venue';
import { useSwitchAccount } from '@/lib/wallet';
import { CONTROL, cx } from './ui';

export interface VenuesReply {
  venues: VenueView[];
  accounts: VenueAccountView[];
}
export const useVenues = () => useQuery({ queryKey: ['venues'], queryFn: () => api<VenuesReply>('/venues'), staleTime: 30_000 });

/** What an account is called where a venue has several: its name, else its number. */
export const accountName = (a: Pick<VenueAccountView, 'label' | 'slot'>) => a.label ?? `Account ${a.slot + 1}`;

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
 * the market to stay on. Until the server lists them (or when it cannot), the current one alone. The picked one pulses
 * until its account is in, then the page turns to it in place (useSwitchAccount). Not in the navbar, at the user's word;
 * a venue that is not open yet is on Account › Venues only.
 */
export function VenueRow({ look = 'form', sym }: { look?: keyof typeof LOOK; sym?: MarketSym }) {
  const venue = useVenue();
  const show = useSwitchAccount();
  const [next, setNext] = useState<VenueId | null>(null);
  const q = useVenues();
  useAccountKey(); // the account shown there can change while the venue stays
  const linked = new Set(q.data?.accounts.filter((a) => a.connected).map((a) => a.venue));
  const mine = q.data?.accounts.filter((a) => a.venue === venue && a.connected) ?? [];
  const venues: { id: VenueId; name: string }[] = q.data?.venues.filter((v) => v.enabled) ?? [VENUES[venue]];
  const pick = (v: VenueId) => {
    if (sym) history.replaceState(null, '', `?m=${sym}`);
    setNext(v);
    void show({ venue: v }).then(() => setNext((n) => (n === v ? null : n)));
  };
  return (
    <div role="group" aria-label="Venue" className={cx('no-bar flex min-w-0 overflow-x-auto', LOOK[look].box)}>
      {venues.map((v) => {
        const on = v.id === venue;
        return (
          <button
            key={v.id} type="button" aria-pressed={on} aria-busy={v.id === next || undefined} onClick={() => v.id !== (next ?? venue) && pick(v.id)}
            title={`${on ? 'You are on' : 'Switch to'} ${v.name}. ${linked.has(v.id) ? 'Your account there is connected.' : 'No account there yet.'}`}
            className={cx('flex items-center justify-center whitespace-nowrap transition-colors duration-150', LOOK[look].item, on ? cx('font-semibold', LOOK[look].on) : v.id === next ? 'animate-pulse text-fg' : cx('text-fg-2 hover:text-fg', look !== 'pills' && 'hover:bg-raised-2'))}
          >
            {v.name}
          </button>
        );
      })}
      {/* Several accounts on this venue: which one the page trades on. */}
      {mine.length > 1 && (
        <select
          aria-label={`Account on ${VENUES[venue].name}`} value={currentSlot()} onChange={(e) => void show({ slot: Number(e.target.value) })}
          className="h-auto max-w-[9rem] flex-none cursor-pointer border-l border-line-2 bg-transparent px-2 text-[12px] text-fg-2 outline-none hover:text-fg"
        >
          {!mine.some((a) => a.slot === currentSlot()) && <option value={currentSlot()} className="bg-raised">Account {currentSlot() + 1}</option>}
          {mine.map((a) => <option key={a.slot} value={a.slot} className="bg-raised">{accountName(a)}</option>)}
        </select>
      )}
    </div>
  );
}

export const MODE_NAMES: Record<AppMode, string> = { paper: 'Paper', testnet: 'Testnet', mainnet: 'Mainnet' };

/**
 * Paper or Testnet, on a server that runs both (TESTNET_MODE): a two-way switch beside the venue. Each mode is its own
 * set of accounts; switching turns the page to them in place, as for a venue. Nothing shows on a server with one mode.
 */
export function ModePicker({ cfg }: { cfg: AppConfig }) {
  const show = useSwitchAccount();
  if (cfg.modes.length < 2) return null;
  return (
    <span role="group" aria-label="Mode" className={cx(CONTROL, 'flex items-stretch overflow-hidden font-mono text-[12px] font-semibold uppercase tracking-[0.04em]')}>
      {cfg.modes.map((m) => {
        const on = m === cfg.mode;
        return (
          <button
            key={m} type="button" aria-pressed={on} onClick={() => !on && void show({ mode: m })}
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
