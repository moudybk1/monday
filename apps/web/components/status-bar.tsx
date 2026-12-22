'use client';

import type { DashboardState } from '@monday/core';
import { venueName } from '@/lib/venue';
import { cx } from './ui';

/** Foot of every terminal: is the feed alive, and how old is what I am looking at. */
export function StatusBar({ state, sim, paper, connected }: { state: DashboardState; sim: boolean; paper: boolean; connected: boolean }) {
  const h = state.health;
  const c = state.costs;
  const items = ([
    ['Venue', sim ? 'simulated' : paper ? `${venueName()} data, paper orders` : h.venueConnected ? venueName() : `${venueName()} down`, !sim && !paper && !h.venueConnected],
    ['Data', `${(h.marketDataAgeMs / 1000).toFixed(1)}s`, h.marketDataAgeMs > 5_000],
    // Two separate sources with separate health: the Smart Trader poll (shown only while it is on), and Hyperliquid's live tape and mids.
    h.signalAgeMs >= 0 && ['Smart Traders', `${Math.round(h.signalAgeMs / 1000)}s`, h.signalAgeMs > 15 * 60_000],
    ['Reference Market', h.hlAgeMs < 0 ? 'off' : `${(h.hlAgeMs / 1000).toFixed(1)}s`, h.hlAgeMs > 5_000],
    ['Order Latency', h.latencyMs.venue == null ? 'n/a' : `${Math.round(h.latencyMs.venue)}ms`, (h.latencyMs.venue ?? 0) > 3_000],
    ['Budget', `${h.budgetRemaining}/${h.budgetPerMin}`, h.budgetRemaining < 8],
    ['Governor', h.llm ? (h.llmFailing ? 'rules, LLM failing' : 'LLM + rules') : 'rules', h.llmFailing],
    ['LLM 24h', !h.llm ? 'off' : !c.llmCalls24h ? 'no calls yet' : c.llmUsd24h == null ? `${c.llmCalls24h} calls, cost not recorded` : `${c.llmCalls24h} calls, $${c.llmUsd24h.toFixed(2)}`],
    ['Chain Log', h.chain ? 'on' : 'off'],
  ] as ([string, string, boolean?] | false)[]).filter((x) => x !== false);
  return (
    <footer className="no-bar num flex h-5 flex-none items-center gap-x-4 overflow-x-auto px-1.5 text-[12px] text-fg-3">
      <span className={cx('flex flex-none items-center gap-1.5', connected ? 'text-bid-fg' : 'text-warn')}>
        <span aria-hidden className={cx('size-1.5 rounded-full', connected ? 'bg-bid' : 'bg-warn')} />
        {connected ? 'Live' : 'Reconnecting'}
      </span>
      {items.map(([k, v, bad]) => (
        <span key={k} className="flex-none whitespace-nowrap">{k} <span className={bad ? 'text-warn' : 'text-fg-2'}>{v}</span></span>
      ))}
      <span className="ml-auto flex-none whitespace-nowrap">{new Date(state.at).toISOString().slice(11, 19)} UTC</span>
    </footer>
  );
}
