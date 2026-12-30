'use client';

import { ArrowsLeftRightIcon, CaretDownIcon, CrosshairIcon, DropIcon, HourglassIcon, PlusIcon, ScalesIcon, type Icon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import Link from 'next/link';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { DEFAULT_VENUE, venueSupports, type PlanView, type TradeMode } from '@monday/core';
import { Tag, cx } from './ui';
import { api } from '@/lib/api';
import { useAppConfig, useMe } from '@/lib/wallet';

/**
 * The ways Flume trades for you, once a page of their own (Setup), now started from the terminal: the navbar's Agentic
 * menu, a New menu in the Agent panel, and the same modes as compact cards wherever nothing runs yet. Each can run
 * beside the others.
 */
function useModes() {
  const me = useMe().data;
  // Off on real funds until the operator turns plans on: the entries say so rather than lead to a form that is refused.
  const cfg = useAppConfig().data;
  const plansOff = cfg?.plansLive === false;
  const neutralOff = cfg?.neutralLive === false;
  const plans = useQuery({ queryKey: ['plans'], queryFn: () => api<PlanView[]>('/plans'), enabled: Boolean(me?.hasKey), refetchInterval: 10_000 });
  const running = (kind: PlanView['input']['kind']) => (plans.data ?? []).filter((p) => p.status !== 'done' && p.input.kind === kind).length;
  const quoting = me?.status === 'quoting';
  const maker = Boolean(me?.policy || me?.policyPending);
  const modes = [
    {
      id: 'maker', icon: ArrowsLeftRightIcon, title: 'Market Maker', href: maker ? '/app/policy' : '/app/onboarding',
      text: 'Quotes both sides and earns the spread, inside limits your wallet signs.', running: quoting ? 1 : 0, off: false,
    },
    {
      id: 'trade', icon: CrosshairIcon, title: 'Agentic Trade', href: '/app/setup/trade',
      text: 'Your long or short bias, scalped with D1 and H4 until your stop or target.', running: running('trade'), off: plansOff,
    },
    {
      id: 'twap', icon: HourglassIcon, title: 'TWAP', href: '/app/setup/twap',
      text: 'Builds a position in slices, as maker orders where it can.', running: running('twap'), off: plansOff,
    },
    {
      id: 'neutral', icon: ScalesIcon, title: 'Delta Neutral', href: '/app/setup/neutral',
      text: 'Long on one venue, short on another of your venues: earns the funding gap between them.', running: running('neutral'), off: neutralOff,
    },
    {
      id: 'liquidity', icon: DropIcon, title: 'Liquidity Bot', href: '/app/setup/liquidity',
      text: 'Post-only orders on both sides of one market, refilled as they fill, inside a position cap, in cycles.', running: running('liquidity'), off: plansOff,
    },
  ];
  // Without a key every mode starts on the Venues page, where the venue's key is added.
  const venue = me?.venue ?? DEFAULT_VENUE;
  if (me && !me.hasKey) for (const m of modes) m.href = '/app/account/venues';
  // Only the modes the venue carries (GMX has no book to make markets on, nor to rest a Liquidity Bot's orders on).
  return modes.filter((m) => venueSupports(venue, (m.id === 'liquidity' ? 'maker' : m.id) as TradeMode));
}

type Mode = ReturnType<typeof useModes>[number];

function Status({ m }: { m: Mode }) {
  if (m.off) return <Tag>Not live yet</Tag>;
  if (!m.running) return null;
  return <Tag tone={m.id === 'maker' ? 'bid' : 'accent'}>{m.id === 'maker' ? 'Running' : `${m.running} running`}</Tag>;
}

/**
 * A menu under its button, as a <details>: it closes on a click elsewhere, on Escape, and when one of its links (or a
 * row marked data-close) is picked. Its rows mount only while it is open, so a closed menu asks the server nothing.
 * `menuClassName` gives the menu its side and its width.
 */
export function Dropdown({ summary, current, className, summaryClassName, menuClassName, children }: { summary: ReactNode; current?: boolean; className?: string; summaryClassName?: string; menuClassName?: string; children: ReactNode }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const close = (e: PointerEvent) => {
      if (menu.current?.open && !menu.current.contains(e.target as Node)) menu.current.open = false;
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, []);
  const shut = () => {
    if (menu.current) menu.current.open = false;
  };
  return (
    <details ref={menu} className={className} onToggle={(e) => setOpen(e.currentTarget.open)} onKeyDown={(e) => e.key === 'Escape' && shut()} onClick={(e) => (e.target as HTMLElement).closest('a,[data-close]') && shut()}>
      <summary aria-current={current ? 'page' : undefined} className={cx('flex cursor-pointer list-none items-center [&::-webkit-details-marker]:hidden', summaryClassName)}>{summary}</summary>
      {open && <div className={cx('absolute top-full z-40 mt-1 max-w-[calc(100vw-1rem)] rounded-sm border border-line-2 bg-raised py-1 shadow-lg', menuClassName)}>{children}</div>}
    </details>
  );
}

/** The New button in the Agent panel: a menu of the modes, the running count beside each. */
export function NewMenu({ className }: { className?: string }) {
  return (
    <Dropdown
      className={cx('relative', className)} menuClassName="right-0 w-[19rem]"
      summaryClassName="h-7 gap-1.5 rounded-sm bg-accent px-2.5 text-[13px] font-medium text-accent-fg hover:brightness-110"
      summary={<><PlusIcon size={12} weight="bold" />New<CaretDownIcon size={11} weight="bold" /></>}
    >
      <ModeCards />
    </Dropdown>
  );
}

export interface MenuItem { icon: Icon; title: string; text: string; href: string; off?: boolean }

/** One row of a menu: an icon, what it opens, and a line on what that is. `tag` sits beside the title. */
export function MenuRow({ m, tag }: { m: MenuItem; tag?: ReactNode }) {
  const body = (
    <>
      <span className="mt-0.5 grid size-7 flex-none place-items-center rounded-full bg-raised-2 text-accent shadow-[inset_0_0_0_1px_var(--line-2)]"><m.icon size={14} /></span>
      <span className="min-w-0 flex-1">
        <span className="flex items-center justify-between gap-2 text-[13px] font-semibold text-fg">{m.title}{tag}</span>
        <span className="mt-0.5 block text-[12px] leading-snug text-fg-2">{m.text}</span>
      </span>
    </>
  );
  return m.off
    ? <span aria-disabled className="flex gap-2.5 px-3 py-2 opacity-50">{body}</span>
    : <Link href={m.href} className="flex gap-2.5 px-3 py-2 hover:bg-raised-2">{body}</Link>;
}

/** Where nothing runs yet: the modes as a short list (the agent column) or side by side (the Plans tab). */
export function ModeCards({ layout = 'list' }: { layout?: 'list' | 'row' }) {
  const modes = useModes();
  return (
    <div className={cx('grid gap-px', layout === 'row' && 'md:grid-cols-3')}>
      {modes.map((m) => <MenuRow key={m.id} m={m} tag={<Status m={m} />} />)}
    </div>
  );
}
