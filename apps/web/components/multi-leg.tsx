'use client';

// A multi-leg order: two to four market orders sent together across the user's accounts in this mode (a spread, a
// basis trade, one market long on one venue and short on another). The server sends every leg at once, then cuts back
// any leg that filled more than the least-filled one by more than the tolerance, so the legs stay in proportion.

import { XIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { VENUES, isMarketSym, type MarketSym, type Side, type VenueAccountView, type VenueId } from '@monday/core';
import { ApiError, api } from '@/lib/api';
import { fmtUsd } from '@/lib/format';
import type { MarketRow } from '@/lib/markets';
import { currentMode, currentSlot, currentVenue } from '@/lib/venue';
import { Button, INPUT, Notice, cx } from './ui';
import { useVenues } from './venue-picker';

interface Leg { id: number; account: string; sym: string; side: Side; size: string; leverage: string }
/** What POST /api/multileg did with each leg, in the order sent. */
interface LegResult { venue: VenueId; slot: number; sym: MarketSym; side: Side; size: number; filled: number; unwound: number; error: string | null }

const MAX_LEGS = 4;
const keyOf = (a: { venue: VenueId; slot: number }) => `${a.venue}:${a.slot}`;
const accountOf = (k: string) => {
  const [venue, slot] = k.split(':');
  return { venue: venue as VenueId, slot: Number(slot) };
};
let ids = 0;
const newLeg = (account: string, sym: string, side: Side): Leg => ({ id: ids++, account, sym, side, size: '', leverage: '3' });
const n = (s: string) => (s.trim() === '' ? NaN : Number(s));
const sizeText = (v: number) => String(+v.toPrecision(8));

export function MultiLeg({ open, sym, onClose }: { open: boolean; sym: MarketSym; onClose: () => void }) {
  const venues = useVenues();
  const accounts = (venues.data?.accounts ?? []).filter((a) => a.connected);
  const [legs, setLegs] = useState<Leg[]>([]);
  const [slipStr, setSlip] = useState('50');
  const [tolStr, setTol] = useState('5');
  /** A basis trade's least edge, bps: sent only while selling pays this much over buying. Empty: no check. */
  const [edgeStr, setEdge] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [edgeError, setEdgeError] = useState(false);
  const [result, setResult] = useState<LegResult[] | null>(null);

  // Two legs to start: the chart's market on this tab's account, and the same market the other way on another account.
  useEffect(() => {
    if (!open || legs.length || !accounts.length) return;
    const mine = accounts.find((a) => a.venue === currentVenue() && a.slot === currentSlot()) ?? accounts[0];
    const other = accounts.find((a) => a !== mine) ?? mine;
    setLegs([newLeg(keyOf(mine), sym, 'bid'), newLeg(keyOf(other), sym, 'ask')]);
  }, [open, accounts.length]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [open, onClose]);
  if (!open) return null;

  const several = (v: VenueId) => accounts.filter((a) => a.venue === v).length > 1;
  const nameOf = (a: Pick<VenueAccountView, 'venue' | 'slot' | 'label'>) => `${VENUES[a.venue].name}${several(a.venue) ? ` ${a.label ?? `#${a.slot + 1}`}` : ''}`;
  const set = (id: number, patch: Partial<Leg>) => {
    setLegs((ls) => ls.map((l) => (l.id === id ? { ...l, ...patch } : l)));
    setResult(null);
  };
  const slip = n(slipStr), tol = n(tolStr), edge = edgeStr.trim() === '' ? null : n(edgeStr);
  const edgeOk = edge == null || (edge >= -1000 && edge <= 1000);
  // The edge compares one market on two venues: the first buy leg against the first sell leg.
  const buy = legs.find((l) => l.side === 'bid'), sell = legs.find((l) => l.side === 'ask');
  const basis = Boolean(buy && sell && buy.sym.trim().toLowerCase() === sell.sym.trim().toLowerCase() && buy.account.split(':')[0] !== sell.account.split(':')[0]);
  const ready = legs.length >= 2 && legs.every((l) => l.account && isMarketSym(l.sym.trim()) && n(l.size) > 0 && n(l.leverage) >= 1) && slip >= 1 && slip <= 500 && tol >= 0 && tol <= 50 && edgeOk;

  const send = async () => {
    setSending(true);
    setError(null);
    setEdgeError(false);
    setResult(null);
    try {
      const r = await api<{ legs: LegResult[] }>('/multileg', {
        method: 'POST',
        body: {
          legs: legs.map((l) => ({ ...accountOf(l.account), sym: l.sym.trim(), side: l.side, size: n(l.size), leverage: n(l.leverage) })),
          maxSlippageBps: slip, tolerancePct: tol, ...(edge != null && { minEdgeBps: edge }),
        },
      });
      setResult(r.legs);
    } catch (e) {
      setError(e instanceof Error ? e.message.split('\n')[0] : 'Could not send the legs.');
      setEdgeError(e instanceof ApiError && e.field === 'minEdgeBps');
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60 p-2" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <section role="dialog" aria-modal="true" aria-labelledby="multi-leg-title" className="panel max-h-[92dvh] w-full max-w-[780px] shadow-2xl">
        <header className="flex h-9 flex-none items-center justify-between border-b border-line px-3">
          <h2 id="multi-leg-title" className="text-[12px] font-semibold uppercase tracking-[0.06em]">Multi-Leg Order</h2>
          <button type="button" onClick={onClose} aria-label="Close" className="grid size-6 place-items-center text-fg-3 hover:text-fg"><XIcon size={14} /></button>
        </header>
        <div className="scroll grid min-h-0 gap-3 p-3">
          <p className="text-[12px] leading-relaxed text-fg-3">
            Two to four market orders sent together, across your connected accounts: a spread, a basis trade, or one market long on one venue and short on another. If one leg fills more than the others by more than the tolerance, Flume cuts it back at the market so the legs stay in proportion.
          </p>
          {venues.isLoading ? <p className="text-[13px] text-fg-3">Loading your accounts.</p> : !accounts.length ? (
            <Notice>No connected accounts in this mode. Connect a venue on the Venues page first.</Notice>
          ) : (
            <>
              <div className="grid gap-2">
                <div className="label hidden grid-cols-[1.25rem_minmax(0,1.3fr)_minmax(0,1fr)_7.5rem_minmax(0,1fr)_4.5rem_1.5rem] gap-2 sm:grid">
                  <span /><span>Account</span><span>Market</span><span>Side</span><span>Size (coins)</span><span>Leverage</span><span />
                </div>
                {legs.map((l, i) => (
                  <LegRow
                    key={l.id} i={i} leg={l} accounts={accounts} nameOf={nameOf} onChange={(p) => set(l.id, p)}
                    onRemove={legs.length > 2 ? () => { setLegs((ls) => ls.filter((x) => x.id !== l.id)); setResult(null); } : undefined}
                  />
                ))}
                <div>
                  <Button size="xs" variant="ghost" disabled={legs.length >= MAX_LEGS} onClick={() => { setLegs((ls) => [...ls, newLeg(ls[ls.length - 1]?.account ?? keyOf(accounts[0]), sym, 'bid')]); setResult(null); }}>
                    Add Leg
                  </Button>
                </div>
              </div>
              <div className="flex flex-wrap items-end gap-3 border-t border-line pt-3">
                <label className="grid gap-1 text-[12px] text-fg-3">
                  Max Slippage (bps)
                  <input type="number" min={1} max={500} step={1} value={slipStr} onChange={(e) => setSlip(e.target.value)} className={cx(INPUT, 'num h-8 w-28')} />
                </label>
                <label className="grid gap-1 text-[12px] text-fg-3" title="How much more one leg may fill than the least-filled one, as a share of its size, before Flume cuts it back.">
                  Tolerance (%)
                  <input type="number" min={0} max={50} step={0.5} value={tolStr} onChange={(e) => setTol(e.target.value)} className={cx(INPUT, 'num h-8 w-28')} />
                </label>
                <label className="grid gap-1 text-[12px] text-fg-3" title="A basis trade: the legs are sent only while selling the sell leg pays at least this many bps over buying the buy leg, both read from their books now. Otherwise nothing is sent.">
                  Min Edge (bps)
                  <input type="number" min={-1000} max={1000} step={0.5} value={edgeStr} placeholder="Off" onChange={(e) => { setEdge(e.target.value); setEdgeError(false); }} aria-invalid={!edgeOk || edgeError || undefined} className={cx(INPUT, 'num h-8 w-28', (!edgeOk || edgeError) && 'border-ask')} />
                </label>
                <Button size="md" className="ml-auto" disabled={sending || !ready} onClick={() => void send()}>
                  {sending ? 'Sending' : `Send ${legs.length} Legs at Market`}
                </Button>
              </div>
              <p className={cx('text-[12px]', edge != null && !basis ? 'text-warn' : 'text-fg-3')}>
                {edge != null && !basis
                  ? 'Min edge applies when a buy leg and a sell leg trade the same market on different venues. Here the server will refuse it.'
                  : 'Min edge applies when both legs are the same market on different venues (a basis trade): sent only while the sell pays at least that over the buy. Empty: off.'}
              </p>
              {error && <p role="alert" className="text-[13px] text-ask-fg">{error}</p>}
              {result && (
                <table className="num w-full text-[12px]" aria-label="What each leg did">
                  <thead>
                    <tr className="label text-left [&>th]:pb-1 [&>th]:font-normal">
                      <th>Leg</th><th>Account</th><th>Market</th><th>Side</th><th className="text-right">Size</th><th className="text-right">Filled</th><th className="text-right">Unwound</th><th className="pl-3">Result</th>
                    </tr>
                  </thead>
                  <tbody>
                    {result.map((r, i) => (
                      <tr key={i} className="h-[24px] border-t border-line">
                        <td className="text-fg-3">{i + 1}</td>
                        <td className="font-sans">{nameOf({ venue: r.venue, slot: r.slot, label: accounts.find((a) => a.venue === r.venue && a.slot === r.slot)?.label ?? null })}</td>
                        <td className="font-sans font-semibold">{r.sym}</td>
                        <td className={cx('font-sans', r.side === 'bid' ? 'text-bid-fg' : 'text-ask-fg')}>{r.side === 'bid' ? 'Buy' : 'Sell'}</td>
                        <td className="text-right">{sizeText(r.size)}</td>
                        <td className="text-right">{sizeText(r.filled)}</td>
                        <td className={cx('text-right', r.unwound > 0 && 'text-warn')}>{r.unwound > 0 ? sizeText(r.unwound) : '-'}</td>
                        <td className={cx('max-w-[14rem] truncate pl-3 font-sans', r.error ? 'text-ask-fg' : r.filled + 1e-12 >= r.size ? 'text-bid-fg' : 'text-warn')} title={r.error ?? undefined}>
                          {r.error ?? (r.filled + 1e-12 >= r.size ? 'Filled' : r.filled > 0 ? 'Part filled' : 'Not filled')}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </div>
      </section>
    </div>
  );
}

/** One leg: the account, its venue's markets to pick from, side, size and leverage. */
function LegRow({ i, leg, accounts, nameOf, onChange, onRemove }: {
  i: number; leg: Leg; accounts: VenueAccountView[]; nameOf: (a: VenueAccountView) => string; onChange: (p: Partial<Leg>) => void; onRemove?: () => void;
}) {
  const { venue, slot } = accountOf(leg.account);
  // The same query as useMarkets on that venue: one venue's list is fetched once for every leg on it.
  const markets = useQuery({ queryKey: ['markets', venue, currentMode()], queryFn: () => api<MarketRow[]>('/markets', { venue, slot }), staleTime: 30_000, enabled: Boolean(leg.account) });
  const want = leg.sym.trim().toLowerCase();
  const row = markets.data?.find((r) => r.sym.toLowerCase() === want);
  const size = n(leg.size), lev = n(leg.leverage);
  const list = `multi-leg-markets-${leg.id}`;
  const missing = Boolean(want) && markets.data && !row;
  return (
    <div className="grid gap-1">
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-[1.25rem_minmax(0,1.3fr)_minmax(0,1fr)_7.5rem_minmax(0,1fr)_4.5rem_1.5rem] sm:items-center">
        <span className="num hidden text-[12px] text-fg-3 sm:block">{i + 1}</span>
        <select aria-label={`Leg ${i + 1} account`} value={leg.account} onChange={(e) => onChange({ account: e.target.value })} className={cx(INPUT, 'col-span-2 h-8 px-2 text-[13px] sm:col-span-1')}>
          {accounts.map((a) => <option key={keyOf(a)} value={keyOf(a)}>{nameOf(a)}</option>)}
        </select>
        <input
          aria-label={`Leg ${i + 1} market`} list={list} value={leg.sym} spellCheck={false} autoComplete="off" placeholder="BTC"
          onChange={(e) => onChange({ sym: e.target.value })} onBlur={() => row && row.sym !== leg.sym && onChange({ sym: row.sym })}
          className={cx(INPUT, 'num h-8 px-2 text-[13px]', missing && 'border-ask')}
        />
        <datalist id={list}>{(markets.data ?? []).map((r) => <option key={r.sym} value={r.sym} />)}</datalist>
        <div role="group" aria-label={`Leg ${i + 1} side`} className="grid h-8 grid-cols-2 gap-0.5 rounded-sm bg-raised p-0.5">
          {(['bid', 'ask'] as const).map((s) => (
            <button key={s} type="button" aria-pressed={leg.side === s} onClick={() => onChange({ side: s })} className={cx('rounded-sm text-[12px] font-semibold', leg.side === s ? (s === 'bid' ? 'bg-bid text-white' : 'bg-ask text-white') : 'text-fg-2 hover:text-fg')}>
              {s === 'bid' ? 'Buy' : 'Sell'}
            </button>
          ))}
        </div>
        <input aria-label={`Leg ${i + 1} size`} type="number" min={0} step="any" inputMode="decimal" value={leg.size} placeholder="0" onChange={(e) => onChange({ size: e.target.value })} className={cx(INPUT, 'num h-8 px-2 text-[13px]')} />
        <input aria-label={`Leg ${i + 1} leverage`} type="number" min={1} max={row?.maxLeverage} step={1} value={leg.leverage} onChange={(e) => onChange({ leverage: e.target.value })} className={cx(INPUT, 'num h-8 px-2 text-[13px]', row && lev > row.maxLeverage && 'border-ask')} />
        {onRemove ? (
          <button type="button" onClick={onRemove} aria-label={`Remove leg ${i + 1}`} className="grid size-6 place-items-center text-fg-3 hover:text-ask-fg"><XIcon size={12} /></button>
        ) : <span className="hidden sm:block" />}
      </div>
      <p className="num text-[12px] text-fg-3 sm:pl-[1.75rem]">
        {missing ? <span className="text-ask-fg">{VENUES[venue].name} does not list {leg.sym.trim()}.</span>
          : row?.mark ? <>{size > 0 ? `about ${fmtUsd(size * row.mark)} at ${row.mark.toLocaleString('en-US', { maximumFractionDigits: 8 })}` : `mark ${row.mark.toLocaleString('en-US', { maximumFractionDigits: 8 })}`} · up to {row.maxLeverage}x</>
          : ' '}
      </p>
    </div>
  );
}
