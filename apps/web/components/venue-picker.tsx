'use client';

import { CaretDownIcon, CheckIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { VENUES, type AppConfig, type AppMode, type VenueAccountView, type VenueView } from '@monday/core';
import { api } from '@/lib/api';
import { fmtUsd } from '@/lib/format';
import { switchMode, currentSlot, switchSlot, switchVenue, useVenue } from '@/lib/venue';
import { Tag, cx } from './ui';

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

/**
 * The venue the app is showing, and the others to switch to. Switching reloads the page onto that venue's account
 * (lib/venue). A venue this server does not open yet is listed with where it stands, and cannot be picked.
 */
export function VenuePicker() {
  const venue = useVenue();
  const q = useVenues();
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const connected = new Set(q.data?.accounts.filter((a) => a.connected).map((a) => a.venue));
  const slot = currentSlot();
  const accountsOf = (v: string) => (q.data?.accounts ?? []).filter((a) => a.venue === v && a.connected);
  const mine = accountsOf(venue);
  const shownLabel = mine.length > 1 ? mine.find((a) => a.slot === slot)?.label ?? `Account ${slot + 1}` : null;
  return (
    <span ref={box} className="relative">
      <button
        type="button" onClick={() => setOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={open} title="Venue: the exchange this page trades on"
        className="flex h-7 items-center gap-1.5 rounded-sm border border-line-2 pl-2.5 pr-2 text-[13px] text-fg-2 hover:bg-raised hover:text-fg"
      >
        <span className="hidden text-fg-3 sm:inline">Venue</span>
        <span className="font-medium text-fg">{VENUES[venue].name}</span>
        {shownLabel && <span className="hidden max-w-[7rem] truncate text-fg-3 sm:inline">· {shownLabel}</span>}
        <CaretDownIcon size={12} aria-hidden />
      </button>
      {open && (
        <div role="listbox" aria-label="Venue" className="absolute right-0 top-full z-40 mt-1 w-[min(20rem,calc(100vw-2rem))] border border-line-2 bg-canvas shadow-lg">
          {(q.data?.venues ?? []).map((v) => {
            const st = venueState(v);
            const on = v.id === venue;
            return (
              <button
                key={v.id} type="button" role="option" aria-selected={on} disabled={!v.enabled || on}
                onClick={() => switchVenue(v.id)}
                title={v.enabled ? undefined : v.status === 'pending' ? v.key : `${v.name} is not open on this server yet.`}
                className={cx('flex w-full items-center gap-2 border-b border-line px-3 py-2 text-left last:border-b-0', v.enabled && !on ? 'hover:bg-raised' : 'cursor-default', !v.enabled && 'opacity-60')}
              >
                <span className="grid w-4 flex-none place-items-center text-accent">{on && <CheckIcon size={13} weight="bold" />}</span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[13px] font-medium text-fg">{v.name}</span>
                  <span className="block truncate text-[12px] text-fg-3">{v.chain}{connected.has(v.id) ? ' · key connected' : ''}</span>
                </span>
                <Tag tone={st.tone}>{st.label}</Tag>
              </button>
            );
          }).flatMap((row, i) => {
            // A venue with several accounts lists each under it: switching picks the account as well as the venue.
            const v = q.data!.venues[i];
            const several = accountsOf(v.id);
            if (several.length < 2) return [row];
            return [row, ...several.map((a) => {
              const on = v.id === venue && a.slot === slot;
              return (
                <button
                  key={`${v.id}:${a.slot}`} type="button" role="option" aria-selected={on} disabled={on}
                  onClick={() => switchSlot(a.slot, v.id)}
                  className={cx('flex w-full items-center gap-2 border-b border-line py-1.5 pl-9 pr-3 text-left text-[12px]', on ? 'cursor-default text-accent' : 'text-fg-2 hover:bg-raised')}
                >
                  <span className="min-w-0 flex-1 truncate">{a.label ?? `Account ${a.slot + 1}`}</span>
                  {a.equityUsd != null && <span className="num text-fg-3">{fmtUsd(a.equityUsd)}</span>}
                </button>
              );
            })];
          })}
          {q.isLoading && <p className="px-3 py-2 text-[13px] text-fg-3">Loading venues</p>}
          <Link href="/app/account/venues" onClick={() => setOpen(false)} className="block border-t border-line-2 px-3 py-2 text-[12px] font-medium uppercase tracking-[0.06em] text-fg-2 hover:text-accent">
            All venues and what each needs
          </Link>
        </div>
      )}
    </span>
  );
}

const MODE_NAMES: Record<AppMode, string> = { paper: 'Paper', testnet: 'Testnet', mainnet: 'Mainnet' };

/**
 * Paper or Testnet, on a server that runs both (TESTNET_MODE): a two-way switch beside the venue. Each mode is its own
 * set of accounts; switching reloads onto them (lib/venue). Nothing shows on a server with one mode.
 */
export function ModePicker({ cfg }: { cfg: AppConfig }) {
  if (cfg.modes.length < 2) return null;
  return (
    <span role="group" aria-label="Mode" className="flex h-7 items-stretch overflow-hidden rounded-sm border border-line-2 font-mono text-[11px] font-semibold uppercase tracking-[0.06em]">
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
