'use client';

// When a plan starts: now, or at a time within the next week (UTC), and whether it is scheduled again each day. Every
// kind has it (Agentic Trade, TWAP, Liquidity Bot and Delta Neutral); planProblems checks the time.

import { cx, INPUT } from './ui';

/** A datetime-local value read as UTC, in epoch ms: null when empty, NaN when it is not a time. */
export function utcMsOf(v: string): number | null {
  if (!v.trim()) return null;
  const t = Date.parse(`${v.length === 16 ? `${v}:00` : v}Z`);
  return Number.isFinite(t) ? t : NaN;
}
/** Epoch ms as a datetime-local value, in UTC. */
export const utcInput = (ms: number) => new Date(ms).toISOString().slice(0, 16);
/** "19 Dec 14:00 UTC" (the date only when it is not today, UTC). */
export function utcText(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const time = d.toISOString().slice(11, 16);
  return d.toISOString().slice(0, 10) === new Date(now).toISOString().slice(0, 10)
    ? `${time} UTC`
    : `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' })} ${time} UTC`;
}

/** The scheduling fields as a plan's body takes them. */
export const scheduleOf = (startAt: string, repeatDaily: boolean) => {
  const ms = utcMsOf(startAt);
  return { ...(ms != null && { startAt: ms }), ...(repeatDaily && { repeatDaily: true }) };
};

const QUICK: [string, number][] = [['+1 h', 3_600_000], ['+4 h', 4 * 3_600_000], ['+1 d', 86_400_000]];

export function ScheduleFields({ startAt, repeatDaily, error, onChange, className }: {
  startAt: string; repeatDaily: boolean; error?: string; onChange: (p: { startAt?: string; repeatDaily?: boolean }) => void; className?: string;
}) {
  const ms = utcMsOf(startAt);
  const now = Date.now();
  const at = (plus: number) => utcInput(Math.ceil((now + plus) / 60_000) * 60_000);
  return (
    <fieldset className={cx('min-w-0', className)}>
      <legend className="mb-2 flex w-full items-baseline justify-between gap-3 text-[13px] font-medium">
        <span>Start</span>
        <span className="flex gap-2 font-normal">
          <button type="button" onClick={() => onChange({ startAt: '' })} className={cx('hover:underline', ms == null ? 'font-semibold text-accent' : 'text-accent')}>Now</button>
          {QUICK.map(([label, plus]) => <button key={label} type="button" onClick={() => onChange({ startAt: at(plus) })} className="num text-accent hover:underline">{label}</button>)}
        </span>
      </legend>
      <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2">
        <div className="relative min-w-0">
          <input
            id="start-at" type="datetime-local" aria-label="Start time, UTC" value={startAt} min={utcInput(now)} max={utcInput(now + 7 * 86_400_000)}
            aria-invalid={!!error || undefined} aria-describedby="start-at-note" onChange={(e) => onChange({ startAt: e.target.value })}
            className={cx(INPUT, 'num pr-12', error && 'border-ask')}
          />
          <span aria-hidden className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-[13px] text-fg-3">UTC</span>
        </div>
        <label className="flex h-9 items-center gap-2 whitespace-nowrap text-[13px]">
          <input type="checkbox" checked={repeatDaily} onChange={(e) => onChange({ repeatDaily: e.target.checked })} />
          Repeat daily
        </label>
      </div>
      <p id="start-at-note" className={cx('mt-2 text-[13px]', error ? 'text-ask-fg' : 'text-fg-3')}>
        {error ?? (
          <>
            {ms != null && Number.isFinite(ms)
              ? `Starts at ${utcText(ms, now)} (${new Date(ms).toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })} your time). Its margin and market are held for it until then.`
              : `Empty: starts at once. Times are UTC; it is ${utcText(now, now)} now.`}
            {repeatDaily && ' Once it ends on its own, the same plan is scheduled again 24 hours after it started.'}
          </>
        )}
      </p>
    </fieldset>
  );
}
