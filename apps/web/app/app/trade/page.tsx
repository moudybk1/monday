'use client';

import { useView } from '@/lib/markets';
import { CaretDownIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { SCALE_RULES, VENUES, exitOf, isMarketSym, scaleLadder, unstarted, type DashboardState, type ManualKind, type ManualOrderView, type ManualTif, type MarketSpec, type MarketState, type MarketSym, type Side, type VenueId } from '@monday/core';
import { AccountCard, tone } from '@/components/agent';
import { leverageOf } from '@/components/blotter';
import { BookPanels } from '@/components/book';
import { MarketPicker, Stats, Ticker } from '@/components/market-strip';
import { ConnectPrompt } from '@/components/connect-prompt';
import { MultiLeg } from '@/components/multi-leg';
import { PlanButton, usePlanActions } from '@/components/plans';
import { HUE, levTone } from '@/components/policy-form';
import { PriceChart, type ChartLevel } from '@/components/price-chart';
import { RfqPanel } from '@/components/rfq-panel';
import { RoutePanel } from '@/components/route-panel';
import { StatusBar } from '@/components/status-bar';
import { ExitForm } from '@/components/twap-exit';
import { VenueCosts, slipHere, slipText, useBooks } from '@/components/venue-costs';
import { Button, CoinIcon, INPUT, Info, Notice, SymButton, TERMINAL, Tabs, Tag, TerminalSkeleton, cx } from '@/components/ui';
import { ApiError, api } from '@/lib/api';
import { fmtPrice, fmtSigned, fmtSize, fmtTime, fmtUsd } from '@/lib/format';
import { useLive } from '@/lib/live';
import { cancelSaid, openedLeverage } from '@/lib/manual';
import { UNREADABLE, num, unreadable } from '@/lib/number';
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
  // A market outside the core list is carried in the state (and its book kept live) only while a screen shows it.
  useView(picked);
  const [tab, setTab] = useState<Tab>('positions');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // A price clicked in the book, or a side tapped on the phone's Buy / Sell bar: handed to the ticket (n re-fires it).
  const [handoff, setHandoff] = useState<TicketPick>({ n: 0 });
  // Phones: the ticket is a sheet over the page, opened from the bar at the foot.
  const [sheet, setSheet] = useState(false);
  // Open orders ticked for Cancel Selected, and the multi-leg dialog.
  const [selected, setSelected] = useState<string[]>([]);
  const [multi, setMulti] = useState(false);

  useEffect(() => {
    const m = new URLSearchParams(location.search).get('m');
    if (isMarketSym(m)) setPicked(m);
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
  const run: Run = async (id, path, body, done) => {
    setBusy(id);
    setError(null);
    try {
      const r = await api<never>(path, { method: 'POST', body });
      const said = typeof done === 'function' ? done(r) : done;
      if (said instanceof Error) setError(said.message);
      else if (said) setNotice(said);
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
  // Only what is still listed: a ticked order that filled or was cancelled drops out of the selection.
  const picks = selected.filter((k) => orders.some((o) => o.key === k));
  const cancelPicked = async () => {
    setBusy('cancel-picked');
    setError(null);
    try {
      const r = await api<{ cancelled: number; left: number }>('/manual/orders/cancel', { method: 'POST', body: { keys: picks } });
      const said = cancelSaid(r, picks.length, venueName());
      if (said instanceof Error) setError(said.message);
      else setNotice(said);
      setSelected([]);
    } catch (e) {
      setError(e instanceof Error ? e.message.split('\n')[0] : 'Request failed.');
    } finally {
      setBusy(null);
    }
  };
  const TABS: [Tab, string, number | null][] = [['positions', 'Positions', positions.length], ['orders', 'Open Orders', orders.length], ['history', 'Trade History', state.manual.fills.length]];
  // A trailing stop has no price until it starts following: nothing to draw yet.
  const levels: ChartLevel[] = orders.filter((o) => o.sym === sym && (o.triggerPrice ?? o.price) != null).map((o) => ({
    price: (o.triggerPrice ?? o.price)!, tone: o.role === 'tp' ? 'bid' : o.role === 'sl' ? 'ask' : 'accent',
    label: o.role === 'tp' ? 'TP' : o.role === 'sl' ? 'SL' : o.kind === 'trailing' ? 'Trailing stop' : `${o.side === 'bid' ? 'Buy' : 'Sell'} ${o.kind === 'stop' ? 'stop' : o.kind === 'iceberg' ? 'iceberg' : 'limit'}`,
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
                  <Button size="xs" variant="danger" disabled={busy !== null} onClick={() => { if (confirm('Close every position you trade by hand at the market?')) void run('close-all', '/manual/close-all', undefined, (r: { left?: { sym: MarketSym; size: number }[] }) => (r.left?.length
                    ? new Error(`Still open: ${r.left.map((x) => `${fmtSize(Math.abs(x.size), state.markets[x.sym]?.spec)} ${x.sym}`).join(', ')}. ${STILL_OPEN}`)
                    : 'Every hand-traded position is closed.')); }}>
                    {busy === 'close-all' ? 'Closing' : 'Close All'}
                  </Button>
                )}
                {tab === 'orders' && picks.length > 0 && (
                  <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => void cancelPicked()}>
                    {busy === 'cancel-picked' ? 'Cancelling' : `Cancel Selected (${picks.length})`}
                  </Button>
                )}
                {tab === 'orders' && orders.length > 0 && (
                  <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => void run('cancel-all', '/manual/orders/cancel-all', undefined, (r: { cancelled: number; left: number }) => cancelSaid(r, orders.length, venueName()))}>
                    {busy === 'cancel-all' ? 'Cancelling' : 'Cancel All'}
                  </Button>
                )}
              </div>
            </header>
            <div className="scroll min-h-0 flex-1">
              {tab === 'positions' && <PositionsTable state={state} rows={positions} taken={taken} busy={busy} onPick={pick} run={run} onError={setError} />}
              {tab === 'orders' && <OrdersTable state={state} orders={orders} busy={busy} selected={picks} onSelect={setSelected} onPick={pick} run={run} onNotice={setNotice} />}
              {tab === 'history' && <HistoryTable state={state} onPick={pick} />}
            </div>
          </section>

          <BookPanels m={m} now={state.at} onPrice={(p) => { setHandoff((x) => ({ n: x.n + 1, price: p })); setSheet(true); }} />

          <div className={cx('flex flex-col gap-2 md:col-span-2 desk:col-span-1 xl:min-h-0', TERMINAL.side)}>
            <AccountCard state={state} aside={<Info align="right">Hand-placed orders count toward your account&apos;s equity and daily loss limit, and a Kill closes them too. They stay out of the market maker&apos;s and plans&apos; results.</Info>} />
            {sheet && <button type="button" aria-label="Close order ticket" onClick={() => setSheet(false)} className="fixed inset-0 z-30 bg-black/50 md:hidden" />}
            <Ticket key={sym} state={state} m={m} taken={taken[sym]} rfq={me.data && VENUES[me.data.venue].rfq && !state.paper && !state.sim ? me.data.venue : null} pick={handoff} sheet={sheet} onClose={() => setSheet(false)} onDone={(t) => { setNotice(t); setSheet(false); }} onError={setError} onMultiLeg={() => { setMulti(true); setSheet(false); }} />
            <MultiLeg open={multi} sym={sym} onClose={() => setMulti(false)} />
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
/**
 * The ticket's order types: market, limit and stop go to the venue as they are, trailing and iceberg Flume works
 * itself, and scale is a ladder of limits placed at once.
 */
type TicketKind = ManualKind | 'scale';
const KIND_TAB: Record<TicketKind, string> = { market: 'Market', limit: 'Limit', stop: 'Stop', trailing: 'Trailing', iceberg: 'Iceberg', scale: 'Scale' };
const KINDS = (['market', 'limit', 'stop'] as const).map((k): [TicketKind, string] => [k, KIND_TAB[k]]);
/** Behind the fourth tab, as Hyperliquid keeps its Pro types: the ones that take more than a price. */
const PRO = ['trailing', 'iceberg', 'scale'] as const;
const PRO_NOTE: Record<(typeof PRO)[number], string> = {
  trailing: 'Closes your position after a pullback',
  iceberg: 'A large limit shown a clip at a time',
  scale: 'A ladder of limits between two prices',
};
const TIF_LABEL: Record<ManualTif, string> = { post: 'Post Only', gtc: 'GTC', ioc: 'IOC', fok: 'FOK', gtd: 'GTD' };
const TIF_NOTE: Record<ManualTif, string> = {
  post: 'Rests on the book as a maker order; refused if it would take.',
  gtc: 'Takes what it can at once and rests the rest until it fills or you cancel it.',
  ioc: 'Takes what it can at once; the rest is cancelled.',
  fok: 'All or nothing. No venue here has a true fill or kill, so Flume checks the book holds the whole size at your price first, then sends it IOC. Otherwise nothing is sent.',
  gtd: 'As GTC, and Flume cancels what is left at the time you set.',
};
/** The server's bounds (manual.ts), checked here too so the ticket says so before anything is sent. */
const GTD_MIN_MS = 60_000, GTD_MAX_MS = 30 * 86_400_000;
const TRAIL_MIN = 0.1, TRAIL_MAX = 20;
const TRAIL_QUICK = [0.5, 1, 2, 5];
const GTD_QUICK: [string, number][] = [['1h', 3_600_000], ['1d', 86_400_000], ['7d', 7 * 86_400_000]];
/** A datetime-local input's value for `ms`, in the browser's time zone. */
const localInput = (ms: number) => {
  const d = new Date(ms);
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().slice(0, 16);
};
/** The app's slider: its track filled to the thumb. */
const fill = (v: number, min: number, max: number, tone?: string) => ({ '--p': max > min ? (v - min) / (max - min) : 0, ...(tone && { '--tone': tone }) }) as CSSProperties;
/** Quick sizes in dollars of order value, besides the shares of what is free. */
const QUICK_USD = [100, 250, 1_000, 2_500];
const quickUsd = (v: number) => (v >= 1_000 ? `$${v / 1_000}K` : `$${v}`);
const skewWords = (v: number, lo: string, hi: string) => (v === 0 ? 'Even' : `${v > 0 ? hi : lo} ${Math.round(Math.abs(v) * 100)}%`);
const decimalsOf = (step: number) => Math.max(0, Math.min(10, Math.ceil(-Math.log10(step) - 1e-9)));

/** A request's error, and the field it is about when the server names one: shown under that field. */
type FieldError = { field?: string; message: string };
const errorOf = (e: unknown, fallback: string): FieldError => ({ field: e instanceof ApiError ? e.field : undefined, message: e instanceof Error ? e.message.split('\n')[0] : fallback });
function Err({ e, f }: { e: FieldError | null; f: string }) {
  return e?.field === f ? <span role="alert" className="text-[12px] leading-snug text-ask-fg">{e.message}</span> : null;
}

type TicketPick = { n: number; price?: number; side?: Side };

function Ticket({ state, m, taken, rfq, pick, sheet, onClose, onDone, onError, onMultiLeg }: { state: DashboardState; m: MarketState; taken?: 'maker' | 'plan'; rfq: VenueId | null; pick: TicketPick; sheet: boolean; onClose: () => void; onDone: (s: string) => void; onError: (s: string | null) => void; onMultiLeg: () => void }) {
  const [kind, setKind] = useState<TicketKind>('market');
  const [fromStr, setFrom] = useState('');
  const [toStr, setTo] = useState('');
  const [count, setCount] = useState('5');
  const [priceSkew, setPriceSkew] = useState(0);
  const [sizeSkew, setSizeSkew] = useState(0);
  const [picked, setSide] = useState<Side>('bid');
  const [priceStr, setPrice] = useState('');
  const [triggerStr, setTrigger] = useState('');
  /** Stop: the limit it goes in at once triggered. Empty: a stop-market. */
  const [stopLimitStr, setStopLimit] = useState('');
  /** Trailing: the distance in percent, and the price it starts following from (empty: at once). */
  const [cbStr, setCb] = useState('1');
  const [actStr, setAct] = useState('');
  /** Iceberg: the clip shown at a time, in the size's unit. */
  const [clipStr, setClip] = useState('');
  const [sizeStr, setSize] = useState('');
  const [unit, setUnit] = useState<'usd' | 'coin'>('usd');
  const [leverage, setLeverage] = useState(() => Math.min(5, m.spec.maxLeverage));
  const [tif, setTif] = useState<ManualTif>('post');
  /** GTD: when Flume cancels it, as a datetime-local value. */
  const [expiry, setExpiry] = useState('');
  const [reduceOnly, setReduceOnly] = useState(false);
  const [withTpSl, setWithTpSl] = useState(false);
  const [tpStr, setTp] = useState('');
  const [slStr, setSl] = useState('');
  const [sending, setSending] = useState(false);
  const [err, setErr] = useState<FieldError | null>(null);
  const filled = useRef(false);

  const pos = m.position.size;
  // A trailing stop only closes, so its side is the one that closes the position.
  const side: Side = kind === 'trailing' && pos !== 0 ? (pos > 0 ? 'ask' : 'bid') : picked;
  const long = side === 'bid';
  const pd = decimalsOf(m.spec.priceTick);
  const sd = decimalsOf(m.spec.sizeStep);
  const touch = (long ? m.bestAsk : m.bestBid) ?? m.mark;
  // A fresh limit or iceberg starts at the best price on its own side of the book, where it rests at the front.
  useEffect(() => {
    if ((kind === 'limit' || kind === 'iceberg') && !filled.current) {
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

  // A price from the book goes where this type takes a price (a market order becomes a limit at it); a side from the
  // phone's bar picks the side.
  // One made before this ticket opened was for the market shown then.
  const handled = useRef(pick.n);
  useEffect(() => {
    if (pick.n === handled.current) return;
    handled.current = pick.n;
    if (pick.side) setSide(pick.side);
    if (pick.price != null) {
      const p = pick.price.toFixed(pd);
      filled.current = true;
      if (kind === 'stop') setTrigger(p);
      else if (kind === 'scale') setFrom(p);
      else if (kind === 'trailing') setAct(p);
      else {
        if (kind !== 'iceberg') setKind('limit');
        setPrice(p);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pick.n]);

  const pickKind = (k: TicketKind) => {
    setKind(k);
    setErr(null);
    if (k === 'scale') filled.current = false;
    // A trailing stop starts out closing the whole position, in coins: the server caps it there anyway.
    if (k === 'trailing' && pos !== 0) {
      setUnit('coin');
      setSize(Math.abs(pos).toFixed(sd));
    }
  };
  const pickTif = (t: ManualTif) => {
    setTif(t);
    if (t === 'gtd' && !expiry) setExpiry(localInput(Date.now() + 86_400_000));
  };

  const closeOnly = reduceOnly || kind === 'trailing';
  const rests = kind === 'limit' || kind === 'iceberg';
  const from = num(fromStr), to = num(toStr);
  const trigger = num(triggerStr), stopLimit = num(stopLimitStr);
  // The price the size converts at: the order's own (a stop's limit, else its trigger), a ladder's middle, else the touch.
  const price = rests ? num(priceStr) : kind === 'stop' ? (stopLimit > 0 ? stopLimit : trigger) : kind === 'scale' ? (from + to) / 2 : touch;
  const coins = (v: number) => (!(v > 0) || !(price > 0) ? 0 : unit === 'usd' ? v / price : v);
  const sizeIn = num(sizeStr);
  const steps = Math.floor(coins(sizeIn) / m.spec.sizeStep + 1e-9);
  const sizeRounded = steps * m.spec.sizeStep;
  const clipSteps = Math.floor(coins(num(clipStr)) / m.spec.sizeStep + 1e-9);
  const clip = clipSteps * m.spec.sizeStep;
  const notional = sizeRounded * (price || 0);
  const books = useBooks(m.sym, kind === 'market' && notional > 0);
  const slip = slipHere(books, notional, long);
  const free = state.manual.freeUsd;
  const closing = pos !== 0 && (pos > 0) !== long ? Math.min(Math.abs(pos), sizeRounded) : 0;
  const margin = closeOnly ? 0 : ((sizeRounded - closing) * (price || 0)) / leverage;
  // An iceberg rests: post-only, GTC or GTD.
  const tifNow: ManualTif = kind === 'iceberg' && (tif === 'ioc' || tif === 'fok') ? 'post' : tif;
  const tifs: ManualTif[] = kind === 'iceberg' ? ['post', 'gtc', 'gtd'] : ['post', 'gtc', 'ioc', 'fok', 'gtd'];
  const maker = (rests && tifNow === 'post') || kind === 'scale';
  const feeBps = maker ? m.spec.makerFeeBps : m.spec.takerFeeBps;
  const ladder = kind === 'scale' && from > 0 && to > 0 && steps > 0 ? scaleLadder({ count: num(count), from, to, priceSkew, sizeSkew, size: sizeRounded }, m.spec) : [];
  const maxUsd = free * leverage + (pos !== 0 && (pos > 0) !== long ? Math.abs(pos) * (price || m.mark) : 0);
  const tp = num(tpStr), sl = num(slStr);
  // Take profit and stop loss come with an entry that opens a position: at once for a market order, once a limit or a
  // stop has filled.
  const tpslOk = (kind === 'market' || kind === 'limit' || kind === 'stop') && !reduceOnly;
  const entryRef = kind === 'market' ? touch : price;
  // Where the new position would be liquidated, roughly: its margin (1/leverage) used up down to the venue's maintenance
  // margin (1/maintLeverage). Only for an order that opens or adds to a position from flat or on the same side.
  const maint = m.spec.maintLeverage ?? m.spec.maxLeverage * 2;
  const opensOnly = !closeOnly && (pos === 0 || (pos > 0) === long);
  const liq = opensOnly && price > 0 && notional > 0 ? price * (long ? 1 - 1 / leverage + 1 / maint : 1 + 1 / leverage - 1 / maint) : null;
  const cb = num(cbStr), act = num(actStr);
  // Where a trailing stop's trigger starts: the distance behind the activation price, or behind the mark when it follows at once.
  const trailAt = cb > 0 ? (act > 0 ? act : m.mark) * (1 + ((long ? 1 : -1) * cb) / 100) : null;
  const expiresAt = rests && tifNow === 'gtd' ? new Date(expiry).getTime() : undefined;
  const sliceless = kind === 'market' || kind === 'trailing' || (kind === 'stop' && !(stopLimit > 0));

  /** Size for `usd` of order value; L1 is what rests at the best price on the other side, the most a market order takes at one price. */
  const setUsd = (usd: number) => setSize(unit === 'usd' ? usd.toFixed(2) : (Math.floor(usd / (price || m.mark) / m.spec.sizeStep) * m.spec.sizeStep).toFixed(sd));
  const l1 = (long ? m.asks[0] : m.bids[0]) ?? null;
  const setPct = (p: number) => {
    if (closeOnly && p === 1 && pos !== 0) {
      // All of it, in coins: through dollars and back it would round to a little less and leave a remainder.
      if (unit === 'usd') flipUnit();
      return setSize(Math.abs(pos).toFixed(sd));
    }
    const usd = closeOnly ? Math.abs(pos) * (price || m.mark) * p : maxUsd * p;
    if (!(usd > 0)) return setSize('');
    setSize(unit === 'usd' ? (Math.floor(usd * 100) / 100).toFixed(2) : (Math.floor(usd / (price || m.mark) / m.spec.sizeStep) * m.spec.sizeStep).toFixed(sd));
  };
  const flipUnit = () => {
    const flip = (s: string, set: (v: string) => void) => {
      const v = num(s);
      if (v > 0 && price > 0) set(unit === 'usd' ? (Math.floor(v / price / m.spec.sizeStep + 1e-9) * m.spec.sizeStep).toFixed(sd) : (v * price).toFixed(2));
    };
    flip(sizeStr, setSize);
    flip(clipStr, setClip);
    setUnit(unit === 'usd' ? 'coin' : 'usd');
  };

  const fail = (field: string | undefined, message: string) => void setErr({ field, message });
  /** The take profit and stop loss to send with an order, or null (and says why) while they are asked for but cannot be read. */
  const protection = (): { tpPrice?: number; slPrice?: number } | null => {
    if (!tpslOk || !withTpSl) return {};
    const why = unreadable(tpStr) ? ['tpPrice', UNREADABLE] : unreadable(slStr) ? ['slPrice', UNREADABLE]
      : !(tp > 0) && !(sl > 0) ? ['slPrice', 'Enter a take profit or a stop loss, or untick the box.'] : null;
    if (why) {
      fail(why[0], why[1]);
      return null;
    }
    return { ...(tp > 0 && { tpPrice: tp }), ...(sl > 0 && { slPrice: sl }) };
  };
  const submit = async () => {
    onError(null);
    setErr(null);
    if (rests && !(price > 0)) return fail('price', 'Enter a price.');
    if (kind === 'stop' && !(trigger > 0)) return fail('triggerPrice', 'Enter a trigger price.');
    if (kind === 'stop' && unreadable(stopLimitStr)) return fail('price', UNREADABLE);
    if (kind === 'trailing' && unreadable(actStr)) return fail('activationPrice', UNREADABLE);
    const exits = protection();
    if (!exits) return;
    if (!(steps > 0)) return fail('size', `Size is under one ${m.sym} step (${m.spec.sizeStep}).`);
    if (kind === 'trailing' && !(cb >= TRAIL_MIN && cb <= TRAIL_MAX)) return fail('callbackPct', `A trailing distance between ${TRAIL_MIN}% and ${TRAIL_MAX}%.`);
    if (kind === 'iceberg' && !(clipSteps > 0 && clip <= sizeRounded)) return fail('visibleSize', `Between one size step (${m.spec.sizeStep} ${m.sym}) and the whole size.`);
    if (expiresAt !== undefined && !(expiresAt >= Date.now() + GTD_MIN_MS && expiresAt <= Date.now() + GTD_MAX_MS)) return fail('expiresAt', 'Between a minute and 30 days from now.');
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
      const tpsl = Object.keys(exits).length > 0;
      const placed = await api<ManualOrderView[]>('/manual/orders', {
        method: 'POST',
        body: {
          sym: m.sym, side, kind, size: sizeRounded, leverage, reduceOnly: reduceOnly || undefined,
          price: rests ? price : kind === 'stop' && stopLimit > 0 ? stopLimit : undefined,
          tif: rests ? tifNow : undefined, expiresAt,
          triggerPrice: kind === 'stop' ? trigger : undefined,
          callbackPct: kind === 'trailing' ? cb : undefined, activationPrice: kind === 'trailing' && act > 0 ? act : undefined,
          visibleSize: kind === 'iceberg' ? clip : undefined,
          ...exits,
        },
      });
      const what = `${long ? 'Buy' : 'Sell'} ${fmtSize(sizeRounded, m.spec)} ${m.sym}`;
      onDone(
        kind === 'market' ? `${what} sent at the market.${placed.length ? ` ${placed.length} protective order${placed.length > 1 ? 's' : ''} resting.` : ''}`
          : kind === 'trailing' ? `Trailing stop set: closes ${fmtSize(Math.min(sizeRounded, Math.abs(pos)), m.spec)} ${m.sym} once the price comes back ${cb}%.`
          : kind === 'iceberg' ? `Iceberg placed: ${what} at ${fmtPrice(price, m.spec)}, ${fmtSize(clip, m.spec)} shown at a time.`
          : placed.length ? `${what} placed.${tpsl ? ' Its take profit and stop loss go in once it fills.' : ''}`
          : `${what} sent; nothing left resting.`,
      );
      setSize('');
      setClip('');
    } catch (e) {
      setErr(errorOf(e, 'Order failed.'));
    } finally {
      setSending(false);
    }
  };

  // The fields on screen now: a server error about one of them shows under it, any other under the button.
  const here = new Set<string>(['size']);
  if (!closeOnly) here.add('leverage');
  if (kind !== 'trailing') here.add('reduceOnly');
  if (rests || kind === 'stop') here.add('price');
  if (rests) here.add('tif');
  if (rests && tifNow === 'gtd') here.add('expiresAt');
  if (kind === 'stop') here.add('triggerPrice');
  if (kind === 'trailing' && pos !== 0) ['callbackPct', 'activationPrice'].forEach((f) => here.add(f));
  if (kind === 'iceberg') here.add('visibleSize');
  if (kind === 'scale') ['from', 'to', 'count'].forEach((f) => here.add(f));
  if (tpslOk && withTpSl) ['tpPrice', 'slPrice'].forEach((f) => here.add(f));

  const blocked = taken ? `${m.sym} is traded by ${taken === 'maker' ? 'the market maker' : 'a running plan'}. Stop it first, or pick another market.` : null;
  const label = 'flex items-center justify-between text-[12px] text-fg-3';
  const unitName = unit === 'usd' ? 'USD' : m.sym;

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
        <div className="flex h-full min-w-0">
          <Tabs label="Order type" tabs={KINDS} value={kind} onChange={pickKind} />
          <ProTab kind={kind} canTrail={pos !== 0} onPick={pickKind} />
        </div>
      </header>
      <div className="scroll flex min-h-0 flex-1 flex-col gap-3 p-3 short:gap-2 short:py-2">

        <div className="grid grid-cols-2 gap-1 rounded-sm bg-raised p-0.5">
          {(['bid', 'ask'] as const).map((s) => {
            const off = kind === 'trailing' && pos !== 0 && s !== side;
            return (
              <button key={s} type="button" aria-pressed={side === s} disabled={off} title={off ? 'A trailing stop only closes your position.' : undefined} onClick={() => { setSide(s); filled.current = false; }} className={cx('h-8 rounded-sm text-[14px] font-semibold transition-colors disabled:opacity-40', side === s ? (s === 'bid' ? 'bg-bid text-white' : 'bg-ask text-white') : 'text-fg-2 enabled:hover:text-fg')}>
                {s === 'bid' ? 'Buy / Long' : 'Sell / Short'}
              </button>
            );
          })}
        </div>

        <dl className="num grid gap-1 text-[12px]">
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Available to Trade</dt><dd>{fmtUsd(free)}</dd></div>
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Current Position</dt><dd className={pos > 0 ? 'text-bid-fg' : pos < 0 ? 'text-ask-fg' : undefined}>{pos === 0 ? '-' : `${fmtSize(pos, m.spec)} ${m.sym}`}</dd></div>
        </dl>

        {rests && (
          <label className="grid gap-1">
            <span className={label}>Price (USD)<button type="button" className="text-accent hover:underline" onClick={() => setPrice((m.mid ?? m.mark).toFixed(pd))}>Mid</button></span>
            <input className={cx(INPUT, 'num')} inputMode="decimal" value={priceStr} onChange={(e) => setPrice(e.target.value)} />
            <Err e={err} f="price" />
          </label>
        )}
        {kind === 'stop' && (
          <>
            <label className="grid gap-1">
              <span className={label}>Trigger Price (USD)<span>mark {fmtPrice(m.mark, m.spec)}</span></span>
              <input className={cx(INPUT, 'num')} inputMode="decimal" placeholder={long ? 'above the mark' : 'below the mark'} value={triggerStr} onChange={(e) => setTrigger(e.target.value)} />
              <Err e={err} f="triggerPrice" />
            </label>
            <label className="grid gap-1">
              <span className={label}>Limit Price (optional)<span>{stopLimit > 0 ? 'stop limit' : 'stop market'}</span></span>
              <input className={cx(INPUT, 'num')} inputMode="decimal" placeholder="Empty: at the market once triggered" value={stopLimitStr} onChange={(e) => setStopLimit(e.target.value)} />
              <Err e={err} f="price" />
            </label>
          </>
        )}

        {kind === 'trailing' && (pos === 0 ? (
          <Notice>No {m.sym} position. A trailing stop closes one, so open a position first.</Notice>
        ) : (
          <>
            <label className="grid gap-1">
              <span className={label}>Trailing Distance (%)<span className="num">{TRAIL_MIN} to {TRAIL_MAX}</span></span>
              <span className="grid grid-cols-[minmax(0,1fr)_auto] gap-1">
                <input className={cx(INPUT, 'num')} inputMode="decimal" value={cbStr} onChange={(e) => setCb(e.target.value)} />
                <span className="flex gap-1">
                  {TRAIL_QUICK.map((c) => (
                    <button key={c} type="button" onClick={() => setCb(String(c))} className={cx('num h-9 rounded-sm border border-line-2 px-1.5 text-[12px]', cb === c ? 'bg-raised-2 text-fg' : 'text-fg-2 hover:bg-raised-2 hover:text-fg')}>{c}%</button>
                  ))}
                </span>
              </span>
              <Err e={err} f="callbackPct" />
            </label>
            <label className="grid gap-1">
              <span className={label}>Activation Price (optional)<span>mark {fmtPrice(m.mark, m.spec)}</span></span>
              <input className={cx(INPUT, 'num')} inputMode="decimal" placeholder={`Empty: follows from now; or ${long ? 'below' : 'above'} the mark`} value={actStr} onChange={(e) => setAct(e.target.value)} />
              <Err e={err} f="activationPrice" />
            </label>
            <p className="text-[12px] leading-relaxed text-fg-3">
              Closes your {pos > 0 ? 'long' : 'short'} at the market once the price comes back {cb > 0 ? `${cb}%` : 'the distance'} from its best{act > 0 ? ` after reaching ${fmtPrice(act, m.spec)}` : ''}.
              {trailAt != null && trailAt > 0 && <> The trigger starts at about <span className="num text-fg-2">{fmtPrice(trailAt, m.spec)}</span> and only moves your way.</>}
              {' '}Flume watches it itself: it is not on the venue&apos;s book, and works only while Flume runs.
            </p>
          </>
        ))}

        {kind === 'scale' && (
          <div className="grid gap-2">
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1">
                <span className={label}>From (USD)</span>
                <input className={cx(INPUT, 'num')} inputMode="decimal" value={fromStr} onChange={(e) => setFrom(e.target.value)} />
                <Err e={err} f="from" />
              </label>
              <label className="grid gap-1">
                <span className={label}>To (USD){from > 0 && to > 0 && <span className="num">{pctFrom(from, to, !long).toFixed(2)}%</span>}</span>
                <input className={cx(INPUT, 'num')} inputMode="decimal" value={toStr} onChange={(e) => setTo(e.target.value)} />
                <Err e={err} f="to" />
              </label>
            </div>
            <label className="grid gap-1">
              <span className={label}>Orders<span>{SCALE_RULES.minCount} to {SCALE_RULES.maxCount}</span></span>
              <input className={cx(INPUT, 'num')} type="number" min={SCALE_RULES.minCount} max={SCALE_RULES.maxCount} step={1} value={count} onChange={(e) => setCount(e.target.value)} />
              <Err e={err} f="count" />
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

        {!(kind === 'trailing' && pos === 0) && (
          <label className="grid gap-1">
            <span className={label}>{kind === 'scale' || kind === 'iceberg' ? 'Total Size' : 'Size'}<button type="button" onClick={flipUnit} className="text-accent hover:underline">{unitName} ⇄</button></span>
            <input className={cx(INPUT, 'num')} inputMode="decimal" placeholder={unit === 'usd' ? '0.00' : '0'} value={sizeStr} onChange={(e) => setSize(e.target.value)} />
            <span className="grid grid-cols-5 gap-1">
              {[0.1, 0.25, 0.5, 0.75, 1].map((p) => (
                <button key={p} type="button" onClick={() => setPct(p)} className="h-6 rounded-sm border border-line-2 text-[12px] text-fg-2 hover:bg-raised-2 hover:text-fg">{p * 100}%</button>
              ))}
            </span>
            {!closeOnly && (
              <span className="grid grid-cols-5 gap-1">
                {QUICK_USD.map((u) => (
                  <button key={u} type="button" onClick={() => setUsd(u)} className="num h-6 rounded-sm border border-line-2 text-[12px] text-fg-2 hover:bg-raised-2 hover:text-fg">{quickUsd(u)}</button>
                ))}
                <button type="button" disabled={!l1 || kind !== 'market'} onClick={() => l1 && setUsd(l1.size * l1.price)} title={l1 ? `What rests at the best ${long ? 'ask' : 'bid'}: ${fmtSize(l1.size, m.spec)} ${m.sym} at ${fmtPrice(l1.price, m.spec)}` : 'No book yet'} className="h-6 rounded-sm border border-line-2 text-[12px] text-fg-2 enabled:hover:bg-raised-2 enabled:hover:text-fg disabled:opacity-40">L1</button>
              </span>
            )}
            <Err e={err} f="size" />
          </label>
        )}

        {kind === 'iceberg' && (
          <label className="grid gap-1">
            <span className={label}>Visible Size ({unitName}){clipSteps > 0 && steps > 0 && <span className="num">{Math.ceil(steps / clipSteps)} clips</span>}</span>
            <input className={cx(INPUT, 'num')} inputMode="decimal" placeholder="Shown on the book at a time" value={clipStr} onChange={(e) => setClip(e.target.value)} />
            <Err e={err} f="visibleSize" />
            <span className="text-[12px] leading-snug text-fg-3">One clip rests at a time; Flume posts the next as each fills, while Flume runs.</span>
          </label>
        )}

        {!closeOnly && (
          <label className="grid gap-1">
            <span className={label}>Leverage<span className="num text-fg">{leverage}x</span></span>
            <input type="range" min={1} max={m.spec.maxLeverage} step={1} value={leverage} onChange={(e) => setLeverage(Number(e.target.value))} className="range w-full" style={fill(leverage, 1, m.spec.maxLeverage, HUE[levTone(leverage)])} />
            <Err e={err} f="leverage" />
          </label>
        )}

        {rests && (
          <div className="grid gap-1">
            <div role="group" aria-label="Time in force" className="flex items-center gap-0.5 text-[12px]">
              <span className="mr-auto text-fg-3">Time in Force</span>
              {tifs.map((t) => (
                <button key={t} type="button" aria-pressed={tifNow === t} onClick={() => pickTif(t)} title={TIF_NOTE[t]} className={cx('h-6 rounded-sm px-1.5', tifNow === t ? 'bg-raised-2 font-semibold text-fg' : 'text-fg-3 hover:text-fg')}>
                  {t === 'post' ? 'Post' : TIF_LABEL[t]}
                </button>
              ))}
            </div>
            <p className="text-[12px] leading-snug text-fg-3">{TIF_NOTE[tifNow]}</p>
            <Err e={err} f="tif" />
            {tifNow === 'gtd' && (
              <label className="mt-1 grid gap-1">
                <span className={label}>Cancel At
                  <span className="flex gap-2">
                    {GTD_QUICK.map(([l, ms]) => <button key={l} type="button" className="num text-accent hover:underline" onClick={() => setExpiry(localInput(Date.now() + ms))}>{l}</button>)}
                  </span>
                </span>
                <input type="datetime-local" className={cx(INPUT, 'num')} value={expiry} min={localInput(Date.now() + GTD_MIN_MS)} max={localInput(Date.now() + GTD_MAX_MS)} onChange={(e) => setExpiry(e.target.value)} />
                <Err e={err} f="expiresAt" />
              </label>
            )}
          </div>
        )}

        {kind !== 'trailing' && (
          <div className="flex flex-wrap gap-x-5 gap-y-1.5 text-[13px]">
            <label className="flex items-center gap-2"><input type="checkbox" checked={reduceOnly} onChange={(e) => { setReduceOnly(e.target.checked); if (e.target.checked) setWithTpSl(false); }} /> Reduce Only</label>
            <Err e={err} f="reduceOnly" />
            {tpslOk && <label className="flex items-center gap-2"><input type="checkbox" checked={withTpSl} onChange={(e) => setWithTpSl(e.target.checked)} /> Take Profit / Stop Loss</label>}
          </div>
        )}
        {ladder.length > 0 && (
          <ol className="num grid max-h-32 gap-0.5 overflow-y-auto rounded-sm border border-line bg-raised px-2 py-1.5 text-[12px]" aria-label="The ladder">
            {ladder.map((o, i) => (
              <li key={i} className={cx('flex justify-between', !(o.size >= m.spec.sizeStep) && 'text-ask-fg')}>
                <span className="text-fg-3">{i + 1}</span><span>{fmtPrice(o.price, m.spec)}</span><span>{fmtSize(o.size, m.spec)}</span>
              </li>
            ))}
          </ol>
        )}
        {tpslOk && withTpSl && (
          <div className="grid gap-1">
            <div className="grid grid-cols-2 gap-2">
              <label className="grid gap-1">
                <span className={label}>TP Price{tp > 0 && entryRef > 0 && <span className="num text-bid-fg">{pctFrom(entryRef, tp, long) >= 0 ? '+' : ''}{pctFrom(entryRef, tp, long).toFixed(2)}%</span>}</span>
                <input className={cx(INPUT, 'num')} inputMode="decimal" value={tpStr} onChange={(e) => setTp(e.target.value)} />
                <Err e={err} f="tpPrice" />
              </label>
              <label className="grid gap-1">
                <span className={label}>SL Price{sl > 0 && entryRef > 0 && <span className="num text-ask-fg">{pctFrom(entryRef, sl, long).toFixed(2)}%</span>}</span>
                <input className={cx(INPUT, 'num')} inputMode="decimal" value={slStr} onChange={(e) => setSl(e.target.value)} />
                <Err e={err} f="slPrice" />
              </label>
            </div>
            {kind !== 'market' && <p className="text-[12px] leading-snug text-fg-3">Placed once the order fills, for what filled. Percentages are from its {kind === 'stop' && !(stopLimit > 0) ? 'trigger' : 'price'}.</p>}
          </div>
        )}
        {kind === 'market' && !reduceOnly && notional > 0 && books && <VenueCosts books={books} usd={notional} buy={long} />}
        {kind === 'market' && <RoutePanel sym={m.sym} side={side} size={sizeRounded} leverage={leverage} spec={m.spec} reduceOnly={reduceOnly} protection={() => { setErr(null); return protection(); }} onDone={onDone} />}
        {/* A maker's quote is a trade of its own: it can carry neither. */}
        {kind === 'market' && rfq && !blocked && !reduceOnly && !withTpSl && <RfqPanel venue={rfq} sym={m.sym} side={side} size={sizeRounded} spec={m.spec} mark={m.mark} onDone={onDone} />}
        <Button size="sm" variant="ghost" className="w-full flex-none" onClick={onMultiLeg} title="Two to four market orders sent together, across your accounts">Multi-Leg Order</Button>
      </div>
      {/* What the order comes to, then the one button, held at the foot of the column whatever the form above needs. */}
      <div className="grid flex-none gap-3 border-t border-line p-3 short:gap-2 short:py-2">
        <dl className="num grid gap-1 text-[12px] short:gap-0">
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Order Value</dt><dd>{notional > 0 ? fmtUsd(notional) : '-'}</dd></div>
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Size</dt><dd>{steps > 0 ? `${fmtSize(sizeRounded, m.spec)} ${m.sym}` : '-'}</dd></div>
          {kind === 'iceberg' && <div className="flex justify-between"><dt className="font-sans text-fg-3">Shown at a Time</dt><dd>{clipSteps > 0 ? `${fmtSize(clip, m.spec)} ${m.sym}` : '-'}</dd></div>}
          {!closeOnly && <div className="flex justify-between"><dt className="font-sans text-fg-3" title="An estimate for this order on its own, from its leverage and the venue's maintenance margin.">Est. Liquidation</dt><dd className={liq != null ? 'text-ask-fg' : undefined}>{liq != null && liq > 0 ? fmtPrice(liq, m.spec) : '-'}</dd></div>}
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Margin Required</dt><dd className={margin > free ? 'text-ask-fg' : undefined}>{notional > 0 ? fmtUsd(margin) : '-'}</dd></div>
          <div className="flex justify-between"><dt className="font-sans text-fg-3">Fee</dt><dd>{notional > 0 ? `${fmtUsd((notional * feeBps) / 1e4, 4)} (${feeBps} bps ${maker ? 'maker' : 'taker'})` : `${feeBps} bps`}</dd></div>
          {kind === 'market' && <div className="flex justify-between"><dt className="font-sans text-fg-3" title="From the middle of the book: half the spread, then the walk through the orders resting there now.">Est. Slippage</dt><dd className={slip != null && slip > 50 ? 'text-ask-fg' : undefined}>{slipText(slip, notional)}</dd></div>}
          {sliceless && <div className="flex justify-between"><dt className="font-sans text-fg-3">Max Slippage</dt><dd>0.5%</dd></div>}
        </dl>
        {blocked ? <Notice tone="warn">{blocked}</Notice> : (
          <Button size="lg" onClick={() => void submit()} disabled={sending || !(steps > 0) || (kind === 'trailing' && pos === 0)} className={cx('w-full text-white', long ? '!bg-bid' : '!bg-ask')}>
            {sending ? 'Sending' : kind === 'trailing' ? 'Set Trailing Stop' : `${long ? 'Buy / Long' : 'Sell / Short'} ${m.sym}`}
          </Button>
        )}
        {err && !(err.field && here.has(err.field)) && <p role="alert" className="text-[13px] text-ask-fg">{err.message}</p>}
      </div>
    </section>
  );
}

/** The fourth order-type tab: a menu of the Pro types, showing the one picked. Trailing needs a position to close. */
function ProTab({ kind, canTrail, onPick }: { kind: TicketKind; canTrail: boolean; onPick: (k: TicketKind) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => box.current && !box.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  const on = (PRO as readonly TicketKind[]).includes(kind);
  return (
    <div ref={box} className="relative flex flex-none">
      <button role="tab" aria-selected={on} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} className={cx('flex h-full items-center gap-1 px-2.5 text-[13px] whitespace-nowrap', on ? 'font-semibold text-fg shadow-[inset_0_-2px_0_var(--accent)]' : 'text-fg-3 hover:text-fg')}>
        {on ? KIND_TAB[kind] : 'Pro'}<CaretDownIcon size={11} aria-hidden />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 top-full z-20 mt-px grid w-56 rounded-sm border border-line-2 bg-raised py-1 shadow-lg">
          {PRO.map((k) => {
            const off = k === 'trailing' && !canTrail;
            return (
              <button key={k} role="menuitem" type="button" disabled={off} onClick={() => { onPick(k); setOpen(false); }} className={cx('grid px-3 py-1.5 text-left enabled:hover:bg-raised-2 disabled:opacity-40', kind === k && 'bg-raised-2')}>
                <span className="text-[13px] font-medium text-fg">{KIND_TAB[k]}</span>
                <span className="text-[12px] text-fg-3">{off ? 'Needs an open position to close' : PRO_NOTE[k]}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ---- the blotter ----

/** `done`: what to say once it is through, or how to read the answer: an Error is shown as one. */
type Run = (id: string, path: string, body?: unknown, done?: string | ((r: never) => string | Error)) => Promise<boolean>;
/** A close is a market order with a price limit: a thin book can leave some of it, or all. */
const STILL_OPEN = 'The book had too little within the price limit. Its take profit and stop loss stay; try Close again, or close it in slices with TWAP Exit.';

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
  const lev = (x: MarketState) => leverageOf(x.position, openedLeverage(state, x.sym));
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
                    <Button size="xs" variant="danger" disabled={busy !== null} onClick={() => void run(`close:${x.sym}`, '/manual/close', { sym: x.sym }, (r: { left?: number }) => (r.left
                      ? new Error(`${fmtSize(Math.abs(r.left), x.spec)} ${x.sym} is still open. ${STILL_OPEN}`) : `${x.sym} closed.`))}>{busy === `close:${x.sym}` ? 'Closing' : 'Close'}</Button>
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
  const bad = unreadable(tpStr) || unreadable(slStr);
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
      <Button size="sm" disabled={busy !== null || bad || !(tpN > 0 || slN > 0)} onClick={async () => {
        if (await run(`protect:${m.sym}`, '/manual/protect', { sym: m.sym, tpPrice: tpN > 0 ? tpN : undefined, slPrice: slN > 0 ? slN : undefined }, `${m.sym} take profit / stop loss set.`)) onDone();
      }}>{busy === `protect:${m.sym}` ? 'Setting' : 'Set'}</Button>
      {bad ? <span role="alert" className="text-[12px] text-ask-fg">{UNREADABLE}</span>
        : <span className="text-[12px] text-fg-3">Reduce-only, for the whole position, triggered by the mark price.</span>}
    </div>
  );
}

const ROLE: Record<ManualOrderView['role'], string> = { entry: '', close: 'reduce only', tp: 'take profit', sl: 'stop loss' };
const kindName = (o: ManualOrderView) =>
  o.kind === 'stop' ? (o.price != null ? 'Stop Limit' : 'Stop Market') : o.kind === 'trailing' ? 'Trailing Stop' : o.kind === 'iceberg' ? 'Iceberg' : o.kind === 'market' ? 'Market' : 'Limit';
/** When a good-till-date order ends: the time today, else the day and the time. */
const until = (t: number) => (new Date(t).toDateString() === new Date().toDateString()
  ? fmtTime(t, false)
  : new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));

function OrdersTable({ state, orders, busy, selected, onSelect, onPick, run, onNotice }: { state: DashboardState; orders: ManualOrderView[]; busy: string | null; selected: string[]; onSelect: (keys: string[]) => void; onPick: (s: MarketSym) => void; run: Run; onNotice: (s: string) => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  if (!orders.length) return <p className="px-2.5 py-4 text-[13px] text-fg-3">No open orders. Limit, stop, trailing and iceberg orders you place here, and the take profits and stop losses on your positions, show here until they fill or you cancel them.</p>;
  const all = orders.every((o) => selected.includes(o.key));
  const toggle = (key: string) => onSelect(selected.includes(key) ? selected.filter((k) => k !== key) : [...selected, key]);
  return (
    <table className="w-full text-[13px]">
      <thead>
        <tr className={HEAD}>
          <th className="w-7 pl-2.5">
            <input
              type="checkbox" aria-label="Select every order" checked={all} onChange={() => onSelect(all ? [] : orders.map((o) => o.key))}
              ref={(el) => { if (el) el.indeterminate = !all && selected.length > 0; }}
            />
          </th>
          <th className="max-xl:hidden">Time</th><th>Market</th><th>Type</th><th>Side</th><th className="text-right">Size</th><th className="text-right">Price</th><th className="text-right">Trigger</th><th className="pl-4">TIF</th><th className="text-right max-xl:hidden">Value</th><th className="pr-2.5 text-right" />
        </tr>
      </thead>
      <tbody className="num">
        {orders.map((o) => {
          const m = state.markets[o.sym];
          const spec = m?.spec;
          const total = o.kind === 'iceberg' ? o.total ?? o.size : o.size;
          const px = o.price ?? o.triggerPrice ?? m?.mark ?? 0;
          const cb = o.callbackPct;
          const then = o.then && (o.then.tpPrice != null || o.then.slPrice != null) ? o.then : null;
          return [
            <tr key={o.key} className={cx('h-[26px] border-t border-line', selected.includes(o.key) && 'bg-raised')}>
              <td className="pl-2.5"><input type="checkbox" aria-label={`Select the ${o.sym} ${kindName(o).toLowerCase()}`} checked={selected.includes(o.key)} onChange={() => toggle(o.key)} /></td>
              <td className="text-fg-3 max-xl:hidden">{fmtTime(o.placedAt)}</td>
              <td className="font-sans font-semibold"><SymButton sym={o.sym} onPick={onPick} /></td>
              <td className="font-sans whitespace-nowrap">
                {kindName(o)}{ROLE[o.role] && o.kind !== 'trailing' && <span className="text-fg-3"> · {ROLE[o.role]}</span>}
                {then && <span className="text-fg-3" title={`Placed once it fills: ${[then.tpPrice != null && `take profit ${fmtPrice(then.tpPrice, spec)}`, then.slPrice != null && `stop loss ${fmtPrice(then.slPrice, spec)}`].filter(Boolean).join(', ')}.`}> · TP/SL on fill</span>}
              </td>
              <td className={cx('font-sans', o.side === 'bid' ? 'text-bid-fg' : 'text-ask-fg')}>{o.side === 'bid' ? 'Buy' : 'Sell'}</td>
              <td className="text-right whitespace-nowrap">
                {o.kind === 'iceberg'
                  ? <span title={`${fmtSize(o.filled ?? 0, spec)} of ${fmtSize(total, spec)} filled, ${fmtSize(o.size, spec)} shown at a time`}>{fmtSize(o.filled ?? 0, spec)} / {fmtSize(total, spec)}<span className="text-fg-3"> · clip {fmtSize(o.size, spec)}</span></span>
                  : <>{fmtSize(o.size, spec)}{(o.filled ?? 0) > 0 && <span className="text-fg-3"> ({fmtSize(o.filled!, spec)} filled)</span>}</>}
              </td>
              <td className="text-right">{o.price == null ? 'Market' : fmtPrice(o.price, spec)}</td>
              <td className="text-right whitespace-nowrap">
                {o.kind === 'trailing' ? (
                  <span title={o.extreme != null ? `Follows the best mark (${fmtPrice(o.extreme, spec)}) at ${cb}%, and closes at the market when the price comes back to the trigger.` : o.activationPrice != null ? `Starts following once the mark reaches ${fmtPrice(o.activationPrice, spec)}.` : 'Starts following on the next tick.'}>
                    {o.triggerPrice != null ? fmtPrice(o.triggerPrice, spec) : o.activationPrice != null ? <span className="text-fg-3">from {fmtPrice(o.activationPrice, spec)}</span> : '-'}
                    <span className="text-fg-3"> · {cb}%</span>
                  </span>
                ) : o.triggerPrice == null ? '-' : fmtPrice(o.triggerPrice, spec)}
              </td>
              <td className="pl-4 font-sans whitespace-nowrap text-fg-2">{!o.tif ? <span className="text-fg-3">-</span> : o.tif === 'gtd' && o.expiresAt != null ? <span title={new Date(o.expiresAt).toLocaleString('en-GB')}>GTD {until(o.expiresAt)}</span> : TIF_LABEL[o.tif]}</td>
              <td className="text-right max-xl:hidden">{fmtUsd(total * px)}</td>
              <td className="pr-2.5 text-right font-sans whitespace-nowrap">
                <span className="inline-flex gap-1">
                  <Button size="xs" variant="ghost" aria-expanded={editing === o.key} onClick={() => setEditing(editing === o.key ? null : o.key)}>Edit</Button>
                  <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => void run(`cancel:${o.key}`, '/manual/orders/cancel', { key: o.key })}>{busy === `cancel:${o.key}` ? 'Cancelling' : 'Cancel'}</Button>
                </span>
              </td>
            </tr>,
            editing === o.key ? (
              <tr key={`${o.key}:edit`} className="border-t border-line bg-raised">
                <td colSpan={11} className="px-2.5 py-2"><Amend o={o} spec={spec} onDone={(t) => { setEditing(null); onNotice(t); }} onClose={() => setEditing(null)} /></td>
              </tr>
            ) : null,
          ];
        })}
      </tbody>
    </table>
  );
}

/**
 * Change a working order in place: its price, size or trigger, a trailing stop's distance, an iceberg's price or total.
 * Only what changed is sent. A venue that cannot amend gets the order cancelled and placed again, for what is left.
 */
function Amend({ o, spec, onDone, onClose }: { o: ManualOrderView; spec?: MarketSpec; onDone: (s: string) => void; onClose: () => void }) {
  const pd = spec ? decimalsOf(spec.priceTick) : 2;
  const sd = spec ? decimalsOf(spec.sizeStep) : 4;
  const hasPrice = o.kind === 'limit' || o.kind === 'iceberg' || (o.kind === 'stop' && o.price != null);
  const hasTrigger = o.kind === 'stop';
  const trailing = o.kind === 'trailing';
  const sizeNow = o.kind === 'iceberg' ? o.total ?? o.size : o.size;
  const [priceStr, setPrice] = useState(o.price != null ? o.price.toFixed(pd) : '');
  const [trigStr, setTrig] = useState(o.triggerPrice != null && hasTrigger ? o.triggerPrice.toFixed(pd) : '');
  const [cbStr, setCb] = useState(o.callbackPct != null ? String(o.callbackPct) : '');
  const [sizeStr, setSize] = useState(sizeNow.toFixed(sd));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<FieldError | null>(null);
  const p = num(priceStr), t = num(trigStr), cb = num(cbStr), s = num(sizeStr);
  const change: { price?: number; triggerPrice?: number; callbackPct?: number; size?: number } = {};
  if (hasPrice && p > 0 && p !== o.price) change.price = p;
  if (hasTrigger && t > 0 && t !== o.triggerPrice) change.triggerPrice = t;
  if (trailing && cb > 0 && cb !== o.callbackPct) change.callbackPct = cb;
  if (s > 0 && Math.abs(s - sizeNow) > (spec?.sizeStep ?? 1e-9) / 2) change.size = s;
  const changed = Object.keys(change).length > 0;
  // One box that cannot be read holds back the others: they would be saved without it.
  const bad = (hasPrice && unreadable(priceStr)) || (hasTrigger && unreadable(trigStr)) || (trailing && unreadable(cbStr)) || unreadable(sizeStr);
  const save = async () => {
    setBusy(true);
    setErr(null);
    try {
      await api('/manual/orders/amend', { method: 'POST', body: { key: o.key, ...change } });
      onDone(`${o.sym} ${kindName(o).toLowerCase()} changed.`);
    } catch (e) {
      setErr(errorOf(e, 'Could not change it.'));
    } finally {
      setBusy(false);
    }
  };
  const field = 'grid gap-1 text-[12px] text-fg-3';
  const box = cx(INPUT, 'num h-7 w-32');
  return (
    <div className="grid gap-1.5 font-sans">
      <div className="flex flex-wrap items-start gap-3">
        {hasTrigger && (
          <label className={field}>
            {o.role === 'tp' ? 'Take Profit' : o.role === 'sl' ? 'Stop Loss' : 'Trigger'}
            <input className={box} inputMode="decimal" value={trigStr} onChange={(e) => setTrig(e.target.value)} />
            <Err e={err} f="triggerPrice" />
          </label>
        )}
        {hasPrice && (
          <label className={field}>
            {o.kind === 'stop' ? 'Limit Price' : 'Price'}
            <input className={box} inputMode="decimal" value={priceStr} onChange={(e) => setPrice(e.target.value)} />
            <Err e={err} f="price" />
          </label>
        )}
        {trailing && (
          <label className={field}>
            Trailing Distance (%)
            <input className={box} inputMode="decimal" value={cbStr} onChange={(e) => setCb(e.target.value)} />
            <Err e={err} f="callbackPct" />
          </label>
        )}
        <label className={field}>
          {o.kind === 'iceberg' ? `Total Size (${fmtSize(o.filled ?? 0, spec)} filled)` : 'Size'} ({o.sym})
          <input className={box} inputMode="decimal" value={sizeStr} onChange={(e) => setSize(e.target.value)} />
          <Err e={err} f="size" />
        </label>
        <span className="flex gap-1.5 self-end">
          <Button size="sm" disabled={busy || bad || !changed} onClick={() => void save()}>{busy ? 'Saving' : 'Save'}</Button>
          <Button size="sm" variant="ghost" disabled={busy} onClick={onClose}>Close</Button>
        </span>
      </div>
      {bad && <p role="alert" className="text-[12px] text-ask-fg">{UNREADABLE}</p>}
      {err && !(err.field && ['price', 'triggerPrice', 'callbackPct', 'size'].includes(err.field)) && <p role="alert" className="text-[12px] text-ask-fg">{err.message}</p>}
      <p className="text-[12px] text-fg-3">
        {trailing ? 'A new distance moves the trigger at once, from the best price so far.'
          : o.kind === 'iceberg' ? 'A new price takes the resting clip off and shows the next at the new price.'
          : 'Changed in place where the venue allows it; otherwise cancelled and placed again for what has not filled.'}
      </p>
    </div>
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
