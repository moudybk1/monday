'use client';

// The setup for Agentic Trade, TWAP and the Liquidity Bot: read the market, pick a side (not the bot: it trades both), size
// the trade and its risk, review and start, now or at a time. The venue's key is
// already connected (the app asks for it once, right after the wallet). The numbers and the checks are core's
// planNumbers and planProblems, the same ones the server runs.

import { useLive } from '@/lib/live';
import { useView } from '@/lib/markets';
import { CaretDownIcon, ShieldCheckIcon, TrendDownIcon, TrendUpIcon, XIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import {
  ALGO_PRESETS, BIAS_LABEL, LIQUIDITY_RULES, MODE_LABEL, PLAN_DEFAULTS, PLAN_RULES, SCALP_DIP_ATR, SCALP_TARGET_ATR, STYLE_LABEL, TRAJECTORY_LABEL, TREND_LABEL, VENUES,
  conditionsText, planNumbers, planProblems, preTrade, scalpMode, twapSlicesFor, venueSupports, winProbability, type LiquidityInput,
  type Bias, type DashboardState, type MarketInsight, type MarketRead, type MarketSpec, type MarketStats, type MarketSym, type PlanField, type PlanInput, type PlanView, type ScalpFrame,
  type StartCondition, type Trajectory, type Trend, type TwapStyle,
} from '@monday/core';
import { venueName } from '@/lib/venue';
import { InsightCard } from './market-read';
import { START_NOW, ScheduleFields, scheduleOf, startWords, type Schedule } from './plan-schedule';
import type { VenueAccountInfo } from './connect-prompt';
import { Chip, Choices, Line, MarketSelect, Money, Row, SEG, Slider, levTicks, levTone, marketList, money, parse } from './policy-form';
import { Steps } from './steps';
import { Button, INPUT, Notice, PageHead, Panel, Skeleton, Tag, cx } from './ui';
import { slipHere, slipText, useBooks } from './venue-costs';
import { VenueRow } from './venue-picker';
import { api } from '@/lib/api';
import { ago, fmtPrice, fmtWhen } from '@/lib/format';
import { useAppConfig, useMe } from '@/lib/wallet';

/** Delta Neutral has a wizard of its own (neutral-form). */
type Kind = Exclude<PlanInput['kind'], 'neutral'>;
type FormInput = Exclude<PlanInput, { kind: 'neutral' }>;
/** planProblems' fields, and the one the form checks itself (Max OTC). */
type Problems = Partial<Record<PlanField | 'otcAboveUsd', string>>;
type Read = { d1: Trend; h4: Trend; market: MarketRead };

interface Draft extends Schedule {
  bias: Bias | null;
  sym: MarketSym | null;
  margin: string;
  leverage: number;
  /** Agentic Trade */
  frame: ScalpFrame;
  lossLimit: string;
  /** Empty: no session target. */
  profitTarget: string;
  expiryHours: number;
  /** TWAP */
  startPrice: string;
  durationMin: number;
  /** Empty: about one slice a minute. */
  slices: string;
  style: TwapStyle;
  limit: string;
  sl: string;
  tp: string;
  trajectory: Trajectory;
  tilt: number;
  targetPct: number;
  /** Empty: the whole slice rests at once. */
  clip: string;
  /** Empty: no cap on the share of the market's volume. */
  pov: string;
  /** With a limit: wait while the price is past it, rather than skip slices. */
  oolPause: boolean;
  /** The algorithm it started from (ALGO_PRESETS), sent for the record. Null: set by hand. */
  preset: string | null;
  /** Impact: 0..1, how urgent. */
  urgency: number;
  /** POV: each slice's share of the market's usual volume, percent. */
  povTarget: string;
  // Advanced. Empty sends nothing, and the server's defaults apply.
  passiveness: string;
  discretion: string;
  strict: boolean;
  /** A limit as bps from the arrival price; only without a fixed limit price. */
  limitBps: string;
  startWhen: { field: StartCondition['field']; op: StartCondition['op']; value: string }[];
  trailing: string;
  steps: { pct: string; share: string }[];
  /** TWAP, venues with RFQ: slices of at least this many dollars ask makers for a quote first. Empty: off. */
  otc: string;
  /** Liquidity Bot. The loss limit is `lossLimit`, as for Agentic Trade. */
  liqMode: LiquidityInput['mode'];
  /** Levels: the depths from the mid, in percent, as typed ("0.1, 0.25"). */
  depths: string;
  refills: string;
  /** Grid */
  stepBps: string;
  perSide: number;
  lean: number;
  jitter: string;
  sizeUsd: string;
  maxExposure: string;
  shedAt: string;
  shedTo: string;
  cycleHours: number;
  runs: number;
}

const blank = (): Draft => ({
  bias: null, sym: null, margin: '', leverage: PLAN_DEFAULTS.trade.leverage,
  frame: PLAN_DEFAULTS.trade.frame, lossLimit: String(PLAN_DEFAULTS.trade.lossLimitPct), profitTarget: String(PLAN_DEFAULTS.trade.profitTargetPct), expiryHours: PLAN_DEFAULTS.trade.expiryHours,
  startPrice: '', durationMin: PLAN_DEFAULTS.twap.durationMin, slices: '', style: PLAN_DEFAULTS.twap.style, limit: '', sl: String(PLAN_DEFAULTS.twap.stopLossPct), tp: '',
  trajectory: 'even', tilt: 0, targetPct: 50, clip: '', pov: '', oolPause: true,
  preset: null, urgency: 0.5, povTarget: '10', passiveness: '', discretion: '', strict: false, limitBps: '', startWhen: [], trailing: '', steps: [],
  otc: '', ...START_NOW,
  liqMode: 'levels', depths: '0.1, 0.25, 0.5', refills: '3', stepBps: '20', perSide: 3, lean: 1, jitter: '', sizeUsd: '', maxExposure: '', shedAt: '80', shedTo: '50', cycleHours: 4, runs: 6,
});

const opt = (s: string) => (s.trim() === '' ? null : parse(s));

/** "0.1, 0.25 0.5" as numbers; anything that is not one stays NaN for planProblems to name. */
const depthsOf = (s: string) => s.split(/[\s,;]+/).filter(Boolean).map(Number);

function toInput(kind: Kind, d: Draft): FormInput | null {
  // The Liquidity Bot trades both sides: it has no direction step, and its bias is not used.
  if (!d.sym || (kind !== 'liquidity' && !d.bias)) return null;
  const common = { sym: d.sym, bias: d.bias ?? 'long', marginUsd: parse(d.margin), leverage: d.leverage, ...scheduleOf(d) };
  if (kind === 'trade') return { kind, ...common, frame: d.frame, lossLimitPct: parse(d.lossLimit), profitTargetPct: opt(d.profitTarget), expiryHours: d.expiryHours };
  if (kind === 'liquidity') {
    return {
      kind, ...common, bias: 'long', mode: d.liqMode, sizeUsd: parse(d.sizeUsd), maxExposureUsd: parse(d.maxExposure),
      ...(d.liqMode === 'levels' ? { depthsPct: depthsOf(d.depths), refills: parse(d.refills) } : { stepBps: parse(d.stepBps), perSide: d.perSide, lean: d.lean, jitterPct: opt(d.jitter) ?? 0 }),
      shedAtPct: parse(d.shedAt), shedToPct: parse(d.shedTo), cycleHours: d.cycleHours, runs: d.runs, lossLimitPct: parse(d.lossLimit),
    };
  }
  const otcAboveUsd = opt(d.otc);
  const limitPrice = opt(d.limit);
  // Each trajectory sends the one number that shapes it.
  const shape = d.trajectory === 'target' ? { targetPct: d.targetPct } : d.trajectory === 'impact' ? { urgency: d.urgency } : d.trajectory === 'pov' ? { povTargetPct: parse(d.povTarget) } : { tilt: d.tilt };
  const passivenessBps = opt(d.passiveness), discretionBps = opt(d.discretion), limitBps = opt(d.limitBps), trailingPct = opt(d.trailing);
  return {
    kind, ...common, durationMin: d.durationMin, slices: opt(d.slices) ?? twapSlicesFor(d.durationMin), style: d.style, limitPrice, stopLossPct: parse(d.sl), takeProfitPct: opt(d.tp),
    trajectory: d.trajectory, ...shape,
    clipUsd: opt(d.clip), povLimitPct: opt(d.pov), ...(limitPrice != null && { oolPause: d.oolPause }),
    ...(d.preset != null && { preset: d.preset }),
    ...(passivenessBps != null && { passivenessBps }),
    ...(discretionBps != null && { discretionBps }),
    ...(d.strict && { strictDuration: true }),
    ...(limitPrice == null && limitBps != null && { limitBps }),
    ...(d.startWhen.length > 0 && { startWhen: d.startWhen.map((c) => ({ field: c.field, op: c.op, value: parse(c.value) })) }),
    ...(trailingPct != null && { trailingPct }),
    ...(d.steps.length > 0 && { takeProfitSteps: d.steps.map((x) => ({ pct: parse(x.pct), sharePct: parse(x.share) })) }),
    ...(otcAboveUsd != null && { otcAboveUsd }),
    ...(d.start === 'price' && { startPrice: parse(d.startPrice) }),
  };
}

type Preset = (typeof ALGO_PRESETS)[number];
/** Every field a preset may set, read off any of them. */
type PresetFields = { trajectory: Trajectory; style: TwapStyle; tilt?: number; urgency?: number; povTargetPct?: number; targetPct?: number; clipUsd?: number; passivenessBps?: number; discretionBps?: number };
/**
 * The draft with a preset's algorithm filled in. What the preset does not name goes back to its default, so one picked
 * after another does not keep the first one's settings; the order itself (size, limit, exits) stays as it is.
 */
const withPreset = (p: Preset): Partial<Draft> => {
  const f = p.fields as PresetFields;
  return {
    preset: p.id, trajectory: f.trajectory, style: f.style, tilt: f.tilt ?? 0, urgency: f.urgency ?? 0.5, povTarget: String(f.povTargetPct ?? 10), targetPct: f.targetPct ?? 50,
    clip: f.clipUsd != null ? String(f.clipUsd) : '', passiveness: f.passivenessBps != null ? String(f.passivenessBps) : '', discretion: f.discretionBps != null ? String(f.discretionBps) : '',
  };
};
/** The advanced fields: the fold opens on its own when one of them has a problem. */
const ADVANCED: (keyof Problems)[] = ['passivenessBps', 'discretionBps', 'limitBps', 'startWhen', 'trailingPct', 'takeProfitSteps', 'otcAboveUsd'];
const CONDITION_LABEL: Record<StartCondition['field'], string> = { mark: 'Price', fundingPct: 'Funding %', spreadBps: 'Spread bps' };

/** What a plan waits for before it starts, as "waits until ..." reads it, or null when it starts at once. */
const waitsFor = (p: FormInput, mark: number, spec?: MarketSpec) => [
  p.startAt != null && fmtWhen(p.startAt),
  p.kind === 'twap' && p.startPrice != null && `the price ${p.startPrice > mark ? 'rises' : 'falls'} to ${fmtPrice(p.startPrice, spec)}`,
  p.kind === 'twap' && p.startWhen?.length && conditionsText(p.startWhen),
].filter(Boolean).join(' and ') || null;

const [MARKET, DIRECTION, SETTINGS, REVIEW] = [0, 1, 2, 3];
/** Each kind's steps, as [label, step]: the Liquidity Bot has no direction. */
const STEPS: Record<Kind, [string, number][]> = {
  trade: [['Market', MARKET], ['Direction', DIRECTION], ['Size and Risk', SETTINGS], ['Review', REVIEW]],
  twap: [['Market', MARKET], ['Direction', DIRECTION], ['Order', SETTINGS], ['Review', REVIEW]],
  liquidity: [['Market', MARKET], ['The Bot', SETTINGS], ['Review', REVIEW]],
};
const TITLE: Record<Kind, string> = { trade: 'Agentic Trade', twap: 'TWAP', liquidity: 'Liquidity Bot' };
/** The odds a no-drift price reaches the take profit before the stop loss, and what they mean. */
const ODDS_TIP = 'The odds that a price with no drift reaches the take profit before the stop loss: stop / (take profit + stop). It is the line a strategy has to beat, not a forecast.';
const oddsOf = (tp: number | null | undefined, sl: number | null | undefined) => (tp != null && sl != null ? winProbability(tp, sl) : null);
const LIQ_MODE_NOTE: Record<LiquidityInput['mode'], string> = {
  levels: 'One post-only order a side at each depth from the mid. A filled level is posted again, up to the refills, each cycle.',
  grid: 'A ladder of post-only orders each side, a step apart, leaning toward the side that sheds the position.',
};

export const STYLE_NOTE: Record<TwapStyle, string> = {
  passive: 'Maker orders only, at the best price on the book. The cheapest, but a slice the market never reaches stays unfilled.',
  balanced: 'Each slice rests as a maker order first; what is left at its end is taken at market. Finishes on time.',
  aggressive: 'Takes every slice at market. Certain and quick, and pays the taker fee each time.',
};
export const DURATIONS = [15, 30, 60, 120, 240];
const TRAJECTORY_NOTE: Record<Trajectory, string> = {
  even: 'The same size every slice.',
  volume: 'Bigger slices in the hours the market usually trades most, from its last week of volume. Even where the exchange reports none.',
  target: 'Most of the size goes in around one moment: two thirds within a tenth of the duration either side of it.',
  impact: 'Front-loaded: the more urgent, the more of the size goes in early, so the price has less time to drift away, for a little more impact. Low urgency is close to even.',
  pov: 'Each slice takes a fixed share of the volume the market usually trades over it, until the size is done. On a quiet market it may not finish in time: Strict Duration (Advanced) takes the rest at the end. Even where the exchange reports no volume.',
};
/** -1..1 as words: which end of the schedule gets more. */
const tiltWords = (t: number) => (t === 0 ? 'Even' : t > 0 ? `Front ${Math.round(t * 100)}%` : `Back ${Math.round(-t * 100)}%`);
const SESSIONS = [4, 12, 24, 72];
const hours = (h: number) => (h < 24 ? `${h} h` : `${h / 24} d`);
const hoursLong = (h: number) => (h < 24 ? `${h} hours` : h === 24 ? '1 day' : `${h / 24} days`);

/** What the scalper does with the user's side, in words. */
function modeLine(bias: Bias, read: Read | undefined, frame: ScalpFrame): string {
  if (!read) return 'Reading D1 and H4.';
  const mode = scalpMode(bias, read.market);
  const side = bias === 'long' ? 'long' : 'short';
  if (!mode) return `D1 and H4 do not line up right now: Flume waits until both point the same way, then scalps your ${side}.`;
  return mode === 'follow'
    ? `Your ${side} follows the market: Flume ${bias === 'long' ? `buys dips (${SCALP_DIP_ATR} bar ranges under the 20-bar average)` : `sells bounces (${SCALP_DIP_ATR} bar ranges over the 20-bar average)`} on the ${frame} chart, aiming ${SCALP_TARGET_ATR} bar ranges out.`
    : `Your ${side} goes against the market: Flume takes no scalp against D1 and H4, so the session waits until both turn ${bias === 'long' ? 'up' : 'down'}.`;
}

export function PlanWizard({ kind }: { kind: Kind }) {
  const me = useMe().data!;
  const cfg = useAppConfig().data;
  const qc = useQueryClient();
  const router = useRouter();
  const account = useQuery({ queryKey: ['venue-account'], queryFn: () => api<VenueAccountInfo>('/account'), refetchInterval: 30_000 });
  // Prices: the account's own live state, which carries the market this page views (useView) on this venue; the public
  // preview (the house account's core markets) until it connects.
  const preview = useQuery({ queryKey: ['preview'], queryFn: () => api<DashboardState | null>('/public/preview'), refetchInterval: 3_000 });
  const live = useLive('auth', undefined, me.wallet);
  const market = { data: live.state ?? preview.data };
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api<PlanView[]>('/plans'), refetchInterval: 10_000 });

  const [draft, setDraft] = useState<Draft>(blank);
  // The picked market's live book and price come only while a screen shows it (a venue lists hundreds).
  useView(draft.sym);
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  const read = useQuery({
    queryKey: ['plan-read', draft.sym], queryFn: () => api<Read>(`/plans/read?sym=${draft.sym}`), enabled: kind === 'trade' && draft.sym !== null, refetchInterval: 60_000,
  });
  const insight = useQuery({
    queryKey: ['plan-insight', draft.sym], queryFn: () => api<MarketInsight>(`/plans/insight?sym=${draft.sym}`), enabled: draft.sym !== null, staleTime: 5 * 60_000, retry: 1,
  });
  const [step, setStep] = useState(MARKET);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const specs = cfg?.specs ?? {};
  const running = (plans.data ?? []).filter((p) => p.status !== 'done');
  const makerMarkets = me.makerMarkets;
  const planMarkets = running.map((p) => p.input.sym);
  const blocked = (s: MarketSym) => (makerMarkets.includes(s) ? 'market maker' : planMarkets.includes(s) ? 'plan running' : null);
  const pickSym = (s: MarketSym) => set({ sym: s, leverage: Math.min(draft.leverage, specs[s]?.maxLeverage ?? draft.leverage) });
  // The first read opens on its own: the market asked for (?m=), else the first one free, BTC first.
  useEffect(() => {
    if (draft.sym || !plans.data || !cfg) return;
    const free = (Object.keys(cfg.specs) as MarketSym[]).filter((s) => !blocked(s));
    const asked = new URLSearchParams(location.search).get('m') as MarketSym | null;
    const first = asked && free.includes(asked) ? asked : free.includes('BTC') ? 'BTC' : free[0];
    if (first) pickSym(first);
  }, [plans.data, cfg]); // eslint-disable-line react-hooks/exhaustive-deps
  // What a new plan may use: the balance less what the market maker and the running plans already hold.
  const balance = account.data?.availableUsd ?? account.data?.balanceUsd ?? null;
  const total = account.data?.balanceUsd ?? null;
  const input = toInput(kind, draft);
  const spec = draft.sym ? specs[draft.sym] : undefined;
  const mark = draft.sym ? market.data?.markets[draft.sym]?.mark ?? null : null;
  const problems: Problems = input ? planProblems(input, spec, { mark, balanceUsd: balance, makerMarkets, planMarkets, activePlans: running.length }) : {};
  // The setup asks a POV for at least 1% of the volume: under that its slices are too small to matter.
  if (input?.kind === 'twap' && input.trajectory === 'pov' && !problems.povTargetPct && !(input.povTargetPct! >= 1)) problems.povTargetPct = 'Between 1% and 50% of the market volume.';
  if (input?.kind === 'twap' && input.otcAboveUsd != null && !(input.otcAboveUsd > 0 && input.otcAboveUsd <= 1e8)) problems.otcAboveUsd = 'A dollar amount above zero, or empty for off.';
  // The bot's review shows its numbers at the mark: it needs a price too, though its checks do not.
  if (input?.kind === 'liquidity' && !mark && !problems.sym) problems.sym = `No price for ${input.sym} yet. Try again in a moment.`;
  const ok = Boolean(input) && Object.keys(problems).length === 0;
  const reachable = !draft.sym ? MARKET : kind !== 'liquidity' && !draft.bias ? DIRECTION : !ok ? SETTINGS : REVIEW;
  const current = Math.min(step, reachable);

  const place = async () => {
    if (!input) return;
    setBusy(true);
    setError(null);
    try {
      const v = await api<PlanView>('/plans', { method: 'POST', body: input });
      await qc.invalidateQueries({ queryKey: ['plans'] });
      router.push(`/app?m=${v.input.sym}&tab=plans`);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not start it.');
      setBusy(false);
    }
  };

  // The bot rests orders on a book, as the market maker does: a venue without one (GMX) cannot carry it.
  if (kind === 'liquidity' && !venueSupports(me.venue, 'maker')) {
    return (
      <div className="page-in py-8">
        <PageHead title="The Liquidity Bot Needs an Order Book">{VENUES[me.venue].name} has no order book to rest orders on. Pick another venue to run the Liquidity Bot.</PageHead>
        <div className="mt-6 max-w-[40rem]"><Choices legend="Venue" note="The exchange it trades on, from your account there." plain><VenueRow /></Choices></div>
      </div>
    );
  }

  return (
    <Steps
      name={TITLE[kind]} steps={STEPS[kind].map(([label]) => label)} current={STEPS[kind].findIndex(([, i]) => i === current)}
      reachable={STEPS[kind].reduce((r, [, i], k) => (i <= reachable ? k : r), 0)} onStep={(k) => setStep(STEPS[kind][k][1])}
    >
      <div className={cx(current !== SETTINGS && 'max-w-[60rem]')}>
        {current === MARKET && (
          <MarketStep kind={kind} sym={draft.sym} symbols={Object.keys(specs) as MarketSym[]} blocked={blocked} prices={market.data?.markets ?? {}} specs={specs} insight={insight} onPick={pickSym} next={() => setStep(kind === 'liquidity' ? SETTINGS : DIRECTION)} />
        )}
        {current === DIRECTION && <DirectionStep kind={kind} value={draft.bias} onPick={(bias) => { set({ bias }); setStep(SETTINGS); }} />}
        {current === SETTINGS && (
          <SettingsStep
            kind={kind} draft={draft} set={set} problems={problems} input={input} specs={specs} prices={market.data?.markets ?? {}} balance={balance} total={total} read={read.data}
            sim={Boolean(cfg?.sim || cfg?.paper)} rfq={Boolean(VENUES[me.venue].rfq) && !(cfg?.sim || cfg?.paper)} ok={ok} next={() => setStep(REVIEW)} changeMarket={() => setStep(MARKET)}
          />
        )}
        {current === REVIEW && input && spec && mark && (
          <ReviewStep
            input={input} spec={spec} mark={mark} balance={balance} read={read.data} sim={Boolean(cfg?.sim || cfg?.paper)}
            busy={busy} error={error} onPlace={place} onEdit={() => setStep(SETTINGS)}
          />
        )}
        {current === REVIEW && !mark && <Skeleton className="h-64" />}
      </div>
    </Steps>
  );
}

/** The first step: a market, and its D1, H4 and H1 read before anything is set up. */
function MarketStep({ kind, sym, symbols, blocked, prices, specs, insight, onPick, next }: {
  kind: Kind; sym: MarketSym | null; symbols: MarketSym[]; blocked: (s: MarketSym) => string | null; prices: DashboardState['markets'];
  specs: Partial<Record<MarketSym, MarketSpec>>; insight: UseQueryResult<MarketInsight>; onPick: (s: MarketSym) => void; next: () => void;
}) {
  return (
    <div>
      <PageHead title="Market Read">Pick a venue and a market. Flume reads the market&apos;s D1, H4 and H1 trends first, then you set up the {kind === 'trade' ? 'trade' : kind === 'twap' ? 'TWAP' : 'bot'}.</PageHead>
      <div className="mt-6 grid gap-6">
        {/* Where it trades, then what, as wide together as the read below them. Each market with its 24-hour move, green or red. */}
        <div className="grid max-w-[60rem] gap-x-4 gap-y-5 lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)]">
          <Choices legend="Venue" note="The exchange it trades on, from your account there." plain><VenueRow /></Choices>
          <Choices legend="Market" note="One per plan. Markets already trading are taken." plain>
            <MarketSelect
              name="market" markets={marketList(symbols).filter((s) => specs[s])} selected={sym ? [sym] : []} onToggle={onPick}
              blocked={(s) => { const why = blocked(s); return why && `Taken: ${why}`; }}
              aside={(s) => {
                const c = prices[s]?.day.changePct;
                return c == null ? null : <span className={c >= 0 ? 'text-bid-fg' : 'text-ask-fg'}>{c >= 0 ? '+' : ''}{c.toFixed(2)}%</span>;
              }}
            />
          </Choices>
        </div>
        {sym && <InsightCard sym={sym} q={insight} m={prices[sym]} spec={specs[sym]} />}
        <div><Button size="lg" onClick={next} disabled={!sym}>Continue</Button></div>
      </div>
    </div>
  );
}

function DirectionStep({ kind, value, onPick }: { kind: Kind; value: Bias | null; onPick: (b: Bias) => void }) {
  return (
    <div>
      <PageHead title={kind === 'trade' ? 'Long or Short?' : 'Buy or Sell?'}>
        {kind === 'trade'
          ? 'Your bias for the session. Flume reads D1 and H4 and, while both point your way, scalps that side on a short timeframe, again and again, until your stop loss or take profit.'
          : 'A TWAP opens a position in slices over time, so one large order does not move a thin book. Pick the side to build.'}
      </PageHead>
      <div className="mt-6 grid gap-3 sm:grid-cols-2">
        {(['long', 'short'] as const).map((b) => {
          const on = value === b;
          const long = b === 'long';
          return (
            <button
              key={b} type="button" aria-pressed={on} onClick={() => onPick(b)}
              className={cx('flex flex-col items-start gap-3 rounded-sm border p-5 text-left transition-colors', on ? (long ? 'border-bid bg-bid/10' : 'border-ask bg-ask/12') : 'border-line-2 hover:bg-raised')}
            >
              <span className={cx('grid size-9 place-items-center rounded-sm', long ? 'bg-bid/15 text-bid-fg' : 'bg-ask/15 text-ask-fg')}>{long ? <TrendUpIcon size={18} /> : <TrendDownIcon size={18} />}</span>
              <span className="text-[17px] font-semibold">{kind === 'twap' ? (long ? 'Buy (Long)' : 'Sell (Short)') : BIAS_LABEL[b]}</span>
              <span className="text-[14px] text-fg-2">{long ? 'Profits when the price rises.' : 'Profits when the price falls.'} {long ? 'Buys to open, sells to close.' : 'Sells to open, buys back to close.'}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

const trendTone = (t: Trend) => (t === 'bullish' ? 'bid' : t === 'bearish' ? 'ask' : 'neutral');

function SettingsStep({ kind, draft, set, problems, input, specs, prices, balance, total, read, sim, rfq, ok, next, changeMarket }: {
  kind: Kind; draft: Draft; set: (p: Partial<Draft>) => void; problems: Problems; input: FormInput | null;
  specs: Partial<Record<MarketSym, MarketSpec>>; prices: DashboardState['markets']; balance: number | null; total: number | null; read: Read | undefined;
  sim: boolean; rfq: boolean; ok: boolean; next: () => void; changeMarket: () => void;
}) {
  const sym = draft.sym;
  const spec = sym ? specs[sym] : undefined;
  const m = sym ? prices[sym] : undefined;
  const mark = m?.mark ?? null;
  const long = draft.bias === 'long';
  const maxLev = spec?.maxLeverage ?? 10;
  const n = input && spec && mark && !problems.marginUsd && !problems.leverage ? planNumbers(input, spec, mark) : null;
  const px = (v: number | null | undefined) => (v != null && Number.isFinite(v) ? fmtPrice(v, spec) : '-');
  const marginNum = parse(draft.margin);
  const ofMargin = (pct: string) => (marginNum > 0 && parse(pct) > 0 ? money((marginNum * parse(pct)) / 100, 2) : null);
  // How far the price to start at is from the price now, in percent.
  const away = mark && parse(draft.startPrice) > 0 ? (parse(draft.startPrice) / mark - 1) * 100 : null;
  const stats = useQuery({ queryKey: ['pretrade', sym], queryFn: () => api<MarketStats>(`/plans/pretrade?sym=${sym}`), enabled: kind === 'twap' && sym !== null, staleTime: 5 * 60_000 });
  const schedule = (
    <ScheduleFields
      value={draft} error={problems.startAt} onChange={set}
      price={kind === 'twap' && (
        <Row id="start-price" label="Start Price" value={away != null ? `${away > 0 ? '+' : ''}${away.toFixed(2)}%` : undefined} note={away == null ? 'Above the price now it waits for a rise, below it for a fall.' : `Starts once the price ${away > 0 ? 'rises' : 'falls'} to this, or ends unused after ${PLAN_RULES.maxWaitDays} days.`} error={draft.startPrice.trim() ? problems.startPrice : undefined}>
          <Num id="start-price" value={draft.startPrice} placeholder={px(mark)} invalid={!!draft.startPrice.trim() && !!problems.startPrice} onChange={(startPrice) => set({ startPrice })} />
        </Row>
      )}
    />
  );

  return (
    <div className="@container">
      <PageHead title={kind === 'trade' ? 'Size and Risk' : kind === 'twap' ? 'The Order' : 'The Bot'}>
        {kind === 'trade'
          ? 'Each scalp trades the margin at your leverage. The stop loss and take profit end the whole session, as shares of that margin.'
          : kind === 'twap'
            ? `How much to ${long ? 'buy' : 'sell'}, over how long, and the price it must not pass.`
            : 'Post-only orders rest on both sides of the book and are refilled as they fill, inside a cap on the position, in cycles. It earns the spread and any maker rebate, and carries what fills.'}
      </PageHead>
      <div className="mt-6 grid gap-4 @4xl:grid-cols-[minmax(0,1fr)_19rem] @4xl:items-start">
        <Panel title="Settings" aside={kind === 'liquidity' ? <span className="num font-medium">Both sides{sym ? ` ${sym}` : ''}</span> : <span className={cx('num font-medium', long ? 'text-bid-fg' : 'text-ask-fg')}>{kind === 'twap' ? (long ? 'Buy' : 'Sell') : BIAS_LABEL[draft.bias ?? 'long']}{sym ? ` ${sym}` : ''}</span>}>
          <div className="grid gap-x-5 gap-y-5 p-4 @2xl:grid-cols-2">
            {/* Picked, and read, on the first step: here it only shows, with the way back. */}
            <div className="min-w-0 @2xl:col-span-2">
              <p className="mb-2 text-[13px] font-medium">Market</p>
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-[16px] font-semibold">{sym}</span>
                {m && <span className="num text-[14px] text-fg-2">{px(m.mark)}{m.day.changePct != null && <span className={m.day.changePct >= 0 ? 'text-bid-fg' : 'text-ask-fg'}> {m.day.changePct >= 0 ? '+' : ''}{m.day.changePct.toFixed(2)}% 24h</span>}</span>}
                <Button size="xs" variant="ghost" onClick={changeMarket}>Change</Button>
              </div>
              {problems.sym && <p className="mt-2 text-[13px] text-ask-fg">{problems.sym}</p>}
            </div>

            {kind === 'trade' && sym && (
              <div className="@2xl:col-span-2">
                <MarketReadPanel read={read} bias={draft.bias ?? 'long'} frame={draft.frame} />
              </div>
            )}

            <Row id="margin" label="Margin" note={balance != null ? `Collateral ${kind === 'trade' ? 'each scalp takes' : kind === 'twap' ? 'the position takes' : 'the bot\'s orders and position use'}. ${money(balance, 2)} is free${total != null && total - balance >= 0.01 ? ` of your ${money(total, 2)}; the rest backs your market maker and running plans` : ''}.` : `Collateral the position takes from your ${venueName()} balance.`} error={draft.margin.trim() ? problems.marginUsd : undefined}>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                <Money id="margin" value={draft.margin} invalid={!!draft.margin.trim() && !!problems.marginUsd} onChange={(margin) => set({ margin })} />
                <div role="group" aria-label="Margin as a share of what is free" className={SEG}>
                  {[0.1, 0.25, 0.5].map((f) => {
                    const v = balance != null ? Math.floor(balance * f * 100) / 100 : NaN;
                    return <Chip key={f} type="radio" name="margin-share" checked={parse(draft.margin) === v} disabled={!(v >= PLAN_RULES.minMarginUsd)} onChange={() => set({ margin: String(v) })}>{f * 100}%</Chip>;
                  })}
                </div>
              </div>
            </Row>
            <Row id="leverage" label="Leverage" value={`${draft.leverage}x`} tone={levTone(draft.leverage)} note={kind === 'liquidity' ? `Up to ${maxLev}x on ${sym ?? 'this market'}. The cap on the position can be up to margin times leverage, ${marginNum > 0 ? money(marginNum * draft.leverage, 2) : '-'}.` : `Up to ${maxLev}x on ${sym ?? 'this market'}. ${kind === 'trade' ? 'Each scalp' : 'The position'} is ${n ? money(n.notionalUsd, 2) : 'margin times leverage'}.`} error={problems.leverage}>
              <Slider id="leverage" min={1} max={maxLev} step={1} value={draft.leverage} unit="x" tone={levTone(draft.leverage)} ticks={levTicks(maxLev)} onChange={(leverage) => set({ leverage })} />
            </Row>

            {kind === 'trade' ? (
              <>
                <Choices legend="Trigger Timeframe" note="The bars each scalp is triggered and sized on. Only 15m: on 1m and 5m the fees outweigh the move." error={problems.frame}>
                  {(['15m'] as const).map((f) => <Chip key={f} type="radio" name="frame" checked={draft.frame === f} onChange={() => set({ frame: f })}>{f}</Chip>)}
                </Choices>
                <Choices legend="Session Length" note="When it runs out, Flume closes any open scalp and stops." error={problems.expiryHours}>
                  {SESSIONS.map((h) => <Chip key={h} type="radio" name="session" checked={draft.expiryHours === h} onChange={() => set({ expiryHours: h })}>{hours(h)}</Chip>)}
                </Choices>
                <Row id="loss-limit" label="Stop Loss" tone="ask" value={ofMargin(draft.lossLimit) ? `-${ofMargin(draft.lossLimit)}` : undefined} note="Of the margin. Once the session is down this much, Flume closes and stops." error={problems.lossLimitPct}>
                  <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-2">
                    <div role="group" aria-label="Stop loss presets" className={SEG}>
                      {[10, 20, 30, 50].map((pct) => <Chip key={pct} type="radio" name="loss-limit" tone="ask" checked={parse(draft.lossLimit) === pct} onChange={() => set({ lossLimit: String(pct) })}>{pct}%</Chip>)}
                    </div>
                    <Pct id="loss-limit" value={draft.lossLimit} invalid={!!problems.lossLimitPct} onChange={(lossLimit) => set({ lossLimit })} />
                  </div>
                </Row>
                <Row id="profit-target" label="Take Profit" tone="bid" value={ofMargin(draft.profitTarget) ? `+${ofMargin(draft.profitTarget)}` : undefined} note={opt(draft.profitTarget) == null ? 'Off: the session runs until the stop loss, its time, or you stop it.' : 'Of the margin. Once the session is up this much, Flume closes and stops.'} error={problems.profitTargetPct}>
                  <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-2">
                    <div role="group" aria-label="Take profit presets" className={SEG}>
                      {[null, 20, 50, 100].map((pct) => <Chip key={pct ?? 'off'} type="radio" name="profit-target" tone="bid" checked={opt(draft.profitTarget) === pct} onChange={() => set({ profitTarget: pct == null ? '' : String(pct) })}>{pct == null ? 'Off' : `${pct}%`}</Chip>)}
                    </div>
                    <Pct id="profit-target" value={draft.profitTarget} placeholder="Off" invalid={!!problems.profitTargetPct} onChange={(profitTarget) => set({ profitTarget })} />
                  </div>
                </Row>
                {schedule}
              </>
            ) : kind === 'liquidity' ? (
              <LiquidityFields draft={draft} set={set} problems={problems} marginNum={marginNum} sym={sym} schedule={schedule} />
            ) : (
              <>
                <fieldset className="min-w-0 @2xl:col-span-2">
                  <legend className="mb-2 text-[13px] font-medium">Algorithm</legend>
                  <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                    {ALGO_PRESETS.map((p) => <Chip key={p.id} type="radio" name="preset" boxed checked={draft.preset === p.id} onChange={() => set(withPreset(p))}>{p.name}</Chip>)}
                  </div>
                  <p className="mt-2 text-[13px] text-fg-3">
                    {ALGO_PRESETS.find((p) => p.id === draft.preset)?.text ?? 'A starting point: picking one fills in the schedule and execution below.'} Every setting stays yours to change.
                  </p>
                </fieldset>
                {schedule}
                <Choices legend="Duration" note={`${input?.kind === 'twap' ? input.slices : twapSlicesFor(draft.durationMin)} slices, one every ${n?.twap ? Math.round(n.twap.intervalSec) : '-'} s, about ${n?.twap ? money(n.twap.sliceUsd, 2) : '-'} each.`} error={problems.durationMin}>
                  {DURATIONS.map((d) => <Chip key={d} type="radio" name="duration" checked={draft.durationMin === d} onChange={() => set({ durationMin: d })}>{d < 60 ? `${d} m` : `${d / 60} h`}</Chip>)}
                </Choices>
                <Row id="slices" label="Slices" note="Empty: about one a minute. Each slice is given or taken a fifth so the pattern is not exact." error={problems.slices}>
                  <Num id="slices" value={draft.slices} placeholder={`Auto (${twapSlicesFor(draft.durationMin)})`} invalid={!!problems.slices} onChange={(slices) => set({ slices })} step={1} />
                </Row>
                <Choices legend="Execution" note={STYLE_NOTE[draft.style]} className="col-span-full @5xl:col-span-1">
                  {(['passive', 'balanced', 'aggressive'] as const).map((s) => <Chip key={s} type="radio" name="style" checked={draft.style === s} onChange={() => set({ style: s })}>{STYLE_LABEL[s]}</Chip>)}
                </Choices>
                <fieldset className="min-w-0 @2xl:col-span-2">
                  <legend className="mb-2 text-[13px] font-medium">Schedule</legend>
                  <div className="grid grid-cols-2 gap-1 sm:grid-cols-3">
                    {(['even', 'volume', 'target', 'impact', 'pov'] as const).map((t) => <Chip key={t} type="radio" name="trajectory" boxed checked={draft.trajectory === t} onChange={() => set({ trajectory: t })}>{TRAJECTORY_LABEL[t]}</Chip>)}
                  </div>
                  <p className={cx('mt-2 text-[13px]', problems.trajectory ? 'text-ask-fg' : 'text-fg-3')}>{problems.trajectory ?? TRAJECTORY_NOTE[draft.trajectory]}</p>
                </fieldset>
                {draft.trajectory === 'target' ? (
                  <Row id="target" label="Target Time" value={`${draft.targetPct}%`} note={`About ${Math.round((draft.durationMin * draft.targetPct) / 100)} min after the start.`} error={problems.targetPct}>
                    <Slider id="target" min={0} max={100} step={5} value={draft.targetPct} unit="%" ticks={[0, 25, 50, 75, 100]} onChange={(targetPct) => set({ targetPct })} />
                  </Row>
                ) : draft.trajectory === 'impact' ? (
                  <Row id="urgency" label="Urgency" value={draft.urgency.toFixed(2)} note="0 is close to even; 1 puts most of the size in the first fifth of the duration." error={problems.urgency}>
                    <Slider id="urgency" min={0} max={1} step={0.05} value={draft.urgency} unit="" ticks={[0, 0.5, 1]} onChange={(urgency) => set({ urgency })} />
                  </Row>
                ) : draft.trajectory === 'pov' ? (
                  <Row id="pov-target" label="Share of Volume" note={`Each slice takes this share of what ${sym ?? 'the market'} usually trades in its interval. 1% to 50%.`} error={problems.povTargetPct}>
                    <Pct id="pov-target" value={draft.povTarget} invalid={!!problems.povTargetPct} onChange={(povTarget) => set({ povTarget })} />
                  </Row>
                ) : (
                  <Row id="tilt" label="Front or Back" value={tiltWords(draft.tilt)} note="More of the size in the first slices (front) or the last (back). Front gets it done sooner; back waits longer for the price." error={problems.tilt}>
                    <Slider id="tilt" min={-1} max={1} step={0.25} value={draft.tilt} unit="" ticks={[-1, 0, 1]} onChange={(tilt) => set({ tilt })} />
                  </Row>
                )}
                {/* What happens past the limit opens under it, so the pairs after it (the stop loss and take profit last) stay pairs. */}
                <div className="grid min-w-0 content-start gap-y-5">
                  <Row id="limit" label={long ? 'Highest Price' : 'Lowest Price'} note={`No slice ${long ? 'buys above' : 'sells below'} this. Empty: no limit.`} error={problems.limitPrice}>
                    <Num id="limit" value={draft.limit} placeholder="No limit" invalid={!!problems.limitPrice} onChange={(limit) => set({ limit })} />
                  </Row>
                  {opt(draft.limit) != null && (
                    <Choices legend="Past the Limit" note={draft.oolPause ? 'The schedule waits until the price is back, and the wait is added on (a day at most).' : 'Slices that come up while the price is past it are skipped; the rest take their share.'}>
                      <Chip type="radio" name="ool" checked={draft.oolPause} onChange={() => set({ oolPause: true })}>Pause</Chip>
                      <Chip type="radio" name="ool" checked={!draft.oolPause} onChange={() => set({ oolPause: false })}>Skip</Chip>
                    </Choices>
                  )}
                </div>
                <Row id="clip" label="Largest Resting Order" note="Shows at most this much at once; the rest of the slice follows as it fills. Empty: the whole slice." error={problems.clipUsd}>
                  <Money id="clip" value={draft.clip} invalid={!!problems.clipUsd} onChange={(clip) => set({ clip })} />
                </Row>
                <Row id="pov" label="Volume Cap" note={`Each slice takes at most this share of the volume ${sym ?? 'the market'} usually trades in its interval. Empty: no cap.`} error={problems.povLimitPct}>
                  <Pct id="pov" value={draft.pov} placeholder="No cap" invalid={!!problems.povLimitPct} onChange={(pov) => set({ pov })} />
                </Row>
                <Row id="sl" label="Stop Loss" tone="ask" value={n ? px(n.slPrice) : undefined} note={n ? `Loses about ${money(n.lossUsd, 2)}, ${n.lossOfMarginPct.toFixed(0)}% of the margin. Liquidation is about ${n.liqPct.toFixed(2)}% away.` : 'Required: how far the price may move against you.'} error={problems.stopLossPct}>
                  <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-2">
                    <div role="group" aria-label="Stop loss presets" className={SEG}>
                      {[1, 2, 3, 5].map((pct) => <Chip key={pct} type="radio" name="sl" tone="ask" checked={parse(draft.sl) === pct} onChange={() => set({ sl: String(pct) })}>{pct}%</Chip>)}
                    </div>
                    <Pct id="sl" value={draft.sl} invalid={!!problems.stopLossPct} onChange={(sl) => set({ sl })} />
                  </div>
                </Row>
                <Row id="tp" label="Take Profit" tone="bid" value={n?.tpPrice ? px(n.tpPrice) : undefined} note={n?.profitUsd != null ? `Makes about ${money(n.profitUsd, 2)} after fees.` : 'Off: the position stays open until the stop loss, or until you close it.'} error={problems.takeProfitPct}>
                  <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-2">
                    <div role="group" aria-label="Take profit presets" className={SEG}>
                      {[null, 2, 4, 8].map((pct) => <Chip key={pct ?? 'off'} type="radio" name="tp" tone="bid" checked={opt(draft.tp) === pct} onChange={() => set({ tp: pct == null ? '' : String(pct) })}>{pct == null ? 'Off' : `${pct}%`}</Chip>)}
                    </div>
                    <Pct id="tp" value={draft.tp} placeholder="Off" invalid={!!problems.takeProfitPct} onChange={(tp) => set({ tp })} />
                  </div>
                </Row>
                <Advanced draft={draft} set={set} problems={problems} long={long} rfq={rfq} />
              </>
            )}
          </div>
        </Panel>

        <Panel title="Pre-Trade Summary" aside={sym ?? ''}>
          <Summary kind={kind} input={input} n={n} spec={spec} mark={mark} balance={balance} read={read} sim={sim} stats={stats.data} />
          <div className="grid gap-2 border-t border-line p-3">
            <Button size="lg" className="w-full" onClick={next} disabled={!ok}>Review</Button>
          </div>
        </Panel>
      </div>
    </div>
  );
}

/** The Liquidity Bot's own settings: how it lays its orders, how big, the cap and the shedding, its cycles and its loss limit. */
function LiquidityFields({ draft, set, problems, marginNum, sym, schedule }: { draft: Draft; set: (p: Partial<Draft>) => void; problems: Problems; marginNum: number; sym: MarketSym | null; schedule: ReactNode }) {
  const L = LIQUIDITY_RULES;
  const power = marginNum > 0 ? marginNum * draft.leverage : NaN;
  const cap = parse(draft.maxExposure);
  const ofCap = (pct: string) => (cap > 0 && parse(pct) >= 0 ? money((cap * parse(pct)) / 100, 0) : null);
  const lossUsd = marginNum > 0 && parse(draft.lossLimit) > 0 ? money((marginNum * parse(draft.lossLimit)) / 100, 2) : null;
  const total = draft.cycleHours * draft.runs;
  return (
    <>
      <Choices legend="Orders" note={LIQ_MODE_NOTE[draft.liqMode]} wide>
        <Chip type="radio" name="liq-mode" checked={draft.liqMode === 'levels'} onChange={() => set({ liqMode: 'levels' })}>Levels</Chip>
        <Chip type="radio" name="liq-mode" checked={draft.liqMode === 'grid'} onChange={() => set({ liqMode: 'grid' })}>Grid</Chip>
      </Choices>
      {draft.liqMode === 'levels' ? (
        <>
          <Row id="depths" label="Depths" note={`From the mid, in percent, comma separated: one order each side at each. Up to ${L.maxLevels}, ${L.minDepthPct}% to ${L.maxDepthPct}%.`} error={problems.depthsPct}>
            <div className="relative min-w-0">
              <input id="depths" inputMode="decimal" value={draft.depths} placeholder="0.1, 0.25, 0.5" spellCheck={false} aria-invalid={!!problems.depthsPct || undefined} aria-describedby="depths-note" onChange={(e) => set({ depths: e.target.value })} className={cx(INPUT, 'num pr-6', problems.depthsPct && 'border-ask')} />
              <span aria-hidden className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-[14px] text-fg-3">%</span>
            </div>
          </Row>
          <Row id="refills" label="Refills" note={`How many times a filled level is posted again in a cycle. 0 to ${L.maxRefills}.`} error={problems.refills}>
            <Num id="refills" value={draft.refills} invalid={!!problems.refills} step={1} onChange={(refills) => set({ refills })} />
          </Row>
        </>
      ) : (
        <>
          <Row id="step-bps" label="Step" value={opt(draft.stepBps) != null ? `${draft.stepBps} bps` : undefined} note={`The distance between orders, ${L.minStepBps} to ${L.maxStepBps} bps (1 bp is 0.01%).`} error={problems.stepBps}>
            <Num id="step-bps" value={draft.stepBps} invalid={!!problems.stepBps} onChange={(stepBps) => set({ stepBps })} />
          </Row>
          <Row id="per-side" label="Orders per Side" value={String(draft.perSide)} note={`How many rest on each side at once, 1 to ${L.maxPerSide}.`} error={problems.perSide}>
            <Slider id="per-side" min={1} max={L.maxPerSide} step={1} value={draft.perSide} unit="" ticks={[1, 3, 5, 10]} onChange={(perSide) => set({ perSide })} />
          </Row>
          <Row id="lean" label="Lean" value={draft.lean.toFixed(1)} note={`How hard the ladder leans toward the side that sheds the position as it grows. 0 is none, ${L.maxLean} the most.`} error={problems.lean}>
            <Slider id="lean" min={0} max={L.maxLean} step={0.5} value={draft.lean} unit="" ticks={[0, 1, 2, 3, 4]} onChange={(lean) => set({ lean })} />
          </Row>
          <Row id="jitter" label="Jitter" note={`Each order's size varies by up to this share, so the ladder is not exact. 0% to ${L.maxJitterPct}%. Empty: none.`} error={problems.jitterPct}>
            <Pct id="jitter" value={draft.jitter} placeholder="0" invalid={!!problems.jitterPct} onChange={(jitter) => set({ jitter })} />
          </Row>
        </>
      )}
      <Row id="max-exposure" label="Max Exposure" note={`The most position it may hold either way. Up to margin times leverage${Number.isFinite(power) ? `, ${money(power, 2)}` : ''}.`} error={problems.maxExposureUsd}>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
          <Money id="max-exposure" value={draft.maxExposure} invalid={!!problems.maxExposureUsd} onChange={(maxExposure) => set({ maxExposure })} />
          <div role="group" aria-label="Max exposure as a share of margin times leverage" className={SEG}>
            {[0.25, 0.5, 1].map((f) => {
              const v = Number.isFinite(power) ? Math.floor(power * f * 100) / 100 : NaN;
              return <Chip key={f} type="radio" name="max-exposure-share" checked={parse(draft.maxExposure) === v} disabled={!(v > 0)} onChange={() => set({ maxExposure: String(v) })}>{f * 100}%</Chip>;
            })}
          </div>
        </div>
      </Row>
      <Row id="size-usd" label="Size per Order" note={`Each order, in dollars${cap > 0 && parse(draft.sizeUsd) > 0 ? `: ${Math.floor(cap / parse(draft.sizeUsd))} fills reach the cap` : ''}.`} error={problems.sizeUsd}>
        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
          <Money id="size-usd" value={draft.sizeUsd} invalid={!!problems.sizeUsd} onChange={(sizeUsd) => set({ sizeUsd })} />
          <div role="group" aria-label="Order size as a share of the cap" className={SEG}>
            {[0.05, 0.1, 0.2].map((f) => {
              const v = cap > 0 ? Math.floor(cap * f * 100) / 100 : NaN;
              return <Chip key={f} type="radio" name="size-share" checked={parse(draft.sizeUsd) === v} disabled={!(v > 0)} onChange={() => set({ sizeUsd: String(v) })}>{f * 100}%</Chip>;
            })}
          </div>
        </div>
      </Row>
      <Row id="shed-at" label="Shedding" note={problems.shedAtPct ? undefined : `Past ${draft.shedAt || '-'}% of the cap${ofCap(draft.shedAt) ? ` (${ofCap(draft.shedAt)})` : ''} it stops adding and works the position down to ${draft.shedTo || '-'}%${ofCap(draft.shedTo) ? ` (${ofCap(draft.shedTo)})` : ''}.`} error={problems.shedAtPct} className="@2xl:col-span-2">
        <div className="grid grid-cols-2 gap-2">
          <label className="grid gap-1 text-[12px] text-fg-3">Shed at, of the cap<Pct id="shed-at" value={draft.shedAt} placeholder="80" invalid={!!problems.shedAtPct} onChange={(shedAt) => set({ shedAt })} /></label>
          <label className="grid gap-1 text-[12px] text-fg-3">Shed to, of the cap<Pct id="shed-to" value={draft.shedTo} placeholder="50" invalid={!!problems.shedAtPct} onChange={(shedTo) => set({ shedTo })} /></label>
        </div>
      </Row>
      <Row id="cycle-hours" label="Cycle" value={`${draft.cycleHours} h`} note="Between cycles the orders come down and are laid again around the market, with their refills renewed." error={problems.cycleHours}>
        <Slider id="cycle-hours" min={1} max={L.maxCycleHours} step={1} value={draft.cycleHours} unit=" h" ticks={[1, 4, 8, 12, 24]} onChange={(cycleHours) => set({ cycleHours })} />
      </Row>
      <Row id="runs" label="Cycles" value={String(draft.runs)} note={`${draft.runs} × ${draft.cycleHours} h: it runs about ${hoursLong(total)}, then closes what it holds.`} error={problems.runs}>
        <Slider id="runs" min={1} max={L.maxRuns} step={1} value={draft.runs} unit="" ticks={[1, 5, 10, 15, 20]} onChange={(runs) => set({ runs })} />
      </Row>
      <Row id="loss-limit" label="Loss Limit" value={lossUsd ? `-${lossUsd}` : undefined} note={`Of the margin. Once ${sym ?? 'the bot'} has lost this much, fees in, Flume pulls the orders, closes and stops.`} error={problems.lossLimitPct} className="@2xl:col-span-2">
        <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-2">
          <div role="group" aria-label="Loss limit presets" className={SEG}>
            {[5, 10, 20, 30].map((pct) => <Chip key={pct} type="radio" name="loss-limit" checked={parse(draft.lossLimit) === pct} onChange={() => set({ lossLimit: String(pct) })}>{pct}%</Chip>)}
          </div>
          <Pct id="loss-limit" value={draft.lossLimit} invalid={!!problems.lossLimitPct} onChange={(lossLimit) => set({ lossLimit })} />
        </div>
      </Row>
      {schedule}
    </>
  );
}

/** D1 and H4 as the scalper reads them now, and what that means for the user's side. */
function MarketReadPanel({ read, bias, frame }: { read: Read | undefined; bias: Bias; frame: ScalpFrame }) {
  const mode = read ? scalpMode(bias, read.market) : null;
  return (
    <div className="grid gap-2 rounded-sm border border-line-2 bg-raised px-3 py-2.5 text-[13px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">Market Read</span>
        {read ? (
          <>
            <Tag tone={trendTone(read.d1)}>D1 {TREND_LABEL[read.d1]}</Tag>
            <Tag tone={trendTone(read.h4)}>H4 {TREND_LABEL[read.h4]}</Tag>
            <Tag tone={mode === 'follow' ? 'accent' : mode === 'counter' ? 'warn' : 'neutral'}>{mode ? MODE_LABEL[mode] : 'Waiting'}</Tag>
          </>
        ) : <Skeleton className="h-4 w-40" />}
      </div>
      <p className="text-fg-2">{modeLine(bias, read, frame)}</p>
    </div>
  );
}

/** The no-edge odds as a summary line, with what they mean on hover. Nothing when the take profit or the stop is unset. */
function OddsLine({ tp, sl }: { tp: number | null | undefined; sl: number | null | undefined }) {
  const p = oddsOf(tp, sl);
  if (p == null) return null;
  return (
    <>
      <dt className="cursor-help text-fg-3 underline decoration-dotted underline-offset-2" title={ODDS_TIP}>No-Edge Odds of Take Profit First</dt>
      <dd className="num text-right" title={ODDS_TIP}>{Math.round(p * 100)}%</dd>
    </>
  );
}

/** When the plan starts, in a few words. */
const startText = (p: FormInput, spec?: MarketSpec) => {
  const at = startWords(p, spec);
  return `${at ? at[0].toUpperCase() + at.slice(1) : 'Now'}${p.repeatDaily ? ', then daily' : ''}`;
};

function Summary({ kind, input, n, spec, mark, balance, read, sim, stats }: { kind: Kind; input: FormInput | null; n: ReturnType<typeof planNumbers> | null; spec?: MarketSpec; mark: number | null; balance: number | null; read: Read | undefined; sim: boolean; stats?: MarketStats }) {
  const px = (v: number | null | undefined) => (v != null && Number.isFinite(v) ? fmtPrice(v, spec) : '-');
  const venue = sim ? 'the exchange' : venueName();
  const books = useBooks(input?.sym, kind === 'twap');
  if (kind === 'trade') {
    const t = input?.kind === 'trade' ? input : null;
    const mode = t && read ? scalpMode(t.bias, read.market) : null;
    return (
      <>
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 p-3 text-[13px]">
          <Line k={`Free on ${venue}`} v={balance == null ? '-' : money(balance, 2)} />
          <Line k="Margin" v={t ? money(t.marginUsd, 2) : '-'} />
          <Line k="Each Scalp"v={n && t ? `${n.size} ${t.sym}, ${money(n.notionalUsd, 2)}` : '-'} />
          <Line k="Trigger" v={t ? `${t.frame}, ${mode ? MODE_LABEL[mode].toLowerCase() : 'waiting'}` : '-'} />
          <Line k="Liquidation" v={n ? `about ${n.liqPct.toFixed(1)}% away` : '-'} />
          <Line k="Session Stop Loss"v={n ? `-${money(n.lossUsd, 2)}` : '-'} tone="text-ask-fg" />
          <Line k="Session Take Profit"v={!n ? '-' : n.profitUsd != null ? `+${money(n.profitUsd, 2)}` : 'Off'} tone={n?.profitUsd != null ? 'text-bid-fg' : undefined} />
          <OddsLine tp={t?.profitTargetPct} sl={t?.lossLimitPct} />
          <Line k="Session Length"v={t ? hours(t.expiryHours) : '-'} />
          <Line k="Fees per Scalp, at Most"v={n ? money(n.feesUsd, 2) : '-'} />
          <Line k="Starts" v={t ? startText(t) : '-'} />
        </dl>
        <p className="flex gap-2 border-t border-line px-3 py-2.5 text-[13px] text-fg-3">
          <ShieldCheckIcon size={15} className="mt-px flex-none text-accent" />
          <span>Each scalp&apos;s stop and target rest on {venue} from its fill, so they hold while Flume is offline. A scalp never risks more than the stop loss left. Entries and targets are maker orders.</span>
        </p>
      </>
    );
  }
  if (kind === 'liquidity') {
    const b = input?.kind === 'liquidity' ? input : null;
    const orders = !b ? '-' : b.mode === 'levels'
      ? `${b.depthsPct?.length ?? 0} a side, at ${(b.depthsPct ?? []).filter(Number.isFinite).join(', ')}%`
      : `${b.perSide} a side, ${b.stepBps} bps apart`;
    const fee = spec ? `${spec.makerFeeBps} bps maker` : '-';
    return (
      <>
        <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 p-3 text-[13px]">
          <Line k={`Free on ${venue}`} v={balance == null ? '-' : money(balance, 2)} />
          <Line k="Margin" v={b ? `${money(b.marginUsd, 2)} at ${b.leverage}x` : '-'} />
          <Line k="Orders" v={orders} />
          <Line k="Size per Order" v={b && b.sizeUsd > 0 ? money(b.sizeUsd, 2) : '-'} />
          <Line k="Max Exposure" v={b && b.maxExposureUsd > 0 ? money(b.maxExposureUsd, 2) : '-'} />
          <Line k="Sheds" v={b && b.maxExposureUsd > 0 ? `past ${money((b.maxExposureUsd * (b.shedAtPct ?? 80)) / 100, 0)}, to ${money((b.maxExposureUsd * (b.shedToPct ?? 50)) / 100, 0)}` : '-'} />
          <Line k="Cycles" v={b ? `${b.runs} × ${b.cycleHours} h` : '-'} />
          <Line k="Loss Limit" v={n ? `-${money(n.lossUsd, 2)}` : '-'} tone="text-ask-fg" />
          <Line k="Fee" v={fee} />
          <Line k="Starts" v={b ? startText(b) : '-'} />
        </dl>
        <p className="flex gap-2 border-t border-line px-3 py-2.5 text-[13px] text-fg-3">
          <ShieldCheckIcon size={15} className="mt-px flex-none text-accent" />
          <span>Every order is post-only: it rests as a maker or is refused, never takes. What fills is a position in {input?.sym ?? 'the market'}, held until shed, the last cycle, the loss limit or Close.</span>
        </p>
        {mark == null && <p className="px-3 pb-2 text-[13px] text-fg-3">Waiting for a price.</p>}
      </>
    );
  }
  const w = input?.kind === 'twap' ? input : null;
  const pre = stats && n && w ? preTrade(stats, n.notionalUsd, w.durationMin) : null;
  return (
    <>
      <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 p-3 text-[13px]">
        <Line k={`Free on ${venue}`} v={balance == null ? '-' : money(balance, 2)} />
        <Line k="Margin" v={w ? money(w.marginUsd, 2) : '-'} />
        <Line k="Position" v={n && w ? `${n.size} ${w.sym}, ${money(n.notionalUsd, 2)}` : '-'} />
        <Line k="Starts" v={w ? startText(w, spec) : '-'} />
        <Line k="Execution" v={w ? `${w.slices} slices, ${STYLE_LABEL[w.style].toLowerCase()}` : '-'} />
        <Line k="Liquidation" v={n ? `about ${px(n.liqPrice)}` : '-'} />
        <Line k="Stop Loss" v={n ? `${px(n.slPrice)}, -${money(n.lossUsd, 2)}` : '-'} tone="text-ask-fg" />
        <Line k="Take Profit" v={!n ? '-' : n.tpPrice ? `${px(n.tpPrice)}, +${money(n.profitUsd ?? 0, 2)}` : 'Off'} tone={n?.tpPrice ? 'text-bid-fg' : undefined} />
        <Line k="Reward to Risk"v={n?.rr != null ? n.rr.toFixed(2) : '-'} />
        <OddsLine tp={w?.takeProfitPct} sl={w?.stopLossPct} />
        <Line k="Fees in and Out"v={n ? money(n.feesUsd, 2) : '-'} />
        <Line k="Slippage if Sent at Once" v={slipText(slipHere(books, n?.notionalUsd ?? 0, w?.bias === 'long'), n?.notionalUsd ?? 0)} />
        <Line k="Market Volume, 24h" v={stats?.volume24hUsd != null ? money(stats.volume24hUsd, 0) : stats ? 'Not reported' : '-'} />
        <Line k="Share of Volume" v={pre?.participationPct != null ? `${pre.participationPct < 0.01 ? '<0.01' : pre.participationPct.toFixed(2)}%` : '-'} tone={pre?.participationPct != null && pre.participationPct > 20 ? 'text-ask-fg' : undefined} />
        <Line k="Usual Move over the Duration" v={pre?.moveOverDurationPct != null ? `±${pre.moveOverDurationPct.toFixed(2)}%` : '-'} />
      </dl>
      <p className="flex gap-2 border-t border-line px-3 py-2.5 text-[13px] text-fg-3">
        <ShieldCheckIcon size={15} className="mt-px flex-none text-accent" />
        <span>The stop loss{w?.takeProfitPct ? ' and take profit' : ''} rest on {venue} from the first fill, priced from where the TWAP starts, so they hold while Flume is offline. A fast market can fill past them.</span>
      </p>
      {mark == null && <p className="px-3 pb-2 text-[13px] text-fg-3">Waiting for a price.</p>}
    </>
  );
}

function ReviewStep({ input, spec, mark, balance, read, sim, busy, error, onPlace, onEdit }: {
  input: FormInput; spec: MarketSpec; mark: number; balance: number | null; read: Read | undefined; sim: boolean;
  busy: boolean; error: string | null; onPlace: () => void; onEdit: () => void;
}) {
  const n = planNumbers(input, spec, mark);
  const px = (v: number | null) => (v != null ? fmtPrice(v, spec) : '-');
  const long = input.bias === 'long';
  const odds = input.kind === 'trade' ? oddsOf(input.profitTargetPct, input.lossLimitPct) : input.kind === 'twap' ? oddsOf(input.takeProfitPct, input.stopLossPct) : null;
  const oddsRow: [string, ReactNode][] = odds != null ? [['No-Edge Odds of Take Profit First', <span key="odds" className="cursor-help underline decoration-dotted underline-offset-2" title={ODDS_TIP}>{Math.round(odds * 100)}%</span>]] : [];
  const until = waitsFor(input, mark, spec);
  // One that starts later is sized and priced then: from its start price, or from wherever the price is at its time.
  const about = until && !(input.kind === 'twap' && input.startPrice != null && !input.startWhen?.length) ? 'about ' : '';
  const rows: [string, ReactNode][] = input.kind === 'trade'
    ? [
      ['Market', `${input.sym}, ${input.bias}`],
      ['Margin and Leverage',`${money(input.marginUsd, 2)} at ${input.leverage}x`],
      ['Each Scalp',`${n.size} ${input.sym} (${money(n.notionalUsd, 2)})`],
      ['Trigger', `${input.frame} bars, ${read ? (scalpMode(input.bias, read.market) ? MODE_LABEL[scalpMode(input.bias, read.market)!].toLowerCase() : 'waiting for D1 and H4 to line up') : 'reading D1 and H4'}`],
      ['Session Stop Loss',`${input.lossLimitPct}% of the margin, -${money(n.lossUsd, 2)}`],
      ['Session Take Profit',n.profitUsd != null ? `${input.profitTargetPct}% of the margin, +${money(n.profitUsd, 2)}` : 'Off'],
      ...oddsRow,
      ['Session Length',hours(input.expiryHours)],
      ['Liquidation', `about ${n.liqPct.toFixed(1)}% from each entry`],
    ]
    : input.kind === 'liquidity'
      ? [
        ['Market', `${input.sym}, both sides`],
        ['Margin and Leverage', `${money(input.marginUsd, 2)} at ${input.leverage}x`],
        ['Orders', input.mode === 'levels'
          ? `Levels at ${(input.depthsPct ?? []).join(', ')}% from the mid, ${input.refills ?? 0} refill${input.refills === 1 ? '' : 's'} a cycle`
          : `Grid, ${input.perSide} a side ${input.stepBps} bps apart, lean ${input.lean ?? 0}${input.jitterPct ? `, ${input.jitterPct}% jitter` : ''}`],
        ['Size per Order', money(input.sizeUsd, 2)],
        ['Max Exposure', `${money(input.maxExposureUsd, 2)} either way`],
        ['Shedding', `past ${input.shedAtPct ?? 80}% of the cap, down to ${input.shedToPct ?? 50}%`],
        ['Cycles', `${input.runs} of ${input.cycleHours} h, about ${hoursLong(input.runs * input.cycleHours)} in all`],
        ['Loss Limit', `${input.lossLimitPct}% of the margin, -${money(n.lossUsd, 2)}`],
      ]
      : [
        ['Market', `${input.sym}, ${long ? 'buy' : 'sell'}`],
        ['Margin and Leverage',`${money(input.marginUsd, 2)} at ${input.leverage}x`],
        ['Position', `${about}${n.size} ${input.sym} (${money(n.notionalUsd, 2)})`],
        ['Execution', `${input.slices} slices over ${input.durationMin < 60 ? `${input.durationMin} min` : `${input.durationMin / 60} h`}, ${STYLE_LABEL[input.style].toLowerCase()}${input.limitPrice ? `, ${long ? 'at most' : 'at least'} ${px(input.limitPrice)}${input.oolPause ? ', pausing past it' : ''}` : ''}`],
        ...(input.preset ? [['Algorithm', ALGO_PRESETS.find((p) => p.id === input.preset)?.name ?? input.preset] as [string, ReactNode]] : []),
        ['Schedule', `${TRAJECTORY_LABEL[input.trajectory ?? 'even']}${
          input.trajectory === 'target' ? `, around ${input.targetPct ?? 50}% of the way`
            : input.trajectory === 'impact' ? `, urgency ${(input.urgency ?? 0.5).toFixed(2)}`
            : input.trajectory === 'pov' ? `, ${input.povTargetPct}% of volume`
            : input.tilt ? `, ${tiltWords(input.tilt).toLowerCase()}` : ''}`],
        ['Limits per Slice', [input.clipUsd != null && `${money(input.clipUsd, 0)} resting at once`, input.povLimitPct != null && `${input.povLimitPct}% of volume`, input.limitBps != null && `${input.limitBps} bps from arrival`].filter(Boolean).join(', ') || 'None'],
        ...(input.passivenessBps != null || input.discretionBps != null || input.strictDuration
          ? [['Execution Settings', [input.passivenessBps != null && `rests ${input.passivenessBps} bps back`, input.discretionBps != null && `takes up to ${input.discretionBps} bps past the touch`, input.strictDuration && 'finishes on time'].filter(Boolean).join(', ')] as [string, ReactNode]]
          : []),
        ...(input.otcAboveUsd != null ? [['Max OTC', `slices of ${money(input.otcAboveUsd, 0)} or more ask makers for a quote first`] as [string, ReactNode]] : []),
        ['Stop Loss', `${about}${px(n.slPrice)} (${input.stopLossPct}%), about -${money(n.lossUsd, 2)}${input.trailingPct ? `, trailing ${input.trailingPct}% once in profit` : ''}`],
        ['Take Profit', n.tpPrice ? `${about}${px(n.tpPrice)} (${input.takeProfitPct}%), about +${money(n.profitUsd ?? 0, 2)}` : 'Off'],
        ...oddsRow,
        ...(input.takeProfitSteps?.length ? [['Take Profit in Steps', input.takeProfitSteps.map((x) => `${x.sharePct}% at +${x.pct}%`).join(', ')] as [string, ReactNode]] : []),
        ['Liquidation', `about ${px(n.liqPrice)}`],
      ];
  rows.push(['Starts', `${startText(input, spec)}${input.startAt != null ? ` (in ${ago(Date.now(), input.startAt)})` : ''}`]);
  const lead = until ? `Flume waits until ${until}, then` : 'Flume';
  return (
    <div>
      <PageHead title={until ? 'Review and Schedule' : 'Review and Start'}>
        {input.kind === 'trade'
          ? `${lead} reads D1 and H4 and, while both point your way, scalps your ${input.bias} on the ${input.frame} chart, one position at a time, until the session is down ${money(n.lossUsd, 2)}${n.profitUsd != null ? ` or up ${money(n.profitUsd, 2)}` : ''}, or after ${hoursLong(input.expiryHours)}. Each scalp's stop and target rest on ${sim ? 'the exchange' : venueName()}. You can stop it from the terminal at any time.`
          : input.kind === 'liquidity'
            ? `${lead} rests post-only orders on both sides of ${input.sym} and refills them as they fill, for ${input.runs} cycle${input.runs === 1 ? '' : 's'} of ${input.cycleHours} h, holding at most ${money(input.maxExposureUsd, 0)} either way. It stops and closes at a loss of ${money(n.lossUsd, 2)}. Stop pulls its orders; Close also closes its position.`
            : `${lead} ${long ? 'buys' : 'sells'} in ${input.slices} slices over ${input.durationMin} minutes and protects the position from the first fill. ${until ? `It does not start if this account has a position or an open order in ${input.sym} by then. ` : ''}You can ${until ? 'cancel' : 'stop'} it from the terminal at any time.`}
      </PageHead>
      <dl className="mt-6 grid border-t border-line-2 text-sm sm:grid-cols-2">
        {rows.map(([k, v]) => (
          <div key={k} className="border-b border-line py-3 sm:odd:pr-5 sm:even:border-l sm:even:pl-5">
            <dt className="text-[13px] text-fg-3">{k}</dt>
            <dd className="num mt-0.5 font-semibold">{v}</dd>
          </div>
        ))}
      </dl>
      {balance != null && input.marginUsd > balance * 0.9 && <div className="mt-6"><Notice tone="warn">This uses most of what is free. It leaves little room for the market maker or another plan.</Notice></div>}
      {error && <p role="alert" className="mt-6 text-[14px] text-ask-fg">{error}</p>}
      <div className="mt-8 flex flex-wrap gap-2.5">
        <Button size="lg" onClick={onPlace} disabled={busy}>{busy ? (until ? 'Scheduling' : 'Starting') : `${until ? 'Schedule' : 'Start'} ${input.kind === 'trade' ? 'Scalping' : input.kind === 'twap' ? 'TWAP' : 'Liquidity Bot'}`}</Button>
        <Button size="lg" variant="ghost" onClick={onEdit} disabled={busy}>Edit</Button>
      </div>
    </div>
  );
}

/** The rarer TWAP settings, folded away: how slices rest and take, when it starts, and how it exits. */
function Advanced({ draft, set, problems, long, rfq }: { draft: Draft; set: (p: Partial<Draft>) => void; problems: Problems; long: boolean; rfq: boolean }) {
  const [open, setOpen] = useState(false);
  const flagged = ADVANCED.some((f) => problems[f]);
  // A problem in here keeps Review shut: show where it is.
  useEffect(() => {
    if (flagged) setOpen(true);
  }, [flagged]);
  const used = [draft.passiveness, draft.discretion, draft.limitBps, draft.trailing, ...(rfq ? [draft.otc] : [])].filter((x) => x.trim() !== '').length + Number(draft.strict) + Number(draft.startWhen.length > 0) + Number(draft.steps.length > 0);
  const fixedLimit = opt(draft.limit) != null;
  const shares = draft.steps.reduce((a, x) => a + (parse(x.share) || 0), 0);
  const setCond = (i: number, patch: Partial<Draft['startWhen'][number]>) => set({ startWhen: draft.startWhen.map((c, j) => (j === i ? { ...c, ...patch } : c)) });
  const setStep = (i: number, patch: Partial<Draft['steps'][number]>) => set({ steps: draft.steps.map((x, j) => (j === i ? { ...x, ...patch } : x)) });
  const remove = 'grid size-9 flex-none place-items-center rounded-sm border border-line-2 text-fg-3 hover:text-ask-fg';
  return (
    <div className="min-w-0 border-t border-line pt-4 @2xl:col-span-2">
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className="flex w-full items-center gap-2 text-left text-[13px] font-medium">
        <CaretDownIcon size={12} className={cx('transition-transform', !open && '-rotate-90')} aria-hidden />
        Advanced
        <span className={cx('text-[13px] font-normal', flagged ? 'text-ask-fg' : 'text-fg-3')}>
          {flagged ? 'needs a fix' : used ? `${used} set` : `passiveness, discretion, start conditions, trailing and stepped exits${rfq ? ', max OTC' : ''}`}
        </span>
      </button>
      {open && (
        <div className="mt-4 grid gap-x-5 gap-y-5 @2xl:grid-cols-2">
          <Row id="passiveness" label="Passiveness" value={opt(draft.passiveness) != null ? `${draft.passiveness} bps` : undefined} note="A maker slice rests this many bps behind the best price. Empty: at the touch, one tick better where the spread allows." error={problems.passivenessBps}>
            <Num id="passiveness" value={draft.passiveness} placeholder="0" invalid={!!problems.passivenessBps} onChange={(passiveness) => set({ passiveness })} />
          </Row>
          <Row id="discretion" label="Discretion" value={opt(draft.discretion) != null ? `${draft.discretion} bps` : undefined} note="When a slice takes, it pays at most this many bps past the best price. Empty: 50 bps." error={problems.discretionBps}>
            <Num id="discretion" value={draft.discretion} placeholder="50" invalid={!!problems.discretionBps} onChange={(discretion) => set({ discretion })} />
          </Row>
          <Choices legend="Strict Duration" note={draft.strict ? 'At the end, whatever is left is taken (within the limit and the discretion), so the size completes on time.' : 'Off: what the slices leave unfilled stays unfilled.'}>
            <Chip type="radio" name="strict" checked={!draft.strict} onChange={() => set({ strict: false })}>Off</Chip>
            <Chip type="radio" name="strict" checked={draft.strict} onChange={() => set({ strict: true })}>On</Chip>
          </Choices>
          {fixedLimit ? (
            <Row id="limit-bps" label="Limit from Arrival" note="Off while a fixed price limit is set above.">
              <Num id="limit-bps" value="" placeholder="Off" invalid={false} onChange={() => {}} disabled />
            </Row>
          ) : (
            <Row id="limit-bps" label="Limit from Arrival" value={opt(draft.limitBps) != null ? `${draft.limitBps} bps` : undefined} note={`No slice ${long ? 'buys above' : 'sells below'} the price at the start ${long ? 'plus' : 'minus'} this many bps. Empty: no limit.`} error={problems.limitBps}>
              <Num id="limit-bps" value={draft.limitBps} placeholder="No limit" invalid={!!problems.limitBps} onChange={(limitBps) => set({ limitBps })} />
            </Row>
          )}
          <Row id="trailing" label="Trailing Exit" note="Once the price is this far your way past the entry, the stop loss follows the best price at this distance, never back. Empty: the stop stays put." error={problems.trailingPct}>
            <Pct id="trailing" value={draft.trailing} placeholder="Off" invalid={!!problems.trailingPct} onChange={(trailing) => set({ trailing })} />
          </Row>
          {rfq && (
            <Row id="otc" label="Max OTC" value={opt(draft.otc) != null ? `${money(parse(draft.otc), 0)}+` : undefined} note={`Slices of at least ${opt(draft.otc) != null ? money(parse(draft.otc), 0) : '$X'} ask the venue's makers for a quote first, and take it when it beats the book. Empty: off.`} error={problems.otcAboveUsd}>
              <Money id="otc" value={draft.otc} invalid={!!problems.otcAboveUsd} onChange={(otc) => set({ otc })} />
            </Row>
          )}

          <fieldset className="min-w-0 @2xl:col-span-2">
            <legend className="mb-2 text-[13px] font-medium">Start When</legend>
            <div className="grid gap-1.5">
              {draft.startWhen.map((c, i) => (
                <div key={i} className="grid grid-cols-[minmax(0,1fr)_4.5rem_minmax(0,1fr)_auto] gap-1.5">
                  <select aria-label={`Condition ${i + 1}: what`} value={c.field} onChange={(e) => setCond(i, { field: e.target.value as StartCondition['field'] })} className={cx(INPUT, 'px-2')}>
                    {(Object.keys(CONDITION_LABEL) as StartCondition['field'][]).map((f) => <option key={f} value={f}>{CONDITION_LABEL[f]}</option>)}
                  </select>
                  <select aria-label={`Condition ${i + 1}: above or below`} value={c.op} onChange={(e) => setCond(i, { op: e.target.value as StartCondition['op'] })} className={cx(INPUT, 'num px-2')}>
                    <option value="<">&lt;</option>
                    <option value=">">&gt;</option>
                  </select>
                  {/* No minimum: a funding rate can be negative. */}
                  <input
                    type="number" inputMode="decimal" step="any" aria-label={`Condition ${i + 1}: value`} value={c.value} placeholder={c.field === 'mark' ? 'Price' : c.field === 'fundingPct' ? '0.01' : '5'}
                    onChange={(e) => setCond(i, { value: e.target.value })} className={cx(INPUT, 'num', !!problems.startWhen && !Number.isFinite(parse(c.value)) && 'border-ask')}
                  />
                  <button type="button" aria-label={`Remove condition ${i + 1}`} onClick={() => set({ startWhen: draft.startWhen.filter((_, j) => j !== i) })} className={remove}><XIcon size={12} /></button>
                </div>
              ))}
              <div>
                <Button size="xs" variant="ghost" disabled={draft.startWhen.length >= 4} onClick={() => set({ startWhen: [...draft.startWhen, { field: 'mark', op: long ? '<' : '>', value: '' }] })}>Add Condition</Button>
              </div>
            </div>
            <p className={cx('mt-2 text-[13px]', problems.startWhen ? 'text-ask-fg' : 'text-fg-3')}>
              {problems.startWhen ?? 'Waits to start until all of these hold at once, up to four. Funding is the rate per interval, in percent; spread is the book\'s, in bps.'}
            </p>
          </fieldset>

          <fieldset className="min-w-0 @2xl:col-span-2">
            <legend className="mb-2 text-[13px] font-medium">Take Profit in Steps</legend>
            <div className="grid gap-1.5">
              {draft.steps.length > 0 && <div className="label grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_2.25rem] gap-1.5"><span>From the entry</span><span>Of the position</span><span /></div>}
              {draft.steps.map((x, i) => (
                <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] gap-1.5">
                  <Pct id={`step-${i}-pct`} value={x.pct} placeholder="2" invalid={!!problems.takeProfitSteps && !(parse(x.pct) > 0)} onChange={(pct) => setStep(i, { pct })} />
                  <Pct id={`step-${i}-share`} value={x.share} placeholder="50" invalid={!!problems.takeProfitSteps && !(parse(x.share) > 0)} onChange={(share) => setStep(i, { share })} />
                  <button type="button" aria-label={`Remove step ${i + 1}`} onClick={() => set({ steps: draft.steps.filter((_, j) => j !== i) })} className={remove}><XIcon size={12} /></button>
                </div>
              ))}
              <div>
                <Button size="xs" variant="ghost" disabled={draft.steps.length >= 5} onClick={() => set({ steps: [...draft.steps, { pct: '', share: String(Math.max(0, Math.min(50, 100 - shares))) }] })}>Add Step</Button>
              </div>
            </div>
            <p className={cx('mt-2 text-[13px]', problems.takeProfitSteps || shares > 100 ? 'text-ask-fg' : 'text-fg-3')}>
              {problems.takeProfitSteps ?? (draft.steps.length
                ? `Each step rests as a reduce-only limit at its distance from the average entry, once entering is done. ${+shares.toFixed(2)}% of the position in steps; the rest stays under the stop loss${opt(draft.tp) != null ? ' and take profit' : ''}.`
                : 'Up to five: take profit on a share of the position at each distance from the entry, the shares adding up to 100% at most.')}
            </p>
          </fieldset>
        </div>
      )}
    </div>
  );
}

/** A plain number field, for prices and counts. */
export function Num({ id, value, invalid, onChange, placeholder, step = 'any', disabled }: { id: string; value: string; invalid: boolean; onChange: (s: string) => void; placeholder?: string; step?: number | 'any'; disabled?: boolean }) {
  return <input id={id} type="number" inputMode="decimal" min={0} step={step} value={value} placeholder={placeholder} disabled={disabled} aria-invalid={invalid || undefined} aria-describedby={`${id}-note`} onChange={(e) => onChange(e.target.value)} className={cx(INPUT, 'num disabled:opacity-40', invalid && 'border-ask')} />;
}

function Pct({ id, value, invalid, onChange, placeholder }: { id: string; value: string; invalid: boolean; onChange: (s: string) => void; placeholder?: string }) {
  return (
    <div className="relative min-w-0">
      <input id={id} type="number" inputMode="decimal" min={0} step="any" value={value} placeholder={placeholder} aria-invalid={invalid || undefined} aria-describedby={`${id}-note`} onChange={(e) => onChange(e.target.value)} className={cx(INPUT, 'num pr-6', invalid && 'border-ask')} />
      <span aria-hidden className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-[14px] text-fg-3">%</span>
    </div>
  );
}

