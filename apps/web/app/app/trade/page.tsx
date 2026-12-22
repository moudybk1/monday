'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { MARKETS, SCALE_RULES, exitOf, scaleLadder, unstarted, type DashboardState, type ManualKind, type ManualOrderView, type MarketState, type MarketSym, type Side } from '@monday/core';
import { AccountCard, tone } from '@/components/agent';
import { leverageOf } from '@/components/blotter';
import { BookPanels } from '@/components/book';
import { MarketPicker, Stats, Ticker } from '@/components/market-strip';
import { ConnectPrompt } from '@/components/connect-prompt';
import { PlanButton, usePlanActions } from '@/components/plans';
import { HUE, levTone } from '@/components/policy-form';
import { PriceChart, type ChartLevel } from '@/components/price-chart';
import { StatusBar } from '@/components/status-bar';
import { ExitForm } from '@/components/twap-exit';
import { VenueCosts, slipHere, slipText, useBooks } from '@/components/venue-costs';
import { Button, CoinIcon, INPUT, Info, Notice, SymButton, TERMINAL, Tabs, Tag, TerminalSkeleton, cx } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtPrice, fmtSigned, fmtSize, fmtTime, fmtUsd } from '@/lib/format';
import { useLive } from '@/lib/live';
import { useAppConfig, useMe } from '@/lib/wallet';
import { venueName } from '@/lib/venue';

// Trading by hand, on the Terminal's own grid (TERMINAL in ui.tsx): the chart with the market strip as its head, the
// book and the tape beside it, positions, orders and history under them, the account and the order ticket in the right
// column. Markets the market maker or a running plan holds are theirs: the ticket shows them but will not trade them. A
// TWAP that waits for its start holds nothing yet.

const HEAD = 'label sticky top-0 z-[1] h-6 bg-canvas text-left [&>th]:font-normal';
type Tab = 'positions' | 'orders' | 'history';

const takenOf = (state: DashboardState): Partial<Record<MarketSym, 'maker' | 'plan'>> => {
  const out: Partial<Record<MarketSym, 'maker' | 'plan'>> = {};
  if (state.status === 'quoting') for (const s of state.policy.markets) out[s] = 'maker';
  for (const p of state.plans) if (p.status !== 'done' && !unstarted(p)) out[p.input.sym] = 'plan';
  return out;
};

/** Signed in without a key on this venue yet: its key form first. */
export default function Trade() {
  const me = useMe().data;
  if (me && !me.hasKey) return <ConnectPrompt next="/app/trade" what="trade by hand" />;
  return <TradeView />;
}

function TradeView() {
  const qc = useQueryClient();
  const me = useMe();
  const { state, connected } = useLive('auth', () => void qc.invalidateQueries({ queryKey: ['me'] }), me.data?.wallet);
  const cfg = useAppConfig().data;
  const [picked, setPicked] = useState<MarketSym>('BTC');
  const [tab, setTab] = useState<Tab>('positions');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // A price clicked in the book, or a side tapped on the phone's Buy / Sell bar: handed to the ticket (n re-fires it).
  const [handoff, setHandoff] = useState<TicketPick>({ n: 0 });
  // Phones: the ticket is a sheet over the page, opened from the bar at the foot.
  const [sheet, setSheet] = useState(false);

  useEffect(() => {
    const m = new URLSearchParams(location.search).get('m');
    if (m && (MARKETS as readonly string[]).includes(m)) setPicked(m as MarketSym);
  }, []);
  // Nothing else may have opened the trading connection yet (no market maker, no plan): open it for the balance.
  useEffect(() => {
    api('/connect', { method: 'POST' }).catch((e) => setError(e instanceof Error ? e.message.split('\n')[0] : 'Could not reach the exchange.'));
  }, []);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), 4_000);
    return () => clearTimeout(t);
  }, [notice]);

  if (!state) return <TerminalSkeleton />;
  const shown = Object.keys(state.markets) as MarketSym[];
  const sym = shown.includes(picked) ? picked : shown[0];
  const m = state.markets[sym];
  const taken = takenOf(state);
  // Close All covers a position being closed in slices too, unless a TWAP built it.
  const byHand = (s: MarketSym) => !taken[s] || state.plans.some((p) => p.status !== 'done' && p.input.sym === s && exitOf(p.input)?.plan === null);
  const pick = (s: MarketSym) => {
    setPicked(s);
    const q = new URLSearchParams(location.search);
    q.set('m', s);
    history.replaceState(null, '', `?${q}`);
  };
  const run = async (id: string, path: string, body?: unknown, done?: string) => {
    setBusy(id);
    setError(null);
    try {
      await api(path, { method: 'POST', body });
      if (done) setNotice(done);
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message.split('\n')[0] : 'Request failed.');
      return false;
    } finally {
      setBusy(null);
    }
  };

  const positions = shown.map((s) => state.markets[s]!).filter((x) => x && Math.abs(x.position.notionalUsd) >= 0.5);
  const orders = state.manual.orders;
  const TABS: [Tab, string, number | null][] = [['positions', 'Positions', positions.length], ['orders', 'Open Orders', orders.length], ['history', 'Trade History', state.manual.fills.length]];
  const levels: ChartLevel[] = orders.filter((o) => o.sym === sym).map((o) => ({
    price: (o.triggerPrice ?? o.price)!, tone: o.role === 'tp' ? 'bid' : o.role === 'sl' ? 'ask' : 'accent',
    label: o.role === 'tp' ? 'TP' : o.role === 'sl' ? 'SL' : `${o.side === 'bid' ? 'Buy' : 'Sell'} ${o.kind === 'stop' ? 'stop' : 'limit'}`,
  }));
  if (m && m.position.size !== 0) levels.push({ price: m.position.entryPrice, tone: 'accent', label: 'Entry' });

  return (
    <div className={cx(TERMINAL.page, 'pb-16 md:pb-2')}>
      <div className="grid flex-none gap-2 empty:hidden">
        {error && <Notice tone="warn">{error}</Notice>}
        {notice && <Notice>{notice}</Notice>}
        {!connected && <Notice tone="warn">Live connection lost. Reconnecting.</Notice>}
        {state.status === 'killed' && state.closing && <Notice tone="ask">A kill is still closing positions. Wait until it is done before trading by hand.</Notice>}
      </div>

      {m ? (
        <div className={cx(TERMINAL.grid, TERMINAL.cols)}>
          <section className={TERMINAL.chart}>
            <div className={TERMINAL.strip}>
              <MarketPicker state={state} sym={sym} onPick={pick} footer="Pick a market to trade it by hand. Markets the market maker or a plan holds stay theirs." />
              <Ticker m={m} />
              <Stats m={m} />
            </div>
            <PriceChart sym={sym} m={m} fills={state.manual.fills} now={state.at} levels={levels} className="min-h-0 flex-1 rounded-t-none rounded-b-[7px] border-0" />
          </section>

          <section className={TERMINAL.blotter}>
            <header className={TERMINAL.head}>
              <Tabs label="Blotter" tabs={TABS} value={tab} onChange={setTab} />
              <div className="flex flex-none items-center gap-1.5 pl-2">
                {tab === 'positions' && positions.some((x) => byHand(x.sym)) && (
                  <Button size="xs" variant="danger" disabled={busy !== null} onClick={() => { if (confirm('Close every position you trade by hand at the market?')) void run('close-all', '/manual/close-all', undefined, 'Closing every hand-traded position.'); }}>
                    {busy === 'close-all' ? 'Closing' : 'Close All'}
                  </Button>
                )}
                {tab === 'orders' && orders.length > 0 && (
                  <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => void run('cancel-all', '/manual/orders/cancel-all', undefined, 'Orders cancelled.')}>
                    {busy === 'cancel-all' ? 'Cancelling' : 'Cancel All'}
                  </Button>
                )}
              </div>
            </header>
            <div className="scroll min-h-0 flex-1">
              {tab === 'positions' && <PositionsTable state={state} rows={positions} taken={taken} busy={busy} onPick={pick} run={run} onError={setError} />}
              {tab === 'orders' && <OrdersTable state={state} orders={orders} busy={busy} onPick={pick} run={run} />}
              {tab === 'history' && <HistoryTable state={state} onPick={pick} />}
            </div>
          </section>

          <BookPanels m={m} now={state.at} onPrice={(p) => { setHandoff((x) => ({ n: x.n + 1, price: p })); setSheet(true); }} />

          <div className={cx('flex flex-col gap-2 md:col-span-2 desk:col-span-1 xl:min-h-0', TERMINAL.side)}>
            <AccountCard state={state} aside={<Info align="right">Hand-placed orders count toward your account&apos;s equity and daily loss limit, and a Kill closes them too. They stay out of the market maker&apos;s and plans&apos; results.</Info>} />
            {sheet && <button type="button" aria-label="Close order ticket" onClick={() => setSheet(false)} className="fixed inset-0 z-30 bg-black/50 md:hidden" />}
            <Ticket key={sym} state={state} m={m} taken={taken[sym]} pick={handoff} sheet={sheet} onClose={() => setSheet(false)} onDone={(t) => { setNotice(t); setSheet(false); }} onError={setError} />
            {/* Phones: Buy and Sell always in reach at the foot of the screen, as on every exchange app. */}
            {!sheet && (
              <div className="fixed inset-x-0 bottom-0 z-20 grid grid-cols-2 gap-2 border-t border-line bg-canvas/95 p-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur md:hidden">
                <button type="button" onClick={() => { setHandoff((x) => ({ n: x.n + 1, side: 'bid' })); setSheet(true); }} className="h-11 rounded-sm bg-bid text-[15px] font-semibold text-white">Buy / Long</button>
                <button type="button" onClick={() => { setHandoff((x) => ({ n: x.n + 1, side: 'ask' })); setSheet(true); }} className="h-11 rounded-sm bg-ask text-[15px] font-semibold text-white">Sell / Short</button>
              </div>
            )}
          </div>
        </div>
      ) : (
        <Notice>Waiting for market data.</Notice>
      )}

      <StatusBar state={state} sim={Boolean(cfg?.sim)} paper={Boolean(cfg?.paper)} connected={connected} />
    </div>
  );
}

// ---- the order ticket ----

const pctFrom = (from: number, to: number, long: boolean) => ((to / from - 1) * 100) * (long ? 1 : -1);
const num = (s: string) => (s.trim() === '' ? NaN : Number(s));
/** The ticket's order types: the three the venue takes, and a scale order, a ladder of limits placed at once. */
type TicketKind = ManualKind | 'scale';
const KINDS: [TicketKind, string][] = [['market', 'Market'], ['limit', 'Limit'], ['stop', 'Stop Market'], ['scale', 'Scale']];
/** The app's slider: its track filled to the thumb. */
const fill = (v: number, min: number, max: number, tone?: string) => ({ '--p': max > min ? (v - min) / (max - min) : 0, ...(tone && { '--tone': tone }) }) as CSSProperties;
/** Quick sizes in dollars of order value, besides the shares of what is free. */
const QUICK_USD = [100, 250, 1_000, 2_500];
const quickUsd = (v: number) => (v >= 1_000 ? `$${v / 1_000}K` : `$${v}`);
const skewWords = (v: number, lo: string, hi: string) => (v === 0 ? 'Even' : `${v > 0 ? hi : lo} ${Math.round(Math.abs(v) * 100)}%`);
const decimalsOf = (step: number) => Math.max(0, Math.min(10, Math.ceil(-Math.log10(step) - 1e-9)));

type TicketPick = { n: number; price?: number; side?: Side };

function Ticket({ state, m, taken, pick, sheet, onClose, onDone, onError }: { state: DashboardState; m: MarketState; taken?: 'maker' | 'plan'; pick: TicketPick; sheet: boolean; onClose: () => void; onDone: (s: string) => void; onError: (s: string | null) => void }) {
  const [kind, setKind] = useState<TicketKind>('market');
  const [fromStr, setFrom] = useState('');
  const [toStr, setTo] = useState('');
  const [count, setCount] = useState('5');
  const [priceSkew, setPriceSkew] = useState(0);
  const [sizeSkew, setSizeSkew] = useState(0);
  const [side, setSide] = useState<Side>('bid');
  const [priceStr, setPrice] = useState('');
  const [triggerStr, setTrigger] = useState('');
  const [sizeStr, setSize] = useState('');
  const [unit, setUnit] = useState<'usd' | 'coin'>('usd');
  const [leverage, setLeverage] = useState(() => Math.min(5, m.spec.maxLeverage));
  const [tif, setTif] = useState<'post' | 'ioc'>('post');
  const [reduceOnly, setReduceOnly] = useState(false);
  const [withTpSl, setWithTpSl] = useState(false);
  const [tpStr, setTp] = useState('');
  const [slStr, setSl] = useState('');
  const [sending, setSending] = useState(false);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const filled = useRef(false);

  const long = side === 'bid';
  const pd = decimalsOf(m.spec.priceTick);
  const touch = (long ? m.bestAsk : m.bestBid) ?? m.mark;
  // A fresh limit ticket starts at the best price on its own side of the book, where it rests at the front.
  useEffect(() => {
    if (kind === 'limit' && !filled.current) {
      filled.current = true;
      setPrice(((long ? m.bestBid : m.bestAsk) ?? m.mark).toFixed(pd));
    }
    // A fresh scale ladder runs from the best price on its side to 1% further from the market.
    if (kind === 'scale' && !filled.current) {
      filled.current = true;
      const near = (long ? m.bestBid : m.bestAsk) ?? m.mark;
      setFrom(near.toFixed(pd));
      setTo((near * (long ? 0.99 : 1.01)).toFixed(pd));
    }
  }, [kind, long, m.bestAsk, m.bestBid, m.mark, pd]);

  // A price from the book makes this a limit at that price; a side from the phone's bar picks the side.
  useEffect(() => {
    if (!pick.n) return;
    if (pick.side) setSide(pick.side);
    if (pick.price != null) {
      filled.current = true;
      setKind((k) => (k === 'stop' || k === 'scale' ? k : 'limit'));
      if (kind === 'stop') setTrigger(pick.price.toFixed(pd));
      else if (kind === 'scale') setFrom(pick.price.toFixed(pd));
      else setPrice(pick.price.toFixed(pd));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick.n]);

  const from = num(fromStr), to = num(toStr);
  // A ladder's dollars convert to size at its middle price.
  const price = kind === 'limit' ? num(priceStr) : kind === 'stop' ? num(triggerStr) : kind === 'scale' ? (from + to) / 2 : touch;
  const sizeIn = num(sizeStr);
  const size = !(sizeIn > 0) || !(price > 0) ? 0 : unit === 'usd' ? sizeIn / price : sizeIn;
  const steps = Math.floor(size / m.spec.sizeStep + 1e-9);
  const sizeRounded = steps * m.spec.sizeStep;
  const notional = sizeRounded * (price || 0);
  const books = useBooks(m.sym, kind === 'market' && notional > 0);
  const slip = slipHere(books, notional, long);
  const free = state.manual.freeUsd;
  const pos = m.position.size;
  const closing = pos !== 0 && (pos > 0) !== long ? Math.min(Math.abs(pos), sizeRounded) : 0;
  const margin = reduceOnly ? 0 : ((sizeRounded - closing) * (price || 0)) / leverage;
  const maker = (kind === 'limit' && tif === 'post') || kind === 'scale';
  const feeBps = maker ? m.spec.makerFeeBps : m.spec.takerFeeBps;
  const ladder = kind === 'scale' && from > 0 && to > 0 && steps > 0 ? scaleLadder({ count: num(count), from, to, priceSkew, sizeSkew, size: sizeRounded }, m.spec) : [];
  const maxUsd = free * leverage + (pos !== 0 && (pos > 0) !== long ? Math.abs(pos) * (price || m.mark) : 0);
  const tp = num(tpStr), sl = num(slStr);
  // Where the new position would be liquidated, roughly: its margin (1/leverage) used up down to the venue's maintenance
  // margin (1/maintLeverage). Only for an order that opens or adds to a position from flat or on the same side.
  const maint = m.spec.maintLeverage ?? m.spec.maxLeverage * 2;
  const opensOnly = !reduceOnly && (pos === 0 || (pos > 0) === long);
  const liq = opensOnly && price > 0 && notional > 0 ? price * (long ? 1 - 1 / leverage + 1 / maint : 1 + 1 / leverage - 1 / maint) : null;

  /** Size for `usd` of order value; L1 is what rests at the best price on the other side, the most a market order takes at one price. */
  const setUsd = (usd: number) => setSize(unit === 'usd' ? usd.toFixed(2) : (Math.floor(usd / (price || m.mark) / m.spec.sizeStep) * m.spec.sizeStep).toFixed(decimalsOf(m.spec.sizeStep)));
  const l1 = (long ? m.asks[0] : m.bids[0]) ?? null;
  const setPct = (p: number) => {
    const usd = reduceOnly ? Math.abs(pos) * (price || m.mark) * p : maxUsd * p;
    if (!(usd > 0)) return setSize('');
    setSize(unit === 'usd' ? (Math.floor(usd * 100) / 100).toFixed(2) : (Math.floor(usd / (price || m.mark) / m.spec.sizeStep) * m.spec.sizeStep).toFixed(decimalsOf(m.spec.sizeStep)));
  };
  const flipUnit = () => {
    if (sizeIn > 0 && price > 0) setSize(unit === 'usd' ? sizeRounded.toFixed(decimalsOf(m.spec.sizeStep)) : (sizeIn * price).toFixed(2));
    setUnit(unit === 'usd' ? 'coin' : 'usd');
  };

  const submit = async () => {
    onError(null);
    setFieldError(null);
    if (!(steps > 0)) return setFieldError(`Size is under one ${m.sym} step (${m.spec.sizeStep}).`);
    setSending(true);
    try {
      if (kind === 'scale') {
        const placed = await api<ManualOrderView[]>('/manual/scale', {
          method: 'POST', body: { sym: m.sym, side, size: sizeRounded, leverage, from, to, count: num(count), priceSkew, sizeSkew, reduceOnly: reduceOnly || undefined },
        });
        onDone(`${placed.length} ${long ? 'buy' : 'sell'} limits placed for ${fmtSize(sizeRounded, m.spec)} ${m.sym}, ${fmtPrice(from, m.spec)} to ${fmtPrice(to, m.spec)}.`);
        setSize('');
        return;
      }
      const placed = await api<ManualOrderView[]>('/manual/orders', {
        method: 'POST',
        body: {
          sym: m.sym, side, kind, size: sizeRounded, leverage, reduceOnly: reduceOnly || undefined,
          price: kind === 'limit' ? price : undefined, tif: kind === 'limit' ? tif : undefined, triggerPrice: kind === 'stop' ? price : undefined,
          tpPrice: kind === 'market' && withTpSl && tp > 0 ? tp : undefined, slPrice: kind === 'market' && withTpSl && sl > 0 ? sl : undefined,
        },
      });
      const what = `${long ? 'Buy' : 'Sell'} ${fmtSize(sizeRounded, m.spec)} ${m.sym}`;
      onDone(kind === 'market' ? `${what} sent at the market.${placed.length ? ` ${placed.length} protective order${placed.length > 1 ? 's' : ''} resting.` : ''}` : placed.length ? `${what} placed.` : `${what} sent; nothing left resting.`);
      setSize('');
    } catch (e) {
      setFieldError(e instanceof Error ? e.message.split('\n')[0] : 'Order failed.');
    } finally {
      setSending(false);
    }
  };

  const blocked = taken ? `${m.sym} is traded by ${taken === 'maker' ? 'the market maker' : 'a running plan'}. Stop it first, or pick another market.` : null;
  const label = 'flex items-center justify-between text-[12px] text-fg-3';

  return (
    <section className={cx(
      'panel xl:flex-1',
      // Phones: a sheet from the foot of the screen while open, out of the page while closed.
      sheet ? 'max-md:fixed max-md:inset-x-0 max-md:bottom-0 max-md:z-40 max-md:max-h-[88dvh] max-md:rounded-b-none max-md:rounded-t-xl max-md:shadow-2xl' : 'max-md:hidden',
    )}>
      <div className="flex items-center justify-between border-b border-line px-3 py-2 md:hidden">
        <span className="text-[14px] font-semibold">{m.sym} Order</span>
        <button type="button" onClick={onClose} className="text-[13px] text-fg-2 hover:text-fg">Close</button>
      </div>
      <header className={TERMINAL.head}>
        <Tabs label="Order type" tabs={KINDS} value={kind} onChange={(k) => { setKind(k); setFieldError(null); if (k === 'scale') filled.current = false; }} />
      </header>
      <div className="scroll flex min-h-0 flex-1 flex-col gap-3 p-3 short:gap-2 short:py-2">

        <div className="grid grid-cols-2 gap-1 rounded-sm bg-raised p-0.5">
          {(['bid', 'ask'] as const).map((s) => (
            <button key={s} type="button" aria-pressed={side === s} onClick={() => { setSide(s); filled.current = false; }} className={cx('h-8 rounded-sm text-[14px] font-semibold transition-colors', side === s ? (s === 'bid' ? 'bg-bid text-white' : 'bg-ask text-white') : 'text-fg-2 hover:text-fg')}>
              {s === 'bid' ? 'Buy / Long' : 'Sell / Short'}
            </button>
          ))}
        </div>

        <dl className="num grid gap-1 text-[12px]">
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Available to Trade</dt><dd>{fmtUsd(free)}</dd></div>
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Current Position</dt><dd className={pos > 0 ? 'text-bid-fg' : pos < 0 ? 'text-ask-fg' : undefined}>{pos === 0 ? '-' : `${fmtSize(pos, m.spec)} ${m.sym}`}</dd></div>
        </dl>

        {kind === 'limit' && (
          <label className="grid gap-1">
            <span className={label}>Price (USD)<button type="button" className="text-accent hover:underline" onClick={() => setPrice((m.mid ?? m.mark).toFixed(pd))}>Mid</button></span>
            <input className={cx(INPUT, 'num')} inputMode="decimal" value={priceStr} onChange={(e) => setPrice(e.target.value)} />
          </label>
        )}
        {kind === 'stop' && (
          <label className="grid gap-1">
            <span className={label}>Trigger Price (USD)<span>mark {fmtPrice(m.mark, m.spec)}</span></span>
            <input className={cx(INPUT, 'num')} inputMode="decimal" placeholder={long ? 'above the mark' : 'below the mark'} value={triggerStr} onChange={(e) => setTrigger(e.target.value)} />
          </label>
        )}

        {kind === 'scale' && (
          <div className="grid gap-2">
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1">
                <span className={label}>From (USD)</span>
                <input className={cx(INPUT, 'num')} inputMode="decimal" value={fromStr} onChange={(e) => setFrom(e.target.value)} />
              </label>
              <label className="grid gap-1">
                <span className={label}>To (USD){from > 0 && to > 0 && <span className="num">{pctFrom(from, to, !long).toFixed(2)}%</span>}</span>
                <input className={cx(INPUT, 'num')} inputMode="decimal" value={toStr} onChange={(e) => setTo(e.target.value)} />
              </label>
            </div>
            <label className="grid gap-1">
              <span className={label}>Orders<span>{SCALE_RULES.minCount} to {SCALE_RULES.maxCount}</span></span>
              <input className={cx(INPUT, 'num')} type="number" min={SCALE_RULES.minCount} max={SCALE_RULES.maxCount} step={1} value={count} onChange={(e) => setCount(e.target.value)} />
            </label>
            <label className="grid gap-1">
              <span className={label}>Price Spacing<span className="num text-fg">{skewWords(priceSkew, 'Near From', 'Near To')}</span></span>
              <input type="range" min={-1} max={1} step={0.25} value={priceSkew} onChange={(e) => setPriceSkew(Number(e.target.value))} className="range w-full" style={fill(priceSkew, -1, 1)} />
            </label>
            <label className="grid gap-1">
              <span className={label}>Size Spread<span className="num text-fg">{skewWords(sizeSkew, 'Middle', 'Ends')}</span></span>
              <input type="range" min={-1} max={1} step={0.25} value={sizeSkew} onChange={(e) => setSizeSkew(Number(e.target.value))} className="range w-full" style={fill(sizeSkew, -1, 1)} />
            </label>
          </div>
        )}

        <label className="grid gap-1">
          <span className={label}>{kind === 'scale' ? 'Total Size' : 'Size'}<button type="button" onClick={flipUnit} className="text-accent hover:underline">{unit === 'usd' ? 'USD' : m.sym} ⇄</button></span>
          <input className={cx(INPUT, 'num')} inputMode="decimal" placeholder={unit === 'usd' ? '0.00' : '0'} value={sizeStr} onChange={(e) => setSize(e.target.value)} />
          <span className="grid grid-cols-5 gap-1">
            {[0.1, 0.25, 0.5, 0.75, 1].map((p) => (
              <button key={p} type="button" onClick={() => setPct(p)} className="h-6 rounded-sm border border-line-2 text-[12px] text-fg-2 hover:bg-raised-2 hover:text-fg">{p * 100}%</button>
            ))}
          </span>
          {!reduceOnly && (
            <span className="grid grid-cols-5 gap-1">
              {QUICK_USD.map((u) => (
                <button key={u} type="button" onClick={() => setUsd(u)} className="num h-6 rounded-sm border border-line-2 text-[12px] text-fg-2 hover:bg-raised-2 hover:text-fg">{quickUsd(u)}</button>
              ))}
              <button type="button" disabled={!l1 || kind !== 'market'} onClick={() => l1 && setUsd(l1.size * l1.price)} title={l1 ? `What rests at the best ${long ? 'ask' : 'bid'}: ${fmtSize(l1.size, m.spec)} ${m.sym} at ${fmtPrice(l1.price, m.spec)}` : 'No book yet'} className="h-6 rounded-sm border border-line-2 text-[12px] text-fg-2 enabled:hover:bg-raised-2 enabled:hover:text-fg disabled:opacity-40">L1</button>
            </span>
          )}
        </label>

        {!reduceOnly && (
          <label className="grid gap-1">
            <span className={label}>Leverage<span className="num text-fg">{leverage}x</span></span>
            <input type="range" min={1} max={m.spec.maxLeverage} step={1} value={leverage} onChange={(e) => setLeverage(Number(e.target.value))} className="range w-full" style={fill(leverage, 1, m.spec.maxLeverage, HUE[levTone(leverage)])} />
          </label>
        )}

        {kind === 'limit' && (
          <div className="flex items-center gap-1 text-[12px]">
            <span className="mr-auto text-fg-3">Time in Force</span>
            {(['post', 'ioc'] as const).map((t) => (
              <button key={t} type="button" aria-pressed={tif === t} onClick={() => setTif(t)} title={t === 'post' ? 'Rests on the book as a maker order; rejected if it would take.' : 'Takes what it can at once; the rest is cancelled.'} className={cx('h-6 rounded-sm px-2', tif === t ? 'bg-raised-2 font-semibold text-fg' : 'text-fg-3 hover:text-fg')}>
                {t === 'post' ? 'Post Only' : 'IOC'}
              </button>
            ))}
          </div>
        )}

        <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[13px]">
          <label className="flex items-center gap-2"><input type="checkbox" checked={reduceOnly} onChange={(e) => { setReduceOnly(e.target.checked); if (e.target.checked) setWithTpSl(false); }} /> Reduce Only</label>
          {kind === 'market' && !reduceOnly && <label className="flex items-center gap-2"><input type="checkbox" checked={withTpSl} onChange={(e) => setWithTpSl(e.target.checked)} /> Take Profit / Stop Loss</label>}
        </div>
        {ladder.length > 0 && (
          <ol className="num grid max-h-32 gap-0.5 overflow-y-auto rounded-sm border border-line bg-raised px-2 py-1.5 text-[12px]" aria-label="The ladder">
            {ladder.map((o, i) => (
              <li key={i} className={cx('flex justify-between', !(o.size >= m.spec.sizeStep) && 'text-ask-fg')}>
                <span className="text-fg-3">{i + 1}</span><span>{fmtPrice(o.price, m.spec)}</span><span>{fmtSize(o.size, m.spec)}</span>
              </li>
            ))}
          </ol>
        )}
        {kind === 'market' && withTpSl && !reduceOnly && (
          <div className="grid grid-cols-2 gap-2">
            <label className="grid gap-1">
              <span className={label}>TP Price{tp > 0 && <span className="num text-bid-fg">{pctFrom(touch, tp, long) >= 0 ? '+' : ''}{pctFrom(touch, tp, long).toFixed(2)}%</span>}</span>
              <input className={cx(INPUT, 'num')} inputMode="decimal" value={tpStr} onChange={(e) => setTp(e.target.value)} />
            </label>
            <label className="grid gap-1">
              <span className={label}>SL Price{sl > 0 && <span className="num text-ask-fg">{pctFrom(touch, sl, long).toFixed(2)}%</span>}</span>
              <input className={cx(INPUT, 'num')} inputMode="decimal" value={slStr} onChange={(e) => setSl(e.target.value)} />
            </label>
          </div>
        )}
        {kind === 'market' && !reduceOnly && notional > 0 && books && <VenueCosts books={books} usd={notional} buy={long} />}
      </div>
      {/* What the order comes to, then the one button, held at the foot of the column whatever the form above needs. */}
      <div className="grid flex-none gap-3 border-t border-line p-3 short:gap-2 short:py-2">
        <dl className="num grid gap-1 text-[12px] short:gap-0">
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Order Value</dt><dd>{notional > 0 ? fmtUsd(notional) : '-'}</dd></div>
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Size</dt><dd>{steps > 0 ? `${fmtSize(sizeRounded, m.spec)} ${m.sym}` : '-'}</dd></div>
          <div className="flex justify-between"><dt className="font-sans text-fg-3" title="An estimate for this order on its own, from its leverage and the venue's maintenance margin.">Est. Liquidation</dt><dd className={liq != null ? 'text-ask-fg' : undefined}>{liq != null && liq > 0 ? fmtPrice(liq, m.spec) : '-'}</dd></div>
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Margin Required</dt><dd className={margin > free ? 'text-ask-fg' : undefined}>{notional > 0 ? fmtUsd(margin) : '-'}</dd></div>
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Fee</dt><dd>{notional > 0 ? `${fmtUsd((notional * feeBps) / 1e4, 4)} (${feeBps} bps ${maker ? 'maker' : 'taker'})` : `${feeBps} bps`}</dd></div>
          {kind === 'market' && (
            <>
              <div className="flex justify-between"><dt className="font-sans text-fg-3" title="From the middle of the book: half the spread, then the walk through the orders resting there now.">Est. Slippage</dt><dd className={slip != null && slip > 50 ? 'text-ask-fg' : undefined}>{slipText(slip, notional)}</dd></div>
              <div className="flex justify-between"><dt className="font-sans text-fg-3">Max Slippage</dt><dd>0.5%</dd></div>
            </>
          )}
        </dl>
        {blocked ? <Notice tone="warn">{blocked}</Notice> : (
          <Button size="lg" onClick={() => void submit()} disabled={sending || !(steps > 0)} className={cx('w-full text-white', long ? '!bg-bid' : '!bg-ask')}>
            {sending ? 'Sending' : `${long ? 'Buy / Long' : 'Sell / Short'} ${m.sym}`}
          </Button>
        )}
        {fieldError && <p role="alert" className="text-[13px] text-ask-fg">{fieldError}</p>}
      </div>
    </section>
  );
}

// ---- the blotter ----

type Run = (id: string, path: string, body?: unknown, done?: string) => Promise<boolean>;

const SHOW_KEY = 'monday:positions-column';

function PositionsTable({ state, rows, taken, busy, onPick, run, onError }: { state: DashboardState; rows: MarketState[]; taken: Partial<Record<MarketSym, 'maker' | 'plan'>>; busy: string | null; onPick: (s: MarketSym) => void; run: Run; onError: (message: string) => void }) {
  // The one form open under a row: its take profit and stop loss, or closing it in slices.
  const [form, setForm] = useState<{ sym: MarketSym; what: 'protect' | 'exit' } | null>(null);
  const toggle = (sym: MarketSym, what: 'protect' | 'exit') => setForm(form?.sym === sym && form.what === what ? null : { sym, what });
  const actions = usePlanActions(onError);
  const plansLive = useAppConfig().data?.plansLive;
  // One column for both: the position's value, or the margin it holds. A click on the heading flips it; the choice is
  // this browser's own and outlives a reload.
  const [show, setShow] = useState<'value' | 'margin'>('value');
  useEffect(() => {
    try {
      if (localStorage.getItem(SHOW_KEY) === 'margin') setShow('margin');
    } catch {
      // storage blocked: Value it is
    }
  }, []);
  const flip = () => setShow((v) => {
    const next = v === 'value' ? 'margin' : 'value';
    try {
      localStorage.setItem(SHOW_KEY, next);
    } catch {
      // not remembered, still flipped
    }
    return next;
  });
  if (!rows.length) return <p className="px-2.5 py-4 text-[13px] text-fg-3">No open positions.</p>;
  const total = rows.reduce((a, x) => a + x.position.unrealizedUsd, 0);
  // The leverage each position was opened with: the Trade tab's, a running plan's, or the market maker's.
  const sent = (s: MarketSym) => state.manual.leverage[s] ?? state.plans.find((p) => p.status !== 'done' && p.input.sym === s)?.input.leverage ?? Math.max(1, state.policy.maxLeverage);
  const lev = (x: MarketState) => leverageOf(x.position, sent(x.sym));
  const totalShown = rows.reduce((a, x) => a + (show === 'margin' ? lev(x).marginUsd : Math.abs(x.position.notionalUsd)), 0);
  return (
    <table className="w-full text-[13px]">
      <thead>
        <tr className={HEAD}>
          {/* Under 1280 px the side, the mark and the percent go to a second line, so Close stays in view. */}
          <th className="pl-2.5">Market</th><th className="max-xl:hidden">Side</th><th className="text-right">Size</th>
          <th className="text-right">
            <button
              type="button" onClick={flip} className="whitespace-nowrap hover:text-fg"
              title={show === 'value' ? 'Value at the mark. Click for the margin each position holds.' : 'Collateral each position holds: as the venue reports it, else the value at entry over the leverage it was opened with. Click for the value.'}
            >
              {show === 'value' ? 'Value' : 'Margin'} <span className="text-accent">⇄</span>
            </button>
          </th>
          <th className="text-right">Entry<span className="xl:hidden"> / Mark</span></th><th className="text-right max-xl:hidden">Mark</th>
          <th className="text-right">Open PnL</th><th className="xl:pl-4">TP / SL</th><th className="pr-2.5 text-right">Actions</th>
        </tr>
      </thead>
      <tbody className="num">
        {rows.map((x) => {
          const p = x.position;
          const long = p.size > 0;
          const pct = p.entryPrice ? (x.mark / p.entryPrice - 1) * (long ? 1 : -1) * 100 : 0;
          const own = state.manual.orders.filter((o) => o.sym === x.sym);
          const tp = own.find((o) => o.role === 'tp'), sl = own.find((o) => o.role === 'sl');
          const by = taken[x.sym];
          // A TWAP closing it: how far it is and its Stop and Close Now, here where it was started.
          const exit = state.plans.find((q) => q.status !== 'done' && q.input.sym === x.sym && exitOf(q.input));
          const l = lev(x);
          const levTitle = l.from === 'venue' ? `${fmtUsd(Math.abs(p.notionalUsd))} at mark on ${fmtUsd(l.marginUsd)} of margin` : `The leverage sent with the orders. ${state.sim || state.paper ? 'Simulated accounts report no margin of their own.' : `${venueName()}'s own figure shows once it confirms the position.`}`;
          return [
            <tr key={x.sym} className="h-[28px] border-t border-line max-xl:h-11">
              <td className="pl-2.5 font-sans font-semibold"><span className="flex items-center gap-1.5"><CoinIcon sym={x.sym} /><SymButton sym={x.sym} onPick={onPick} /><span title={levTitle} className={cx('rounded-[3px] px-1 text-[11px] font-semibold leading-[16px]', long ? 'bg-bid/15 text-bid-fg' : 'bg-ask/15 text-ask-fg')}>{l.x.toFixed(l.x % 1 ? 1 : 0)}x</span></span><span className={cx('block text-[12px] font-normal xl:hidden', long ? 'text-bid-fg' : 'text-ask-fg')}>{long ? 'Long' : 'Short'}</span></td>
              <td className={cx('font-sans max-xl:hidden', long ? 'text-bid-fg' : 'text-ask-fg')}>{long ? 'Long' : 'Short'}</td>
              <td className="text-right">{fmtSize(Math.abs(p.size), x.spec)} {x.sym}</td>
              <td className="text-right" title={show === 'margin' ? levTitle : undefined}>{fmtUsd(show === 'margin' ? l.marginUsd : Math.abs(p.notionalUsd))}</td>
              <td className="text-right">{fmtPrice(p.entryPrice, x.spec)}<span className="block text-[12px] text-fg-3 xl:hidden">{fmtPrice(x.mark, x.spec)}</span></td>
              <td className="text-right max-xl:hidden">{fmtPrice(x.mark, x.spec)}</td>
              <td className={cx('text-right', tone(p.unrealizedUsd))}>{fmtSigned(p.unrealizedUsd)} <span className="text-fg-3 max-xl:block max-xl:text-[12px]">({pct >= 0 ? '+' : ''}{pct.toFixed(2)}%)</span></td>
              <td className="xl:pl-4">
                <span className="text-bid-fg">{tp ? fmtPrice(tp.triggerPrice!, x.spec) : '-'}</span><span className="text-fg-3 max-xl:hidden"> / </span><br className="xl:hidden" /><span className="text-ask-fg">{sl ? fmtPrice(sl.triggerPrice!, x.spec) : '-'}</span>
              </td>
              <td className="pr-2.5 text-right font-sans">
                {exit ? (
                  <span className="inline-flex items-center gap-2">
                    <span className="num text-[12px] text-fg-2" title={exit.note}>{exit.twap?.paused ? 'Paused at' : 'Exiting,'} {Math.round(exit.targetSize ? (exit.filledSize / exit.targetSize) * 100 : 0)}%</span>
                    <PlanButton p={exit} actions={actions} />
                  </span>
                ) : by ? <Tag>{by === 'maker' ? 'market maker' : 'plan'}</Tag> : (
                  <span className="inline-flex gap-1">
                    <Button size="xs" variant="ghost" aria-expanded={form?.sym === x.sym && form.what === 'protect'} onClick={() => toggle(x.sym, 'protect')}>TP/SL</Button>
                    {plansLive && <Button size="xs" variant="ghost" aria-expanded={form?.sym === x.sym && form.what === 'exit'} onClick={() => toggle(x.sym, 'exit')} title="Close it in slices over time instead of at once">TWAP Exit</Button>}
                    <Button size="xs" variant="danger" disabled={busy !== null} onClick={() => void run(`close:${x.sym}`, '/manual/close', { sym: x.sym }, `Closing ${x.sym} at the market.`)}>{busy === `close:${x.sym}` ? 'Closing' : 'Close'}</Button>
                  </span>
                )}
              </td>
            </tr>,
            form?.sym === x.sym && !by ? (
              <tr key={`${x.sym}:${form.what}`} className="border-t border-line bg-raised">
                <td colSpan={9} className="px-2.5 py-2">
                  {form.what === 'exit' ? <ExitForm m={x} onDone={() => setForm(null)} /> : <Protect m={x} tp={tp} sl={sl} busy={busy} run={run} onDone={() => setForm(null)} />}
                </td>
              </tr>
            ) : null,
          ];
        })}
      </tbody>
      <tfoot className="num">
        <tr className="h-[24px] border-t border-line-2">
          <td className="pl-2.5 font-sans text-fg-2">Total</td><td className="max-xl:hidden" /><td />
          <td className="text-right" title={show === 'margin' ? 'Margin of every open position' : 'Value of every open position'}>{fmtUsd(totalShown)}</td>
          <td /><td className="max-xl:hidden" />
          <td className={cx('text-right', tone(total))} title="Open PnL of every position">{fmtSigned(total)}</td>
          <td colSpan={2} />
        </tr>
      </tfoot>
    </table>
  );
}

function Protect({ m, tp, sl, busy, run, onDone }: { m: MarketState; tp?: ManualOrderView; sl?: ManualOrderView; busy: string | null; run: Run; onDone: () => void }) {
  const pd = decimalsOf(m.spec.priceTick);
  const [tpStr, setTp] = useState(tp?.triggerPrice?.toFixed(pd) ?? '');
  const [slStr, setSl] = useState(sl?.triggerPrice?.toFixed(pd) ?? '');
  const long = m.position.size > 0;
  const tpN = num(tpStr), slN = num(slStr);
  const pnlAt = (px: number) => m.position.size * (px - m.position.entryPrice);
  return (
    <div className="flex flex-wrap items-end gap-3 font-sans">
      <label className="grid gap-1 text-[12px] text-fg-3">
        Take Profit {tpN > 0 && <span className="num text-bid-fg">{fmtSigned(pnlAt(tpN))}</span>}
        <input className={cx(INPUT, 'num h-7 w-36')} inputMode="decimal" placeholder={long ? 'above mark' : 'below mark'} value={tpStr} onChange={(e) => setTp(e.target.value)} />
      </label>
      <label className="grid gap-1 text-[12px] text-fg-3">
        Stop Loss {slN > 0 && <span className="num text-ask-fg">{fmtSigned(pnlAt(slN))}</span>}
        <input className={cx(INPUT, 'num h-7 w-36')} inputMode="decimal" placeholder={long ? 'below mark' : 'above mark'} value={slStr} onChange={(e) => setSl(e.target.value)} />
      </label>
      <Button size="sm" disabled={busy !== null || !(tpN > 0 || slN > 0)} onClick={async () => {
        if (await run(`protect:${m.sym}`, '/manual/protect', { sym: m.sym, tpPrice: tpN > 0 ? tpN : undefined, slPrice: slN > 0 ? slN : undefined }, `${m.sym} take profit / stop loss set.`)) onDone();
      }}>{busy === `protect:${m.sym}` ? 'Setting' : 'Set'}</Button>
      <span className="text-[12px] text-fg-3">Reduce-only, for the whole position, triggered by the mark price.</span>
    </div>
  );
}

const ROLE: Record<ManualOrderView['role'], string> = { entry: '', close: 'reduce only', tp: 'take profit', sl: 'stop loss' };

function OrdersTable({ state, orders, busy, onPick, run }: { state: DashboardState; orders: ManualOrderView[]; busy: string | null; onPick: (s: MarketSym) => void; run: Run }) {
  if (!orders.length) return <p className="px-2.5 py-4 text-[13px] text-fg-3">No open orders. Limit and stop orders you place here, and the take profits and stop losses on your positions, show here until they fill or you cancel them.</p>;
  return (
    <table className="w-full text-[13px]">
      <thead>
        <tr className={HEAD}>
          <th className="pl-2.5">Time</th><th>Market</th><th>Type</th><th>Side</th><th className="text-right">Size</th><th className="text-right">Price</th><th className="text-right">Trigger</th><th className="text-right">Value</th><th className="pr-2.5 text-right" />
        </tr>
      </thead>
      <tbody className="num">
        {orders.map((o) => {
          const spec = state.markets[o.sym]?.spec;
          const px = o.price ?? o.triggerPrice ?? state.markets[o.sym]?.mark ?? 0;
          return (
            <tr key={o.key} className="h-[26px] border-t border-line">
              <td className="pl-2.5 text-fg-3">{fmtTime(o.placedAt)}</td>
              <td className="font-sans font-semibold"><SymButton sym={o.sym} onPick={onPick} /></td>
              <td className="font-sans">{o.kind === 'stop' ? 'Stop Market' : 'Limit'}{ROLE[o.role] && <span className="text-fg-3"> · {ROLE[o.role]}</span>}</td>
              <td className={cx('font-sans', o.side === 'bid' ? 'text-bid-fg' : 'text-ask-fg')}>{o.side === 'bid' ? 'Buy' : 'Sell'}</td>
              <td className="text-right">{fmtSize(o.size, spec)}</td>
              <td className="text-right">{o.price == null ? 'Market' : fmtPrice(o.price, spec)}</td>
              <td className="text-right">{o.triggerPrice == null ? '-' : fmtPrice(o.triggerPrice, spec)}</td>
              <td className="text-right">{fmtUsd(o.size * px)}</td>
              <td className="pr-2.5 text-right font-sans">
                <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => void run(`cancel:${o.key}`, '/manual/orders/cancel', { key: o.key })}>{busy === `cancel:${o.key}` ? 'Cancelling' : 'Cancel'}</Button>
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function HistoryTable({ state, onPick }: { state: DashboardState; onPick: (s: MarketSym) => void }) {
  const fills = state.manual.fills;
  if (!fills.length) return <p className="px-2.5 py-4 text-[13px] text-fg-3">No trades placed by hand yet.</p>;
  return (
    <table className="w-full text-[13px]">
      <thead>
        <tr className={HEAD}>
          <th className="pl-2.5">Time</th><th>Market</th><th>Side</th><th className="text-right">Price</th><th className="text-right">Size</th><th className="text-right">Value</th><th className="text-right">Fee</th><th className="pr-2.5 text-right">Realised PnL</th>
        </tr>
      </thead>
      <tbody className="num">
        {fills.map((f) => {
          const spec = state.markets[f.sym]?.spec;
          return (
            <tr key={f.id} className="h-[22px] border-t border-line">
              <td className="pl-2.5 text-fg-3">{fmtTime(f.ts)}</td>
              <td className="font-sans font-medium"><SymButton sym={f.sym} onPick={onPick} /></td>
              <td className={cx('font-sans', f.side === 'bid' ? 'text-bid-fg' : 'text-ask-fg')}>{f.side === 'bid' ? 'Buy' : 'Sell'}<span className="text-fg-3"> {f.isMaker ? 'maker' : 'taker'}</span></td>
              <td className="text-right">{fmtPrice(f.price, spec)}</td>
              <td className="text-right">{fmtSize(f.size, spec)}</td>
              <td className="text-right">{fmtUsd(f.price * f.size)}</td>
              <td className="text-right text-fg-2">{fmtUsd(f.feeUsd, 4)}</td>
              <td className={cx('pr-2.5 text-right', f.realizedUsd != null && tone(f.realizedUsd))}>{f.realizedUsd == null ? <span className="text-fg-3">-</span> : fmtSigned(f.realizedUsd)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}
