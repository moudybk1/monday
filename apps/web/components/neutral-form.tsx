'use client';

// The setup for Delta Neutral: pick the other venue and a market by the funding gap between the two, connect the other
// venue's account, size both legs and the risk, review and start. The numbers and the checks are core's neutralNumbers,
// neutralProblems and planProblems, the same ones the server runs.

import { useView } from '@/lib/markets';
import { ScalesIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useRouter } from 'next/navigation';
import { useEffect, useState, type ReactNode } from 'react';
import {
  NEUTRAL_DEFAULTS, NEUTRAL_LOSS_PRESETS, NEUTRAL_MIN_CHUNK_USD, NEUTRAL_RULES, PLAN_RULES, VENUES, dayApr, neutralChunks, neutralNumbers, neutralProblems, planProblems, thinBook, venueSupports,
  type Bias, type MarketSym, type NeutralInput, type NeutralRate, type PlanField, type PlanView, type VenueId, type VenueView,
} from '@monday/core';
import type { VenueAccountInfo } from './connect-prompt';
import { START_NOW, ScheduleFields, scheduleOf, startWords, type Schedule } from './plan-schedule';
import { Chip, Choices, Line, Money, Row, SEG, Slider, levTone, money, parse, type Tone } from './policy-form';
import { Steps } from './steps';
import { Button, INPUT, Notice, PageHead, Panel, Skeleton, Tag, cx } from './ui';
import { VenueConnect } from './venue-connect';
import { useBooks } from './venue-costs';
import { VenueRow, useVenues } from './venue-picker';
import { api } from '@/lib/api';
import { fmtPrice } from '@/lib/format';
import { useAppConfig, useMe } from '@/lib/wallet';

interface Draft extends Schedule {
  sym: MarketSym | null;
  bias: Bias | null;
  margin: string;
  leverage: number;
  minApr: string;
  exitApr: string;
  lossLimit: string;
  expiryHours: number;
  /** funding: wait for the entry rate, close under the exit rate. now: both legs at once, the rates not used. */
  entryMode: 'funding' | 'now';
  /** Spread the entry over this many minutes. Empty: its chunks NEUTRAL_RULES.chunkGapSec apart. */
  entryMinutes: string;
}

/** The two venues' names: A holds the leg the plan trades (the tab's venue), B the hedge leg. */
interface Names { a: string; b: string; hedge: string }

const STEPS = ['Market', 'Hedge', 'Size and Risk', 'Review'];
const [MARKET, HEDGE, SETTINGS, REVIEW] = [0, 1, 2, 3];
const SESSIONS = [24, 72, 168, 720];
const hours = (h: number) => (h < 24 ? `${h} h` : `${h / 24} d`);
const pct = (v: number | null | undefined, digits = 1) => (v == null || !Number.isFinite(v) ? '-' : `${v > 0 ? '+' : ''}${v.toFixed(digits)}%`);
const other = (b: Bias) => (b === 'long' ? 'short' : 'long');
/** What one side of the pair averaged over the last 24 hours, a yearly percentage; null until both venues' are read. */
const dayOf = (r: NeutralRate, b: Bias) => dayApr(b, r.venueDayHourly, r.hedge?.fundingDayHourly ?? null);
const nowOf = (r: NeutralRate, b: Bias) => (b === 'long' ? r.longAprPct : r.shortAprPct);

/** The entry spread as typed: null when empty. */
const minutesOf = (s: string) => (s.trim() === '' ? null : Number(s));
/** Spread-entry minutes the server takes: 0 to a day. */
const entryBad = (s: string) => {
  const m = minutesOf(s);
  return m != null && !(m >= 0 && m <= 24 * 60);
};

function toInput(d: Draft, hedgeVenue: VenueId | null): NeutralInput | null {
  if (!d.sym || !d.bias || !hedgeVenue) return null;
  const now = d.entryMode === 'now';
  // Now does not use the rates; they are sent as kept (or their defaults), since the server still reads numbers there.
  const rate = (s: string, fallback: number) => (now && !Number.isFinite(parse(s)) ? fallback : parse(s));
  const entryMinutes = minutesOf(d.entryMinutes);
  return {
    kind: 'neutral', sym: d.sym, bias: d.bias, marginUsd: parse(d.margin), leverage: d.leverage,
    minAprPct: rate(d.minApr, NEUTRAL_DEFAULTS.minAprPct), exitAprPct: rate(d.exitApr, NEUTRAL_DEFAULTS.exitAprPct), lossLimitPct: parse(d.lossLimit), expiryHours: d.expiryHours, hedgeVenue,
    entryMode: d.entryMode, ...(entryMinutes != null && { entryMinutes }), ...scheduleOf(d),
  };
}

export function NeutralWizard() {
  const me = useMe().data!;
  const cfg = useAppConfig().data;
  const qc = useQueryClient();
  const router = useRouter();
  const venues = useVenues();
  const venue = me.venue;
  // The other venues this server opens in the tab's mode that can hold a leg: the hedge is picked among these.
  const pairable = (venues.data?.venues ?? []).filter((v) => v.enabled && v.id !== venue && venueSupports(v.id, 'neutral'));
  const linked = (id: VenueId) => Boolean(venues.data?.accounts.some((a) => a.venue === id && a.connected));
  const [hedgeVenue, setHedgeVenue] = useState<VenueId | null>(null);
  useEffect(() => {
    if (hedgeVenue || !pairable.length) return;
    const asked = new URLSearchParams(location.search).get('hedge');
    setHedgeVenue((pairable.find((v) => v.id === asked) ?? pairable.find((v) => linked(v.id)) ?? pairable[0]).id);
  }, [venues.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const hv = pairable.find((v) => v.id === hedgeVenue);
  const hedgeReady = hedgeVenue != null && linked(hedgeVenue);
  const names: Names = { a: VENUES[venue].name, b: hv?.name ?? 'the other venue', hedge: hv ? (hv.paper ? `paper ${hv.name}` : hv.name) : 'the other venue' };

  const account = useQuery({ queryKey: ['venue-account'], queryFn: () => api<VenueAccountInfo>('/account'), refetchInterval: 30_000 });
  const hedgeAccount = useQuery({ queryKey: ['venue-account', hedgeVenue], queryFn: () => api<VenueAccountInfo>('/account', { venue: hedgeVenue! }), enabled: hedgeReady, refetchInterval: 30_000 });
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api<PlanView[]>('/plans'), refetchInterval: 10_000 });
  const [draft, setDraft] = useState<Draft>({
    sym: null, bias: null, margin: '', leverage: NEUTRAL_DEFAULTS.leverage, minApr: String(NEUTRAL_DEFAULTS.minAprPct),
    exitApr: String(NEUTRAL_DEFAULTS.exitAprPct), lossLimit: String(NEUTRAL_DEFAULTS.lossLimitPct), expiryHours: NEUTRAL_DEFAULTS.expiryHours,
    entryMode: 'funding', entryMinutes: '', ...START_NOW,
  });
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));
  // The picked market's live book and price come only while a screen shows it (a venue lists hundreds).
  useView(draft.sym);
  // Its 24-hour averages and the hedge venue's book too: the server reads those for the core markets and the one named.
  const rates = useQuery({
    queryKey: ['neutral-rates', hedgeVenue, draft.sym], queryFn: () => api<NeutralRate[]>(`/neutral/rates?hedge=${hedgeVenue}${draft.sym ? `&sym=${encodeURIComponent(draft.sym)}` : ''}`),
    enabled: hedgeVenue != null, refetchInterval: 20_000, placeholderData: (last, q) => (q?.queryKey[1] === hedgeVenue ? last : undefined),
  });
  const [step, setStep] = useState(MARKET);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const specs = cfg?.specs ?? {};
  const running = (plans.data ?? []).filter((p) => p.status !== 'done');
  const makerMarkets = me.makerMarkets;
  const planMarkets = running.map((p) => p.input.sym);
  const blocked = (s: MarketSym) => (makerMarkets.includes(s) ? 'market maker' : planMarkets.includes(s) ? 'plan running' : null);
  // The market asked for (?m=) opens with its better side picked; nothing is picked for the user otherwise.
  useEffect(() => {
    if (draft.sym || !rates.data || !plans.data) return;
    const asked = new URLSearchParams(location.search).get('m') as MarketSym | null;
    const r = rates.data.find((x) => x.sym === asked);
    if (r?.hedge && !blocked(r.sym)) set({ sym: r.sym, bias: r.best });
  }, [rates.data, plans.data]); // eslint-disable-line react-hooks/exhaustive-deps

  const rate = rates.data?.find((r) => r.sym === draft.sym);
  const hm = rate?.hedge ?? null;
  const spec = draft.sym ? specs[draft.sym] : undefined;
  const mark = rate?.venueMark ?? null;
  const balance = account.data?.availableUsd ?? account.data?.balanceUsd ?? null;
  const hedgeFree = hedgeReady ? hedgeAccount.data?.availableUsd ?? hedgeAccount.data?.balanceUsd ?? null : null;
  const input = toInput(draft, hedgeVenue);
  const problems: Partial<Record<PlanField, string>> = input
    ? {
      ...planProblems(input, spec, { mark, balanceUsd: balance, makerMarkets, planMarkets, activePlans: running.length }),
      ...neutralProblems(input, spec, mark, { venueName: names.a, venueRoomUsd: rate?.venueRoomUsd ?? null, hedge: hm, hedgeFreeUsd: hedgeFree, hedgeHeld: false, hedgeName: names.hedge }),
    }
    : {};
  // neutralProblems names a bad entry spread under expiryHours: the form shows it at its own field.
  if (input && entryBad(draft.entryMinutes) && problems.expiryHours === 'Spread the entry over at most 24 hours.') delete problems.expiryHours;
  const ok = Boolean(input) && hedgeReady && Object.keys(problems).length === 0 && !entryBad(draft.entryMinutes);
  const reachable = !draft.sym || !draft.bias ? MARKET : !hedgeReady ? HEDGE : !ok ? SETTINGS : REVIEW;
  const current = Math.min(step, reachable);
  const books = useBooks(draft.sym, current >= SETTINGS);
  const [venueBook, hedgeBook] = [venue, hedgeVenue].map((v) => books?.find((b) => b.venue === v));
  const n = input && spec && hm && mark && !problems.marginUsd && !problems.leverage
    ? neutralNumbers(input, spec, hm, mark, rate?.venueHourly ?? 0, rate?.venueDayHourly, venueBook && hedgeBook && { venue: venueBook, hedge: hedgeBook }) : null;
  // Each step starts at its top: the settings run long, and Review was left scrolled down after them.
  useEffect(() => {
    window.scrollTo({ top: 0 });
  }, [current]);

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

  if (venues.data && !pairable.length) {
    return (
      <div className="page-in py-8">
        <PageHead title="Delta Neutral Needs Two Venues">
          A pair holds one leg on {names.a} and the opposite leg on another venue. No other venue that can hold a leg is open here yet{venueSupports(venue, 'neutral') ? '' : `, and ${names.a} cannot hold one either`}.
        </PageHead>
      </div>
    );
  }

  return (
    <Steps name="Delta Neutral" steps={STEPS} current={current} reachable={reachable} onStep={setStep}>
      <div className={cx(current !== SETTINGS && current !== MARKET && 'max-w-[60rem]')}>
        {current === MARKET && (
          <MarketStep
            names={names} pairable={pairable} hedgeVenue={hedgeVenue} linked={linked}
            onVenue={(id) => { setHedgeVenue(id); set({ sym: null, bias: null }); }}
            rates={rates.data} loading={rates.isLoading || !hedgeVenue} sym={draft.sym} blocked={blocked}
            onPick={(r) => { set({ sym: r.sym, bias: r.best, leverage: Math.min(draft.leverage, r.hedge?.maxLeverage ?? NEUTRAL_RULES.maxLeverage, specs[r.sym]?.maxLeverage ?? NEUTRAL_RULES.maxLeverage) }); setStep(HEDGE); }}
          />
        )}
        {current === HEDGE && hv && (
          <HedgeStep v={hv} names={names} connected={hedgeReady} account={hedgeAccount.data} onReady={() => void venues.refetch()} next={() => setStep(SETTINGS)} />
        )}
        {current === SETTINGS && rate && (
          <SettingsStep draft={draft} set={set} rate={rate} problems={problems} n={n} books={Boolean(venueBook && hedgeBook)} balance={balance} hedgeFree={hedgeFree} names={names}
            maxLev={Math.min(NEUTRAL_RULES.maxLeverage, spec?.maxLeverage ?? NEUTRAL_RULES.maxLeverage, hm?.maxLeverage ?? NEUTRAL_RULES.maxLeverage)}
            px={(v) => fmtPrice(v, spec)} ok={ok} next={() => setStep(REVIEW)} changeMarket={() => setStep(MARKET)} />
        )}
        {current === REVIEW && input && n && (
          <ReviewStep input={input} n={n} names={names} px={(v) => fmtPrice(v, spec)} busy={busy} error={error} onPlace={place} onEdit={() => setStep(SETTINGS)} />
        )}
        {current === REVIEW && !n && <Skeleton className="h-64" />}
      </div>
    </Steps>
  );
}

/** The two venues, then every market's funding on both, the better pair first. */
function MarketStep({ names, pairable, hedgeVenue, linked, onVenue, rates, loading, sym, blocked, onPick }: {
  names: Names; pairable: VenueView[]; hedgeVenue: VenueId | null; linked: (id: VenueId) => boolean; onVenue: (id: VenueId) => void;
  rates?: NeutralRate[]; loading: boolean; sym: MarketSym | null; blocked: (s: MarketSym) => string | null; onPick: (r: NeutralRate) => void;
}) {
  const best = (r: NeutralRate) => (r.best && (dayOf(r, r.best) ?? nowOf(r, r.best))) ?? -Infinity;
  const rows = [...(rates ?? [])].sort((a, b) => best(b) - best(a));
  const { a, b } = names;
  return (
    <div>
      <PageHead title="Funding Gap">
        Delta Neutral holds the same market long on one venue and short on the other, so the price cancels out and the gap between their funding rates is what it earns. Pick both venues, then a market: the side shown is the one that earned it over the last 24 hours.
      </PageHead>
      <div className="mt-6 grid gap-x-4 gap-y-5 xl:grid-cols-2">
        <Choices legend="Venue" note="One leg trades here, from your account." plain><VenueRow /></Choices>
        <Choices legend="Other Venue" note={hedgeVenue && (linked(hedgeVenue) ? `Your account on ${b} is connected.` : `No account on ${b} yet. The next step connects one.`)}>
          {pairable.map((v) => <Chip key={v.id} type="radio" name="hedge-venue" checked={hedgeVenue === v.id} onChange={() => onVenue(v.id)}>{v.name}</Chip>)}
        </Choices>
      </div>
      <div className="mt-6 overflow-x-auto rounded-sm border border-line-2">
        {/* On a phone: the pair on two lines and the rate now under the average, so the button that picks it is on the screen. */}
        <table className="w-full text-[13px]">
          <thead>
            <tr className="label h-8 border-b border-line text-left [&>th]:px-2 sm:[&>th]:px-3 [&>th]:font-normal">
              <th>Market</th><th className="!text-right max-sm:hidden" title={`${a}'s funding, as a yearly rate. Positive: longs pay shorts.`}>{a} / yr</th>
              <th className="!text-right max-sm:hidden" title={`${b}'s funding, as a yearly rate. Positive: longs pay shorts.`}>{b} / yr</th><th>Pair</th>
              <th className="!text-right max-sm:hidden" title="What that side earns at the rates now, as a yearly rate">Now / yr</th><th className="!text-right" title="What that side averaged over the last 24 hours, as a yearly rate">24h Avg / yr</th><th />
            </tr>
          </thead>
          <tbody className="num">
            {loading && <tr><td colSpan={7} className="p-3"><Skeleton className="h-24" /></td></tr>}
            {!loading && rows.length === 0 && <tr><td colSpan={7} className="p-3 font-sans text-fg-3">No market is listed on both venues yet.</td></tr>}
            {rows.map((r) => {
              // The smallest pair there is, against both books: one too thin even for that cannot be started.
              const thin = r.best && r.hedge ? thinBook({ sym: r.sym, bias: r.best }, NEUTRAL_MIN_CHUNK_USD, { name: a, room: r.venueRoomUsd }, { name: b, room: r.hedge.roomUsd }) : null;
              const why = blocked(r.sym) ?? (!r.hedge ? `not on ${b}` : r.venueHourly == null ? `no ${a} price yet` : thin ? 'book too thin' : null);
              const [now, day] = r.best ? [nowOf(r, r.best), dayOf(r, r.best)] : [null, null];
              return (
                <tr key={r.sym} className={cx('border-t border-line [&>td]:px-2 [&>td]:py-2 sm:[&>td]:px-3', sym === r.sym && 'bg-raised', why && 'text-fg-3')}>
                  <td className="font-sans font-semibold">{r.sym}</td>
                  <td className="text-right max-sm:hidden">{pct(r.venueHourly != null ? r.venueHourly * 8760 * 100 : null, 2)}</td>
                  <td className="text-right max-sm:hidden">{pct(r.hedgeHourly != null ? r.hedgeHourly * 8760 * 100 : null, 2)}</td>
                  <td className="font-sans text-fg-2">{r.best ? <>{a} <span className={r.best === 'long' ? 'text-bid-fg' : 'text-ask-fg'}>{r.best}</span>, <br className="sm:hidden" />{b} {other(r.best)}</> : '-'}</td>
                  <td className="text-right max-sm:hidden">{pct(now)}</td>
                  <td className={cx('text-right font-medium', day != null && day > 0 && !why && 'text-bid-fg')}>{pct(day)}<span className="block text-[12px] font-normal text-fg-3 sm:hidden">now {pct(now)}</span></td>
                  <td className="text-right font-sans">
                    {why ? <span className="text-[12px] max-sm:block max-sm:whitespace-normal max-sm:leading-tight" title={thin ? `${thin}.` : undefined}>{why}</span> : <Button size="xs" variant={sym === r.sym ? 'primary' : 'ghost'} onClick={() => onPick(r)}>Pick</Button>}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p className="mt-3 text-[13px] text-fg-3">Rates move every hour, and each venue pays them on its own schedule: they are shown here as yearly rates so they compare. A pair is only worth it while the gap stays, and a wide one often lasts only an hour or two: Flume waits until it reaches your entry rate both now and on average over the last 24 hours, and closes once it stays under your exit rate for {NEUTRAL_RULES.exitConfirmMin} minutes.</p>
    </div>
  );
}

/** The other leg's account: that venue's own key (or paper account), the same trade-only promise as every key. */
function HedgeStep({ v, names, connected, account, onReady, next }: { v: VenueView; names: Names; connected: boolean; account?: VenueAccountInfo; onReady: () => void; next: () => void }) {
  return (
    <div>
      <PageHead title={`The ${v.name} Leg`}>The other leg trades on {v.name}, from your own account there, through a key that can place and cancel orders but never withdraw or transfer.</PageHead>
      <div className="mt-6 grid gap-4">
        {connected ? (
          <>
            <Panel title="Connected" aside={<Tag tone="bid">{v.name}</Tag>}>
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 p-4 text-[14px] [&_dd]:truncate">
                <Line k="Account" v={v.paper ? `Paper account on ${v.name}` : `${names.hedge} account`} />
                <Line k="Balance" v={account?.balanceUsd != null ? money(account.balanceUsd, 2) : '-'} />
                <Line k="Free for a new leg" v={account?.availableUsd != null ? money(account.availableUsd, 2) : '-'} />
              </dl>
            </Panel>
            <div><Button size="lg" onClick={next}>Continue</Button></div>
          </>
        ) : (
          <VenueConnect v={v} done={onReady} />
        )}
      </div>
    </div>
  );
}

function SettingsStep({ draft, set, rate, problems, n, books, balance, hedgeFree, names, maxLev, px, ok, next, changeMarket }: {
  draft: Draft; set: (p: Partial<Draft>) => void; rate: NeutralRate; problems: Partial<Record<PlanField, string>>; n: ReturnType<typeof neutralNumbers> | null;
  /** Both venues' order books are in, so the slippage is known, or known to be past what they show. */
  books: boolean; balance: number | null; hedgeFree: number | null; names: Names; maxLev: number; px: (v: number) => string; ok: boolean; next: () => void; changeMarket: () => void;
}) {
  const room = balance != null && hedgeFree != null ? Math.min(balance, hedgeFree) : balance ?? hedgeFree;
  const marginNum = parse(draft.margin);
  const hedgeName = names.hedge;
  const now = draft.entryMode === 'now';
  const chunks = n ? neutralChunks(n.notionalUsd) : NEUTRAL_RULES.chunks;
  const spread = minutesOf(draft.entryMinutes);
  return (
    <div className="@container">
      <PageHead title="Size and Risk">Each leg takes this margin on its own venue, at the same leverage, so both hold the same size. Each venue margins its leg alone: a big move that helps one leg can still liquidate the other, so leverage stays low and the pair closes well before either.</PageHead>
      <div className="mt-6 grid gap-4 @4xl:grid-cols-[minmax(0,1fr)_19rem] @4xl:items-start">
        <Panel title="Settings" aside={<span className="num font-medium">{draft.sym}</span>}>
          <div className="grid gap-x-5 gap-y-5 p-4 @2xl:grid-cols-2">
            <div className="min-w-0 @2xl:col-span-2">
              <p className="mb-2 text-[13px] font-medium">Market</p>
              <div className="flex flex-wrap items-center gap-2.5">
                <span className="text-[16px] font-semibold">{draft.sym}</span>
                {rate.venueMark != null && <span className="num text-[14px] text-fg-2">{px(rate.venueMark)}</span>}
                <Button size="xs" variant="ghost" onClick={changeMarket}>Change</Button>
              </div>
              {(problems.sym || problems.hedge) && <p className="mt-2 text-[13px] text-ask-fg">{problems.sym ?? problems.hedge}</p>}
            </div>

            <Choices legend="Sides" note="Short on the venue where funding is higher. Flume picked the side that earned more over the last 24 hours, shown as a yearly rate." wide plain>
              {/* Two venues and a rate each: too long to share a line until the form has two columns. */}
              <div className={cx(SEG, '@max-2xl:h-auto @max-2xl:flex-col @max-2xl:[&>label]:h-9 @max-2xl:[&>label]:border-l-0 @max-2xl:[&>label+label]:border-t')}>
                {(['long', 'short'] as const).map((b) => (
                  <Chip key={b} type="radio" name="bias" checked={draft.bias === b} onChange={() => set({ bias: b })}>
                    {names.a} {b}, {names.b} {other(b)} <span className="num ml-1 text-fg-3">{pct(dayOf(rate, b) ?? nowOf(rate, b))}</span>
                  </Chip>
                ))}
              </div>
            </Choices>

            <Row id="margin" label="Margin per Leg" note={`Taken on ${names.a} and on ${hedgeName} each. ${balance != null ? `${money(balance, 2)} free on ${names.a}` : ''}${hedgeFree != null ? `, ${money(hedgeFree, 2)} on ${hedgeName}` : ''}.`} error={draft.margin.trim() ? problems.marginUsd : undefined}>
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
                <Money id="margin" value={draft.margin} invalid={!!draft.margin.trim() && !!problems.marginUsd} onChange={(margin) => set({ margin })} />
                <div role="group" aria-label="Margin as a share of what is free on both" className={SEG}>
                  {[0.1, 0.25, 0.5].map((f) => {
                    const v = room != null ? Math.floor(room * f * 100) / 100 : NaN;
                    return <Chip key={f} type="radio" name="margin-share" checked={marginNum === v} disabled={!(v >= PLAN_RULES.minMarginUsd)} onChange={() => set({ margin: String(v) })}>{f * 100}%</Chip>;
                  })}
                </div>
              </div>
            </Row>
            <Row id="leverage" label="Leverage" value={`${draft.leverage}x`} tone={levTone(draft.leverage)} note={`Up to ${maxLev}x. Each leg is ${n ? money(n.notionalUsd, 2) : 'margin times leverage'}.`} error={problems.leverage}>
              <Slider id="leverage" min={1} max={maxLev} step={1} value={draft.leverage} unit="x" tone={levTone(draft.leverage)} ticks={Array.from({ length: maxLev }, (_, i) => i + 1)} onChange={(leverage) => set({ leverage })} />
            </Row>

            <Choices legend="Entry" note={now ? 'Enters both legs straight away, whatever funding pays, and holds them until its time, its stop loss or Close.' : `Waits until the pair earns the entry rate; closes once it earns under the exit rate for ${NEUTRAL_RULES.exitConfirmMin} minutes.`} wide>
              <Chip type="radio" name="entry-mode" checked={!now} onChange={() => set({ entryMode: 'funding' })}>Funding</Chip>
              <Chip type="radio" name="entry-mode" checked={now} onChange={() => set({ entryMode: 'now' })}>Now</Chip>
            </Choices>
            {!now && (
              <>
                <Row id="min-apr" label="Enter At" note="Flume waits until the pair earns at least this both now and on average over the last 24 hours. A yearly share of one leg." error={problems.minAprPct}>
                  <PctChoices name="min-apr" value={draft.minApr} presets={[10, 15, 25, 50]} invalid={!!problems.minAprPct} onChange={(minApr) => set({ minApr })} />
                </Row>
                <Row id="exit-apr" label="Exit Under" note={`Closes both legs once the pair earns less than this for ${NEUTRAL_RULES.exitConfirmMin} minutes.`} error={problems.exitAprPct}>
                  <PctChoices name="exit-apr" value={draft.exitApr} presets={[0, 5, 10]} invalid={!!problems.exitAprPct} onChange={(exitApr) => set({ exitApr })} />
                </Row>
              </>
            )}
            <Row id="entry-minutes" label="Spread Entry Over" value={spread != null && Number.isFinite(spread) ? `${spread} min` : undefined} note={spread ? `${chunks} chunk${chunks === 1 ? '' : 's'}, each hedged at once, evenly apart over ${spread} minutes.` : `Empty: ${chunks} chunk${chunks === 1 ? '' : 's'}, ${NEUTRAL_RULES.chunkGapSec} s apart. Up to 1,440 minutes.`} error={entryBad(draft.entryMinutes) ? 'Between 0 and 1,440 minutes (a day).' : undefined}>
              <div className="relative min-w-0">
                <input id="entry-minutes" type="number" inputMode="numeric" min={0} max={1440} step={1} value={draft.entryMinutes} placeholder="Quick" aria-invalid={entryBad(draft.entryMinutes) || undefined} onChange={(e) => set({ entryMinutes: e.target.value })} className={cx(INPUT, 'num pr-12', entryBad(draft.entryMinutes) && 'border-ask')} />
                <span aria-hidden className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-[13px] text-fg-3">min</span>
              </div>
            </Row>
            <Row id="loss-limit" label="Stop Loss" tone="ask" value={marginNum > 0 && parse(draft.lossLimit) > 0 ? `-${money((marginNum * parse(draft.lossLimit)) / 100, 2)}` : undefined} note="Of one leg's margin: both legs' prices, fees and funding together." error={problems.lossLimitPct}>
              <PctChoices
                name="loss-limit" tone="ask" value={draft.lossLimit} presets={[10, 20, ...NEUTRAL_LOSS_PRESETS]} invalid={!!problems.lossLimitPct} onChange={(lossLimit) => set({ lossLimit })}
                off={(p) => (p > NEUTRAL_RULES.maxLossLimitPct ? `Above the ${NEUTRAL_RULES.maxLossLimitPct}% most a pair may lose` : null)}
              />
            </Row>
            <Choices legend="Runs For" note="When it runs out, Flume closes both legs." error={problems.expiryHours}>
              {SESSIONS.map((h) => <Chip key={h} type="radio" name="session" checked={draft.expiryHours === h} onChange={() => set({ expiryHours: h })}>{hours(h)}</Chip>)}
            </Choices>
            <ScheduleFields value={draft} error={problems.startAt} onChange={set} />
          </div>
        </Panel>
        <Summary n={n} books={books} px={px} names={names}>
          <Button size="lg" className="w-full" onClick={next} disabled={!ok}>Review</Button>
        </Summary>
      </div>
    </div>
  );
}

/** Percent presets beside a box; `off` names why a preset cannot be picked (it stays shown, greyed). */
function PctChoices({ name, value, presets, invalid, tone, onChange, off }: { name: string; value: string; presets: number[]; invalid: boolean; tone?: Tone; onChange: (v: string) => void; off?: (p: number) => string | null }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_6.5rem] gap-2">
      <div role="group" aria-label={`${name} presets`} className={SEG}>
        {presets.map((p) => {
          const why = off?.(p) ?? null;
          return <Chip key={p} type="radio" name={name} tone={tone} checked={parse(value) === p} disabled={why != null} onChange={() => onChange(String(p))}><span title={why ?? undefined}>{p}%</span></Chip>;
        })}
      </div>
      <div className="relative">
        <input id={name} inputMode="decimal" className={cx(INPUT, 'num pr-7', invalid && 'border-ask')} value={value} onChange={(e) => onChange(e.target.value)} aria-invalid={invalid} />
        <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[13px] text-fg-3">%</span>
      </div>
    </div>
  );
}

function Summary({ n, books, px, names, children }: { n: ReturnType<typeof neutralNumbers> | null; books: boolean; px: (v: number) => string; names: Names; children?: ReactNode }) {
  return (
    <Panel title="The Pair" icon={<ScalesIcon size={14} />}>
      <div className="p-4 text-[13px]">
        {n ? (
          <dl className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-3 gap-y-1">
            <Line k="Each leg" v={`${n.size} (${money(n.notionalUsd, 2)})`} />
            <Line k="Earns now" v={`${pct(n.aprPct)} a year`} tone={n.aprPct > 0 ? 'text-bid-fg' : 'text-ask-fg'} />
            <Line k="Last 24 h average" v={n.dayAprPct == null ? '-' : `${pct(n.dayAprPct)} a year`} tone={n.dayAprPct == null ? undefined : n.dayAprPct > 0 ? 'text-bid-fg' : 'text-ask-fg'} />
            <Line k={n.dayAprPct == null ? 'Per day now' : 'Per day at that average'} v={`${n.carryDayUsd >= 0 ? '+' : '-'}${money(Math.abs(n.carryDayUsd), 2)}`} />
            <Line k="Fees in and out" v={`-${money(n.feesUsd, 2)}`} />
            <Line k="Slippage in and out" v={!books ? '-' : n.slipUsd == null ? 'beyond the book shown' : `-${money(n.slipUsd, 2)}`} />
            <Line k={n.slipUsd == null ? 'Fees paid back in' : 'Both paid back in'} v={n.breakEvenHours == null ? 'never at this rate' : n.breakEvenHours < 48 ? `${n.breakEvenHours.toFixed(1)} h` : `${(n.breakEvenHours / 24).toFixed(1)} d`} />
            <Line k="Band" v={`${px(n.bandDown)} – ${px(n.bandUp)}`} />
            <Line k={`Liquidation, ${names.a}`} v={px(n.venueLiq)} />
            <Line k={`Liquidation, ${names.hedge}`} v={px(n.hedgeLiq)} />
            <Line k="Stop loss" v={`-${money(n.lossUsd, 2)}`} tone="text-ask-fg" />
          </dl>
        ) : <p className="text-fg-3">Set the margin and leverage to see the pair.</p>}
        <p className="mt-3 text-[12px] leading-snug text-fg-3">Funding is paid at each venue&apos;s rate as it changes: the yearly figures are what it was, not a promise. Slippage is read from both order books as they are now. The band rests as stops on both venues at the same prices, so the pair closes together even with Flume offline.</p>
        {children && <div className="mt-3">{children}</div>}
      </div>
    </Panel>
  );
}

function ReviewStep({ input, n, names, px, busy, error, onPlace, onEdit }: { input: NeutralInput; n: ReturnType<typeof neutralNumbers>; names: Names; px: (v: number) => string; busy: boolean; error: string | null; onPlace: () => void; onEdit: () => void }) {
  const hedgeName = names.hedge;
  const now = input.entryMode === 'now';
  const chunks = neutralChunks(n.notionalUsd);
  const how = chunks === 1 ? 'at once, hedged straight away' : `in ${chunks} chunks${input.entryMinutes ? ` over ${input.entryMinutes} min` : ''}, each hedged at once`;
  const rows: [string, ReactNode][] = [
    ['Market', input.sym],
    ['Legs', <>{names.a} <b className={input.bias === 'long' ? 'text-bid-fg' : 'text-ask-fg'}>{input.bias}</b>, {hedgeName} <b className={input.bias === 'long' ? 'text-ask-fg' : 'text-bid-fg'}>{other(input.bias)}</b></>],
    ['Each Leg', `${n.size} ${input.sym}, ${money(n.notionalUsd, 2)}, ${money(input.marginUsd, 2)} margin at ${input.leverage}x`],
    ['Enters', now ? `${input.startAt != null ? 'at the start' : 'now'}, whatever funding pays (${pct(n.aprPct)} a year now), ${how}` : `once the pair earns ${input.minAprPct}% a year both now (${pct(n.aprPct)}) and on average over the last 24 hours (${pct(n.dayAprPct)}), ${how}`],
    ['Exits', now ? `a loss of ${money(n.lossUsd, 2)}, the band, Close, or after ${hours(input.expiryHours)}` : `under ${input.exitAprPct}% a year for ${NEUTRAL_RULES.exitConfirmMin} min, a loss of ${money(n.lossUsd, 2)}, the band, or after ${hours(input.expiryHours)}`],
    ['Band', `${px(n.bandDown)} – ${px(n.bandUp)}, resting as stops on both venues`],
    ['Starts', `${startWords(input) || 'Now'}${input.repeatDaily ? ', then daily' : ''}`],
  ];
  return (
    <div>
      <PageHead title="Review and Start">Flume holds both legs equal, hedging every {names.a} fill on {hedgeName} at once. If a hedge fails five times in a row it closes both legs rather than stay one-sided.</PageHead>
      <dl className="mt-6 divide-y divide-line rounded-sm border border-line-2">
        {rows.map(([k, v]) => (
          <div key={k} className="grid gap-1 px-4 py-2.5 text-[14px] sm:grid-cols-[9rem_1fr]">
            <dt className="text-fg-3">{k}</dt>
            <dd className="num">{v}</dd>
          </div>
        ))}
      </dl>
      {error && <div className="mt-4"><Notice tone="ask">{error}</Notice></div>}
      <div className="mt-6 flex gap-2">
        <Button size="lg" onClick={onPlace} disabled={busy}>{busy ? (input.startAt != null ? 'Scheduling' : 'Starting') : `${input.startAt != null ? 'Schedule' : 'Start'} Delta Neutral`}</Button>
        <Button size="lg" variant="ghost" onClick={onEdit}>Edit</Button>
      </div>
    </div>
  );
}
