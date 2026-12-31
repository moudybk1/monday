'use client';

import { ArrowsLeftRightIcon, CaretDownIcon, CheckIcon, CoinsIcon, FlagCheckeredIcon, SlidersHorizontalIcon, type Icon } from '@phosphor-icons/react';
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { CORE_MARKETS, DGRID, PARTICIPATION, PRESETS, STAGE, balanceNeededUsd, fitLimits, usd, type MarketSpec, type MarketSym, type Participation, type Policy, type PolicyLimits, type PresetName, type RefMode } from '@monday/core';
import { Dropdown } from './new-menu';
import { CoinIcon, INPUT, Panel, cx } from './ui';

export type Caps = Pick<PolicyLimits, 'quoteSizeUsd' | 'maxInventoryUsd' | 'maxDailyLossUsd'>;
type Specs = Partial<Record<MarketSym, Pick<MarketSpec, 'maxLeverage'>>>;

export interface PolicyDraft {
  preset: PresetName;
  markets: MarketSym[];
  limits: PolicyLimits;
  /** The margin as typed. Never saved: without it the form shows the collateral the limits need. */
  margin?: string;
  /** How quotes are priced, as the reference price modes: see quotingFor in core. */
  refMode: RefMode;
  /** Blend mode: Hyperliquid's share of the reference price. */
  blendWeight: number;
  participation: Participation;
  /** Directional bias, bps (-20..20): + leans both quotes toward buying. */
  biasBps: number;
  /** Target net position in dollars, long positive, as typed. Empty: flat. */
  target: string;
  /** Anchor and RGrid: the soft reset distance in bps, as typed. Empty: the mode's default. */
  reset: string;
  /** Quoting hours (UTC): off quotes around the clock. */
  hours: QuotingHours;
  /** Take profit as a share of the margin, for the next Start; null runs until stopped. Not part of the policy. */
  takeProfitPct?: number | null;
  /** For the next Start too: the run ends after this many minutes, or once its own fills trade this many times the position limit. Null: never. */
  runMin?: number | null;
  volumeMult?: number | null;
  /** Runs that follow, one after another, once a run ends on its time, its volume or its take profit. */
  repeat?: number;
  /** For the next Start: how a run that ends on its own leaves its position. market (the default) closes it at once. */
  cleanup?: 'market' | 'passive';
  /** passive: reduce-only quotes work the position out for up to this many minutes (1..120), as typed. */
  cleanupMin?: string;
}

/** The market maker's daily quoting window, UTC, on the weekdays picked (0 is Sunday). */
export interface QuotingHours { on: boolean; from: string; to: string; days: number[] }
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Anchor and RGrid's soft reset distance when none is set (quotingFor). */
export const resetDefault = (m: RefMode) => (m === 'rgrid' ? 12.5 : 25);
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;

export const draftFrom = (p?: Partial<PolicyDraft> & Partial<PolicyLimits> & Pick<Partial<Policy>, 'targetUsd' | 'resetBps' | 'schedule'> | null): PolicyDraft => ({
  preset: p?.preset ?? 'balanced',
  markets: p?.markets?.length ? p.markets : ['BTC'],
  refMode: p?.refMode ?? 'grid',
  blendWeight: p?.blendWeight ?? 0.5,
  participation: p?.participation ?? 'normal',
  biasBps: p?.biasBps ?? 0,
  target: p?.targetUsd ? String(p.targetUsd) : '',
  reset: p?.resetBps != null ? String(p.resetBps) : '',
  hours: p?.schedule ? { on: true, from: p.schedule.from, to: p.schedule.to, days: p.schedule.days?.length ? [...p.schedule.days].sort() : ALL_DAYS } : { on: false, from: '08:00', to: '20:00', days: ALL_DAYS },
  limits: p && 'quoteSizeUsd' in p && p.quoteSizeUsd ? { quoteSizeUsd: p.quoteSizeUsd, maxInventoryUsd: p.maxInventoryUsd!, minHalfSpreadBps: p.minHalfSpreadBps!, maxDailyLossUsd: p.maxDailyLossUsd!, maxLeverage: p.maxLeverage! } : PRESETS[p?.preset && p.preset !== 'custom' ? p.preset : 'balanced'],
});

const TEMPLATES: { id: Exclude<PresetName, 'custom'>; label: string; note: string }[] = [
  { id: 'conservative', label: 'Conservative', note: 'Small and wide' },
  { id: 'balanced', label: 'Balanced', note: 'A sensible start' },
  { id: 'active', label: 'Active', note: 'Larger and tighter' },
  { id: 'high', label: 'High Leverage', note: 'Balanced at 10x' },
];
const LOSS_PCT = [0.05, 0.1, 0.25, 0.5]; // stop loss choices; 100% would leave no margin for a position
const TP_PCT = [0.1, 0.25, 0.5, 1, null];
const RUN_MIN = [null, 60, 240, 720, 1440];
/** Volume targets as multiples of the position limit across the markets: 20 is about a day's turnover for a busy maker. */
const VOLUME_MULT = [null, 5, 10, 20, 50];
const REPEATS = [0, 1, 3, 5, 10];
const runLabel = (m: number | null) => (m == null ? 'Until Stopped' : m < 60 ? `${m} m` : `${m / 60} h`);
export const REF_MODES: { id: RefMode; label: string; note: string }[] = [
  { id: 'mid', label: 'Mid', note: "Quotes around the venue's own mid. Fills most often, and its price can lag the reference market's." },
  { id: 'grid', label: 'Grid', note: "Quotes around a half-and-half mix of the venue's mid and the reference market's, where price moves first. The default." },
  { id: 'blend', label: 'Blend', note: "Quotes around a mix of the venue's mid and the reference market's, with the weight you choose." },
  { id: 'anchor', label: 'Anchor', note: 'Quotes around the last fill while holding a position; as Grid when flat.' },
  { id: 'rgrid', label: 'RGrid', note: 'Quotes around the average entry while holding a position; as Grid when flat.' },
  { id: 'dgrid', label: 'DGrid', note: `Grid that widens while short-term volatility runs above the longer-term (up to ${DGRID.maxHalfBps} bps a side).` },
  { id: 'signal', label: 'Signal', note: 'Grid that leans against the 1-minute RSI: toward selling when it runs high, buying when low.' },
];
/** The reference price mode in a word or two, for summaries. */
export const refModeLabel = (p: Pick<Policy, 'refMode' | 'blendWeight'>) => {
  const m = p.refMode ?? 'grid';
  return m === 'blend' ? `Blend ${Math.round((p.blendWeight ?? 0.5) * 100)}%` : REF_MODES.find((x) => x.id === m)?.label ?? m;
};
/** Quoting hours in a few words: "08:00–20:00 UTC, Mon–Fri", or null when it quotes around the clock. */
export function hoursText(s: { from: string; to: string; days?: number[] } | null | undefined): string | null {
  if (!s) return null;
  const d = s.days?.length && s.days.length < 7 ? [...s.days].sort() : null;
  const run = d && d.every((x, i) => i === 0 || x === d[i - 1] + 1) && d.length > 2;
  return `${s.from}–${s.to} UTC${d ? `, ${run ? `${DAY_NAMES[d[0]]}–${DAY_NAMES[d[d.length - 1]]}` : d.map((x) => DAY_NAMES[x]).join(' ')}` : ''}`;
}
/** The same in every mode since 2026-10-11: before that Mid and Blend exited at the market, and most of those exits lost. */
const EXIT_NOTE = `In every mode Flume holds one entry at a time and never adds to it. The exit rests at the entry plus fees and 1 bp, plus fees alone after 10 minutes, and closes at the best price once the open loss reaches ${STAGE.urgentLossFrac * 100}% of your stop loss or the position is an hour old. New entries stay 3 bps on the safe side of the reference price.`;
const PARTICIPATIONS: { id: Participation; label: string }[] = [{ id: 'aggressive', label: 'Aggressive' }, { id: 'normal', label: 'Normal' }, { id: 'passive', label: 'Passive' }];
const EPS = 1e-9;

/** Same rule the server applies on save (FR-POL-2). Unknown balance: let the server decide. */
export const draftFits = (d: PolicyDraft, balance: number | null) => balance == null || balanceNeededUsd(d.limits, d.markets.length) <= balance;

/** A first draft that will save: Balanced when the account carries it in full, else Conservative shrunk to fit. */
export function draftForBalance(balance: number, caps: Caps | null, markets: MarketSym[] = ['BTC']): PolicyDraft {
  const balanced = fitLimits(PRESETS.balanced, balance, markets.length, caps);
  const base = draftFrom({ markets });
  return balanced === PRESETS.balanced ? { ...base, preset: 'balanced', limits: balanced } : { ...base, preset: 'conservative', limits: fitLimits(PRESETS.conservative, balance, markets.length, caps) };
}

/** The selected market with the lowest leverage cap, and that cap (the schema stops at 50x). */
function leverageCap(markets: MarketSym[], specs: Specs): { sym: MarketSym; max: number } {
  const sym = markets.reduce((a, m) => ((specs[m]?.maxLeverage ?? 10) < (specs[a]?.maxLeverage ?? 10) ? m : a));
  return { sym, max: Math.min(50, specs[sym]?.maxLeverage ?? 10) };
}

/**
 * Sizing: the margin, less the daily loss, at the chosen leverage carries the position limits, split
 * across markets, and a tenth of a limit is quoted per side. The operator caps win, and the quote is taken from the
 * capped limit, so a template and the margin give the same proportions under a cap.
 */
function sized(margin: number, l: Pick<PolicyLimits, 'maxLeverage' | 'maxDailyLossUsd'>, markets: number, caps: Caps | null): Pick<PolicyLimits, 'quoteSizeUsd' | 'maxInventoryUsd'> {
  const inv = Math.min(Math.max(0, Math.floor(((margin - l.maxDailyLossUsd) * l.maxLeverage) / markets + EPS)), caps?.maxInventoryUsd ?? Infinity);
  return { maxInventoryUsd: inv, quoteSizeUsd: Math.min(Math.floor(inv / 10), caps?.quoteSizeUsd ?? Infinity) };
}

type Problems = Partial<Record<keyof PolicyLimits | 'margin' | 'biasBps' | 'target' | 'reset' | 'hours', string>>;

/** What the server would refuse (schema, operator caps, market leverage), said per field. The balance check is draftFits. */
export function draftProblems(d: PolicyDraft, caps: Caps | null, specs: Specs): Problems {
  const l = d.limits;
  const p: Problems = {};
  const over = (k: keyof Caps, schemaMax: number) => {
    const cap = Math.min(schemaMax, caps?.[k] ?? Infinity);
    return l[k] > cap ? `At most ${usd(cap)}${cap < schemaMax ? ' on this server while it trades real funds' : ''}.` : undefined;
  };
  p.maxDailyLossUsd = !(l.maxDailyLossUsd >= 1) ? 'At least $1.' : over('maxDailyLossUsd', 10_000);
  p.maxInventoryUsd = !(l.maxInventoryUsd >= 1) ? 'At least $1. Raise the margin or the leverage.' : over('maxInventoryUsd', 50_000);
  p.quoteSizeUsd = !(l.quoteSizeUsd >= 1) ? 'At least $1. Raise the position limit.' : l.quoteSizeUsd > l.maxInventoryUsd ? 'Cannot be more than the position limit.' : over('quoteSizeUsd', 5_000);
  if (!(l.minHalfSpreadBps >= 1 && l.minHalfSpreadBps <= 100)) p.minHalfSpreadBps = 'Between 1 and 100 bps.';
  const lev = leverageCap(d.markets, specs);
  if (!(l.maxLeverage >= 1)) p.maxLeverage = 'At least 1x.';
  else if (!Number.isInteger(l.maxLeverage)) p.maxLeverage = 'Whole numbers only, like 3x.';
  else if (l.maxLeverage > lev.max) p.maxLeverage = `${lev.sym} allows at most ${lev.max}x.`;
  if (d.margin != null && !(Number(d.margin) > l.maxDailyLossUsd)) p.margin = 'Must be more than the stop loss.';
  if (!(d.biasBps >= -20 && d.biasBps <= 20)) p.biasBps = 'Between -20 and 20 bps.';
  if (d.target.trim() !== '' && !(Math.abs(Number(d.target)) <= 1e7)) p.target = 'A dollar amount, long positive, or empty for flat.';
  if ((d.refMode === 'anchor' || d.refMode === 'rgrid') && d.reset.trim() !== '' && !(Number(d.reset) >= 1 && Number(d.reset) <= 500)) p.reset = 'Between 1 and 500 bps, or empty for the default.';
  if (d.hours.on && (!HHMM.test(d.hours.from) || !HHMM.test(d.hours.to))) p.hours = 'Both times as HH:MM, UTC.';
  else if (d.hours.on && d.hours.from === d.hours.to) p.hours = 'From and to must differ.';
  else if (d.hours.on && !d.hours.days.length) p.hours = 'Pick at least one day.';
  return Object.fromEntries(Object.entries(p).filter(([, v]) => v)) as Problems;
}

/** Ready to save: nothing the server would refuse and, when the balance is known, enough of it. */
export const draftOk = (d: PolicyDraft, balance: number | null, caps: Caps | null, specs: Specs) => draftFits(d, balance) && !Object.keys(draftProblems(d, caps, specs)).length;

export const money = (v: number, digits = Number.isInteger(v) ? 0 : 2) => (Number.isFinite(v) ? usd(v, digits) : '-');
export const parse = (s: string) => (s.trim() === '' ? NaN : Number(s));

/** The margin the draft is sized from: as typed, else the collateral its limits need. */
export const draftMargin = (d: PolicyDraft) => (d.margin != null ? parse(d.margin) : balanceNeededUsd(d.limits, d.markets.length));
/** The take profit the next Start asks for, in dollars, or null for none. */
export const takeProfitUsd = (d: PolicyDraft) => (d.takeProfitPct ? Math.floor(draftMargin(d) * d.takeProfitPct * 100) / 100 : null);
/** The volume target the next Start asks for: the multiple of the position limit across the markets, in dollars. */
export const volumeTargetUsd = (d: PolicyDraft) => (d.volumeMult ? d.volumeMult * d.limits.maxInventoryUsd * d.markets.length : null);
/** What Start would refuse in the run settings (not part of the policy): the work-out time. Null when it can go. */
export function startProblem(d: PolicyDraft): string | null {
  const min = Number(d.cleanupMin ?? 10);
  return d.cleanup === 'passive' && Boolean(d.takeProfitPct || d.runMin || d.volumeMult) && !(Number.isInteger(min) && min >= 1 && min <= 120) ? 'Whole minutes, 1 to 120.' : null;
}

/** What Start sends: the take profit, when the run ends on its own and how many follow, and how it leaves its position then. */
export const startBody = (d: PolicyDraft) => {
  const ends = Boolean(d.takeProfitPct || d.runMin || d.volumeMult);
  const passive = ends && d.cleanup === 'passive';
  return {
    takeProfitUsd: takeProfitUsd(d), runMin: d.runMin ?? null, volumeTargetUsd: volumeTargetUsd(d), repeat: ends ? d.repeat ?? 0 : 0,
    ...(passive ? { cleanup: 'passive' as const, cleanupMin: Number(d.cleanupMin ?? 10) } : {}),
  };
};

/**
 * The Setup editor, laid out as a bot form: the inputs on the left, what they add up to on the right
 * next to the page's own action (`children`), which stays in view while the inputs scroll. The inputs run in the order
 * they are decided, in named groups: the markets, then Size (margin, leverage, stop loss), Quoting, and what the next
 * run ends on. Margin, leverage, daily loss and markets size the limits; typing a position limit instead makes the
 * margin follow it, so the two always agree.
 */
export function PolicyForm({ value, onChange, available, caps = null, balance = null, specs = {}, takeProfit = false, dayVolumeUsd = null, children }: { value: PolicyDraft; onChange: (d: PolicyDraft) => void; available: MarketSym[]; caps?: Caps | null; balance?: number | null; specs?: Specs; takeProfit?: boolean; dayVolumeUsd?: number | null; children?: ReactNode }) {
  const l = value.limits;
  const n = value.markets.length;
  const need = balanceNeededUsd(l, n);
  // The margin as shown, rounded up to the cent so it always carries the limits it came from. Resizing pins it, so
  // stepping the leverage back and forth cannot drift the limits through rounding.
  const shown = value.margin ?? (Number.isFinite(need) ? String(Math.ceil(need * 100 - 1e-6) / 100) : '');
  const marginNum = parse(shown);
  const lev = leverageCap(value.markets, specs);
  const bad = draftProblems(value, caps, specs);
  const fits = draftFits(value, balance);

  // Templates shrink to what the balance and the operator caps allow (the server applies the same fit on save).
  const fitted = (id: Exclude<PresetName, 'custom'>, markets = n) => fitLimits(PRESETS[id], balance ?? Infinity, markets, caps);
  const template = (id: string) => {
    const t = TEMPLATES.find((x) => x.id === id);
    if (t) onChange({ ...value, preset: t.id, margin: undefined, limits: fitted(t.id) });
  };
  const resize = (patch: Partial<Pick<PolicyLimits, 'maxLeverage' | 'maxDailyLossUsd'>>, markets = value.markets, typed = shown) => {
    const next = { ...l, ...patch };
    onChange({ ...value, preset: 'custom', markets, margin: typed, limits: { ...next, ...sized(parse(typed), next, markets.length, caps) } });
  };
  const toggle = (m: MarketSym) => {
    const next = value.markets.includes(m) ? value.markets.filter((x) => x !== m) : [...value.markets, m];
    if (!next.length) return;
    if (value.preset !== 'custom') onChange({ ...value, markets: next, limits: fitted(value.preset, next.length) });
    else resize({}, next);
  };
  // A position limit typed by hand: the quote follows it at a tenth, and the margin shows what it now needs.
  const setLimit = (k: keyof PolicyLimits, v: number) => onChange({
    ...value, preset: 'custom', margin: k === 'maxInventoryUsd' ? undefined : value.margin,
    limits: { ...l, [k]: v, ...(k === 'maxInventoryUsd' && Number.isFinite(v) ? { quoteSizeUsd: Math.min(Math.max(1, Math.floor(v / 10)), caps?.quoteSizeUsd ?? Infinity) } : {}) },
  });

  // Shrink only what the balance cannot carry (quote size, inventory, daily loss), keeping the spread and leverage chosen.
  const [shrunk, setShrunk] = useState<{ from: PolicyLimits; to: PolicyLimits } | null>(null);
  const fit = () => {
    if (balance == null) return;
    const to = fitLimits(l, balance, n, caps);
    setShrunk({ from: l, to });
    onChange({ ...value, preset: 'custom', margin: undefined, limits: to });
  };
  useEffect(() => {
    if (shrunk && l !== shrunk.to) setShrunk(null); // any later edit retires the note
  }, [l, shrunk]);


  return (
    <div className="@container">
      <div className="grid gap-4 @[52rem]:grid-cols-[minmax(0,1fr)_19rem] @[52rem]:items-start">
        <Panel
          title="Settings"
          aside={
            <TemplateMenu
              current={TEMPLATES.find((t) => t.id === value.preset)?.label ?? 'Custom'}
              options={TEMPLATES.map((t) => {
                const f = fitted(t.id);
                const needs = balanceNeededUsd(f, n);
                return { ...t, on: value.preset === t.id, detail: `${usd(f.quoteSizeUsd)} per side, ${f.maxLeverage}x`, short: balance != null && needs > balance ? `Needs ${money(needs, 2)}` : null };
              })}
              onPick={template}
            />
          }
        >
          {/* The fields pair up by the panel's own width, not the page's: two columns from 32rem of panel. */}
          <div className="@container">
          <div className="grid gap-x-6 gap-y-5 p-4 @lg:grid-cols-2">
            {/* What sizes the limits, two by two: the markets and the margin, then the leverage and the stop loss. */}
            <Group icon={CoinsIcon} hue="var(--accent)">Size</Group>
            <Choices legend="Markets" note="Each market gets its own bid, ask and position limit." plain>
              <MarketSelect
                name="markets" multi markets={marketList(available)} selected={value.markets} onToggle={toggle}
                blocked={(m) => (available.includes(m) ? null : 'Not on this venue')}
                aside={(m) => (specs[m]?.maxLeverage ? `up to ${specs[m]!.maxLeverage}x` : null)}
              />
            </Choices>
            <Row id="margin" label="Margin" note="Sizes the limits. It does not reserve or move funds." error={bad.margin}>
              <Money id="margin" value={shown} invalid={!!bad.margin} onChange={(s) => resize({}, value.markets, s)} />
            </Row>
            <Row id="leverage" label="Leverage" value={Number.isFinite(l.maxLeverage) ? `${l.maxLeverage}x` : '-'} tone={levTone(l.maxLeverage)} note={`Up to ${lev.max}x for ${n > 1 ? 'these markets' : lev.sym}. Higher leverage needs less margin per dollar of position.`} error={bad.maxLeverage}>
              <Slider id="leverage" min={1} max={lev.max} step={1} value={l.maxLeverage} unit="x" ticks={levTicks(lev.max)} tone={levTone(l.maxLeverage)} onChange={(v) => resize({ maxLeverage: v })} />
            </Row>
            {/* Red is loss on every screen of the app: the field that caps it wears it. */}
            <Row id="loss" label="Stop Loss" value={Number.isFinite(l.maxDailyLossUsd) ? `-${money(l.maxDailyLossUsd)}` : undefined} tone="ask" note="Your most to lose in a day. At this loss Flume stops, cancels its orders and closes positions. Resets 00:00 UTC; a fast market can go past it." error={bad.maxDailyLossUsd}>
              <div className="grid grid-cols-[minmax(0,1fr)_6rem] gap-2">
                <div role="group" aria-label="Stop loss as a share of margin" className={SEG}>
                  {LOSS_PCT.map((pct) => {
                    const v = Math.max(1, Math.floor(marginNum * pct + EPS));
                    return <Chip key={pct} type="radio" name="loss" tone="ask" checked={Number.isFinite(marginNum) && l.maxDailyLossUsd === v} disabled={!(marginNum > 0)} onChange={() => resize({ maxDailyLossUsd: v })}>{pct * 100}%</Chip>;
                  })}
                </div>
                <Money id="loss" value={num(l.maxDailyLossUsd)} invalid={!!bad.maxDailyLossUsd} onChange={(s) => resize({ maxDailyLossUsd: parse(s) })} />
              </div>
            </Row>

            <Group icon={ArrowsLeftRightIcon} hue="var(--cat-4)">Quoting</Group>
            {/* The price it quotes around has the longest note: it fills the left column, the two short fields stack beside it. */}
            <div className="grid min-w-0 content-start gap-y-5 @lg:row-span-2">
              <Choices legend="Reference Price" note={<>{REF_MODES.find((m) => m.id === value.refMode)?.note}<span className="mt-1.5 block">{EXIT_NOTE}</span></>} plain>
                <div className="flex flex-wrap gap-1.5">
                  {REF_MODES.map((m) => (
                    <Chip key={m.id} type="radio" name="ref" boxed checked={value.refMode === m.id} onChange={() => onChange({ ...value, refMode: m.id })}>{m.label}</Chip>
                  ))}
                </div>
              </Choices>
              {value.refMode === 'blend' && (
                <Choices legend="Reference Weight" note="The reference market's share of the price Flume quotes around; the rest is the venue's own mid.">
                  {[0.5, 1].map((w) => (
                    <Chip key={w} type="radio" name="blend" checked={value.blendWeight === w} onChange={() => onChange({ ...value, blendWeight: w })}>{w * 100}%</Chip>
                  ))}
                </Choices>
              )}
              {(value.refMode === 'anchor' || value.refMode === 'rgrid') && (
                <Row id="reset" label="Soft Reset" value={`${value.reset.trim() === '' ? resetDefault(value.refMode) : value.reset} bps`} note={`Once the market is this far from the ${value.refMode === 'anchor' ? 'last fill' : 'average entry'}, Flume quotes around the market again. Empty: ${resetDefault(value.refMode)} bps.`} error={bad.reset}>
                  <SignedInput id="reset" value={value.reset} placeholder={String(resetDefault(value.refMode))} unit="bps" invalid={!!bad.reset} onChange={(reset) => onChange({ ...value, reset })} />
                </Row>
              )}
            </div>

            <Choices legend="Participation" note={`Each quote is at most ${PARTICIPATION[value.participation] * 100}% of the market's hourly volume. Bigger quotes fill faster and carry more inventory.`}>
              {PARTICIPATIONS.map((p) => (
                <Chip key={p.id} type="radio" name="participation" checked={value.participation === p.id} onChange={() => onChange({ ...value, participation: p.id })}>{p.label}</Chip>
              ))}
            </Choices>
            <Row id="spread" label="Base Spread"value={`${l.minHalfSpreadBps} bps`} note="How far from fair price Flume starts quoting; 1 bp is 0.01%. In a calm market it may quote at the best price instead." error={bad.minHalfSpreadBps}>
              <Slider id="spread" min={1} max={Math.max(20, l.minHalfSpreadBps || 0)} step={0.5} value={l.minHalfSpreadBps} unit=" bps" onChange={(v) => setLimit('minHalfSpreadBps', v)} />
            </Row>

            {takeProfit && <Group icon={FlagCheckeredIcon} hue="var(--cat-3)">Next Run</Group>}
            {takeProfit && (
              <Choices legend="Take Profit" note={value.takeProfitPct ? `Once this run makes ${money(Math.floor(marginNum * value.takeProfitPct * 100) / 100, 2)}, Flume stops and closes the position.` : 'No target: Flume quotes until you stop it.'} className={PAIRED}>
                {TP_PCT.map((pct) => (
                  <Chip key={pct ?? 'none'} type="radio" name="tp" tone="bid" checked={(value.takeProfitPct ?? null) === pct} onChange={() => onChange({ ...value, takeProfitPct: pct })}>{pct ? `${pct * 100}%` : 'Uncapped'}</Chip>
                ))}
              </Choices>
            )}
            {takeProfit && (() => {
              const target = volumeTargetUsd(value);
              // At the participation chosen, quotes are at most this share of the markets' usual volume: the soonest a target could be reached.
              const etaH = target && dayVolumeUsd ? target / ((PARTICIPATION[value.participation] * dayVolumeUsd) / 24) : null;
              const ends = Boolean(value.takeProfitPct || value.runMin || value.volumeMult);
              return (
                <>
                  <Choices legend="Run Length" note={value.runMin ? `The run stops after ${runLabel(value.runMin)} and Flume closes its position.` : 'No end time: the run quotes until another limit or you stop it.'}>
                    {RUN_MIN.map((m) => <Chip key={m ?? 'none'} type="radio" name="run" checked={(value.runMin ?? null) === m} onChange={() => onChange({ ...value, runMin: m })}>{m == null ? 'None' : runLabel(m)}</Chip>)}
                  </Choices>
                  <Choices legend="Volume Target" note={target ? `The run stops once Flume's own fills trade ${money(target)}${etaH != null ? `; at ${PARTICIPATIONS.find((p) => p.id === value.participation)?.label.toLowerCase()} participation that takes at least about ${etaH < 1 ? `${Math.max(1, Math.round(etaH * 60))} min` : `${etaH.toFixed(1)} h`}` : ''}.` : 'No target: the run is not ended by its volume.'}>
                    {VOLUME_MULT.map((x) => <Chip key={x ?? 'none'} type="radio" name="volume" checked={(value.volumeMult ?? null) === x} onChange={() => onChange({ ...value, volumeMult: x })}>{x == null ? 'None' : `${x}x`}</Chip>)}
                  </Choices>
                  <Choices legend="Repeat" note={ends ? 'Runs that start one after another once a run ends on its time, volume or take profit, after its position is closed. A stop loss, a kill or Stop ends them all.' : 'Set a take profit, a run length or a volume target to repeat.'} className={PAIRED}>
                    {REPEATS.map((n) => <Chip key={n} type="radio" name="repeat" disabled={!ends && n > 0} checked={(ends ? value.repeat ?? 0 : 0) === n} onChange={() => onChange({ ...value, repeat: n })}>{n === 0 ? 'Once' : `+${n}`}</Chip>)}
                  </Choices>
                  <Choices
                    legend="When a Run Ends" error={ends ? startProblem(value) ?? undefined : undefined}
                    note={!ends ? 'Set a take profit, a run length or a volume target first: without one, a run only ends when you stop it.'
                      : value.cleanup === 'passive' ? `Reduce-only quotes work the position out for up to ${Number(value.cleanupMin ?? 10) || 10} minutes, then what is left closes at market.`
                      : 'The position closes at market as soon as the run ends.'}
                  >
                    <Chip type="radio" name="cleanup" disabled={!ends} checked={!ends || value.cleanup !== 'passive'} onChange={() => onChange({ ...value, cleanup: 'market' })}>Close at Market</Chip>
                    <Chip type="radio" name="cleanup" disabled={!ends} checked={ends && value.cleanup === 'passive'} onChange={() => onChange({ ...value, cleanup: 'passive', cleanupMin: value.cleanupMin ?? '10' })}>Work It Out First</Chip>
                  </Choices>
                  {ends && value.cleanup === 'passive' && (
                    <Row id="cleanup-min" label="Work Out For" value={`${Number(value.cleanupMin ?? 10) || '-'} min`} note="Minutes of reduce-only quotes before the rest closes at market. 1 to 120." error={startProblem(value) ?? undefined}>
                      <input id="cleanup-min" type="number" inputMode="numeric" min={1} max={120} step={1} value={value.cleanupMin ?? '10'} aria-invalid={!!startProblem(value) || undefined} aria-describedby="cleanup-min-note" onChange={(e) => onChange({ ...value, cleanupMin: e.target.value })} className={cx(INPUT, 'num', startProblem(value) && 'border-ask')} />
                    </Row>
                  )}
                </>
              );
            })()}

            <details className="group col-span-full border-t border-line pt-4" open={bad.maxInventoryUsd || bad.quoteSizeUsd ? true : undefined}>
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-[13px] [&::-webkit-details-marker]:hidden">
                <span className="font-medium">Order Sizes</span>
                <span className="num flex items-center gap-2 text-fg-3">{money(l.maxInventoryUsd)} per market, {money(l.quoteSizeUsd)} per side <CaretDownIcon size={12} className="transition-transform group-open:rotate-180" /></span>
              </summary>
              <div className="mt-4 grid gap-x-6 gap-y-5 @lg:grid-cols-2">
                <Row id="inventory" label="Position Limit per Market"note="Margin less the stop loss, times leverage, split across markets." error={bad.maxInventoryUsd}>
                  <Money id="inventory" value={num(l.maxInventoryUsd)} invalid={!!bad.maxInventoryUsd} onChange={(s) => setLimit('maxInventoryUsd', parse(s))} />
                </Row>
                <Row id="quote" label="Quote per Side"note="A tenth of the position limit. In a calm market one order may grow to 1.5 times it." error={bad.quoteSizeUsd}>
                  <Money id="quote" value={num(l.quoteSizeUsd)} invalid={!!bad.quoteSizeUsd} onChange={(s) => setLimit('quoteSizeUsd', parse(s))} />
                </Row>
              </div>
            </details>

            <details className="group col-span-full border-t border-line pt-4" open={bad.biasBps || bad.target || bad.hours ? true : undefined}>
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-[13px] [&::-webkit-details-marker]:hidden">
                <span className="font-medium">Advanced</span>
                <span className="num flex items-center gap-2 text-fg-3">
                  {[value.biasBps ? `bias ${value.biasBps > 0 ? '+' : ''}${value.biasBps} bps` : null, value.target.trim() && Number(value.target) ? `target ${money(Number(value.target))}` : null, value.hours.on ? hoursText(value.hours) : null].filter(Boolean).join(', ') || 'bias, target position, quoting hours'}
                  <CaretDownIcon size={12} className="transition-transform group-open:rotate-180" />
                </span>
              </summary>
              <div className="mt-4 grid gap-x-6 gap-y-5 @lg:grid-cols-2">
                <Row id="bias" label="Directional Bias" value={`${value.biasBps > 0 ? '+' : ''}${value.biasBps} bps`} note={value.biasBps === 0 ? 'None: quotes lean only with the inventory. Plus leans both quotes toward buying, minus toward selling.' : `Both quotes lean ${Math.abs(value.biasBps)} bps toward ${value.biasBps > 0 ? 'buying, so the book builds a long' : 'selling, so the book builds a short'}.`} error={bad.biasBps}>
                  <Slider id="bias" min={-20} max={20} step={1} value={value.biasBps} unit=" bps" ticks={[-20, -10, 0, 10, 20]} onChange={(biasBps) => onChange({ ...value, biasBps })} />
                </Row>
                <Row id="target" label="Target Position" note="Net position to hold, in dollars, long positive: inventory skews toward it instead of toward flat. Empty: flat." error={bad.target}>
                  <SignedInput id="target" value={value.target} placeholder="0 (flat)" unit="$" prefix invalid={!!bad.target} onChange={(target) => onChange({ ...value, target })} />
                </Row>
                <fieldset className="col-span-full min-w-0">
                  <legend className="mb-2 text-[13px] font-medium">Quoting Hours</legend>
                  <div className="grid gap-2 @lg:grid-cols-[12rem_minmax(0,1fr)]">
                    <div role="group" aria-label="Quoting hours on or off" className={SEG}>
                      <Chip type="radio" name="hours" checked={!value.hours.on} onChange={() => onChange({ ...value, hours: { ...value.hours, on: false } })}>Always</Chip>
                      <Chip type="radio" name="hours" checked={value.hours.on} onChange={() => onChange({ ...value, hours: { ...value.hours, on: true } })}>Set Hours</Chip>
                    </div>
                    {value.hours.on && (
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <input type="time" aria-label="From, UTC" value={value.hours.from} onChange={(e) => onChange({ ...value, hours: { ...value.hours, from: e.target.value } })} className={cx(INPUT, 'num w-[7.5rem]', bad.hours && 'border-ask')} />
                        <span className="text-[13px] text-fg-3">to</span>
                        <input type="time" aria-label="To, UTC" value={value.hours.to} onChange={(e) => onChange({ ...value, hours: { ...value.hours, to: e.target.value } })} className={cx(INPUT, 'num w-[7.5rem]', bad.hours && 'border-ask')} />
                        <span className="text-[13px] text-fg-3">UTC</span>
                      </div>
                    )}
                  </div>
                  {value.hours.on && (
                    <div role="group" aria-label="Days to quote" className="mt-2 grid grid-cols-7 gap-1">
                      {DAY_NAMES.map((d, i) => (
                        <Chip key={d} type="checkbox" name="days" boxed checked={value.hours.days.includes(i)} onChange={() => onChange({ ...value, hours: { ...value.hours, days: value.hours.days.includes(i) ? value.hours.days.filter((x) => x !== i) : [...value.hours.days, i].sort() } })}>{d}</Chip>
                      ))}
                    </div>
                  )}
                  <p className={cx('mt-2 text-[13px]', bad.hours ? 'text-ask-fg' : 'text-fg-3')}>
                    {bad.hours ?? (value.hours.on ? `Quotes only ${hoursText(value.hours)}; outside it the quotes are pulled. A window past midnight wraps.` : 'Quotes around the clock.')}
                  </p>
                </fieldset>
              </div>
            </details>
          </div>
          </div>
        </Panel>

        <Panel title="Pre-Trade Summary" aside={value.markets.join(', ')} className="@[52rem]:sticky @[52rem]:top-[4.5rem]">
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-2 p-3 text-[13px]">
            <Line k="Free for the Market Maker" v={balance == null ? '-' : money(balance, 2)} />
            <Line k="Margin Needed" v={money(need, 2)} tone={!fits ? 'text-ask-fg' : undefined} />
            {/* The margin against what is free, as a bar: full and red when the balance cannot carry it. */}
            {balance != null && balance > 0 && Number.isFinite(need) && (
              <div className="col-span-2 mb-1 h-1 overflow-hidden rounded-full bg-raised-2" role="img" aria-label={`The margin is ${Math.min(999, Math.round((need / balance) * 100))}% of what is free`}>
                <div className="h-full min-w-1 rounded-full transition-[width] duration-300" style={{ width: `${Math.min(100, (need / balance) * 100)}%`, background: fits ? 'var(--accent)' : 'var(--ask)' }} />
              </div>
            )}
            <Line k="Max Loss (Stop Loss)" v={money(l.maxDailyLossUsd)} tone="text-ask-fg" />
            {takeProfit && <Line k="Take Profit" v={value.takeProfitPct ? money(Math.floor(marginNum * value.takeProfitPct * 100) / 100, 2) : 'Uncapped'} tone={value.takeProfitPct ? 'text-bid-fg' : undefined} />}
            {takeProfit && <Line k="Run Ends" v={[value.runMin && `after ${runLabel(value.runMin)}`, value.volumeMult && `at ${money(volumeTargetUsd(value) ?? 0)} traded`].filter(Boolean).join(' or ') || 'When stopped'} />}
            {takeProfit && (value.repeat ?? 0) > 0 && (value.takeProfitPct || value.runMin || value.volumeMult) && <Line k="Runs" v={`${(value.repeat ?? 0) + 1} in all`} />}
            <Line k="Position Limit" v={`${money(l.maxInventoryUsd)} per market`} />
            <Line k="Quote per Side" v={money(l.quoteSizeUsd)} />
            <Line k="Reference Price" v={refModeLabel(value)} />
            {value.hours.on && <Line k="Quoting Hours" v={hoursText(value.hours) ?? '-'} />}
            {value.biasBps !== 0 && <Line k="Bias" v={`${value.biasBps > 0 ? '+' : ''}${value.biasBps} bps`} />}
            {value.target.trim() !== '' && Number(value.target) !== 0 && <Line k="Target Position" v={money(Number(value.target))} />}
            <Line k="Participation" v={`${PARTICIPATIONS.find((p) => p.id === value.participation)?.label}, ${PARTICIPATION[value.participation] * 100}%`} />
          </dl>
          {balance != null && !fits && (
            <p role="alert" className="mx-3 mb-3 text-[13px] text-ask-fg">
              These limits need <span className="num">{money(need, 2)}</span> and <span className="num">{money(balance, 2)}</span> is free.{' '}
              <button type="button" onClick={fit} className="font-medium text-fg underline underline-offset-2 hover:text-accent">Fit to My Balance</button>
            </p>
          )}
          {shrunk && (
            <p role="status" className="num mx-3 mb-3 text-[13px] text-fg-2">
              <span className="font-sans">Fitted: </span>quote {money(shrunk.from.quoteSizeUsd)} to {money(shrunk.to.quoteSizeUsd)}, position {money(shrunk.from.maxInventoryUsd)} to {money(shrunk.to.maxInventoryUsd)}, stop loss {money(shrunk.from.maxDailyLossUsd)} to {money(shrunk.to.maxDailyLossUsd)}.
              <span className="font-sans text-fg-3"> Nothing is saved until you save.</span>
            </p>
          )}
          {caps && (
            <p className="mx-3 mb-3 text-[13px] text-fg-3">
              Real funds: this server caps every policy at <span className="num">{usd(caps.quoteSizeUsd)}</span> per side, <span className="num">{usd(caps.maxInventoryUsd)}</span> per market and a <span className="num">{usd(caps.maxDailyLossUsd)}</span> stop loss.
            </p>
          )}
          {children && <div className="grid gap-2 border-t border-line p-3">{children}</div>}
        </Panel>
      </div>
    </div>
  );
}

export const num = (v: number) => (Number.isFinite(v) ? String(v) : '');

export const SEG = 'flex h-9 min-w-0 overflow-hidden rounded-sm border border-line-2';

/** A field's colour, where it has a meaning of its own: red for a loss, green for a profit, amber for rising risk. Cyan otherwise. */
export type Tone = 'accent' | 'bid' | 'ask' | 'warn';
const ON: Record<Tone, string> = { accent: 'bg-accent/12 text-accent', bid: 'bg-bid/14 text-bid-fg', ask: 'bg-ask/14 text-ask-fg', warn: 'bg-warn/14 text-warn' };
const INK: Record<Tone, string> = { accent: 'text-accent', bid: 'text-bid-fg', ask: 'text-ask-fg', warn: 'text-warn' };
export const HUE: Record<Tone, string> = { accent: 'var(--accent)', bid: 'var(--bid)', ask: 'var(--ask)', warn: 'var(--warn)' };
/** Leverage as risk: calm up to 3x, amber to 10x, red past it. The figure itself still says what it is. */
export const levTone = (x: number): Tone => (!(x > 3) ? 'bid' : x <= 10 ? 'warn' : 'ask');

/**
 * One option of a segmented control: a real radio or checkbox under the label, so keyboards and screen readers get the
 * native behaviour. A segment takes its word's width plus an equal share of the room left, so a long word in a narrow
 * column never touches its edges. `boxed`: a chip of its own, for a list that wraps. `tone`: the colour it takes when on.
 */
export function Chip({ type, name, checked, disabled, boxed, tone = 'accent', onChange, children }: { type: 'radio' | 'checkbox'; name: string; checked: boolean; disabled?: boolean; boxed?: boolean; tone?: Tone; onChange: () => void; children: ReactNode }) {
  return (
    <label className={cx('num flex min-w-0 items-center justify-center gap-1.5 text-[13px] has-focus-visible:outline-2 has-focus-visible:-outline-offset-2', boxed ? 'h-8 min-w-[4.75rem] rounded-sm border border-line-2 px-2.5' : 'flex-auto border-l border-line-2 px-2 first:border-l-0', checked ? cx(ON[tone], 'font-semibold') : 'text-fg-2', disabled ? 'cursor-not-allowed opacity-40' : 'cursor-pointer', !checked && !disabled && 'hover:bg-raised-2 hover:text-fg')}>
      <input type={type} name={name} className="sr-only" checked={checked} disabled={disabled} onChange={onChange} />
      {children}
    </label>
  );
}

/** A group's name inside a form panel: a rule above it (not above the first) and its own mark in its own hue, so each group reads as one decision and is found by colour. */
export function Group({ icon: I, hue, children }: { icon: Icon; hue: string; children: ReactNode }) {
  return (
    <h3 className="col-span-full -mb-1 flex items-center gap-2 border-t border-line pt-4 text-[12px] font-semibold uppercase tracking-[0.06em] text-fg-2 first:border-t-0 first:pt-0">
      <span aria-hidden className="grid size-6 flex-none place-items-center rounded-md" style={{ color: hue, background: `color-mix(in oklab, ${hue} 14%, transparent)` }}><I size={14} weight="bold" /></span>
      {children}
    </h3>
  );
}

// The control's own block, the same height for an input, a segmented control or a slider with its marks, so the notes of
// two fields side by side start on one line.
const CTL = 'flex min-h-11 flex-col justify-center';
// A note's measure: a wide panel must not stretch it past a comfortable line.
const NOTE = 'max-w-[72ch] text-[13px]';

/** Five choices with a long one among them: a row of their own in a narrow panel, one of two columns from 48rem. */
const PAIRED = 'col-span-full @3xl:col-span-1';

/** `plain`: the children are the control themselves (a menu), not the segments of one. `wide`: a row of its own, the segments no wider than the note under them. */
export function Choices({ legend, note, error, wide, plain, className, children }: { legend: string; note: ReactNode; error?: string; wide?: boolean; plain?: boolean; className?: string; children: ReactNode }) {
  return (
    <fieldset className={cx('min-w-0', wide && 'col-span-full', className)}>
      <legend className="mb-2 text-[13px] font-medium leading-[1.3125rem]">{legend}</legend>
      <div className={cx(CTL, wide && 'max-w-[44rem]')}>{plain ? children : <div className={SEG}>{children}</div>}</div>
      <p className={cx(NOTE, 'mt-2', error ? 'text-ask-fg' : 'text-fg-3')}>{error ?? note}</p>
    </fieldset>
  );
}

/** The main markets first, whether or not the venue has them, then every other one it lists. */
export const marketList = (listed: readonly MarketSym[]): MarketSym[] => [...new Set([...CORE_MARKETS, ...listed])];

/**
 * The markets as a menu instead of a wall of chips: the button shows what is picked, each with its coin, and the list
 * every market with a tick. `multi`: several can be on and the list stays open; otherwise picking one closes it.
 * `blocked` says why a market cannot be picked (it shows as the row's hint); `aside` is a figure at the row's end.
 * A venue can list hundreds: a long list gets a search box and shows its first MENU_ROWS matches.
 */
export function MarketSelect<S extends string>({ name, markets, selected, multi, onToggle, blocked, aside }: { name: string; markets: readonly S[]; selected: readonly S[]; multi?: boolean; onToggle: (m: S) => void; blocked?: (m: S) => string | null; aside?: (m: S) => ReactNode }) {
  const SHOW = 3, MENU_ROWS = 60;
  const [q, setQ] = useState('');
  const want = q.trim().toUpperCase();
  const hits = want ? markets.filter((m) => m.toUpperCase().includes(want)) : markets;
  return (
    <Dropdown
      className="relative" menuClassName="inset-x-0 max-h-[23rem] overflow-y-auto"
      summaryClassName="h-9 w-full gap-2 rounded-sm border border-line-2 bg-raised pl-1.5 pr-2.5 text-[13px] hover:border-fg-3"
      summary={(
        <>
          <span className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden">
            {selected.length === 0 && <span className="pl-1.5 text-fg-3">Pick a market</span>}
            {selected.slice(0, SHOW).map((m) => <span key={m} className="num flex h-6 flex-none items-center gap-1.5 rounded-[3px] bg-raised-2 px-1.5 font-semibold"><CoinIcon sym={m} />{m}</span>)}
            {selected.length > SHOW && <span className="num flex-none pl-1 text-fg-2">+{selected.length - SHOW}</span>}
          </span>
          <CaretDownIcon size={12} weight="bold" className="flex-none text-fg-3" aria-hidden />
        </>
      )}
    >
      {markets.length > 15 && (
        <div className="sticky -top-1 z-10 -mt-1 border-b border-line bg-raised p-1.5">
          <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={`Search ${markets.length} markets`} aria-label="Search markets" className="h-8 w-full rounded-sm border border-line-2 bg-canvas px-2 text-[13px] outline-none focus:border-accent" spellCheck={false} autoComplete="off" />
        </div>
      )}
      {!hits.length && <p className="px-2.5 py-2 text-[13px] text-fg-3">No market named like that here.</p>}
      {hits.slice(0, MENU_ROWS).map((m) => {
        const why = blocked?.(m) ?? null;
        const on = selected.includes(m);
        return (
          <label key={m} data-close={multi || why ? undefined : ''} title={why ?? undefined} className={cx('flex h-8 items-center gap-2 px-2.5 text-[13px] has-focus-visible:outline-2 has-focus-visible:-outline-offset-2', why ? 'cursor-not-allowed opacity-40' : 'cursor-pointer hover:bg-raised-2')}>
            <input type={multi ? 'checkbox' : 'radio'} name={name} className="sr-only" checked={on} disabled={why !== null} onChange={() => onToggle(m)} />
            <span aria-hidden className={cx('grid size-4 flex-none place-items-center border', multi ? 'rounded-[3px]' : 'rounded-full', on ? 'border-accent bg-accent text-accent-fg' : 'border-line-2')}>{on && <CheckIcon size={10} weight="bold" />}</span>
            <CoinIcon sym={m} />
            <span className="num font-semibold">{m}</span>
            <span className="num ml-auto text-[12px] text-fg-3">{aside?.(m)}</span>
          </label>
        );
      })}
      {hits.length > MENU_ROWS && <p className="px-2.5 py-2 text-[12px] text-fg-3">{hits.length - MENU_ROWS} more: search by name.</p>}
    </Dropdown>
  );
}

export function Row({ id, label, value, tone = 'accent', note, error, className, children }: { id: string; label: string; value?: string; tone?: Tone; note: ReactNode; error?: string; className?: string; children: ReactNode }) {
  return (
    <div className={cx('flex min-w-0 flex-col gap-2', className)}>
      {/* As tall with a value as without, so two labels side by side sit on one line. */}
      <div className="flex min-h-[1.3125rem] items-baseline justify-between gap-3">
        <label htmlFor={id} className="text-[13px] font-medium">{label}</label>
        {value && <span className={cx('num text-[14px] font-semibold', INK[tone])}>{value}</span>}
      </div>
      <div className={CTL}>{children}</div>
      <p id={`${id}-note`} className={cx(NOTE, error ? 'text-ask-fg' : 'text-fg-3')}>{error ?? note}</p>
    </div>
  );
}

/** Leverage marks that stay readable on a linear scale: the common steps, dropped where they would crowd, and the cap. */
export function levTicks(max: number): number[] {
  const out: number[] = [];
  for (const x of [1, 2, 3, 5, 10, 20, 25, 50, max]) {
    if (x > max || out.includes(x)) continue;
    if (out.length && (x - out[out.length - 1]) / (max - 1) < 0.09) {
      if (x !== max) continue;
      out.pop();
    }
    out.push(x);
  }
  return out;
}

/** A native range input (keyboard and screen readers for free) with the filled track and clickable marks under it. */
export function Slider({ id, min, max, step, value, unit, ticks = [], tone = 'accent', onChange }: { id: string; min: number; max: number; step: number; value: number; unit: string; ticks?: number[]; tone?: Tone; onChange: (v: number) => void }) {
  const v = Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min;
  const at = (x: number) => (max > min ? (x - min) / (max - min) : 0);
  return (
    <div className="grid gap-1 pt-1">
      <input id={id} type="range" min={min} max={max} step={step} value={v} aria-valuetext={`${v}${unit}`} aria-describedby={`${id}-note`} onChange={(e) => onChange(Number(e.target.value))} className="range w-full" style={{ '--p': at(v), '--tone': HUE[tone] } as CSSProperties} />
      {ticks.length > 0 && (
        <div className="relative h-4">
          {ticks.map((t) => (
            // The slider itself is the keyboard control; the marks are a shortcut for the pointer.
            // The last one ends with the track instead of reaching past it.
            <button key={t} type="button" tabIndex={-1} onClick={() => onChange(t)} style={t === max ? { right: 0 } : { left: `calc(7px + (100% - 14px) * ${at(t)})` }} className={cx('num absolute text-[12px] leading-4', t !== max && '-translate-x-1/2', t === value ? cx('font-semibold', INK[tone]) : 'text-fg-3 hover:text-fg')}>
              {t}{unit}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

/** The preset picker: a button that names the template in use and opens the list, each with what it sets. Fills the form only. */
function TemplateMenu({ current, options, onPick }: { current: string; options: { id: string; label: string; note: string; detail: string; on: boolean; short: string | null }[]; onPick: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setOpen(false);
      ref.current?.querySelector('button')?.focus();
    };
    document.addEventListener('pointerdown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('pointerdown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  return (
    <div ref={ref} className="relative">
      <button type="button" aria-expanded={open} aria-controls="template-menu" onClick={() => setOpen((o) => !o)} className={cx('flex h-6 items-center gap-1.5 rounded-sm border bg-raised pl-1.5 pr-1 text-[13px] transition-colors', open ? 'border-accent' : 'border-line-2 hover:border-fg-3')}>
        <SlidersHorizontalIcon size={13} className="text-accent" />
        <span className="text-fg-3">Template</span>
        <span className="font-medium text-fg">{current}</span>
        <CaretDownIcon size={11} className={cx('text-fg-3 transition-transform', open && 'rotate-180')} />
      </button>
      {open && (
        <div id="template-menu" className="absolute right-0 top-full z-20 mt-1.5 w-[18.5rem] rounded-md border border-line-2 bg-raised p-1 shadow-[0_16px_40px_rgb(0_0_0/0.45)]">
          <p className="px-2 pb-1.5 pt-1 text-[13px] text-fg-3">Fills the form. Nothing changes until you save.</p>
          {options.map((o) => (
            <button
              key={o.id} type="button" disabled={!!o.short} onClick={() => { onPick(o.id); setOpen(false); }}
              className={cx('grid w-full grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 rounded-sm px-2 py-1.5 text-left disabled:cursor-not-allowed disabled:opacity-40', o.on ? 'bg-accent/12 shadow-[inset_2px_0_0_var(--accent)]' : 'not-disabled:hover:bg-raised-2')}
            >
              <span className={cx('text-[13px] font-medium', o.on ? 'text-accent' : 'text-fg')}>{o.label}</span>
              <span className="num text-[13px] text-fg-2">{o.detail}</span>
              <span className="text-[13px] text-fg-3">{o.short ?? o.note}</span>
              {o.on ? <CheckIcon size={12} weight="bold" className="justify-self-end text-accent" /> : <span />}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export function Money({ id, value, invalid, onChange }: { id: string; value: string; invalid: boolean; onChange: (s: string) => void }) {
  return (
    <div className="relative min-w-0">
      <span aria-hidden className="pointer-events-none absolute inset-y-0 left-3 flex items-center text-[14px] text-fg-3">$</span>
      <input id={id} type="number" inputMode="decimal" min={0} step="any" value={value} aria-invalid={invalid || undefined} aria-describedby={`${id}-note`} onChange={(e) => onChange(e.target.value)} className={cx(INPUT, 'num pl-6', invalid && 'border-ask')} />
    </div>
  );
}

export function Line({ k, v, tone }: { k: string; v: string; tone?: string }) {
  return (
    <>
      <dt className="text-fg-3">{k}</dt>
      <dd className={cx('num text-right', tone)}>{v}</dd>
    </>
  );
}

/** What gets sent to PUT /api/policy. */
export const toBody = (d: PolicyDraft) => ({
  preset: d.preset, markets: d.markets, ...(d.preset === 'custom' ? { limits: d.limits } : {}),
  refMode: d.refMode, participation: d.participation, ...(d.refMode === 'blend' ? { blendWeight: d.blendWeight } : {}),
  ...(d.biasBps ? { biasBps: d.biasBps } : {}),
  ...(d.target.trim() !== '' && Number(d.target) ? { targetUsd: Number(d.target) } : {}),
  ...((d.refMode === 'anchor' || d.refMode === 'rgrid') && d.reset.trim() !== '' ? { resetBps: Number(d.reset) } : {}),
  schedule: d.hours.on ? { from: d.hours.from, to: d.hours.to, ...(d.hours.days.length < 7 ? { days: d.hours.days } : {}) } : null,
});

/** A number box that takes a minus sign (a short target), with its unit beside it. */
function SignedInput({ id, value, placeholder, unit, prefix, invalid, onChange }: { id: string; value: string; placeholder?: string; unit: string; prefix?: boolean; invalid: boolean; onChange: (s: string) => void }) {
  return (
    <div className="relative min-w-0">
      <span aria-hidden className={cx('pointer-events-none absolute inset-y-0 flex items-center text-[14px] text-fg-3', prefix ? 'left-3' : 'right-3')}>{unit}</span>
      <input id={id} type="number" inputMode="decimal" step="any" value={value} placeholder={placeholder} aria-invalid={invalid || undefined} aria-describedby={`${id}-note`} onChange={(e) => onChange(e.target.value)} className={cx(INPUT, 'num', prefix ? 'pl-6' : 'pr-10', invalid && 'border-ask')} />
    </div>
  );
}
