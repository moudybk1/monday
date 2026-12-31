'use client';

// Smart order routing on the Trade tab: what a market order of this size would cost on each of the user's accounts in
// this mode (each venue's book walked, its taker fee added), and one button that splits the order across them, the
// cheapest liquidity first. Same base asset on every venue, so the size means the same everywhere.

import { CaretDownIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { VENUES, type MarketSpec, type MarketSym, type Side, type VenueId } from '@monday/core';
import { api } from '@/lib/api';
import { fmtPrice, fmtSize } from '@/lib/format';
import { currentMode, currentSlot, currentVenue } from '@/lib/venue';
import { Button, cx } from './ui';

/** One account's quote for the order (GET /api/route), cheapest first. */
interface RouteQuote {
  venue: VenueId;
  slot: number;
  label: string | null;
  best: number | null;
  /** The average price over what the book holds for the size; null with an empty book. */
  vwap: number | null;
  /** How much of the size the book holds now. */
  fillable: number;
  feeBps: number;
  /** The VWAP with the taker fee added (a buy) or taken off (a sell). */
  cost: number | null;
  /** The market maker or a plan holds the market on that account: routing skips it. */
  taken: boolean;
}
/** What POST /api/route/order sent to each account. */
interface RouteLeg { venue: VenueId; slot: number; size: number; ok: boolean; error: string | null }

/** An account in a list: the venue, and which of its accounts when the user may have several there. */
export const accountName = (venue: VenueId, slot: number, label?: string | null) => `${VENUES[venue].name}${label ? ` ${label}` : slot ? ` #${slot + 1}` : ''}`;

/** `v` once it has stopped changing for `ms`: a size typed digit by digit asks the server once. */
export function useSettled<T>(v: T, ms = 400): T {
  const [out, setOut] = useState(v);
  useEffect(() => {
    const t = setTimeout(() => setOut(v), ms);
    return () => clearTimeout(t);
  }, [v, ms]);
  return out;
}

export function RoutePanel({ sym, side, size, leverage, spec, reduceOnly, protection, onDone }: {
  sym: MarketSym; side: Side; size: number; leverage: number; spec: MarketSpec; reduceOnly: boolean;
  /** The ticket's take profit and stop loss, or null while they cannot be sent (the ticket says why). */
  protection: () => { tpPrice?: number; slPrice?: number } | null;
  onDone: (s: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const [slipStr, setSlip] = useState('30');
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{ legs: RouteLeg[]; unrouted: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const settled = useSettled(size);
  const q = useQuery({
    queryKey: ['route', currentVenue(), currentMode(), sym, side, settled, reduceOnly],
    queryFn: () => api<RouteQuote[]>(`/route?sym=${encodeURIComponent(sym)}&side=${side}&size=${settled}${reduceOnly ? '&reduceOnly=1' : ''}`),
    enabled: open && settled > 0, refetchInterval: 5_000, retry: false,
  });
  // An answer for another size or side is not this order's.
  useEffect(() => setResult(null), [sym, side, settled, reduceOnly]);
  const rows = q.data ?? [];
  const usable = rows.filter((r) => !r.taken && r.cost != null);
  const here = (r: RouteQuote) => r.venue === currentVenue() && r.slot === currentSlot();
  const slip = Number(slipStr);
  const buy = side === 'bid';

  const route = async () => {
    const exits = protection();
    if (!exits) return;
    setSending(true);
    setError(null);
    setResult(null);
    try {
      const r = await api<{ legs: RouteLeg[]; unrouted: number }>('/route/order', { method: 'POST', body: { sym, side, size, leverage, maxSlippageBps: slip, ...(reduceOnly && { reduceOnly }), ...exits } });
      setResult(r);
      const sent = r.legs.filter((l) => l.ok);
      if (sent.length) onDone(`${buy ? 'Buy' : 'Sell'} ${fmtSize(sent.reduce((a, l) => a + l.size, 0), spec)} ${sym} sent across ${sent.length} account${sent.length === 1 ? '' : 's'}.`);
    } catch (e) {
      setError(e instanceof Error ? e.message.split('\n')[0] : 'Routing failed.');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="grid gap-2 border-t border-line pt-2.5">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center justify-between text-[12px] font-semibold uppercase tracking-[0.06em] text-fg-2 hover:text-fg">
        Best Venue
        <CaretDownIcon size={11} className={cx('transition-transform', !open && '-rotate-90')} aria-hidden />
      </button>
      {open && (!(size > 0) ? (
        <p className="text-[12px] text-fg-3">Enter a size to compare what it costs on each of your accounts.</p>
      ) : (
        <>
          <table className="num w-full text-[12px]">
            <thead>
              <tr className="label text-left [&>th]:pb-1 [&>th]:font-normal">
                <th>Account</th><th className="text-right">Best</th><th className="text-right" title={`The average price over ${fmtSize(size, spec)} ${sym}`}>VWAP</th><th className="text-right">Fee</th><th className="text-right" title="The VWAP with the taker fee in">All-in</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const short = r.fillable + spec.sizeStep / 2 < settled;
                return (
                  <tr key={`${r.venue}:${r.slot}`} className={cx('h-[22px] border-t border-line', r.taken && 'text-fg-3')} title={r.taken ? `The market maker or a plan holds ${sym} on this account: routing skips it.` : undefined}>
                    <td className="max-w-[6.5rem] truncate font-sans">
                      {accountName(r.venue, r.slot, r.label)}
                      {here(r) && <span className="ml-1 text-accent" title="The account this tab trades">•</span>}
                    </td>
                    <td className="text-right">{r.best != null ? fmtPrice(r.best, spec) : '-'}</td>
                    <td className={cx('text-right', short && 'text-warn')} title={short ? `The book holds only ${fmtSize(r.fillable, spec)} ${sym} now.` : undefined}>{r.vwap != null ? fmtPrice(r.vwap, spec) : '-'}</td>
                    <td className="text-right text-fg-2">{r.feeBps}</td>
                    <td className={cx('text-right', i === 0 && !r.taken && r.cost != null && 'font-semibold text-accent')}>{r.cost != null ? fmtPrice(r.cost, spec) : '-'}</td>
                  </tr>
                );
              })}
              {!rows.length && (
                <tr><td colSpan={5} className="py-1 font-sans text-fg-3">{q.isLoading ? 'Reading the books.' : q.isError ? 'Could not read the books.' : reduceOnly ? `None of your connected accounts here holds a ${sym} ${side === 'bid' ? 'short' : 'long'} to close.` : `None of your connected accounts here lists ${sym}.`}</td></tr>
              )}
            </tbody>
          </table>
          <div className="flex items-end gap-2">
            <label className="grid gap-1 text-[12px] text-fg-3">
              Max Slippage (bps)
              <input type="number" min={1} max={500} step={1} value={slipStr} onChange={(e) => setSlip(e.target.value)} className="num h-7 w-20 rounded-sm border border-line-2 bg-raised px-2 text-[13px] text-fg focus:border-accent focus:outline-none" />
            </label>
            <Button
              size="sm" variant="ghost" className="flex-1" onClick={() => void route()}
              disabled={sending || !usable.length || !(slip >= 1 && slip <= 500)}
              title={usable.length < 2 ? 'Connect another venue (Venues page) to split orders across accounts.' : `Takes the cheapest liquidity across ${usable.length} accounts, fees in, within the slippage from the best price anywhere.`}
            >
              {sending ? 'Routing' : 'Route Across Venues'}
            </Button>
          </div>
          {error && <p role="alert" className="text-[12px] text-ask-fg">{error}</p>}
          {result && (
            <ul className="num grid gap-0.5 rounded-sm border border-line bg-raised px-2 py-1.5 text-[12px]" aria-label="Where the order went">
              {result.legs.map((l) => (
                <li key={`${l.venue}:${l.slot}`} className="flex justify-between gap-2">
                  <span className="font-sans">{accountName(l.venue, l.slot)}</span>
                  {l.ok ? <span className="text-bid-fg">{fmtSize(l.size, spec)} sent</span> : <span className="truncate text-ask-fg" title={l.error ?? undefined}>{l.size > 0 ? `${fmtSize(l.size, spec)}: ` : ''}{l.error}</span>}
                </li>
              ))}
              {!result.legs.length && <li className="font-sans text-fg-3">Nothing was sent.</li>}
              {result.unrouted > spec.sizeStep / 2 && (
                <li className="flex justify-between gap-2 font-sans text-warn"><span>Not routed</span><span className="num" title="Beyond the slippage allowed on every book">{fmtSize(result.unrouted, spec)} {sym}</span></li>
              )}
            </ul>
          )}
        </>
      ))}
    </div>
  );
}
