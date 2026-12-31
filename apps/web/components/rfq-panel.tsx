'use client';

// Request for quote on the Trade tab, on venues whose makers price a size at once (VENUES[id].rfq): the ticket's market,
// side and size go out, the quotes come back with how long each lives, and one can be taken while it does.

import { CaretDownIcon } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { VENUES, type MarketSpec, type MarketSym, type Side, type VenueId } from '@monday/core';
import { api } from '@/lib/api';
import { fmtBps, fmtPrice, fmtSize } from '@/lib/format';
import { Button, cx } from './ui';

/** One maker's price for the size (POST /api/manual/rfq), taken by id while it lives. */
interface RfqQuote { id: string; venue?: VenueId; sym: MarketSym; side: Side; size: number; price: number; expiresAt: number }

export function RfqPanel({ venue, sym, side, size, spec, mark, onDone }: { venue: VenueId; sym: MarketSym; side: Side; size: number; spec: MarketSpec; mark: number; onDone: (s: string) => void }) {
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [taking, setTaking] = useState<string | null>(null);
  const [quotes, setQuotes] = useState<RfqQuote[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const buy = side === 'bid';
  // Quotes are for the order as it stood when asked: a change to it drops them, those still on their way too.
  const order = useRef(0);
  useEffect(() => {
    order.current++;
    setQuotes(null);
    setError(null);
  }, [sym, side, size]);
  // The countdown, while a quote lives.
  const live = (quotes ?? []).some((q) => q.expiresAt > now);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [live]);

  const ask = async () => {
    setAsking(true);
    setError(null);
    setQuotes(null);
    const asked = order.current;
    try {
      const q = await api<RfqQuote[]>('/manual/rfq', { method: 'POST', body: { sym, side, size } });
      if (asked !== order.current) return;
      setNow(Date.now());
      // The best price for the side first.
      setQuotes([...q].sort((a, b) => (buy ? a.price - b.price : b.price - a.price)));
    } catch (e) {
      if (asked === order.current) setError(e instanceof Error ? e.message.split('\n')[0] : 'Could not ask for quotes.');
    } finally {
      setAsking(false);
    }
  };
  const take = async (q: RfqQuote) => {
    setTaking(q.id);
    setError(null);
    try {
      const r = await api<{ filled: number; price: number }>('/manual/rfq/accept', { method: 'POST', body: { id: q.id } });
      setQuotes(null);
      onDone(r.filled > 0 ? `${buy ? 'Bought' : 'Sold'} ${fmtSize(r.filled, spec)} ${sym} at ${fmtPrice(r.price, spec)} from a maker's quote.` : 'The quote was not filled. Nothing was traded.');
    } catch (e) {
      setError(e instanceof Error ? e.message.split('\n')[0] : 'Could not take the quote.');
    } finally {
      setTaking(null);
    }
  };

  return (
    <div className="grid gap-2 border-t border-line pt-2.5">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex items-center justify-between text-[12px] font-semibold uppercase tracking-[0.06em] text-fg-2 hover:text-fg">
        Request Quote
        <CaretDownIcon size={11} className={cx('transition-transform', !open && '-rotate-90')} aria-hidden />
      </button>
      {open && (
        <>
          <div className="flex items-center gap-2">
            <p className="num min-w-0 flex-1 text-[12px] text-fg-3">
              {size > 0
                ? <><span className={buy ? 'text-bid-fg' : 'text-ask-fg'}>{buy ? 'Buy' : 'Sell'}</span> <span className="text-fg">{fmtSize(size, spec)} {sym}</span><span className="font-sans">: {VENUES[venue].name} makers price it at once, off the book.</span></>
                : <span className="font-sans">Enter a size to ask {VENUES[venue].name}&apos;s makers for a price.</span>}
            </p>
            <Button size="sm" variant="ghost" disabled={asking || !(size > 0)} onClick={() => void ask()}>{asking ? 'Asking' : quotes ? 'Ask Again' : 'Request'}</Button>
          </div>
          {quotes && quotes.length === 0 && <p className="text-[12px] text-fg-3">No maker quoted this size. Try again, or trade it on the book.</p>}
          {quotes && quotes.length > 0 && (
            <table className="num w-full text-[12px]" aria-label="Quotes">
              <thead>
                <tr className="label text-left [&>th]:pb-1 [&>th]:font-normal">
                  <th>Price</th><th className="text-right">Size</th><th className="text-right" title="Against the mark, bps: positive costs you">vs Mark</th><th className="text-right">Lives</th><th />
                </tr>
              </thead>
              <tbody>
                {quotes.map((q, i) => {
                  const left = Math.max(0, q.expiresAt - now);
                  const bps = ((q.price / mark - 1) * 1e4) * (buy ? 1 : -1);
                  return (
                    <tr key={q.id} className={cx('h-[24px] border-t border-line', left === 0 && 'text-fg-3')}>
                      <td className={cx(i === 0 && left > 0 && 'font-semibold text-accent')}>{fmtPrice(q.price, spec)}</td>
                      <td className="text-right">{fmtSize(q.size, spec)}</td>
                      <td className={cx('text-right', left > 0 && (bps > 0.05 ? 'text-ask-fg' : bps < -0.05 ? 'text-bid-fg' : undefined))}>{fmtBps(bps)}</td>
                      <td className="text-right">{left > 0 ? `${(left / 1000).toFixed(left < 10_000 ? 1 : 0)} s` : 'expired'}</td>
                      <td className="pl-2 text-right">
                        <Button size="xs" variant={left > 0 ? 'primary' : 'ghost'} disabled={left === 0 || taking !== null} onClick={() => void take(q)}>{taking === q.id ? 'Taking' : 'Accept'}</Button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
          {error && <p role="alert" className="text-[12px] text-ask-fg">{error}</p>}
        </>
      )}
    </div>
  );
}
