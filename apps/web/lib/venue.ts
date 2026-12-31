import { useSyncExternalStore } from 'react';
import { DEFAULT_VENUE, VENUES, isAppMode, venueOr, type AppMode, type VenueId } from '@monday/core';

// The account this tab is showing: a venue, a mode (paper or testnet, on a server that runs both; null until one is
// picked, and the server answers in its own mode then), and which of the user's accounts there (slot 0, the first, until
// another is picked). Every request names it (lib/api). It is the tab's own: storage only says where the next tab or
// reload opens, or a switch in one tab would turn another tab's orders to that account.
export interface Shown { venue: VenueId; mode: AppMode | null; slot?: number }
const VENUE_KEY = 'flume.venue';
const MODE_KEY = 'flume.mode';
const slotKey = (venue: VenueId, mode: AppMode | null) => `flume.slot.${venue}.${mode ?? 'base'}`;

let shown: Shown | null = null;
const listeners = new Set<() => void>();
const listen = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};

const stored = (key: string): string | null => {
  try {
    return localStorage.getItem(key);
  } catch {
    return null; // storage blocked: the default venue, in the server's own mode
  }
};

/** The account picked last on a venue in a mode: where a switch to that venue goes. */
export function lastSlot(venue: VenueId, mode: AppMode | null): number {
  const n = Number(stored(slotKey(venue, mode)) ?? 0);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

/** The account requests name: what was picked last until this tab picks (and the default one on the server, where there is no browser). */
export function shownAccount(): Shown {
  if (typeof window === 'undefined') return { venue: DEFAULT_VENUE, mode: null };
  if (!shown) {
    const m = stored(MODE_KEY);
    const venue = venueOr(stored(VENUE_KEY)), mode = isAppMode(m) ? m : null;
    shown = { venue, mode, slot: lastSlot(venue, mode) };
  }
  return shown;
}
export const currentVenue = (): VenueId => shownAccount().venue;
export const currentMode = (): AppMode | null => shownAccount().mode;
/** Which of the user's accounts on the venue the tab shows. */
export const currentSlot = (): number => shownAccount().slot ?? 0;

/** Names the shown account: what is cached or mounted for one account carries it, so it never passes for another's. */
export const accountKey = () => `${currentMode() ?? ''}:${currentVenue()}${currentSlot() ? `:${currentSlot()}` : ''}`;

/** Turn this tab to another account. Pages call useSwitchAccount (lib/wallet), which has the account's first answers ready. */
export function showOn(next: Shown) {
  shown = next;
  try {
    localStorage.setItem(VENUE_KEY, next.venue);
    if (next.mode) localStorage.setItem(MODE_KEY, next.mode);
    else localStorage.removeItem(MODE_KEY);
    localStorage.setItem(slotKey(next.venue, next.mode), String(next.slot ?? 0));
  } catch {
    // storage blocked: a reload opens the default account again
  }
  for (const f of listeners) f();
}

/** The current venue for rendering: the default venue on the first paint (the server's), the tab's own after it. */
export const useVenue = (): VenueId => useSyncExternalStore(listen, currentVenue, () => DEFAULT_VENUE);
/** accountKey for rendering. */
export const useAccountKey = (): string => useSyncExternalStore(listen, accountKey, () => `:${DEFAULT_VENUE}`);

/** Where a venue account's key is added and removed. */
export const keyPath = (v: VenueId) => `/venues/${v}/credentials`;

/** The name of the venue the page shows, for what the page tells the user ("Mark price, what Hyperliquid values…"). */
export const venueName = () => VENUES[currentVenue()].name;
