'use client';

import { quotingFor, unstarted, usd, usdCompact, type DashboardState, type MarketState, type MarketSym, type Policy, type Side } from '@monday/core';
import { ago, fmtBps, fmtPrice, fmtSigned, fmtSize, fmtTime, fmtUsd, towardHl } from '@/lib/format';
import { venueName } from '@/lib/venue';
import { quoteStanding, tone } from './agent';
import { CoinIcon, SymButton, cx } from './ui';

const HEAD = 'label sticky top-0 z-[1] h-6 bg-canvas text-left [&>th]:font-normal';

/** Flume's resting orders, one row per side per market: where each sits against the book and how long it has stood. */
export function OpenOrders({ state, onPick }: { state: DashboardState; onPick?: (s: MarketSym) => void }) {
  const rows: { m: MarketState; side: Side }[] = [];
  for (const m of Object.values(state.markets)) if (m) for (const side of ['bid', 'ask'] as const) if (m.quotes[side]) rows.push({ m, side });
  if (rows.length === 0) {
    return <p className="px-2.5 py-4 text-[13px] text-fg-3">{state.status === 'quoting' ? 'No order is resting right now. Flume places one as soon as the book, the signal and your limits allow it.' : 'Flume is not quoting, so nothing rests on the book.'}</p>;
  }
  return (
    <table className="w-full min-w-[720px] text-[13px]">
      <thead>
        <tr className={HEAD}>
          <th className="pl-2.5">Market</th><th>Side</th><th className="text-right">Price</th><th className="text-right">Size</th><th className="text-right">Value</th>
          <th className="text-right" title="Distance from the book mid, in basis points">From Mid</th>
          <th className="pl-4" title="What has to trade before this order does">Queue</th><th className="text-right">Standing</th><th className="pr-2.5 text-right">Age</th>
        </tr>
      </thead>
      <tbody className="num">
        {rows.map(({ m, side }) => {
          const q = m.quotes[side]!;
          const mid = m.mid ?? m.mark;
          const dist = ((side === 'bid' ? mid - q.price : q.price - mid) / mid) * 1e4;
          const st = quoteStanding(m, side)!;
          const age = m.quoteAgeMs[side];
          return (
            <tr key={`${m.sym}:${side}`} className="h-[24px] border-t border-line">
              <td className="pl-2.5 font-sans font-semibold"><span className="flex items-center gap-1.5"><CoinIcon sym={m.sym} /><SymButton sym={m.sym} onPick={onPick} /><span className="font-normal text-fg-3">PERP</span></span></td>
              <td className={cx('font-sans', side === 'bid' ? 'text-bid-fg' : 'text-ask-fg')}>{side === 'bid' ? 'Buy' : 'Sell'}</td>
              <td className="text-right">{fmtPrice(q.price, m.spec)}</td>
              <td className="text-right">{fmtSize(q.size, m.spec)}</td>
              <td className="text-right">{fmtUsd(q.price * q.size)}</td>
              <td className="text-right">{dist.toFixed(2)} bps</td>
              <td className="pl-4">{m.aheadUsd[side] == null ? '-' : m.aheadUsd[side]! < 1 ? 'nothing ahead' : `${usdCompact(m.aheadUsd[side]!)} ahead`}</td>
              <td className={cx('text-right font-sans', st.good ? 'text-bid-fg' : 'text-warn')}>{st.good ? 'at best price' : `behind, ${st.label}`}</td>
              <td className="pr-2.5 text-right text-fg-3">{age == null ? '-' : ago(state.at - age, state.at)}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * A position's leverage and margin: notional at mark over the margin the venue holds for it. Until the venue reports that margin
 * (seconds after a fill) and on simulated venues, the leverage Flume sent with the orders, and the margin that implies
 * at the entry price.
 */
export const leverageOf = (p: MarketState['position'], sent: number) =>
  p.marginUsd != null && p.marginUsd > 0
    ? { x: Math.abs(p.notionalUsd) / p.marginUsd, marginUsd: p.marginUsd, from: 'venue' as const }
    : { x: sent, marginUsd: (Math.abs(p.size) * p.entryPrice) / Math.max(1, sent), from: 'policy' as const };

/** One row per market in the policy: what Flume holds, at what entry, and how it is doing at the live mark. */
export function Positions({ state, onPick }: { state: DashboardState; onPick?: (s: MarketSym) => void }) {
  const rows = Object.values(state.markets).filter((m): m is MarketState => Boolean(m) && (m!.inPolicy || m!.position.size !== 0));
  const open = rows.filter((m) => Math.abs(m.position.notionalUsd) >= 0.5);
  const total = open.reduce((a, m) => a + m.position.unrealizedUsd, 0);
  return (
    <table className="w-full min-w-[700px] text-[13px]">
      <thead>
        <tr className={HEAD}>
          <th className="pl-2.5">Market</th><th>Side</th><th title="Notional at mark over the margin the venue holds for the position">Leverage</th><th className="text-right">Size</th><th className="text-right">Value</th><th className="text-right">Entry</th><th className="text-right">Mark</th><th className="text-right">Open PnL</th><th className="pr-2.5 text-right" title="Share of your inventory limit this position uses">Of Limit</th>
        </tr>
      </thead>
      <tbody className="num">
        {rows.map((m) => {
          const p = m.position;
          const flat = Math.abs(p.notionalUsd) < 0.5;
          const long = p.size > 0;
          const pct = flat || !p.entryPrice ? 0 : (m.mark / p.entryPrice - 1) * (long ? 1 : -1) * 100;
          // A plan's position: its own leverage, and no share of a market-maker limit it does not run under.
          const plan = state.plans.find((x) => x.status !== 'done' && x.input.sym === m.sym && !unstarted(x));
          return (
            <tr key={m.sym} className={cx('h-[24px] border-t border-line', flat && 'text-fg-3')}>
              <td className="pl-2.5 font-sans font-semibold text-fg"><span className="flex items-center gap-1.5"><CoinIcon sym={m.sym} /><SymButton sym={m.sym} onPick={onPick} /><span className="font-normal text-fg-3">PERP</span></span></td>
              <td className={cx('font-sans', !flat && (long ? 'text-bid-fg' : 'text-ask-fg'))}>{flat ? 'Flat' : long ? 'Long' : 'Short'}</td>
              <td>{flat ? '-' : (() => {
                const l = leverageOf(p, plan?.input.leverage ?? state.policy.maxLeverage);
                return <span title={l.from === 'venue' ? `${fmtUsd(Math.abs(p.notionalUsd))} at mark on ${fmtUsd(p.marginUsd!)} of margin` : `${plan ? 'The plan\'s' : 'Your policy\'s'} leverage, sent with every order. ${venueName()}'s own figure shows once it confirms the position.`}><span className={l.from === 'policy' ? 'text-fg-3' : undefined}>{l.x.toFixed(1)}x</span></span>;
              })()}</td>
              <td className="text-right">{flat ? '-' : `${fmtSize(Math.abs(p.size), m.spec)} ${m.sym}`}</td>
              <td className="text-right">{flat ? '-' : fmtUsd(Math.abs(p.notionalUsd))}</td>
              <td className="text-right">{flat ? '-' : fmtPrice(p.entryPrice, m.spec)}</td>
              <td className="text-right">{fmtPrice(m.mark, m.spec)}</td>
              <td className={cx('text-right', !flat && tone(p.unrealizedUsd))}>{flat ? '-' : <>{fmtSigned(p.unrealizedUsd)} <span className="text-fg-3">({pct >= 0 ? '+' : ''}{pct.toFixed(2)}%)</span></>}</td>
              <td className="pr-2.5 text-right">{flat || plan ? '-' : `${Math.round(Math.min(100, (Math.abs(p.notionalUsd) / state.policy.maxInventoryUsd) * 100))}%`}</td>
            </tr>
          );
        })}
      </tbody>
      {open.length > 0 && (
        <tfoot className="num">
          <tr className="h-[24px] border-t border-line-2">
            <td colSpan={7} className="pl-2.5 font-sans text-fg-2">Total Open PnL</td>
            <td className={cx('text-right', tone(total))}>{fmtSigned(total)}</td>
            <td />
          </tr>
        </tfoot>
      )}
    </table>
  );
}

export function Fills({ state, onPick }: { state: DashboardState; onPick?: (s: MarketSym) => void }) {
  if (state.fills.length === 0) return <p className="px-2.5 py-4 text-[13px] text-fg-3">No trades yet. A trade appears here when a taker trades against one of Flume&apos;s resting orders.</p>;
  const mk = (v: number | null) => (v == null ? <span className="text-fg-3">wait</span> : <span className={v >= 0 ? 'text-bid-fg' : 'text-ask-fg'}>{fmtBps(v)}</span>);
  return (
    <table className="w-full min-w-[720px] text-[13px]">
      <thead>
        <tr className={HEAD}>
          <th className="pl-2.5">Time</th><th>Market</th><th>Side</th><th className="text-right">Price</th><th className="text-right">Size</th><th className="text-right">Value</th><th className="text-right">Fee</th><th className="text-right" title="Profit or loss this fill closed, before its fee. Blank when the fill opened or added to a position.">Realised PnL</th><th className="pl-4">Regime</th>
          <th className="text-right" title="Price move after the fill, in basis points. Positive means the market moved Flume's way.">10s</th><th className="text-right">1m</th><th className="pr-2.5 text-right">5m</th>
        </tr>
      </thead>
      <tbody className="num">
        {state.fills.map((f) => {
          const spec = state.markets[f.sym]?.spec;
          return (
            <tr key={f.id} className="h-[22px] border-t border-line">
              <td className="pl-2.5 text-fg-3">{fmtTime(f.ts)}</td>
              <td className="font-sans font-medium"><SymButton sym={f.sym} onPick={onPick} /></td>
              <td className={cx('font-sans', f.side === 'bid' ? 'text-bid-fg' : 'text-ask-fg')}>{f.side === 'bid' ? 'Buy' : 'Sell'}{!f.isMaker && <span className="text-fg-3"> taker</span>}</td>
              <td className="text-right">{fmtPrice(f.price, spec)}</td>
              <td className="text-right">{fmtSize(f.size, spec)}</td>
              <td className="text-right">{fmtUsd(f.price * f.size)}</td>
              <td className="text-right text-fg-2">{fmtUsd(f.feeUsd, 4)}</td>
              <td className={cx('text-right', f.realizedUsd != null && tone(f.realizedUsd))}>{f.realizedUsd == null ? <span className="text-fg-3">-</span> : fmtSigned(f.realizedUsd)}</td>
              <td className="pl-4 font-sans text-fg-2">{f.regime}</td>
              <td className="text-right">{f.isMaker ? mk(f.markout10sBps) : ''}</td>
              <td className="text-right">{f.isMaker ? mk(f.markout1mBps) : ''}</td>
              <td className="pr-2.5 text-right">{f.isMaker ? mk(f.markout5mBps) : ''}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/** Why the quotes sit where they do: the model's terms for the selected market, each with a one-line reading. */
export function Model({ m, quoting, policy }: { m: MarketState; quoting: boolean; policy: Policy }) {
  if (!quoting || !m.model) return <p className="px-2.5 py-4 text-[13px] text-fg-3">Flume is not quoting, so there is nothing to explain yet.</p>;
  const g = m.params;
  const { quoteSizeUsd } = policy;
  // The reference mode and participation the engine uses for this policy, not the Grid and Normal defaults.
  const { blend, participation } = quotingFor(policy).cfg;
  // The Smart Trader row only while that source is on.
  const rows = ([
    ['Fair Price', fmtPrice(m.model.ref, m.spec), m.hlMid != null && blend > 0 ? `The venue's mid, pulled ${fmtBps(m.model.blendBps, 1)} bps ${towardHl(blend)} to the reference market` : 'The venue\'s mark, or the book mid when it agrees'],
    ['Half-Spread', `${m.model.halfBps.toFixed(2)} bps`, `volatility ${m.sigma1mBps.toFixed(1)} bps a minute, widened ${g.spread_mult}x by the ${g.regime} regime. In a calm market the quote moves up to the best price instead.`],
    ['Inventory Skew', `${fmtBps(m.model.skewInvBps, 2)} bps`, m.model.q === 0 ? 'flat, no skew' : `leans to shed the ${m.model.q > 0 ? 'long' : 'short'}`],
    m.signal ? ['Smart Trader Skew', `${fmtBps(m.model.skewNanBps + g.skew_bias_bps, 2)} bps`, m.model.skewNanBps === 0 && g.skew_bias_bps === 0 ? 'off or neutral' : 'leans with the flow'] : null,
    ['Order-Book Skew', `${fmtBps(m.model.skewBookBps, 2)} bps`, `top 5 levels are ${Math.round(50 + Math.abs(m.book) * 50)}% ${m.book >= 0 ? 'bids' : 'asks'}`],
    ['Trend Skew', `${fmtBps(m.model.skewTrendBps, 2)} bps`, Math.abs(m.trend5mBps) <= 4 ? `price moved ${fmtBps(m.trend5mBps, 1)} bps in 5 min: no trend` : `price moved ${fmtBps(m.trend5mBps, 1)} bps in 5 min: the ${m.trend5mBps < 0 ? 'bid' : 'ask'} waits off the touch`],
    ['Quote Size', `${Math.round(g.size_mult * 100)}%`, m.model.sizeCapUsd != null && m.model.sizeCapUsd < quoteSizeUsd * g.size_mult
      ? `capped at ${usd(m.model.sizeCapUsd)}, ${Math.round(participation * 100)}% of an average hour's volume`
      : `of your ${usd(quoteSizeUsd)} per side`],
  ] as ([string, string, string] | null)[]).filter((r) => r !== null);
  return (
    <div className="grid text-[13px] md:grid-cols-2 md:gap-x-4">
      {rows.map(([k, v, note]) => (
        <div key={k} className="grid grid-cols-[1fr_auto] gap-x-3 border-b border-line px-2.5 py-1.5">
          <dt className="text-fg-2">{k}</dt>
          <dd className="num text-right text-fg">{v}</dd>
          <dd className="col-span-2 text-[12px] leading-tight text-fg-3">{note}</dd>
        </div>
      ))}
      <p className="px-2.5 py-1.5 text-[12px] text-fg-3 md:col-span-2">Set by the {m.paramsSource === 'governor' ? 'LLM governor' : 'rule-based governor'}, clamped to your policy. {g.reason}</p>
    </div>
  );
}
