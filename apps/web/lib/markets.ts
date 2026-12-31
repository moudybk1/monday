'use client';

// Every market the venue lists (GET /api/markets), and telling the server which one a screen shows (POST /api/view) so
// its book is live and the dashboard state carries it. A venue can list hundreds; the state carries only the ones in play.

import { useQuery } from '@tanstack/react-query';
import { useEffect } from 'react';
import type { MarketSym } from '@monday/core';
import { api } from './api';
import { currentMode, currentVenue } from './venue';

export interface MarketRow {
  sym: MarketSym;
  mark: number | null;
  fundingRate: number | null;
  fundingIntervalSec: number | null;
  openInterestUsd: number | null;
  maxLeverage: number;
  core: boolean;
}

export const useMarkets = () =>
  useQuery({ queryKey: ['markets', currentVenue(), currentMode()], queryFn: () => api<MarketRow[]>('/markets'), staleTime: 30_000, refetchInterval: 60_000 });

/** While a screen shows `sym`, ask the server to keep it live (again every two minutes, inside the server's ten). */
export function useView(sym: MarketSym | null | undefined) {
  useEffect(() => {
    if (!sym) return;
    const send = () => void api('/view', { method: 'POST', body: { sym } }).catch(() => {});
    send();
    const t = setInterval(send, 120_000);
    return () => clearInterval(t);
  }, [sym]);
}
