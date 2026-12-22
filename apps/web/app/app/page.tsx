'use client';

import { PowerIcon, QuestionIcon, SidebarSimpleIcon } from '@phosphor-icons/react';
import { useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { venueName } from '@/lib/venue';
import { MARKETS, exitOf, kindName, type DashboardState, type KillReason, type MarketState, type MarketSym } from '@monday/core';
import { AccountCard, AgentConsole, HideAgentButton, terminalStatus } from '@/components/agent';
import { Fills, Model, OpenOrders, Positions } from '@/components/blotter';
import { BookPanels } from '@/components/book';
import { LineChart } from '@/components/charts';
import { Guide } from '@/components/guide';
import { ConnectPrompt } from '@/components/connect-prompt';
import { NewMenu } from '@/components/new-menu';
import { MakerRow, PlanList, planLevels } from '@/components/plans';
import { PriceChart } from '@/components/price-chart';
import { RunSummary } from '@/components/run-summary';
import { FlowBars, SmartTape } from '@/components/smart-money';
import { MarketPicker, Stats, Ticker } from '@/components/market-strip';
import { DecisionLog } from '@/components/timeline';
import { Button, Notice, Panel, TERMINAL, Tabs, TerminalSkeleton, cx } from '@/components/ui';
import { api } from '@/lib/api';
import { fmtTime, fmtUsd } from '@/lib/format';
import { useLive } from '@/lib/live';
import { useAppConfig, useMe } from '@/lib/wallet';

// The layout every live terminal shares: the chart largest and left with the market strip as its head, the book and
// the tape beside it, the blotter under all three, the ticket column on the right over the full height (here the
// account and the agent, since Flume trades for you), a status line at the foot. Each panel is a card with a gap to
// the next. The page does not scroll on desktop; each panel does.

const KILL_WHY: Record<KillReason, string> = {
  manual: 'You pressed the kill switch.',
  loss_limit: 'The stop loss was reached for the day.',
  stale_data: 'Market data stopped for more than 30 seconds.',
  order_failures: 'Three orders failed in a row.',
  key_error: 'The venue rejected the API key.',
  session_loss: 'The session stop loss was reached.',
  margin: 'Equity fell below the margin this policy needs at its leverage.',
};

type Tab = 'orders' | 'positions' | 'plans' | 'fills' | 'decisions' | 'equity' | 'model';

/** Signed in without a key on this venue yet: its key form first. */
export default function Terminal() {
  const me = useMe().data;
  if (me && !me.hasKey) return <ConnectPrompt next="/app" />;
  return <TerminalView />;
}

function TerminalView() {
  const qc = useQueryClient();
  // If the server drops this session's runner, re-check who we are; the shell then routes to onboarding.
  const me = useMe();
  const { state, connected } = useLive('auth', () => void qc.invalidateQueries({ queryKey: ['me'] }), me.data?.wallet);
  const cfg = useAppConfig().data;
  const [picked, setPicked] = useState<MarketSym>('BTC');
  const [tab, setTab] = useState<Tab>('orders');
  // History holds what is over: fills, and the Agentic Trade and TWAP plans that ended.
  const [past, setPast] = useState<'fills' | 'plans'>('fills');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const killDialog = useRef<HTMLDialogElement>(null);
  const blotter = useRef<HTMLElement>(null);
  const guide = useRef<HTMLDialogElement>(null);
  const chartArea = useRef<HTMLElement>(null);
  const ready = Boolean(state);
  // Nothing running may have opened the trading connection yet: open it, so the balance shows from the first second.
  useEffect(() => {
    api('/connect', { method: 'POST' }).catch(() => {});
  }, []);
  // Arriving from a plan's setup: its market, on the Plans tab.
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const m = q.get('m');
    if (m && (MARKETS as readonly string[]).includes(m)) setPicked(m as MarketSym);
    if (q.get('tab') === 'plans') setTab('plans');
  }, []);
  // First visit: open the guide once. Storage can be blocked; then it simply does not auto-open.
  useEffect(() => {
    if (!ready) return;
    try {
      if (localStorage.getItem('monday.guide.seen')) return;
      localStorage.setItem('monday.guide.seen', '1');
    } catch {
      return;
    }
    guide.current?.showModal();
  }, [ready]);
  // Desktop only: the agent column can fold away so the chart and blotter take its width. Remembered per browser.
  const [agentHidden, setAgentHidden] = useState(false);
  useEffect(() => {
    try {
      setAgentHidden(localStorage.getItem('monday.agent.hidden') === '1');
    } catch {}
  }, []);
  const toggleAgent = () => {
    setAgentHidden(!agentHidden);
    try {
      localStorage.setItem('monday.agent.hidden', agentHidden ? '' : '1');
    } catch {}
  };

  if (!state) return <TerminalSkeleton />;
  // Every market the venue lists; the policy's are the ones Flume trades.
  const shown = Object.keys(state.markets) as MarketSym[];
  const sym = shown.includes(picked) ? picked : state.policy.markets[0] ?? shown[0];
  const m = state.markets[sym];
  const now = state.at;

  const act = async (path: string, body?: unknown) => {
    setBusy(path);
    setError(null);
    try {
      await api(path, { method: 'POST', body });
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(null);
    }
  };
  const quoting = state.status === 'quoting';
  const showPlans = () => {
    setTab('plans');
    blotter.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); // on a phone the blotter sits below
  };
  const openPositions = shown.filter((s) => Math.abs(state.markets[s]?.position.notionalUsd ?? 0) >= 0.5).length;
  const running = state.plans.filter((p) => p.status !== 'done');
  const resting = shown.reduce((n, s) => n + (state.markets[s]?.quotes.bid ? 1 : 0) + (state.markets[s]?.quotes.ask ? 1 : 0), 0);
  const canKill = !state.closing && (quoting || running.length > 0 || openPositions > 0 || resting > 0);
  const ended = state.plans.filter((p) => p.status === 'done');
  const status = terminalStatus(state);
  // A market picked from a table: its chart and book, its URL (?m=) so a reload keeps it, and the chart in view on a phone.
  const pick = (s: MarketSym) => {
    setPicked(s);
    const q = new URLSearchParams(location.search);
    q.set('m', s);
    history.replaceState(null, '', `?${q}`);
    const top = chartArea.current?.getBoundingClientRect().top;
    if (top != null && (top < 0 || top > innerHeight / 2)) chartArea.current!.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };
  const planMarkets = running.map((p) => p.input.sym);
  const openOrders = shown.reduce((n, s) => n + (state.markets[s]?.quotes.bid ? 1 : 0) + (state.markets[s]?.quotes.ask ? 1 : 0), 0);
  const stale = m && m.dataAgeMs > 5_000;
  const warning = state.alerts.find((a) => a.severity !== 'info' && now - a.at < 5 * 60_000);
  // The one Kill on the terminal: away from every per-run Stop, Cancel and Close, at the end of the market strip and behind
  // a confirm. Shown while anything trades or anything is held, since it closes all of it.
  const kill = canKill && (
    <button
      type="button" onClick={() => killDialog.current?.showModal()} disabled={busy !== null}
      title="Kill Switch: cancel every order and close every position on the account. Asks first."
      className="flex h-7 items-center gap-1.5 rounded-sm border border-ask/60 px-2.5 text-[12px] font-semibold whitespace-nowrap text-ask-fg transition-colors hover:bg-ask hover:text-white disabled:opacity-50"
    >
      <PowerIcon size={13} weight="bold" />Kill Switch
    </button>
  );
  const TABS: [Tab, string, number | null][] = [
    ['orders', 'Open Orders', openOrders], ['positions', 'Positions', openPositions], ['plans', 'Plans', running.length + (quoting ? 1 : 0)], ['fills', 'History', state.fills.length + ended.length],
    ['decisions', 'Decisions', state.decisions.length], ['equity', 'Equity', null], ['model', 'Quote Model', null],
  ];

  return (
    <div className={TERMINAL.page}>
      <div className="grid flex-none gap-2 empty:hidden">
        {error && <Notice tone="warn">{error}</Notice>}
        {/* A kill the user pressed needs no notice, nor one a plan has moved on from; one Flume made, or one still closing, does. */}
        {state.status === 'killed' && (state.closing || (state.killReason !== 'manual' && !running.length)) && (
          // A kill ends everything: trading again starts from New, in any mode and any market.
          <Notice tone="ask">
            <strong>{state.closing ? 'Killed, still closing.' : 'Killed.'}</strong> {state.killReason ? KILL_WHY[state.killReason] : ''}{' '}
            {state.closing ? `${venueName()} has not confirmed that every order is cancelled and every position closed. Flume retries every 10 seconds, also after a restart. You can close them on ${venueName()} too.` : 'All orders were cancelled and positions closed. To trade again, pick a mode in the Agent panel.'}
            {state.killReason === 'key_error' && <> <Link href="/app/account" className="underline">Add a new key</Link>.</>}
          </Notice>
        )}
        {state.status === 'paused' && state.closing === 'cancel' && <Notice tone="warn">Stopped, but {venueName()} has not confirmed the cancels yet. Flume keeps retrying.</Notice>}
        {state.status === 'paused' && state.closing === 'flatten' && <Notice tone="warn">Take profit reached, but {venueName()} has not confirmed the position is closed. Flume retries every 10 seconds; you can close it on {venueName()} too.</Notice>}
        {/* Stop means stop: nothing watches a position left open, so say so while one is. */}
        {state.status === 'paused' && !state.closing && Object.values(state.markets).some((x) => x && x.holder === 'maker') && (
          <Notice tone="warn" action={<Button size="xs" variant="danger" onClick={() => killDialog.current?.showModal()}>Kill and Flatten</Button>}>Stopped with an open position. Flume is not watching it: no stop loss, per position or for the day. Close it on {venueName()} or with Kill and Flatten.</Notice>
        )}
        {quoting && stale && <Notice tone="warn">{venueName()} data delayed, quotes pulled. Flume resumes on its own when data returns.</Notice>}
        {/* The newest warning from the agent itself: loss-limit approach, rate limits, blocked orders, disconnects. */}
        {warning && state.status !== 'killed' && <Notice tone="warn"><span className="num mr-2">{fmtTime(warning.at)}</span>{warning.message}</Notice>}
        {!connected && <Notice tone="warn">Live connection lost. Reconnecting.</Notice>}
      </div>

      {m ? (
        // Phone and tablet: the account and the agent, then the chart, the blotter, the book, Smart Traders (while on).
        // Desktop: the terminal's grid (TERMINAL in ui.tsx), the account and the agent in its right column. Folding that
        // column animates its width and the chart's height together.
        <div className={cx(TERMINAL.grid, 'xl:transition-[grid-template-columns,grid-template-rows] xl:duration-300 xl:ease-out-expo', agentHidden ? TERMINAL.folded : TERMINAL.cols)}>
          <section ref={chartArea} className={TERMINAL.chart}>
            <div className={TERMINAL.strip}>
              <MarketPicker state={state} sym={sym} onPick={pick} />
              <Ticker m={m} />
              <Stats m={m} />
              {kill && <span className="order-3 ml-auto flex items-center px-2.5 xl:order-4">{kill}</span>}
            </div>
            <PriceChart sym={sym} m={m} fills={state.fills} now={now} levels={planLevels(running.find((p) => p.input.sym === sym && !exitOf(p.input)))} className="min-h-0 flex-1 rounded-t-none rounded-b-[7px] border-0" />
          </section>

          <section ref={blotter} className={TERMINAL.blotter}>
            <header className={TERMINAL.head}>
              <Tabs label="Blotter" tabs={TABS} value={tab} onChange={setTab} />
              {/* One line, cut short when the tabs need the room: it never wraps into the tab row. */}
              <span className="hidden min-w-0 flex-1 truncate pl-4 text-right text-[13px] text-fg-3 lg:block">
                {tab === 'orders' ? "the market maker's quotes; a plan's orders show under Plans"
                  : tab === 'positions' ? 'opened by fills; the Kill Switch closes all'
                  : tab === 'plans' ? `everything that trades; plan stop losses rest on ${state.sim || state.paper ? 'the exchange' : venueName()}`
                  : tab === 'decisions' ? (state.health.chain ? 'every decision is hashed and logged on Monad' : 'hashed; on-chain log is off')
                  : tab === 'fills' ? (past === 'fills' ? "the market maker's fills; markout is the move after, positive is good" : 'Agentic Trade, TWAP and Delta Neutral plans that have ended')
                  : tab === 'model' ? `${sym}, this tick` : `since ${state.equity[0] ? fmtTime(state.equity[0].t, false) : 'start'}`}
              </span>
            </header>
            <div className={cx('scroll min-h-0 flex-1', tab === 'equity' && 'p-1.5')}>
              {tab === 'orders' && <OpenOrders state={state} onPick={pick} />}
              {tab === 'positions' && <Positions state={state} onPick={pick} />}
              {tab === 'plans' && (
                <PlanList
                  plans={running} specs={cfg?.specs ?? {}} markets={state.markets} sim={state.sim || state.paper} now={now} onError={setError} onPick={pick}
                  maker={quoting ? <MakerRow state={state} busy={busy !== null} onStop={() => void act('/agent/pause')} onPick={pick} /> : undefined}
                />
              )}
              {tab === 'fills' && (
                <>
                  <div role="group" aria-label="History" className="flex gap-1 border-b border-line px-2.5 py-1.5">
                    {(['fills', 'plans'] as const).map((v) => (
                      <button
                        key={v} type="button" aria-pressed={past === v} onClick={() => setPast(v)}
                        className={cx('flex h-6 items-center gap-1.5 rounded-sm px-2 text-[13px]', past === v ? 'bg-raised-2 font-semibold text-fg' : 'text-fg-3 hover:text-fg')}
                      >
                        {v === 'fills' ? 'Maker Fills' : 'Plans'}<span className="num text-[12px] font-normal text-fg-3">{v === 'fills' ? state.fills.length : ended.length}</span>
                      </button>
                    ))}
                  </div>
                  {past === 'fills'
                    ? <Fills state={state} onPick={pick} />
                    : <PlanList plans={ended} specs={cfg?.specs ?? {}} sim={state.sim || state.paper} now={now} onError={setError} onPick={pick} empty="No Agentic Trade or TWAP has ended yet." />}
                </>
              )}
              {tab === 'decisions' && <DecisionLog decisions={state.decisions} explorerUrl={cfg?.explorerUrl} chainOn={state.health.chain} onPick={pick} />}
              {tab === 'model' && <Model m={m} quoting={quoting} policy={state.policy} />}
              {tab === 'equity' && (
                <LineChart
                  drawKey="equity" // a new point lands every 10 s: without a fixed key the line would redraw itself each time
                  label="Account equity over time" format={(v) => fmtUsd(v)} empty="Equity appears after the first few seconds of running"
                  baseline={{ v: state.account.equityUsd - state.pnl.todayUsd, label: 'Start of Day' }}
                  series={[{ name: 'Equity', tone: 'fg', points: state.equity.map((p) => ({ t: p.t, v: p.v })) }]}
                />
              )}
            </div>
          </section>

          <BookPanels m={m} now={now} ownOnBook={!state.sim && !state.paper} />

          {/* Below xl this wrapper steps aside (display: contents) and its panels sit in the grid. At xl it is the right
              column, its panels a fixed 340px wide, so folding clips them while they fade instead of squeezing them. */}
          <div className={cx('contents xl:flex xl:min-h-0 xl:flex-col xl:gap-2 xl:overflow-hidden xl:transition-[opacity,visibility] xl:duration-300 xl:ease-out-expo', TERMINAL.side, agentHidden && 'xl:invisible xl:opacity-0')}>
            <div className={cx('order-first flex flex-col gap-2 md:col-span-2 xl:order-none xl:min-h-0 xl:w-[340px]', m.signal ? 'xl:flex-[2]' : 'xl:flex-1')}>
              <AccountCard
                state={state}
                aside={(
                  <>
                    <Button size="xs" variant="quiet" onClick={() => guide.current?.showModal()}><QuestionIcon size={13} weight="bold" />Guide</Button>
                    <HideAgentButton onHide={toggleAgent} />
                  </>
                )}
              />
              <AgentConsole
                state={state} sym={sym} specs={cfg?.specs ?? {}} busy={busy !== null} onPick={pick} onError={setError}
                onStop={() => void act('/agent/pause')} actions={<NewMenu />} className="xl:min-h-0 xl:flex-1"
              />
            </div>
            {/* Only while a Smart Trader source is on (SMART_TRADERS=on, or the simulator): off since 2026-11-16. */}
            {m.signal && (
              <Panel
                title="Smart Traders"
                className="h-[360px] md:h-[520px] xl:h-auto xl:w-[340px] xl:flex-1"
                bodyClassName="flex flex-col !overflow-hidden"
                aside={cfg?.sim ? (
                  <>
                    <Button size="xs" variant="ghost" title="Simulate a Smart Trader buying burst" onClick={() => act('/sim/burst', { market: sym, direction: 'buy' })}>Buy Burst</Button>
                    <Button size="xs" variant="ghost" title="Simulate a Smart Trader selling burst" onClick={() => act('/sim/burst', { market: sym, direction: 'sell' })}>Sell Burst</Button>
                  </>
                ) : undefined}
              >
                <div className="flex-none border-b border-line"><FlowBars m={m} /></div>
                <div className="scroll min-h-0 flex-1"><SmartTape m={m} now={now} /></div>
              </Panel>
            )}
          </div>
          {/* The folded column: a rail on the right edge that names it, keeps its status in view and opens it again.
              It shares the column with the panels above and cross-fades with them. */}
          <button
            type="button" onClick={toggleAgent} title="Show the Agent column"
            className={cx('panel hidden cursor-pointer items-center gap-3 py-2.5 text-fg-2 hover:border-accent/60 hover:bg-raised hover:text-fg xl:flex xl:transition-[opacity,visibility,color,background-color,border-color] xl:duration-300 xl:ease-out-expo', TERMINAL.side, !agentHidden && 'xl:invisible xl:opacity-0')}
          >
            <SidebarSimpleIcon size={16} weight="bold" mirrored className="flex-none text-accent" />
            <span className="text-[13px] font-semibold text-fg [writing-mode:vertical-rl]">Show Agent</span>
            <span aria-hidden className={cx('size-1.5 flex-none rounded-full', status.live ? 'live-dot bg-bid' : state.status === 'killed' ? 'bg-ask' : 'bg-fg-3')} />
            <span className="text-[13px] [writing-mode:vertical-rl]">{status.text}</span>
          </button>
        </div>
      ) : (
        // No market to draw yet. The Kill Switch stays in reach all the same.
        <div className="panel flex-1 items-center justify-center gap-4 py-16 text-fg-3"><p>Waiting for market data.</p>{kill}</div>
      )}

      <StatusBar state={state} sim={Boolean(cfg?.sim)} paper={Boolean(cfg?.paper)} connected={connected} />

      <Guide dialog={guide} sim={Boolean(cfg?.sim)} paper={Boolean(cfg?.paper)} />

      <RunSummary state={state} specs={cfg?.specs ?? {}} />

      <dialog ref={killDialog} className="m-auto w-[min(92vw,26rem)] rounded-md border border-line-2 bg-canvas p-5 text-fg">
        <h2 className="flex items-center gap-2 text-[17px] font-semibold tracking-tight"><PowerIcon size={18} weight="bold" className="text-ask-fg" />Kill and flatten everything?</h2>
        {/* What it ends, counted, so nobody kills more than they meant to. */}
        <ul className="num mt-3 grid gap-1 rounded-sm border border-line bg-raised px-3 py-2 text-[13px]">
          {quoting && <li>Market maker on {state.policy.markets.join(', ')} stops</li>}
          {running.length > 0 && <li>{running.length} plan{running.length > 1 ? 's' : ''} end{running.length > 1 ? '' : 's'}: {running.map((p) => `${p.input.sym} ${kindName(p.input)}`).join(', ')}</li>}
          <li>{openPositions} open position{openPositions === 1 ? '' : 's'} closed at market</li>
          <li>Every open order on the account cancelled</li>
        </ul>
        <p className="mt-3 text-[13px] text-fg-2">
          This covers the whole {venueName()} account, in every market, including anything you placed by hand. Closing at market can cost some slippage. To end just one run, use its own Stop or Close instead.
        </p>
        <form method="dialog" className="mt-5 flex justify-end gap-2">
          <Button type="submit" variant="ghost" autoFocus>Keep Running</Button>
          <Button type="submit" variant="danger" onClick={() => void act('/agent/kill')}>Kill and Flatten</Button>
        </form>
      </dialog>
    </div>
  );
}

/** Foot of every terminal: is the feed alive, and how old is what I am looking at. */
function StatusBar({ state, sim, paper, connected }: { state: DashboardState; sim: boolean; paper: boolean; connected: boolean }) {
  const h = state.health;
  const c = state.costs;
  const items = ([
    ['Venue', sim ? 'simulated' : paper ? `${venueName()} data, paper orders` : h.venueConnected ? venueName() : `${venueName()} down`, !sim && !paper && !h.venueConnected],
    ['Data', `${(h.marketDataAgeMs / 1000).toFixed(1)}s`, h.marketDataAgeMs > 5_000],
    // Two separate sources with separate health: the Smart Trader poll (shown only while it is on), and Hyperliquid's live tape and mids.
    h.signalAgeMs >= 0 && ['Smart Traders', `${Math.round(h.signalAgeMs / 1000)}s`, h.signalAgeMs > 15 * 60_000],
    ['Reference Market', h.hlAgeMs < 0 ? 'off' : `${(h.hlAgeMs / 1000).toFixed(1)}s`, h.hlAgeMs > 5_000],
    ['Order Latency', h.latencyMs.venue == null ? 'n/a' : `${Math.round(h.latencyMs.venue)}ms`, (h.latencyMs.venue ?? 0) > 3_000],
    ['Budget', `${h.budgetRemaining}/${h.budgetPerMin}`, h.budgetRemaining < 8],
    ['Governor', h.llm ? (h.llmFailing ? 'rules, LLM failing' : 'LLM + rules') : 'rules', h.llmFailing],
    ['LLM 24h', !h.llm ? 'off' : !c.llmCalls24h ? 'no calls yet' : c.llmUsd24h == null ? `${c.llmCalls24h} calls, cost not recorded` : `${c.llmCalls24h} calls, $${c.llmUsd24h.toFixed(2)}`],
    ['Chain Log', h.chain ? 'on' : 'off'],
  ] as ([string, string, boolean?] | false)[]).filter((x) => x !== false);
  return (
    <footer className="no-bar num flex h-5 flex-none items-center gap-x-4 overflow-x-auto px-1.5 text-[12px] text-fg-3">
      <span className={cx('flex flex-none items-center gap-1.5', connected ? 'text-bid-fg' : 'text-warn')}>
        <span aria-hidden className={cx('size-1.5 rounded-full', connected ? 'bg-bid' : 'bg-warn')} />
        {connected ? 'Live' : 'Reconnecting'}
      </span>
      {items.map(([k, v, bad]) => (
        <span key={k} className="flex-none whitespace-nowrap">{k} <span className={bad ? 'text-warn' : 'text-fg-2'}>{v}</span></span>
      ))}
      <span className="ml-auto flex-none whitespace-nowrap">{new Date(state.at).toISOString().slice(11, 19)} UTC</span>
    </footer>
  );
}
