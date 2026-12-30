'use client';

import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { bucket, groupLevels, groupSteps, usdCompact, type BookLevel, type MarketState, type QuoteTarget, type Side } from '@monday/core';
import { api } from '@/lib/api';
import { fmtPrice, fmtSize } from '@/lib/format';
import { venueName } from '@/lib/venue';
import { Tape } from './tape';
import { TERMINAL, Tabs, cx } from './ui';

interface Row {
  price: number;
  size: number;
  mine: boolean;
  cumUsd: number;
}

/** Mark Flume's resting quote in one side of the book, best price first. A level the feed already counts it in is not grown again. */
function ladder(levels: BookLevel[], mine: QuoteTarget | null, side: Side, n: number, onBook: boolean): Row[] {
  const rows = levels.map((l) => ({ price: l.price, size: l.size, mine: false, cumUsd: 0 }));
  if (mine) {
    const i = rows.findIndex((r) => (side === 'bid' ? r.price <= mine.price : r.price >= mine.price));
    if (i >= 0 && rows[i].price === mine.price) rows[i] = { ...rows[i], size: onBook ? rows[i].size : rows[i].size + mine.size, mine: true };
    else rows.splice(i < 0 ? rows.length : i, 0, { price: mine.price, size: mine.size, mine: true, cumUsd: 0 });
  }
  let acc = 0;
  for (const r of rows) r.cumUsd = acc += r.price * r.size;
  // Keep Flume's row visible even when it rests deeper than the rows we have room for.
  const at = rows.findIndex((r) => r.mine);
  return at >= n ? [...rows.slice(0, n - 1), rows[at]] : rows.slice(0, n);
}

// Three columns, nothing else: price, size, cumulative depth. The same rhythm on every row.
const COLS = 'grid grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,0.9fr)] items-center gap-2 px-2.5';

function Level({ r, side, max, m, ahead, tick, onPrice }: { r: Row; side: Side; max: number; m: MarketState; ahead: number | null; tick: number; onPrice?: (p: number) => void }) {
  return (
    <li
      className={cx(COLS, 'num relative @container h-[21px] text-[13px]', r.mine && 'flash bg-accent/14', onPrice && 'cursor-pointer hover:bg-raised-2')}
      onClick={onPrice ? () => onPrice(r.price) : undefined} title={onPrice ? 'Use this price' : undefined}
    >
      {/* Depth: a tint anchored to the right edge, behind the figures. */}
      <span aria-hidden className="absolute inset-y-px right-0" style={{ width: `${(r.cumUsd / max) * 100}%`, background: side === 'bid' ? 'var(--bid)' : 'var(--ask)', opacity: r.mine ? 0 : 0.13 }} />
      {/* Amber on the leading edge: this level is Flume's order. */}
      {r.mine && <span aria-hidden className="absolute inset-y-0 left-0 w-0.5 bg-accent" />}
      <span className={cx('relative flex items-center gap-1.5', side === 'bid' ? 'text-bid-fg' : 'text-ask-fg')}>
        {fmtPrice(r.price, { priceTick: tick })}
        {/* A narrow book (a phone, the landing's story) has no room for the word beside the price: just its initial. */}
        {r.mine && <span title="Flume's order" className="rounded-[2px] bg-accent px-1 text-[12px] font-semibold leading-[14px] tracking-wide text-accent-fg"><span className="hidden @[18rem]:inline">FLUME</span><span className="@[18rem]:hidden">F</span></span>}
      </span>
      <span className={cx('relative text-right', r.mine ? 'text-accent' : 'text-fg')}>{fmtSize(r.size, m.spec)}</span>
      {/* On Flume's row the useful number is not the depth but the queue: how much must trade before its order does. */}
      {r.mine && ahead != null
        ? <span className="relative flex justify-end whitespace-nowrap text-[12px] text-accent" title="Resting ahead of Flume's order in line at this side">{ahead < 1 ? '1st in line' : <>{usdCompact(ahead)}<span className="hidden whitespace-pre @[18rem]:inline"> ahead</span></>}</span>
        : <span className="relative text-right text-fg-3">{usdCompact(r.cumUsd)}</span>}
    </li>
  );
}

function Pulled({ side, m, now }: { side: Side; m: MarketState; now: number }) {
  const left = Math.max(0, Math.round((m.reflex!.until - now) / 1000));
  return (
    <li className="hatch num flex h-[21px] items-center justify-between border-y border-line-2 px-2.5 text-[12px]">
      <span className="font-medium text-accent">Flume&apos;s {side} pulled</span>
      <span className="text-fg-2">
        {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
      </span>
    </li>
  );
}

/**
 * `ownOnBook`: a live venue feed already shows Flume's order inside its level; a paper or simulated book does not.
 * `step`: group prices into buckets this wide (the market's tick by default). Flume's quote joins its bucket.
 * The live state carries only the top 12 levels, so a wider step reads the server's grouping of the whole book, every
 * second; until it arrives the top 12 are grouped here.
 */
/** `onPrice`: clicking a level hands its price to an order ticket (the Trade tab). */
export function OrderBook({ m, rows = 10, now = Date.now(), ownOnBook = false, step = m.spec.priceTick, onPrice }: { m: MarketState; rows?: number; now?: number; ownOnBook?: boolean; step?: number; onPrice?: (p: number) => void }) {
  const wide = step > m.spec.priceTick;
  const deep = useQuery({
    queryKey: ['book', m.sym, step, rows],
    queryFn: () => api<{ bids: BookLevel[]; asks: BookLevel[] }>(`/book?${new URLSearchParams({ market: m.sym, step: String(step), rows: String(rows) })}`),
    enabled: wide,
    refetchInterval: 1_000,
  });
  const book = wide && deep.data ? deep.data : m;
  const pulled = m.reflex?.action === 'pull' ? m.reflex.side : null;
  const side = (s: Side) => {
    const q = m.quotes[s];
    // The line that says a side is pulled takes one level's place, so the book keeps its height.
    return ladder(groupLevels(s === 'bid' ? book.bids : book.asks, step, s), q && { ...q, price: bucket(q.price, step, s) }, s, pulled === s ? rows - 1 : rows, ownOnBook);
  };
  const asks = side('ask');
  const bids = side('bid');
  const max = Math.max(asks.at(-1)?.cumUsd ?? 1, bids.at(-1)?.cumUsd ?? 1);
  const spreadBps = m.bestBid && m.bestAsk ? ((m.bestAsk - m.bestBid) / m.mark) * 1e4 : null;
  const spread = m.bestBid && m.bestAsk ? m.bestAsk - m.bestBid : null;

  return (
    <div className="select-none" role="table" aria-label={`${m.sym} order book with Flume's quotes highlighted`}>
      <div className={cx(COLS, 'label h-6')} role="row">
        <span>Price</span>
        <span className="text-right">Size {m.sym}</span>
        <span className="text-right">Total</span>
      </div>
      <ol aria-label="Asks">
        {/* Flume's row is keyed by price, so a requote remounts it and the flash plays. */}
        {[...asks].reverse().map((r) => <Level key={r.mine ? `mine-${r.price}` : r.price} r={r} side="ask" max={max} m={m} ahead={m.aheadUsd.ask} tick={step} onPrice={onPrice} />)}
        {pulled === 'ask' && <Pulled side="ask" m={m} now={now} />}
      </ol>
      {/* The spread row every terminal has: the mark, and the gap between the best bid and ask. */}
      <div className="flex h-7 items-center justify-between border-y border-line bg-raised px-2.5">
        <span className="num whitespace-nowrap text-[14px] font-semibold tracking-tight" title={`Mark price, what ${venueName()} values positions at. It can sit outside the best bid and ask.`}>
          {fmtPrice(m.mark, m.spec)} <span className="text-[12px] font-normal text-fg-3">mark</span>
        </span>
        {/* In basis points only: the column is too narrow for the gap in price as well, which the hint carries. */}
        <span className="num whitespace-nowrap text-[12px] text-fg-3" title={spread != null ? `Best ask less best bid: ${fmtPrice(spread, m.spec)}` : undefined}>
          {spread != null && spreadBps != null ? <>spread <span className="text-fg-2">{spreadBps.toFixed(spreadBps < 1 ? 2 : 1)} bps</span></> : 'no book'}
        </span>
      </div>
      <ol aria-label="Bids">
        {pulled === 'bid' && <Pulled side="bid" m={m} now={now} />}
        {bids.map((r) => <Level key={r.mine ? `mine-${r.price}` : r.price} r={r} side="bid" max={max} m={m} ahead={m.aheadUsd.bid} tick={step} onPrice={onPrice} />)}
      </ol>
    </div>
  );
}

/** True while the viewport matches `query`; false on the server. */
function useMedia(query: string) {
  return useSyncExternalStore(
    (cb) => {
      const mq = matchMedia(query);
      mq.addEventListener('change', cb);
      return () => mq.removeEventListener('change', cb);
    },
    () => matchMedia(query).matches,
    () => false,
  );
}

/** How many levels a side has room for: the body's height less the column heads (24px) and the spread row (28px), at 21px a level. */
function useRows(max: number) {
  const body = useRef<HTMLDivElement>(null);
  const [rows, setRows] = useState(max);
  useEffect(() => {
    const el = body.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRows(Math.max(4, Math.min(max, Math.floor((el.clientHeight - 52) / 42)))));
    ro.observe(el);
    return () => ro.disconnect();
  }, [max]);
  return [body, rows] as const;
}

/**
 * The book and the tape as the terminal grid's panels: side by side from 1536px and on a tablet's two columns, one
 * panel with two tabs where there is room for one (a phone, and 1280 to 1535px beside the chart).
 * The book shows as many levels as its height holds (12 a side at most, what the live state carries), so the spread
 * row always stays in view.
 */
export function BookPanels({ m, now, ownOnBook, onPrice }: { m: MarketState; now: number; ownOnBook?: boolean; onPrice?: (p: number) => void }) {
  const [side, setSide] = useState<'book' | 'trades'>('book');
  const [group, setGroup] = useState(0); // index into groupSteps: 0 is the tick. The step's position carries over between markets.
  const split = useMedia('(min-width: 1536px), (min-width: 768px) and (max-width: 1279.98px)');
  const [body, rows] = useRows(12);
  const steps = groupSteps(m.spec.priceTick);
  const book = split || side === 'book';
  return (
    <>
      <section className="panel h-[420px] md:h-[520px] desk:h-[400px] xl:col-start-2 xl:row-start-1 xl:h-auto">
        <header className={TERMINAL.head}>
          {split ? <h2 className={TERMINAL.title}>Order Book</h2> : <Tabs label="Book or trades" tabs={[['book', 'Order Book'], ['trades', 'Trades']]} value={side} onChange={setSide} />}
          {/* Price grouping: the market's tick and 10x, 100x, 1000x it. */}
          {book && (
            <select
              value={group} onChange={(e) => setGroup(Number(e.target.value))} aria-label="Group prices by" title="Group the book's prices into wider steps"
              className="num h-6 cursor-pointer rounded-sm border border-line-2 bg-raised px-1 text-[12px] text-fg hover:border-fg-3"
            >
              {steps.map((s, i) => <option key={s} value={i}>{s.toLocaleString('en-US', { maximumFractionDigits: 10 })}</option>)}
            </select>
          )}
        </header>
        <div ref={body} className="scroll min-h-0 flex-1">
          {book ? <OrderBook m={m} rows={rows} now={now} ownOnBook={ownOnBook} step={steps[group]} onPrice={onPrice} /> : <Tape m={m} limit={40} />}
        </div>
      </section>
      {split && (
        <section className="panel md:h-[520px] desk:h-[400px] xl:h-auto 2xl:col-start-3 2xl:row-start-1">
          <header className={TERMINAL.head}><h2 className={TERMINAL.title}>Trades</h2></header>
          <div className="scroll min-h-0 flex-1"><Tape m={m} limit={40} /></div>
        </section>
      )}
    </>
  );
}
