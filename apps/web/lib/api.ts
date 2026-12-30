import { MODE_HEADER, SLOT_HEADER, VENUE_HEADER, type AppMode, type VenueId } from '@monday/core';
import { currentMode, currentSlot, currentVenue } from './venue';

export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public field?: string) {
    super(message);
  }
}

/** Fired when the server says this tab acts for a different account than the one signed in (another tab switched). */
export const ACCOUNT_CHANGED = 'monday:account-changed';

// The account this tab is showing. Every change the tab asks for names it, and the server refuses one meant for an
// account that is no longer signed in, instead of applying it to whoever is.
let shown: string | null = null;
export const showAccount = (wallet: string | null) => void (shown = wallet);

/** What a call may set. `venue`, `mode` and `slot` name another account than the tab's (a hedge leg's, one the tab is about to show). */
export type ApiInit = Omit<RequestInit, 'body' | 'mode'> & { body?: unknown; venue?: VenueId; mode?: AppMode | null; slot?: number };

/**
 * Same-origin call; Next rewrites /api to the Flume server. Another venue's or mode's account (a hedge leg) is the first
 * one there unless `slot` says which; the tab's own, the one it shows.
 */
export async function api<T>(path: string, { venue = currentVenue(), mode = currentMode(), slot = venue === currentVenue() && mode === currentMode() ? currentSlot() : 0, body, ...init }: ApiInit = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (shown && (init.method ?? 'GET') !== 'GET') headers['x-monday-account'] = shown;
  // Which venue's account the tab shows: the server reads every request (reads too) for that account.
  headers[VENUE_HEADER] = venue;
  headers[SLOT_HEADER] = String(slot);
  if (mode) headers[MODE_HEADER] = mode;
  const res = await fetch(`/api${path}`, {
    ...init,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    if (data?.error === 'account_changed') window.dispatchEvent(new Event(ACCOUNT_CHANGED));
    throw new ApiError(res.status, data?.error ?? 'error', data?.message ?? 'Request failed.', data?.field);
  }
  return data as T;
}
