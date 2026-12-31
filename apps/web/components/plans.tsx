'use client';

import { ShieldCheckIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { Fragment, useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { venueName } from '@/lib/venue';
import { VENUES, MODE_LABEL, OUTCOME_LABEL, STYLE_LABEL, TRAJECTORY_LABEL, TREND_LABEL, exitOf, planPnl, priceAway, sideOf, unstarted, usd, type DashboardState, type MarketSpec, type MarketSym, type PlanView, type TwapAmend, type TwapInput } from '@monday/core';
import { tone } from './agent';
import { Sparkline } from './charts';
import { ModeCards } from './new-menu';
import { startWords } from './plan-schedule';
import { hoursText, refModeLabel } from './policy-form';
import type { ChartLevel } from './price-chart';
import { ExitForm } from './twap-exit';
import { Button, Field, INPUT, SymButton, Tag, cx } from './ui';
import { ApiError, api } from '@/lib/api';
import { ago, fmtBps, fmtPrice, fmtSigned, fmtSize, fmtTime } from '@/lib/format';

const STATUS: Record<PlanView['status'], { label: string; tone: 'neutral' | 'accent' | 'bid' }> = {
  waiting: { label: 'Waiting', tone: 'neutral' }, entering: { label: 'Entering', tone: 'accent' }, open: { label: 'Open', tone: 'bid' }, done: { label: 'Done', tone: 'neutral' },
};

const PAUSED = { label: 'Paused', tone: 'neutral' } as const;
const SCHEDULED = { label: 'Scheduled', tone: 'neutral' } as const;
const EXITING = { label: 'Exiting', tone: 'accent' } as const;
const KIND_SHORT = { trade: 'Scalp', twap: 'TWAP', neutral: 'Neutral', liquidity: 'Liquidity' } as const;
const what = (p: PlanView) =>
  p.input.kind === 'twap' ? `TWAP ${p.input.exit ? `closing ${p.input.exit.sharePct}% of the position, ` : ''}${STYLE_LABEL[p.input.style].toLowerCase()}`
    : p.input.kind === 'neutral' ? `Delta Neutral: ${venueName()} ${p.input.bias}, ${VENUES[p.input.hedgeVenue].name} ${p.input.bias === 'long' ? 'short' : 'long'}`
      : p.input.kind === 'liquidity' ? `Liquidity Bot, ${p.input.mode}, both sides`
        : `Scalping ${p.input.frame}`;
/** What a plan was set to start at, in words; empty for one that started at once. */
export const startAt = ({ input }: PlanView, spec?: MarketSpec) => {
  const at = startWords(input, spec);
  return at && `${at}${input.repeatDaily ? ', daily' : ''}`;
};
/** The same for a plan still waiting for it, else null. */
export const startsText = (p: PlanView, spec?: MarketSpec) => (p.status !== 'done' && (p.startsAt != null || unstarted(p)) ? startAt(p, spec) || null : null);

/** A Delta Neutral pair's funding earned over time (NeutralView.carry, read each hour), as a small line. */
export function CarrySpark({ carry, className }: { carry?: { t: number; usd: number }[]; className?: string }) {
  if (!carry || carry.length < 2) return null;
  const last = carry[carry.length - 1];
  const hours = Math.max(1, Math.round((last.t - carry[0].t) / 3_600_000));
  const tip = `Funding earned over ${hours} h: ${carry.slice(-6).map((c) => `${fmtTime(c.t, false)} ${fmtSigned(c.usd)}`).join(', ')}`;
  return (
    <span className={cx('inline-flex items-center gap-1.5', className)} title={tip} role="img" aria-label={tip}>
      <span className="block h-3.5 w-14"><Sparkline values={carry.map((c) => c.usd)} tone={last.usd >= 0 ? 'bid' : 'ask'} fill={false} /></span>
    </span>
  );
}
/** A yearly rate, signed, to one decimal. */
export const apr = (v: number | null | undefined) => (v == null ? '-' : `${v > 0 ? '+' : ''}${v.toFixed(1)}%`);

/**
 * Stop, cancel, close, pause or start a plan again. Closing at market and starting again (new trades on the account) are
 * one click away from a mistake: the first click asks, the second within a few seconds does it. `confirm` names what
 * is asked, as `close:12`, `again:12` or `rest:12`.
 */
export function usePlanActions(onError: (message: string) => void) {
  const [busy, setBusy] = useState<number | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  useEffect(() => {
    if (confirm == null) return;
    const t = setTimeout(() => setConfirm(null), 4_000);
    return () => clearTimeout(t);
  }, [confirm]);
  /** True on the second click of a confirmed action; the first only asks. */
  const sure = (what: string) => {
    if (confirm !== what) {
      setConfirm(what);
      return false;
    }
    setConfirm(null);
    return true;
  };
  const post = async (p: PlanView, path: string, body?: unknown) => {
    setBusy(p.id);
    try {
      await api(`/plans/${p.id}/${path}`, { method: 'POST', body });
    } catch (e) {
      onError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(null);
    }
  };
  /** `ask`: a close is confirmed first. Not one that holds nothing yet, where there is nothing to sell by mistake. */
  const act = async (p: PlanView, close: boolean, ask = close) => {
    if (ask && !sure(`close:${p.id}`)) return;
    setConfirm(null);
    await post(p, 'cancel', { close });
  };
  /** Pause a running plan (nothing new is sent; what it holds keeps its stop loss and take profit), or resume it. */
  const pause = (p: PlanView) => post(p, p.pausedByUser ? 'resume' : 'pause');
  /** Start a finished plan again: the same, or (a TWAP) only what it did not fill. */
  const again = async (p: PlanView, remaining: boolean) => {
    if (sure(`${remaining ? 'rest' : 'again'}:${p.id}`)) await post(p, 'again', { remaining });
  };
  return { busy, confirm, act, pause, again };
}

/** A running plan's control: Close (with confirm) once it holds a position, else Cancel, or Stop for a scalping session. A TWAP that closes has two: Stop leaves the rest open, Close Now closes the whole position at market (Close All when the exit was for a share of it). */
export function PlanButton({ p, actions }: { p: PlanView; actions: ReturnType<typeof usePlanActions> }) {
  const { busy, confirm, act } = actions;
  if (p.status === 'done') return null;
  const exit = exitOf(p.input);
  if (exit) {
    const part = exit.sharePct < 100;
    return (
      <span className="inline-flex gap-1">
        <Button size="xs" variant="ghost" disabled={busy === p.id} onClick={() => void act(p, false)} title="Stop closing. What is left of the position stays open.">Stop</Button>
        <Button size="xs" variant={confirm === `close:${p.id}` ? 'danger' : 'ghost'} disabled={busy === p.id} onClick={() => void act(p, true)} title={part ? `Close the whole position at market now, not only this ${exit.sharePct}%` : 'Close the rest at market now'}>{confirm === `close:${p.id}` ? 'Confirm Close' : part ? 'Close All' : 'Close Now'}</Button>
      </span>
    );
  }
  if (p.neutral) {
    if (p.neutral.closing) return <Button size="xs" variant="ghost" disabled>Closing</Button>;
    const holds = p.filledSize > 0 || p.neutral.hedgeSize !== 0;
    return holds
      ? <Button size="xs" variant={confirm === `close:${p.id}` ? 'danger' : 'ghost'} disabled={busy === p.id} onClick={() => void act(p, true)} title="Close both legs at market">{confirm === `close:${p.id}` ? 'Confirm Close' : 'Close'}</Button>
      : <Button size="xs" variant="ghost" disabled={busy === p.id} onClick={() => void act(p, true, false)}>Cancel</Button>;
  }
  const asked = confirm === `close:${p.id}`;
  // A Liquidity Bot: Stop pulls its orders and leaves what it holds; Close also closes that at market.
  if (p.liquidity || p.input.kind === 'liquidity') {
    const holds = Math.abs(p.liquidity?.positionUsd ?? 0) >= 0.5;
    return (
      <>
        <Button size="xs" variant="ghost" disabled={busy === p.id} onClick={() => void act(p, false)} title={holds ? 'Pull its orders and stop. Its position stays open.' : 'Pull its orders and stop'}>{p.startsAt != null ? 'Cancel' : 'Stop'}</Button>
        {holds && <Button size="xs" variant={asked ? 'danger' : 'ghost'} disabled={busy === p.id} onClick={() => void act(p, true)} title="Pull its orders, stop and close its position at market">{asked ? 'Confirm Close' : 'Close'}</Button>}
      </>
    );
  }
  return p.filledSize > 0
    ? <Button size="xs" variant={asked ? 'danger' : 'ghost'} disabled={busy === p.id} onClick={() => void act(p, true)} title="Stop and close the position at market">{asked ? 'Confirm Close' : 'Close'}</Button>
    : <Button size="xs" variant="ghost" disabled={busy === p.id} onClick={() => void act(p, false)} title={p.scalp && p.startsAt == null ? 'End the session: no new scalps' : undefined}>{p.scalp && p.startsAt == null ? 'Stop' : 'Cancel'}</Button>;
}

// Seven columns that fit the blotter without scrolling sideways: each cell is two short lines, the main fact on top
// and its context under it, so a row reads left to right as what, how far, at what price, risk, result, control.
/**
 * Pause and Resume, for a TWAP while it enters and a scalping session while it runs (Resume whenever paused). A Delta
 * Neutral pair cannot pause, its two legs must move together; a Liquidity Bot is stopped instead.
 */
const canPause = (p: PlanView) => p.status !== 'done' && (Boolean(p.pausedByUser) || (p.startsAt == null && (p.input.kind === 'trade' || (p.input.kind === 'twap' && p.status === 'entering'))));

const HEAD = 'label sticky top-0 z-[1] h-7 bg-canvas text-left [&>th]:font-normal [&>th]:px-1.5 xl:[&>th]:px-2 [&>th:first-child]:pl-2.5';
const CELL = 'px-1.5 py-1.5 align-middle first:pl-2.5 xl:px-2';
const SUB = 'block whitespace-nowrap text-[12px] leading-tight text-fg-3';

function Bar({ pct, tone = 'accent' }: { pct: number; tone?: 'accent' | 'fg' }) {
  return (
    <span className="mt-1 block h-1 w-full max-w-[9rem] overflow-hidden rounded-[1px] bg-raised-2" aria-hidden>
      <span className={cx('block h-full transition-[width] duration-500', tone === 'accent' ? 'bg-accent' : 'bg-fg-3')} style={{ width: `${Math.min(100, Math.max(0, pct))}%` }} />
    </span>
  );
}

function PlanHead() {
  return (
    <thead>
      <tr className={HEAD}>
        <th>Plan</th><th>Status</th><th>Progress</th><th className="!text-right">Entry</th>
        <th className="!text-right">Stop / Target</th><th className="!text-right">PnL</th><th />
      </tr>
    </thead>
  );
}

/**
 * Agentic Trade and TWAP plans as given: the Plans tab passes the running ones, History the ones that ended. The Plans
 * tab also passes the running market maker's row (MakerRow), so everything that trades is stopped from one place, and
 * the markets, whose positions a TWAP can be told to close in slices.
 */
export function PlanList({ plans, specs, markets, sim, now, onError, onPick, empty, maker }: { plans: PlanView[]; specs: Partial<Record<MarketSym, MarketSpec>>; markets?: DashboardState['markets']; sim: boolean; now: number; onError: (message: string) => void; onPick?: (s: MarketSym) => void; empty?: ReactNode; maker?: ReactNode }) {
  const actions = usePlanActions(onError);
  const [open, setOpen] = useState<number | null>(null);
  // The one form open under a row: changing a TWAP, or closing its position in slices.
  const [form, setForm] = useState<{ id: number; what: 'edit' | 'exit' } | null>(null);
  const toggle = (id: number, what: 'edit' | 'exit') => setForm(form?.id === id && form.what === what ? null : { id, what });

  if (!plans.length && !maker) {
    return empty ? <p className="px-2.5 py-4 text-[13px] text-fg-3">{empty}</p> : <div className="py-1"><ModeCards layout="row" /></div>;
  }
  const venue = sim ? 'the exchange' : venueName();

  return (
    <table className="w-full text-[13px]">
      <PlanHead />
      <tbody className="num">
        {maker}
        {plans.map((p) => {
          const spec = specs[p.input.sym];
          const exit = exitOf(p.input);
          // A TWAP that closes shows as the position it closes.
          const long = sideOf(p.input) === 'long';
          const live = p.status !== 'done';
          const pnl = planPnl(p);
          const roi = p.input.marginUsd ? (pnl / p.input.marginUsd) * 100 : 0;
          // A plan that waits (the user paused it, its start time is ahead, or the price is past its limit) says so, not Entering.
          const s = p.pausedByUser || (p.status === 'entering' && p.twap?.paused) ? PAUSED : p.startsAt != null ? SCHEDULED : exit ? EXITING : STATUS[p.status];
          const sc = p.scalp;
          const tw = p.input.kind === 'twap' ? p.input : null;
          const mark = markets?.[p.input.sym]?.mark;
          const pct = p.targetSize ? (p.filledSize / p.targetSize) * 100 : 0;
          const [sl, tp] = (() => {
            const lv = planLevels(p);
            return [lv.find((l) => l.label === 'Stop Loss')?.price ?? p.slPrice, lv.find((l) => l.label === 'Take Profit')?.price ?? p.tpPrice];
          })();
          const shield = (on: boolean) => on && <ShieldCheckIcon size={11} className="mr-0.5 inline align-[-1px] text-accent" aria-label={`resting on ${venue}`} />;
          const lq = p.input.kind === 'liquidity' ? p.input : null;
          const lv = p.liquidity;
          const starts = startsText(p, spec);
          // Closing a TWAP's position: the result is that TWAP's, on its own row.
          const hasResult = sc || p.neutral || (lv && lv.volumeUsd > 0) || (p.filledSize > 0 && exit?.plan == null);
          // A position to close in slices, unless it is being closed already.
          const m = live && !exit && p.twap && !unstarted(p) && !plans.some((q) => q.input.sym === p.input.sym && exitOf(q.input)) ? markets?.[p.input.sym] : undefined;
          const canExit = m != null && m.position.size !== 0;
          return (
            <Fragment key={p.id}>
            <tr className={cx('border-t border-line', !live && 'text-fg-3')}>
              <td className={cx(CELL, 'font-sans')}>
                <span className="whitespace-nowrap">
                  <SymButton sym={p.input.sym} onPick={onPick} className={cx('font-semibold', live && 'text-fg')} />{' '}
                  {lq ? <span className="font-medium text-fg-2">Both</span> : <span className={cx('font-medium', live && (long ? 'text-bid-fg' : 'text-ask-fg'))}>{long ? 'Long' : 'Short'}</span>}
                </span>
                <span className={SUB} title={what(p)}>{exit ? `TWAP Exit · ${exit.sharePct}% of it` : `${KIND_SHORT[p.input.kind]} · ${p.input.leverage}x · ${usd(p.input.marginUsd, 0)}`}</span>
              </td>
              <td className={cx(CELL, 'max-w-[9rem] font-sans')}>
                {live ? <span className="inline-flex gap-1"><Tag tone={s.tone}>{s.label}</Tag>{lv?.shedding && <Tag tone="warn">Shedding</Tag>}</span> : <span className="text-fg-2">{p.outcome ? OUTCOME_LABEL[p.outcome] : 'Done'}</span>}
                <span className={cx(SUB, 'mt-0.5 truncate')} title={p.note}>{live ? p.note : p.endedAt ? `${ago(p.endedAt, now)} ago` : p.note}</span>
              </td>
              <td className={cx(CELL, 'font-sans')}>
                {starts || (!live && p.twap && p.twap.startedAt == null) ? (
                  <>
                    <span className="block max-w-[14rem] truncate" title={startAt(p, spec)}>{live ? 'Starts' : 'Was to start'} {startAt(p, spec)}</span>
                    {live && <span className={SUB}>{p.input.startAt != null && p.input.startAt > now ? `in ${ago(now, p.input.startAt)}` : tw?.startPrice != null && mark ? `${Math.abs((tw.startPrice / mark - 1) * 100).toFixed(2)}% ${tw.startPrice > mark ? 'above' : 'below'} now` : ' '}</span>}
                  </>
                ) : p.neutral ? (
                  <>
                    <span className="flex items-center gap-2 whitespace-nowrap"><span title="What the pair earns now, a yearly share of one leg">{apr(p.neutral.carryAprPct)} a year</span><CarrySpark carry={p.neutral.carry} /></span>
                    <span className={SUB} title="Funding earned so far, estimated from the rates seen">funding {fmtSigned(p.neutral.fundingUsd)} · Δ {fmtSigned(p.neutral.deltaUsd)}</span>
                  </>
                ) : lq ? (
                  <>
                    <span className="whitespace-nowrap">{lv ? `${lv.orders} order${lv.orders === 1 ? '' : 's'} resting` : '-'}</span>
                    <span className={SUB} title={`${lq.mode === 'levels' ? 'Levels' : 'Grid'}: ${lq.runs} cycles of ${lq.cycleHours} h`}>
                      cycle {lv ? Math.min(lv.runs, lv.runsDone + (live ? 1 : 0)) : 0} of {lv?.runs ?? lq.runs} · vol {usd(lv?.volumeUsd ?? 0, 0)}
                    </span>
                  </>
                ) : sc ? (
                  <>
                    <span className="whitespace-nowrap">{sc.scalps} scalp{sc.scalps === 1 ? '' : 's'}{sc.scalps ? `, ${sc.wins} won` : ''}</span>
                    <span className={SUB} title="D1 and H4 as Flume last read them">D1 {TREND_LABEL[sc.d1].toLowerCase()} · H4 {TREND_LABEL[sc.h4].toLowerCase()}{live && sc.mode ? ` · ${MODE_LABEL[sc.mode].toLowerCase()}` : ''}</span>
                  </>
                ) : (
                  <>
                    <span className="whitespace-nowrap">
                      {Math.round(pct)}% {exit ? 'closed' : 'filled'}
                      {p.twap && <button type="button" aria-expanded={open === p.id} onClick={() => setOpen(open === p.id ? null : p.id)} className="ml-1.5 text-[12px] text-accent hover:underline">{open === p.id ? 'Hide' : 'Execution'}</button>}
                    </span>
                    {live ? <Bar pct={pct} /> : <span className={SUB}>{fmtSize(p.filledSize, spec)} of {fmtSize(p.targetSize, spec)}</span>}
                  </>
                )}
              </td>
              <td className={cx(CELL, 'text-right')} title={exit && p.avgEntry != null ? 'The average price it closed at' : undefined}>
                {lq ? (
                  <span title="The position it holds now, in dollars, long positive">
                    {lv && Math.abs(lv.positionUsd) >= 0.01 ? <span className={lv.positionUsd > 0 ? 'text-bid-fg' : 'text-ask-fg'}>{lv.positionUsd > 0 ? '+' : '-'}{usd(Math.abs(lv.positionUsd), 0)}</span> : <span className="text-fg-3">flat</span>}
                    <span className={SUB}>{p.avgEntry != null && lv && Math.abs(lv.positionUsd) >= 0.01 ? `at ${fmtPrice(p.avgEntry, spec)}` : 'position'}</span>
                  </span>
                ) : (
                  <>
                    {p.avgEntry != null ? fmtPrice(p.avgEntry, spec) : <span className="text-fg-3">-</span>}
                    <span className={SUB}>{p.filledSize > 0 ? `${fmtSize(p.filledSize, spec)}${exit ? ' closed' : ''}` : 'no fill'}</span>
                  </>
                )}
              </td>
              <td className={cx(CELL, 'text-right whitespace-nowrap')}>
                {lq ? (
                  <span title={`Loss limit ${lq.lossLimitPct}% of the margin; the position is capped at ${usd(lq.maxExposureUsd, 0)} either way`}>
                    <span className={live ? 'text-ask-fg' : undefined}>-{usd((lq.marginUsd * lq.lossLimitPct) / 100, 2)}</span>
                    <span className={SUB}>cap {usd(lq.maxExposureUsd, 0)}</span>
                  </span>
                ) : sc ? (
                  <span title={`Session stop loss -${usd(sc.lossLimitUsd, 2)}${sc.targetUsd != null ? `, take profit +${usd(sc.targetUsd, 2)}` : ''}`}>
                    <span className={live ? 'text-ask-fg' : undefined}>-{usd(sc.lossLimitUsd, 2)}</span>
                    <span className={SUB}>{sc.targetUsd != null ? `+${usd(sc.targetUsd, 2)}` : 'no target'}</span>
                  </span>
                ) : exit ? <span className="text-fg-3">-</span> : (
                  <>
                    <span className={live ? 'text-ask-fg' : undefined}>{sl != null ? <>{shield(p.stopOnVenue)}{fmtPrice(sl, spec)}</> : tw ? `-${tw.stopLossPct}%` : '-'}</span>
                    <span className={SUB}>{tp != null ? <>{shield(p.takeOnVenue)}<span className={live ? 'text-bid-fg' : undefined}>{fmtPrice(tp, spec)}</span></> : tw?.takeProfitPct ? `+${tw.takeProfitPct}%` : 'no target'}</span>
                  </>
                )}
              </td>
              <td className={cx(CELL, 'text-right whitespace-nowrap')}>
                {hasResult ? <span className={cx('font-medium', tone(pnl))}>{fmtSigned(pnl)}</span> : <span className="text-fg-3">-</span>}
                <span className={SUB}>{hasResult && !exit ? `${roi > 0 ? '+' : ''}${roi.toFixed(2)}%` : ' '}</span>
              </td>
              <td className={cx(CELL, 'pl-0 text-right font-sans whitespace-nowrap')}>
                {live ? (
                  <>
                    <span className="inline-flex gap-1"><PlanButton p={p} actions={actions} /></span>
                    {(canPause(p) || (p.twap && !exit)) && (
                      <span className={cx(SUB, 'mt-1')}>
                        {canPause(p) && (
                          <button
                            type="button" disabled={actions.busy === p.id} onClick={() => void actions.pause(p)} className="text-accent hover:underline disabled:opacity-50"
                            title={p.pausedByUser ? 'Carry on from where it stopped' : 'Send nothing new until you resume it. A position it holds keeps its stop loss and take profit.'}
                          >
                            {p.pausedByUser ? 'Resume' : 'Pause'}
                          </button>
                        )}
                        {p.twap && !exit && <>{canPause(p) && ' · '}<button type="button" aria-expanded={form?.id === p.id && form.what === 'edit'} onClick={() => toggle(p.id, 'edit')} className="text-accent hover:underline">Edit</button></>}
                        {canExit && <>{' · '}<button type="button" aria-expanded={form?.id === p.id && form.what === 'exit'} onClick={() => toggle(p.id, 'exit')} className="text-accent hover:underline" title="Close the position in slices">Exit</button></>}
                      </span>
                    )}
                  </>
                ) : p.input.kind !== 'neutral' && !exit && (
                  <span className="inline-flex gap-1">
                    {p.input.kind === 'twap' && p.targetSize > 0 && p.filledSize < p.targetSize * 0.99 && (
                      <Button size="xs" variant={actions.confirm === `rest:${p.id}` ? 'danger' : 'ghost'} disabled={actions.busy === p.id} onClick={() => void actions.again(p, true)} title={`A new TWAP for the ${fmtSize(p.targetSize - p.filledSize, spec)} ${p.input.sym} it did not fill, with the same settings`}>
                        {actions.confirm === `rest:${p.id}` ? 'Confirm' : 'Run Remaining'}
                      </Button>
                    )}
                    <Button size="xs" variant={actions.confirm === `again:${p.id}` ? 'danger' : 'ghost'} disabled={actions.busy === p.id} onClick={() => void actions.again(p, false)} title="Start the same plan again, with the same settings">
                      {actions.confirm === `again:${p.id}` ? 'Confirm' : 'Run Again'}
                    </Button>
                  </span>
                )}
              </td>
            </tr>
            {form?.id === p.id && form.what === 'edit' && live && p.twap && <tr><td colSpan={7} className="px-2.5 pb-3"><TwapEdit p={p} spec={spec} onDone={() => setForm(null)} /></td></tr>}
            {form?.id === p.id && form.what === 'exit' && canExit && <tr><td colSpan={7} className="px-2.5 pb-3"><ExitForm m={m} building={p.status === 'entering'} onDone={() => setForm(null)} /></td></tr>}
            {open === p.id && p.twap && <tr><td colSpan={7} className="px-2.5 pb-3"><TwapExecution p={p} spec={spec} /></td></tr>}
            </Fragment>
          );
        })}
      </tbody>
    </table>
  );
}

/** The running market maker as a row of the Plans table: its markets, its session, and its Stop. Kill lives apart, in the top bar. */
export function MakerRow({ state, busy, onStop, onPick }: { state: DashboardState; busy: boolean; onStop: () => void; onPick?: (s: MarketSym) => void }) {
  const { policy, session: s } = state;
  const quotes = policy.markets.reduce((n, m) => n + (state.markets[m]?.quotes.bid ? 1 : 0) + (state.markets[m]?.quotes.ask ? 1 : 0), 0);
  return (
    <tr className="border-t border-line">
      <td className={cx(CELL, 'font-sans')}>
        <span className="whitespace-nowrap">
          {policy.markets.map((m, i) => <Fragment key={m}>{i > 0 && ', '}<SymButton sym={m} onPick={onPick} className="font-semibold text-fg" /></Fragment>)}
        </span>
        <span className={SUB} title={hoursText(policy.schedule) ? `Quotes only ${hoursText(policy.schedule)}` : undefined}>Market Maker · {policy.maxLeverage}x · {refModeLabel(policy)}{policy.schedule ? ` · ${policy.schedule.from}–${policy.schedule.to} UTC` : ''}</span>
      </td>
      <td className={cx(CELL, 'font-sans')}>
        <Tag tone="bid">Quoting</Tag>
        <span className={cx(SUB, 'mt-0.5')}>{quotes} order{quotes === 1 ? '' : 's'} resting</span>
      </td>
      <td className={cx(CELL, 'font-sans')}>
        <span className="whitespace-nowrap">{s ? `since ${fmtTime(s.startedAt, false)}` : 'quoting'}</span>
        <span className={SUB}>
          {s && (s.endsAt != null || s.volumeTargetUsd != null)
            ? [s.endsAt != null && `until ${fmtTime(s.endsAt, false)}`, s.volumeTargetUsd != null && `${usd(s.volumeUsd, 0)} of ${usd(s.volumeTargetUsd, 0)}`].filter(Boolean).join(' · ') + (s.repeat ? ` · +${s.repeat}` : '')
            : 'until you stop it'}
        </span>
      </td>
      <td className={cx(CELL, 'text-right text-fg-3')}>-</td>
      <td className={cx(CELL, 'text-right whitespace-nowrap')} title="Session stop loss and take profit when set, else the daily loss limit">
        <span className="text-ask-fg">{s?.stopLossUsd != null ? `-${usd(s.stopLossUsd, 2)}` : `-${usd(policy.maxDailyLossUsd, 2)}/day`}</span>
        <span className={SUB}>{s?.takeProfitUsd != null ? <span className="text-bid-fg">+{usd(s.takeProfitUsd, 2)}</span> : 'no target'}</span>
      </td>
      <td className={cx(CELL, 'text-right whitespace-nowrap')}>
        {s ? <span className={cx('font-medium', tone(s.makerPnlUsd))}>{fmtSigned(s.makerPnlUsd)}</span> : '-'}
        <span className={SUB}>own fills</span>
      </td>
      <td className={cx(CELL, 'pl-0 text-right font-sans whitespace-nowrap')}>
        <Button size="xs" variant="ghost" disabled={busy} onClick={onStop} title="Cancel the market maker's orders and stop it. Its open positions stay, and Flume stops watching them. Plans keep running.">Stop</Button>
      </td>
    </tr>
  );
}

/** A running plan's prices on the chart: where a scalp waits to enter, and the stop loss and take profit resting now. */
export function planLevels(p: PlanView | undefined): ChartLevel[] {
  if (!p || p.status === 'done' || exitOf(p.input)) return []; // one that closes has no levels of its own
  const out: ChartLevel[] = [];
  // A pair's band sits most of the way to liquidation, tens of percent away: drawn, it would flatten the chart. The card
  // and the table show it.
  if (p.input.kind === 'neutral' || p.input.kind === 'liquidity') return out;
  if (p.input.kind === 'trade') {
    if (p.status === 'entering' && p.avgEntry != null) out.push({ price: p.avgEntry, label: 'Scalp Entry', tone: 'accent' });
    if (p.slPrice != null) out.push({ price: p.slPrice, label: 'Stop Loss', tone: 'ask' });
    if (p.tpPrice != null) out.push({ price: p.tpPrice, label: 'Take Profit', tone: 'bid' });
    return out;
  }
  if (unstarted(p)) return p.input.startPrice != null ? [{ price: p.input.startPrice, label: 'TWAP Start', tone: 'accent' }] : out;
  // A TWAP's levels are priced from where it started, so they show before the first fill too.
  const ref = p.twap?.arrival || p.avgEntry;
  const sl = p.slPrice ?? (ref ? priceAway(p.input.bias, ref, p.input.stopLossPct, true) : null);
  const tp = p.tpPrice ?? (ref && p.input.takeProfitPct ? priceAway(p.input.bias, ref, p.input.takeProfitPct, false) : null);
  if (sl) out.push({ price: sl, label: 'Stop Loss', tone: 'ask' });
  if (tp) out.push({ price: tp, label: 'Take Profit', tone: 'bid' });
  return out;
}

/**
 * Change a running TWAP: its stop loss and take profit, and until it has entered, its limit price, clip, volume cap,
 * size (as margin, never under what has filled) and duration (only longer). Only what changed is sent.
 */
function TwapEdit({ p, spec, onDone }: { p: PlanView; spec?: MarketSpec; onDone: () => void }) {
  const input = p.input as TwapInput;
  const text = (v: number | null | undefined) => (v == null ? '' : String(v));
  const [d, setD] = useState<Record<keyof TwapAmend, string>>({
    stopLossPct: text(input.stopLossPct), takeProfitPct: text(input.takeProfitPct), limitPrice: text(input.limitPrice), clipUsd: text(input.clipUsd), povLimitPct: text(input.povLimitPct),
    marginUsd: text(input.marginUsd), durationMin: text(input.durationMin),
  });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ field?: string; message: string } | null>(null);
  const long = input.bias === 'long';
  const ref = p.twap?.arrival || p.avgEntry || input.startPrice;
  const at = (pct: string, against: boolean) => (ref && Number(pct) > 0 ? fmtPrice(priceAway(input.bias, ref, Number(pct), against), spec) : null);
  const rows: { k: keyof TwapAmend; label: string; unit: '%' | '$' | 'min' | ''; hint: string; placeholder?: string }[] = [
    { k: 'stopLossPct', label: 'Stop Loss', unit: '%', hint: at(d.stopLossPct, true) ? `At ${at(d.stopLossPct, true)}` : 'From the start price' },
    { k: 'takeProfitPct', label: 'Take Profit', unit: '%', placeholder: 'Off', hint: at(d.takeProfitPct, false) ? `At ${at(d.takeProfitPct, false)}` : 'Empty: off' },
    ...(p.status !== 'open' ? [
      { k: 'limitPrice', label: long ? 'Highest Price' : 'Lowest Price', unit: '', placeholder: 'No limit', hint: `No slice ${long ? 'buys above' : 'sells below'}` },
      { k: 'clipUsd', label: 'Largest Resting Order', unit: '$', placeholder: 'Slice', hint: 'Shown at once' },
      { k: 'povLimitPct', label: 'Volume Cap', unit: '%', placeholder: 'No cap', hint: 'Of the usual volume' },
      { k: 'marginUsd', label: 'Margin', unit: '$', hint: p.filledSize > 0 ? 'Above what filled' : `Position: ${input.leverage}x this` },
      { k: 'durationMin', label: 'Duration', unit: 'min', hint: `Only longer than ${input.durationMin}` },
    ] as const : []),
  ];
  const value = (k: keyof TwapAmend) => (d[k].trim() === '' ? null : Number(d[k]));
  const patch = Object.fromEntries(rows.map((r) => [r.k, value(r.k)] as const).filter(([k, v]) => v !== (input[k] ?? null))) as TwapAmend;
  const changed = Object.keys(patch).length > 0;
  const needed: (keyof TwapAmend)[] = p.status === 'open' ? ['stopLossPct'] : ['stopLossPct', 'marginUsd', 'durationMin'];
  const valid = needed.every((k) => value(k) != null) && Object.values(patch).every((v) => v == null || (Number.isFinite(v) && v > 0));
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api(`/plans/${p.id}/amend`, { method: 'POST', body: patch });
      onDone();
    } catch (x) {
      setErr({ field: x instanceof ApiError ? x.field : undefined, message: x instanceof Error ? x.message : 'Request failed.' });
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={(e) => void save(e)} className="rounded-sm border border-line bg-raised p-3 font-sans">
      <div className="grid grid-cols-[repeat(auto-fit,minmax(6.75rem,1fr))] items-end gap-3">
        {rows.map((r) => {
          const id = `plan-${p.id}-${r.k}`;
          return (
            <Field key={r.k} htmlFor={id} label={r.label} hint={r.hint} error={err?.field === r.k ? err.message : null}>
              <div className="relative min-w-0">
                <input
                  id={id} type="number" inputMode="decimal" min={0} step="any" value={d[r.k]} placeholder={r.placeholder} aria-invalid={err?.field === r.k || undefined}
                  onChange={(e) => setD({ ...d, [r.k]: e.target.value })}
                  className={cx(INPUT, 'num', r.unit === '%' && 'pr-7', r.unit === 'min' && 'pr-10', r.unit === '$' && 'pl-6', err?.field === r.k && 'border-ask')}
                />
                {r.unit && <span aria-hidden className={cx('pointer-events-none absolute inset-y-0 flex items-center text-[14px] text-fg-3', r.unit === '$' ? 'left-3' : 'right-3')}>{r.unit}</span>}
              </div>
            </Field>
          );
        })}
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" disabled={busy || !changed || !valid}>Save Changes</Button>
        <Button size="sm" variant="ghost" onClick={onDone}>Cancel</Button>
        {err && !rows.some((r) => r.k === err.field) && <p role="alert" className="text-[13px] text-ask-fg">{err.message}</p>}
      </div>
    </form>
  );
}

/** A cost in bps, signed: positive is worse than the benchmark. */
const costText = (v: number | null | undefined) => (v == null ? '-' : `${fmtBps(v)} bps`);
const costTone = (v: number | null | undefined) => (v == null || Math.abs(v) < 0.05 ? undefined : v > 0 ? 'text-ask-fg' : 'text-bid-fg');

/**
 * A TWAP's entry (or its exit, for one that closes) against its schedule and the market: the planned share filled over
 * time against the fills, and what it cost against the arrival price and the market's VWAP. Costs are side-adjusted:
 * positive is worse.
 */
function TwapExecution({ p, spec }: { p: PlanView; spec?: MarketSpec }) {
  const t = p.twap!;
  const fills = useQuery({
    queryKey: ['plan-fills', p.id], queryFn: () => api<{ ts: number; side: 'bid' | 'ask'; price: number; size: number; maker: number }[]>(`/plans/${p.id}/fills`),
    refetchInterval: p.status === 'entering' ? 5_000 : false,
  });
  const x = t.exec;
  const long = p.input.bias === 'long';
  const exit = exitOf(p.input) != null;
  const [entry, entering] = exit ? ['exit', 'closing'] : ['entry', 'entering'];
  const durMs = (p.input.kind === 'twap' ? p.input.durationMin : 0) * 60_000;
  const opening = (fills.data ?? []).filter((f) => (f.side === 'bid') === long);
  const start = t.startedAt ?? p.createdAt;
  const end = Math.max(start + durMs + t.pausedMs, opening.length ? opening[opening.length - 1].ts : 0, start + 1);
  const W = 320, H = 96;
  const X = (ts: number) => ((ts - start) / (end - start)) * W;
  const Y = (share: number) => H - Math.min(1, Math.max(0, share)) * (H - 4) - 2;
  const planned = t.planned?.map((c, i) => `${i ? 'L' : 'M'}${X(start + (i / t.slices) * (durMs + t.pausedMs)).toFixed(1)},${Y(c).toFixed(1)}`).join(' ');
  let cum = 0;
  const actual = opening.map((f) => {
    cum += f.size;
    return { x: X(f.ts), y: Y(p.targetSize ? cum / p.targetSize : 0), maker: Boolean(f.maker) };
  });
  const rows: [string, ReactNode, string | undefined, string][] = [
    ['Arrival Cost', costText(x?.arrivalBps), costTone(x?.arrivalBps), `The average ${entry} against ${fmtPrice(t.arrival, spec)}, the mark when the TWAP started.`],
    ['VWAP Cost', costText(x?.vwapBps), costTone(x?.vwapBps), x?.marketVwap ? `Against the market's ${x.vwapByVolume ? 'VWAP' : 'average price (no volume reported)'} of ${fmtPrice(x.marketVwap, spec)} while it ran.` : `Read from the market's bars a minute after ${entering} ends.`],
    ['Departure Cost', costText(x?.departureBps), costTone(x?.departureBps), exit ? 'The average exit against the mark when closing ended. Negative: you closed at a better price than that.' : 'The average entry against the mark when entering ended. Negative: the price went on in your favour afterwards.'],
    ['Market Move', costText(x?.moveBps), undefined, `How far the price itself moved against the side from the start to the end of ${entering}.`],
    [exit ? 'Exit Fees' : 'Entry Fees', x ? `${x.feeBps.toFixed(2)} bps` : '-', undefined, `Fees paid on the ${entry}, per dollar traded.`],
    ['Maker Share', t.makerPct != null ? `${t.makerPct.toFixed(0)}%` : '-', undefined, 'Of the size traded, the share filled as a maker order.'],
    ['Share of Volume', x?.participationPct != null ? `${x.participationPct.toFixed(2)}%` : '-', undefined, `The ${entry} against everything the market traded while it ran.`],
  ];
  return (
    <div className="grid gap-4 rounded-sm border border-line bg-raised p-3 font-sans @container sm:grid-cols-[minmax(0,1fr)_16rem]">
      <figure className="min-w-0">
        <figcaption className="mb-1.5 flex flex-wrap items-center gap-x-3 text-[12px] text-fg-3">
          <span className="font-medium text-fg-2">{TRAJECTORY_LABEL[t.trajectory]}, {t.slicesDone} of {t.slices} slices</span>
          <span><span className="mr-1 inline-block h-px w-3 bg-fg-3 align-middle" />planned</span>
          <span><span className="mr-1 inline-block h-0.5 w-3 bg-accent align-middle" />filled</span>
          <span><span className="mr-1 inline-block size-1.5 rounded-full bg-bid align-middle" />maker</span>
          <span><span className="mr-1 inline-block size-1.5 rounded-full bg-ask align-middle" />taker</span>
          {t.pausedMs > 0 && <span>paused {Math.round(t.pausedMs / 60_000)} min</span>}
        </figcaption>
        <svg viewBox={`0 0 ${W} ${H}`} className="h-24 w-full" preserveAspectRatio="none" role="img" aria-label={`Planned against filled: ${Math.round(p.targetSize ? (p.filledSize / p.targetSize) * 100 : 0)}% filled`}>
          <line x1="0" y1={Y(1)} x2={W} y2={Y(1)} className="stroke-line" strokeDasharray="2 3" vectorEffect="non-scaling-stroke" />
          {planned && <path d={planned} fill="none" className="stroke-fg-3" strokeWidth="1" vectorEffect="non-scaling-stroke" />}
          {actual.length > 0 && <path d={`M${X(start).toFixed(1)},${Y(0)} ${actual.map((a) => `H${a.x.toFixed(1)} V${a.y.toFixed(1)}`).join(' ')}`} fill="none" className="stroke-accent" strokeWidth="1.5" vectorEffect="non-scaling-stroke" />}
        </svg>
        <div className="relative -mt-24 h-24" aria-hidden>
          {actual.map((a, i) => <span key={i} className={cx('absolute size-1.5 -translate-x-1/2 -translate-y-1/2 rounded-full', a.maker ? 'bg-bid' : 'bg-ask')} style={{ left: `${(a.x / W) * 100}%`, top: `${(a.y / H) * 100}%` }} />)}
        </div>
        {fills.isError && <p className="text-[12px] text-fg-3">Fills could not be loaded.</p>}
      </figure>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] content-start gap-x-4 gap-y-1.5 text-[13px]">
        {rows.map(([k, v, tc, why]) => (
          <Fragment key={k}>
            <dt className="text-fg-3" title={why}>{k}</dt>
            <dd className={cx('num text-right', tc)} title={why}>{v}</dd>
          </Fragment>
        ))}
      </dl>
    </div>
  );
}
