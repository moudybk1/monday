import { useEffect, useState } from 'react';
import { DEFAULT_VENUE, VENUES, isAppMode, venueOr, type AppMode, type VenueId } from '@monday/core';

// The venue this browser is showing. Every request names it (lib/api), and the server answers for the account on that
// venue. Kept per browser: a tab on Hyperliquid and a tab on Paradex would otherwise act on each other's account.
const KEY = 'flume.venue';

/** The venue requests name. The default venue until the user picks another (and on the server, where there is no browser). */
export function currentVenue(): VenueId {
  if (typeof window === 'undefined') return DEFAULT_VENUE;
  try {
    return venueOr(localStorage.getItem(KEY));
  } catch {
    return DEFAULT_VENUE;
  }
}

/**
 * Show another venue's account. The page reloads: every number on it (balance, policy, plans, the live stream) belongs
 * to one account, and a reload is the one way none of the old account's survives.
 */
export function switchVenue(v: VenueId) {
  try {
    localStorage.setItem(KEY, v);
  } catch {
    // storage blocked: the venue stays the default one
  }
  location.reload();
}

/** The current venue for rendering: the default venue on the first paint (the server's), the stored one after mount. */
export function useVenue(): VenueId {
  const [v, setV] = useState<VenueId>(DEFAULT_VENUE);
  useEffect(() => setV(currentVenue()), []);
  return v;
}

/** Where a venue account's key is added and removed. */
export const keyPath = (v: VenueId) => `/venues/${v}/credentials`;

// The mode this browser is showing (paper or testnet, on a server that runs both), kept like the venue.
const MODE_KEY = 'flume.mode';

/** The mode requests name; null until one is picked, and the server answers in its own mode then. */
export function currentMode(): AppMode | null {
  if (typeof window === 'undefined') return null;
  try {
    const m = localStorage.getItem(MODE_KEY);
    return isAppMode(m) ? m : null;
  } catch {
    return null;
  }
}

/** Show another mode. As for a venue, the page reloads so nothing of the other mode's accounts survives on it. */
export function switchMode(m: AppMode) {
  try {
    localStorage.setItem(MODE_KEY, m);
  } catch {
    // storage blocked: the server's own mode
  }
  location.reload();
}

/** The name of the venue the page shows, for what the page tells the user ("Mark price, what Hyperliquid values…"). */
export const venueName = () => VENUES[currentVenue()].name;
