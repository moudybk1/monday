'use client';

// When a plan starts: at once, at a time within the next week (the user's own clock) or, for a TWAP, at a price, and
// whether it is scheduled again each day. Every kind has it (Agentic Trade, TWAP, Liquidity Bot and Delta Neutral);
// planProblems checks the time.

import { PLAN_RULES, conditionsText, type MarketSpec, type PlanInput } from '@monday/core';
import type { ReactNode } from 'react';
import { ago, fmtPrice, fmtWhen } from '@/lib/format';
import { Chip, Choices, Row } from './policy-form';
import { INPUT, cx } from './ui';

export interface Schedule {
  start: 'now' | 'time' | 'price';
  /** As the date field writes it, in the user's own time zone. */
  startAt: string;
  repeatDaily: boolean;
}
export const START_NOW: Schedule = { start: 'now', startAt: '', repeatDaily: false };

const START_LABEL: Record<Schedule['start'], string> = { now: 'Now', time: 'At a Time', price: 'At a Price' };
/** A moment as a datetime-local field writes it: the user's own clock, without its zone. */
const fieldTime = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
/** The next full hour that is at least five minutes away. */
const nextHour = () => new Date(Date.now() + 65 * 60_000).setMinutes(0, 0, 0);

/** The start time and the repeat as a plan's body takes them. A time left empty is NaN, for planProblems to name. */
export const scheduleOf = (s: Schedule) => ({ ...(s.start === 'time' && { startAt: new Date(s.startAt).getTime() }), ...(s.repeatDaily && { repeatDaily: true }) });

/** What a plan starts at, in words: its time, its price, its conditions. Empty for one that starts at once. */
export const startWords = (i: PlanInput, spec?: MarketSpec) => {
  const when = i.kind === 'twap' ? i.startWhen?.filter((c) => Number.isFinite(c.value)) : undefined;
  return [
    i.startAt != null && Number.isFinite(i.startAt) && fmtWhen(i.startAt),
    i.kind === 'twap' && i.startPrice != null && i.startPrice > 0 && `at ${fmtPrice(i.startPrice, spec)}`,
    when?.length && `when ${conditionsText(when)}`,
  ].filter(Boolean).join(', ');
};

/** The fields. `price` is the start price's own field, for a kind that can wait for one. */
export function ScheduleFields({ value: s, error, onChange, price }: { value: Schedule; error?: string; onChange: (p: Partial<Schedule>) => void; price?: ReactNode }) {
  const at = scheduleOf(s).startAt;
  const now = Date.now();
  const wide = s.start !== 'now';
  return (
    <>
      <Choices legend="Start" note={s.start === 'now' ? 'It goes to work as soon as you start it.' : 'Flume waits on its server, so you can close this tab. The margin is set aside until it starts.'}>
        {(price ? (['now', 'time', 'price'] as const) : (['now', 'time'] as const)).map((x) => (
          <Chip key={x} type="radio" name="start" checked={s.start === x} onChange={() => onChange({ start: x, ...(x === 'time' && !s.startAt && { startAt: fieldTime(nextHour()) }) })}>{START_LABEL[x]}</Chip>
        ))}
      </Choices>
      {s.start === 'time' && (
        <Row id="start-at" label="Start Time" value={at != null && at > now ? `in ${ago(now, at)}` : undefined} note={`Your time, ${Intl.DateTimeFormat().resolvedOptions().timeZone}. Up to ${PLAN_RULES.maxWaitDays} days ahead.`} error={error}>
          <input
            id="start-at" type="datetime-local" value={s.startAt} min={fieldTime(now)} max={fieldTime(now + PLAN_RULES.maxWaitDays * 86_400_000)} aria-invalid={!!error || undefined} aria-describedby="start-at-note"
            onChange={(e) => onChange({ startAt: e.target.value })} className={cx(INPUT, 'num', error && 'border-ask')}
          />
        </Row>
      )}
      {s.start === 'price' && price}
      <Choices legend="Repeat Daily" wide={wide} note={s.repeatDaily ? 'Once it ends on its own, the same plan is scheduled again 24 hours after it started. Stopping it ends that too.' : 'Off: it runs once.'}>
        <Chip type="radio" name="repeat-daily" checked={!s.repeatDaily} onChange={() => onChange({ repeatDaily: false })}>Off</Chip>
        <Chip type="radio" name="repeat-daily" checked={s.repeatDaily} onChange={() => onChange({ repeatDaily: true })}>On</Chip>
      </Choices>
    </>
  );
}
