'use client';

import { CaretDownIcon } from '@phosphor-icons/react';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { VENUES, usdCompact, type DashboardState, type MarketState, type MarketSym } from '@monday/core';
import { useMarkets } from '@/lib/markets';
import { fmtPrice } from '@/lib/format';
import { useVenue, venueName } from '@/lib/venue';
import { CoinIcon, Tag, cx } from './ui';
import { VenueRow } from './venue-picker';

// The market strip every trading page shares, at the top of the chart card: the market picker, the ticker and the day's figures.

/** Market as agent state: held by hand (a TWAP may wait there to start), a running plan's, traded by the policy, dropped but still holding a position, or only watched. */
const agentTag = (x: MarketState, state: DashboardState) =>
  x.holder === 'hand' ? 'manual' : state.plans.some((p) => p.status !== 'done' && p.input.sym === x.sym) ? 'plan' : x.inPolicy ? 'trading' : x.holder === 'maker' ? 'exit' : 'off';
const pct = (n: number | null) => (n == null ? '-' : `${n >= 0 ? '+' : ''}${n.toFixed(2)}%`);
/** The strip's two lines, the same in every block on it, each text resting on the foot of its line: names over venues, the price over its change, labels over their figures. */
const ROWS = 'grid grid-rows-[20px_16px] content-center items-end gap-y-1';
const PICK_COLS = 'grid grid-cols-[minmax(0,1.3fr)_1fr_0.8fr] items-center gap-x-3 sm:grid-cols-[minmax(0,1.3fr)_1fr_0.8fr_0.8fr_0.9fr_0.9fr]';

/**
 * What the page trades and where: one button that names the market and its venue, and a menu with the venues side by side
 * over that venue's markets (price, change, funding, volume, interest).
 */
export function MarketPicker({ state, sym, onPick, footer = 'Pick a market to watch it. The market maker trades only the markets in its settings.' }: { state: DashboardState; sym: MarketSym; onPick: (s: MarketSym) => void; footer?: string }) {
  const menu = useRef<HTMLDetailsElement>(null);
  // Closes on a click elsewhere or Escape, like the chart's indicator menu.
  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (menu.current?.open && !menu.current.contains(e.target as Node)) menu.current.open = false;
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, []);
  const venue = useVenue();
  const [q, setQ] = useState('');
  const all = useMarkets().data ?? [];
  const want = q.trim().toUpperCase();
  const match = (s: string) => !want || s.toUpperCase().includes(want);
  // The markets in play first (full figures), then every other one the venue lists (mark, funding, interest), by interest.
  const inPlay = (Object.keys(state.markets) as MarketSym[]).filter(match);
  const rest = all.filter((r) => !state.markets[r.sym] && match(r.sym)).sort((a, b) => (b.openInterestUsd ?? 0) - (a.openInterestUsd ?? 0)).slice(0, 150);
  return (
    <details ref={menu} onKeyDown={(e) => e.key === 'Escape' && menu.current && (menu.current.open = false)} className="group/pick relative order-1 flex-none">
      <summary aria-label={`${sym} on ${VENUES[venue].name}. Change market or venue`} title="Change the market or the venue" className="flex h-14 cursor-pointer list-none items-center gap-2.5 rounded-tl-[7px] border-r border-line bg-raised px-3 transition-colors duration-150 hover:bg-raised-2 group-open/pick:bg-raised [&::-webkit-details-marker]:hidden">
        <CoinIcon sym={sym} className="size-7" />
        <span className={cx(ROWS, 'justify-items-start whitespace-nowrap leading-none')}>
          <span className="flex items-baseline gap-1.5 text-[16px] font-semibold leading-none tracking-tight">{sym}<span className="text-[12px] font-normal tracking-normal text-fg-3">PERP</span></span>
          <span className="text-[13px] font-medium text-fg-2">{VENUES[venue].name}</span>
        </span>
        <CaretDownIcon size={14} weight="bold" className="ml-1 flex-none text-fg-2 transition-transform duration-150 group-open/pick:rotate-180" aria-hidden />
      </summary>
      {/* Joined to the button: flush with the card's edge, no gap, square where they meet. */}
      <div className="absolute -left-px top-full z-20 w-[calc(100vw-1rem)] max-w-[40rem] rounded-b-[7px] border border-line-2 bg-raised shadow-lg">
        <div className="flex items-center justify-between border-b border-line-2">
          <VenueRow look="tabs" sym={sym} />
          <Link href="/app/account/venues" className="flex-none px-3 text-[12px] text-fg-3 hover:text-fg max-sm:hidden">All Venues</Link>
        </div>
        <div className="px-2 pb-1 pt-2">
          <input
            value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${all.length || ''} markets`} aria-label="Search markets"
            className="h-8 w-full rounded-sm border border-line-2 bg-canvas px-2 text-[13px] outline-none focus:border-accent" spellCheck={false} autoComplete="off"
          />
        </div>
        <div className="max-h-[60vh] overflow-y-auto">
        <div className={cx(PICK_COLS, 'label h-7 whitespace-nowrap px-3 [&>span:not(:first-child)]:text-right')}>
          <span>Market</span><span>Last Price</span><span>24h Change</span>
          <span className="hidden sm:block">Funding</span><span className="hidden sm:block">24h Volume</span><span className="hidden sm:block">Open Interest</span>
        </div>
        {inPlay.map((s) => {
          const r = state.markets[s];
          if (!r) return null;
          const t = agentTag(r, state);
          const c = r.day.changePct;
          return (
            <button
              key={s} aria-current={s === sym}
              onClick={() => { onPick(s); if (menu.current) menu.current.open = false; }}
              className={cx(PICK_COLS, 'num h-8 w-full px-3 text-left text-[13px] hover:bg-raised-2 [&>span:not(:first-child)]:text-right', s === sym && 'bg-raised-2')}
            >
              <span className="flex items-center gap-1.5 font-sans">
                <CoinIcon sym={s} /><span className="font-semibold">{s}</span>
                {(t === 'exit' || t === 'plan' || t === 'manual') && <Tag tone={t === 'exit' ? 'warn' : t === 'manual' ? 'accent' : 'neutral'}>{t}</Tag>}
              </span>
              <span>{fmtPrice(r.mark, r.spec)}</span>
              <span className={c == null ? 'text-fg-3' : c >= 0 ? 'text-bid-fg' : 'text-ask-fg'}>{pct(c)}</span>
              <span className={cx('hidden sm:block', signTone(fundingPct(r.fundingRate)))}>{fundingPct(r.fundingRate)}</span>
              <span className="hidden sm:block">{r.day.volumeUsd == null ? '-' : usdCompact(r.day.volumeUsd)}</span>
              <span className="hidden sm:block">{r.openInterestUsd > 0 ? usdCompact(r.openInterestUsd) : '-'}</span>
            </button>
          );
        })}
        {rest.map((r) => (
          <button
            key={r.sym}
            onClick={() => { onPick(r.sym); setQ(''); if (menu.current) menu.current.open = false; }}
            className={cx(PICK_COLS, 'num h-8 w-full px-3 text-left text-[13px] hover:bg-raised-2 [&>span:not(:first-child)]:text-right')}
          >
            <span className="flex items-center gap-1.5 font-sans"><CoinIcon sym={r.sym} /><span className="font-semibold">{r.sym}</span><span className="text-fg-3">PERP</span></span>
            <span>{r.mark == null ? '-' : r.mark.toLocaleString('en-US', { maximumSignificantDigits: 6 })}</span>
            <span className="text-fg-3">-</span>
            <span className={cx('hidden sm:block', r.fundingRate == null ? 'text-fg-3' : signTone(fundingPct(r.fundingRate)))}>{r.fundingRate == null ? '-' : fundingPct(r.fundingRate)}</span>
            <span className="hidden text-fg-3 sm:block">-</span>
            <span className="hidden sm:block">{r.openInterestUsd ? usdCompact(r.openInterestUsd) : '-'}</span>
          </button>
        ))}
        {want && !inPlay.length && !rest.length && <p className="px-3 py-2 text-[13px] text-fg-3">No market named like that on {venueName()}.</p>}
        </div>
        <p className="mt-1 border-t border-line px-3 py-2 text-[12px] text-fg-3">{footer}</p>
      </div>
    </details>
  );
}

/** Green when a figure as shown is above zero, red below; one that shows as zero (0.0000%, -0.0) stays plain. */
const signTone = (shown: string) => (!/[1-9]/.test(shown) ? 'text-fg' : shown.startsWith('-') ? 'text-ask-fg' : 'text-bid-fg');
const fundingPct = (rate: number) => `${(rate * 100).toFixed(4)}%`;

/** The mark, coloured by its last move like every exchange ticker, with the 24-hour change under it. */
export function Ticker({ m }: { m: MarketState }) {
  // The previous print, kept across renders the way React documents for values derived from the last render.
  const [last, setLast] = useState({ sym: m.sym, p: m.mark, dir: 0 });
  if (last.sym !== m.sym || last.p !== m.mark) setLast({ sym: m.sym, p: m.mark, dir: last.sym !== m.sym ? 0 : m.mark > last.p ? 1 : -1 });
  const chg = m.day.changePct;
  const abs = chg == null ? null : (m.mark * chg) / (100 + chg);
  return (
    <div title={`Mark price: what ${venueName()} values positions at, coloured by its last move. Oracle ${fmtPrice(m.oracle, m.spec)}.`} className={cx(ROWS, 'order-2 flex-none cursor-help pl-3 pr-2 sm:pr-4')}>
      <span className={cx('num text-[19px] font-medium leading-none tracking-tight transition-colors duration-300', last.dir > 0 ? 'text-bid-fg' : last.dir < 0 ? 'text-ask-fg' : 'text-fg')}>
        {fmtPrice(m.mark, m.spec)}
      </span>
      <span className={cx('num whitespace-nowrap text-[13px] leading-none', chg == null ? 'text-fg-3' : chg >= 0 ? 'text-bid-fg' : 'text-ask-fg')}>
        {chg == null || abs == null ? '24h n/a' : <>{abs >= 0 ? '+' : '-'}{fmtPrice(Math.abs(abs), m.spec)}<span className="ml-2">{pct(chg)}</span></>}
      </span>
    </div>
  );
}

/** One figure on the strip: a quiet label with its explanation on hover, the value under it, all on one baseline. */
function Cell({ k, hint, children, className }: { k: string; hint: string; children: React.ReactNode; className?: string }) {
  return (
    <div title={hint} className={cx(ROWS, 'flex-none cursor-help', className)}>
      <dt className="whitespace-nowrap text-[12px] leading-none text-fg-3">{k}</dt>
      <dd className="num relative flex items-center gap-1.5 whitespace-nowrap text-[13px] leading-none text-fg">{children}</dd>
    </div>
  );
}

/**
 * The figures a trader reads off the strip, for the selected market. The spread is in the order book's middle row, so
 * it is not here. Below 1280px they take a second row of their own, which scrolls sideways if it must. From 1280px
 * they share the row, and where the chart card is too narrow for all five they step aside one by one, funding last: the
 * market's menu lists them for every market.
 */
export function Stats({ m }: { m: MarketState }) {
  const { high, low } = m.day;
  const at = high != null && low != null && high > low ? Math.min(1, Math.max(0, (m.mark - low) / (high - low))) : null;
  return (
    <div className="no-bar @container order-4 flex w-full min-w-0 items-stretch overflow-x-auto border-t border-line xl:order-3 xl:w-auto xl:flex-1 xl:border-t-0">
      <dl className="flex flex-none items-center gap-x-5 px-3 py-2 xl:py-0 xl:pl-1">
        <Cell k="Oracle" className="xl:@max-[30.5rem]:hidden" hint="The price from an outside source. Stops and liquidations follow it.">{fmtPrice(m.oracle, m.spec)}</Cell>
        {/* Low to high as one figure, the mark's place between them on a hairline under it. */}
        <Cell k="24h Range" className="xl:@max-[26rem]:hidden" hint="The lowest (red) and highest (green) price in the last 24 hours, and where the mark sits between them.">
          {at == null ? '-' : (
            <>
              <span className="text-ask-fg">{fmtPrice(low!, m.spec)}</span><span className="text-fg-3">–</span><span className="text-bid-fg">{fmtPrice(high!, m.spec)}</span>
              <span aria-hidden className="absolute inset-x-0 -bottom-[5px] h-px bg-line-2">
                <span className="absolute -top-0.5 h-[5px] w-0.5 -translate-x-1/2 rounded-full bg-fg transition-[left] duration-500" style={{ left: `${at * 100}%` }} />
              </span>
            </>
          )}
        </Cell>
        <Cell k="24h Volume" className="xl:@max-[10.25rem]:hidden" hint={`Notional traded on ${venueName()} in the last 24 hours. The simulator reports none.`}>{m.day.volumeUsd == null ? '-' : usdCompact(m.day.volumeUsd)}</Cell>
        <Cell k="Open Interest" className="xl:@max-[16.5rem]:hidden" hint="Notional of all open positions in this market.">{m.openInterestUsd > 0 ? usdCompact(m.openInterestUsd) : '-'}</Cell>
        <Cell k="Funding" hint={`A periodic payment between longs and shorts, per funding interval as ${venueName()} shows it. Positive means longs pay shorts.`}>
          <span className={signTone(fundingPct(m.fundingRate))}>{fundingPct(m.fundingRate)}</span>
        </Cell>
      </dl>
    </div>
  );
}

