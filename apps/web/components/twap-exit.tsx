'use client';

// Close a position in slices instead of at once: the form under a position on the Trade tab, and under a TWAP in Plans.
// Its size and slices are core's exitSchedule, the same ones the server runs.

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { STYLE_LABEL, exitSchedule, type MarketState, type TwapExitInput, type TwapStyle } from '@monday/core';
import { DURATIONS, Num, STYLE_NOTE } from './plan-form';
import { Chip, Choices, Row, parse } from './policy-form';
import { Button } from './ui';
import { slipHere, useBooks } from './venue-costs';
import { ApiError, api } from '@/lib/api';
import { fmtSize, fmtUsd } from '@/lib/format';
import { currentVenue } from '@/lib/venue';

const every = (sec: number) => (sec < 120 ? `${Math.round(sec)} s` : `${Math.round(sec / 60)} min`);

/** `building`: the position is a TWAP's that is still entering, which stops first. */
export function ExitForm({ m, building, onDone }: { m: MarketState; building?: boolean; onDone: () => void }) {
  const { sym, spec, mark } = m;
  const long = m.position.size > 0;
  const [sharePct, setShare] = useState(100);
  const [durationMin, setDuration] = useState(30);
  const [style, setStyle] = useState<TwapStyle>('balanced');
  const [limit, setLimit] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ field?: string; message: string } | null>(null);
  const books = useBooks(sym);
  // It opens under its row, which may be the last one in view.
  const form = useRef<HTMLFormElement>(null);
  useEffect(() => {
    form.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); // braces: Chrome returns a promise here, which an effect must not
  }, []);

  const { size, slices } = exitSchedule(Math.abs(m.position.size), sharePct, durationMin, spec, mark);
  const value = size * mark;
  const limitPrice = limit.trim() === '' ? null : parse(limit);
  // dYdX has no resting order that only reduces: there a slice waits for its price, then pays the taker fee.
  const maker = currentVenue() === 'dydx' ? spec.takerFeeBps : spec.makerFeeBps;
  /** The taker fee and slippage of an order worth `usd`, in dollars, `times` over; null while the book does not say. */
  const taken = (usd: number, times: number) => {
    const slip = slipHere(books, usd, !long);
    return slip == null ? null : ((spec.takerFeeBps + slip) * usd * times) / 1e4;
  };
  const best = (maker * value) / 1e4;
  const worst = taken(value / slices, slices);
  const now = taken(value, 1);
  const dollars = (v: number | null) => (v == null ? '-' : fmtUsd(v));
  const costs: [string, string, string][] = [
    ['Cost in Slices', style === 'passive' ? dollars(best) : style === 'aggressive' ? dollars(worst) : `${dollars(best)} to ${dollars(worst)}`,
      style === 'passive' ? 'Fees, when every slice fills' : style === 'aggressive' ? 'Taker fee and slippage of every slice, on the book as it is now' : 'From every slice filling as a maker order to every slice taken at market'],
    ['Cost at Market Now', dollars(now), 'Taker fee and slippage of the whole size at once, on the book as it is now'],
  ];

  const start = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api('/plans/exit', { method: 'POST', body: { sym, sharePct, durationMin, style, limitPrice } satisfies TwapExitInput });
      onDone();
    } catch (x) {
      setError({ field: x instanceof ApiError ? x.field : undefined, message: x instanceof Error ? x.message : 'Request failed.' });
    } finally {
      setBusy(false);
    }
  };

  return (
    // On a phone the table scrolls sideways under it; the form stays as wide as the screen.
    <form ref={form} onSubmit={(e) => void start(e)} className="sticky left-2.5 w-[min(100%,calc(100vw-3rem))] scroll-mt-9 rounded-sm border border-line bg-raised p-3 font-sans">
      <div className="grid gap-x-5 gap-y-3 [grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr))]">
        <Choices legend="Share" note={size ? `${fmtSize(size, spec)} ${sym}, ${fmtUsd(value)}` : 'Too small to close in slices.'} error={error?.field === 'sharePct' ? error.message : undefined}>
          {[25, 50, 75, 100].map((s) => <Chip key={s} type="radio" name={`exit-share-${sym}`} checked={sharePct === s} onChange={() => setShare(s)}>{s}%</Chip>)}
        </Choices>
        <Choices legend="Duration" note={size ? `${slices} slice${slices === 1 ? '' : 's'}${slices > 1 ? `, one every ${every((durationMin * 60) / slices)}` : ''}, about ${fmtUsd(value / slices)}${slices > 1 ? ' each' : ''}.` : ' '} error={error?.field === 'durationMin' ? error.message : undefined}>
          {DURATIONS.map((d) => <Chip key={d} type="radio" name={`exit-duration-${sym}`} checked={durationMin === d} onChange={() => setDuration(d)}>{d < 60 ? `${d} m` : `${d / 60} h`}</Chip>)}
        </Choices>
        <Choices legend="Execution" note={STYLE_NOTE[style]}>
          {(['passive', 'balanced', 'aggressive'] as const).map((s) => <Chip key={s} type="radio" name={`exit-style-${sym}`} checked={style === s} onChange={() => setStyle(s)}>{STYLE_LABEL[s]}</Chip>)}
        </Choices>
        <Row id={`exit-limit-${sym}`} label={long ? 'Lowest Price' : 'Highest Price'} note={`No slice ${long ? 'sells below' : 'buys above'} this. Empty: no limit.`} error={error?.field === 'limitPrice' ? error.message : undefined}>
          <Num id={`exit-limit-${sym}`} value={limit} placeholder="No limit" invalid={error?.field === 'limitPrice'} onChange={setLimit} />
        </Row>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-line pt-3">
        <span className="flex gap-2">
          <Button type="submit" size="sm" disabled={busy || !size || (limitPrice != null && !(limitPrice > 0))}>{busy ? 'Starting' : 'Start Exit'}</Button>
          <Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
        </span>
        <dl className="flex flex-wrap gap-x-6 gap-y-1 text-[13px]">
          {costs.map(([k, v, why]) => <div key={k} title={why} className="flex gap-2"><dt className="text-fg-3">{k}</dt><dd className="num">{size ? v : '-'}</dd></div>)}
        </dl>
        {error && !['sharePct', 'durationMin', 'limitPrice'].includes(error.field ?? '')
          ? <p role="alert" className="w-full text-[13px] text-ask-fg">{error.message}</p>
          : <p className="text-[12px] text-fg-3">{building ? 'It stops building first. ' : ''}A stop loss or take profit on the position stays on until it is flat.</p>}
      </div>
    </form>
  );
}
