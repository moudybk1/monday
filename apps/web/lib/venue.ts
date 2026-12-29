import { useSyncExternalStore } from 'react';
import { DEFAULT_VENUE, VENUES, isAppMode, venueOr, type AppMode, type VenueId } from '@monday/core';

// The account this tab is showing: a venue, and a mode (paper or testnet, on a server that runs both; null until one is
// picked, and the server answers in its own mode then). Every request names it (lib/api). It is the tab's own: storage
// only says where the next tab or reload opens, or a switch in one tab would turn another tab's orders to that venue.
export interface Shown { venue: VenueId; mode: AppMode | null }
const VENUE_KEY = 'flume.venue';
const MODE_KEY = 'flume.mode';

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

/** The account requests name: what was picked last until this tab picks (and the default one on the server, where there is no browser). */
export function shownAccount(): Shown {
  if (typeof window === 'undefined') return { venue: DEFAULT_VENUE, mode: null };
  if (!shown) {
    const mode = stored(MODE_KEY);
    shown = { venue: venueOr(stored(VENUE_KEY)), mode: isAppMode(mode) ? mode : null };
  }
  return shown;
}
export const currentVenue = (): VenueId => shownAccount().venue;
export const currentMode = (): AppMode | null => shownAccount().mode;

/** Names the shown account: what is cached or mounted for one account carries it, so it never passes for another's. */
export const accountKey = () => `${currentMode() ?? ''}:${currentVenue()}`;

/** Turn this tab to another account. Pages call useSwitchAccount (lib/wallet), which has the account's first answers ready. */
export function showOn(next: Shown) {
  shown = next;
  try {
    localStorage.setItem(VENUE_KEY, next.venue);
    if (next.mode) localStorage.setItem(MODE_KEY, next.mode);
    else localStorage.removeItem(MODE_KEY);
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
