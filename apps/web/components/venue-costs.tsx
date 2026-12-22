'use client';

// What a market order costs, read from the venues' real books: the slippage a form shows for its own order, and the same
// order on every open venue side by side.

import { CaretDownIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { VENUES, slipOnBook, type MarketSym, type VenueBook } from '@monday/core';
import { cx } from './ui';
import { api } from '@/lib/api';
import { fmtUsd } from '@/lib/format';
import { currentVenue } from '@/lib/venue';

/** One market's book on every open venue, read again every 5 s while `on`. */
export const useBooks = (sym: MarketSym | null | undefined, on = true) =>
  useQuery({ queryKey: ['books', sym], queryFn: () => api<VenueBook[]>(`/books?market=${sym}`), enabled: on && sym != null, refetchInterval: 5_000 }).data;

/** What an order worth `usd` pays past the mid on the tab's venue, bps: undefined until its book is here, null when the book shown does not hold that much. */
export function slipHere(books: VenueBook[] | undefined, usd: number, buy: boolean): number | null | undefined {
  const b = books?.find((x) => x.venue === currentVenue());
  return b && usd > 0 ? slipOnBook(buy ? b.asks : b.bids, b.mid, usd) : undefined;
}
export const slipText = (bps: number | null | undefined, usd: number) =>
  (bps === undefined ? '-' : bps === null ? 'beyond the book shown' : `${fmtUsd((usd * bps) / 1e4)} (${bps.toFixed(1)} bps)`);

/** The same market order on every open venue, taker fee and slippage together, cheapest first: the best one on a line, the rest under it. */
export function VenueCosts({ books, usd, buy }: { books: VenueBook[]; usd: number; buy: boolean }) {
  if (books.length < 2) return null;
  const rows = books
    .map((b) => {
      const slip = slipOnBook(buy ? b.asks : b.bids, b.mid, usd);
      return { venue: b.venue, bps: slip == null ? null : slip + b.takerFeeBps };
    })
    .sort((a, b) => (a.bps ?? Infinity) - (b.bps ?? Infinity));
  const top = rows[0];
  return (
    <details className="group rounded-sm border border-line bg-raised px-2 py-1.5 text-[12px]" onToggle={(e) => e.currentTarget.open && e.currentTarget.scrollIntoView({ block: 'nearest' })}>
      <summary title="This order's taker fee and slippage on every venue Flume trades" className="flex cursor-pointer list-none items-center justify-between gap-2 [&::-webkit-details-marker]:hidden">
        <span className="text-fg-3">Cheapest Venue</span>
        <span className="num flex items-center gap-1.5">{top.bps == null ? '-' : `${VENUES[top.venue].name}, ${top.bps.toFixed(1)} bps`}<CaretDownIcon size={10} weight="bold" aria-hidden className="text-fg-3 transition-transform group-open:rotate-180" /></span>
      </summary>
      <table className="num mt-1.5 w-full border-t border-line">
        <thead>
          <tr className="font-sans text-fg-3 [&>th]:py-1 [&>th]:font-normal"><th className="text-left">Venue</th><th colSpan={2} className="text-right">Fee and Slippage</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.venue} aria-current={r.venue === currentVenue() || undefined} className={cx('[&>td]:py-px', r.venue === currentVenue() ? 'font-semibold' : 'text-fg-2')}>
              <td className="font-sans">{VENUES[r.venue].name}</td>
              {r.bps == null ? <td colSpan={2} className="text-right font-sans text-fg-3">beyond the book shown</td> : (
                <><td className="text-right">{r.bps.toFixed(1)} bps</td><td className="w-20 text-right">{fmtUsd((usd * r.bps) / 1e4)}</td></>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      {books.some((b) => b.venue === 'gmx') && <p className="mt-1 text-[11px] text-fg-3">GMX adds its network fee to every order.</p>}
    </details>
  );
}
