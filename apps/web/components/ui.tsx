import { CORE_MARKETS } from '@monday/core';
import Link from 'next/link';
import type { ComponentProps, ReactNode } from 'react';
import { at } from '@/lib/hosts';

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');
export { cx };

// Solais' buttons (2026-12-10): square, the bottom right corner cut, the larger sizes in upper case. The small terminal
// sizes keep Title Case so a dense row of controls stays the width it was.
const BTN = 'inline-flex shrink-0 items-center justify-center gap-1.5 rounded-sm font-medium whitespace-nowrap transition-[background-color,color,border-color,filter] duration-150 active:translate-y-px disabled:opacity-40 disabled:active:translate-y-0';
const VARIANT = {
  primary: 'bg-accent text-accent-fg not-disabled:hover:brightness-110',
  ghost: 'border border-line-2 text-fg not-disabled:hover:bg-raised-2',
  quiet: 'text-fg-2 not-disabled:hover:bg-raised not-disabled:hover:text-fg',
  danger: 'border border-ask/70 text-ask-fg not-disabled:hover:bg-ask-deep not-disabled:hover:text-white',
  /** On an accent surface: the page colours swapped, so the button still reads as the one thing to press. */
  inverse: 'bg-accent-fg text-accent not-disabled:hover:opacity-90',
} as const;
const SIZE = { xs: 'h-6 px-2 text-[13px]', sm: 'h-7 px-2.5 text-[13px]', md: 'h-9 px-3.5 text-[13px] uppercase tracking-[0.05em]', lg: 'h-11 px-5 text-[14px] uppercase tracking-[0.06em]' } as const;

type BtnProps = { variant?: keyof typeof VARIANT; size?: keyof typeof SIZE; className?: string; children: ReactNode };

export function Button({ variant = 'primary', size = 'md', className, ...p }: BtnProps & ComponentProps<'button'>) {
  return <button type="button" {...p} className={cx(BTN, VARIANT[variant], SIZE[size], className)} />;
}
export function ButtonLink({ variant = 'primary', size = 'md', className, ...p }: BtnProps & ComponentProps<typeof Link>) {
  return <Link {...p} className={cx(BTN, VARIANT[variant], SIZE[size], className)} />;
}

const TONE = {
  neutral: 'border-line-2 text-fg-2',
  accent: 'border-accent/45 bg-accent/12 text-accent',
  solid: 'border-transparent bg-fg text-canvas',
  bid: 'border-bid/50 bg-bid/10 text-bid-fg',
  ask: 'border-ask/55 bg-ask/12 text-ask-fg',
  warn: 'border-warn/50 text-warn',
} as const;

/** A state chip: small, medium weight, sentence case. It reads as an instrument readout, not a decoration. */
export function Tag({ tone = 'neutral', children, className }: { tone?: keyof typeof TONE; children: ReactNode; className?: string }) {
  return <span className={cx('inline-flex h-5 items-center rounded-sm border px-1.5 text-[12px] font-medium uppercase leading-none tracking-[0.04em] whitespace-nowrap', TONE[tone], className)}>{children}</span>;
}

/**
 * A section's tag, after Solais: an optional number in an outlined box, the words on a filled block, and two bars after
 * it. `tone` light puts dark words on the text colour instead of the brand colour.
 */
export function Kicker({ n, children, className, tone = 'accent' }: { n?: string; children: ReactNode; className?: string; tone?: 'accent' | 'light' }) {
  const fill = tone === 'accent' ? 'bg-accent text-accent-fg' : 'bg-fg text-canvas';
  const bar = tone === 'accent' ? 'bg-accent' : 'bg-fg';
  return (
    <span className={cx('inline-flex h-6 items-stretch gap-1 font-mono text-[12px] font-semibold uppercase leading-none tracking-[0.08em]', className)}>
      {n && <span className={cx('num grid min-w-6 place-items-center border px-1', tone === 'accent' ? 'border-accent/60 text-accent' : 'border-fg/50 text-fg')}>{n}</span>}
      <span className={cx('flex items-center px-2', fill)}>{children}</span>
      <span aria-hidden className="flex gap-[3px] py-1"><i className={cx('w-[3px]', bar)} /><i className={cx('w-[3px] opacity-45', bar)} /></span>
    </span>
  );
}

/**
 * A stacked title, after Solais: the first line flush, the second set in behind a rule, both in upper case (.display).
 * The rule is drawn, so a screen reader reads the two lines as one heading.
 */
export function Stacked({ a, b, as: H = 'h2', className }: { a: ReactNode; b: ReactNode; as?: 'h1' | 'h2' | 'h3'; className?: string }) {
  return (
    <H className={cx('display', className)}>
      <span className="block">{a}</span>
      <span className="block">{b}</span>
    </H>
  );
}

/** A row of thin bars, like a barcode on a printed card: Solais' sign-off in the corner of a card. */
export function Ticks({ n = 6, className }: { n?: number; className?: string }) {
  return <span aria-hidden className={cx('flex h-4 gap-[3px]', className)}>{Array.from({ length: n }, (_, i) => <i key={i} className="w-[2px] bg-current" />)}</span>;
}

/** A market in a table: a click opens it on the Terminal's chart and book. Plain text where nothing can open it. */
export function SymButton<S extends string>({ sym, onPick, className, children = sym }: { sym: S; onPick?: (s: S) => void; className?: string; children?: ReactNode }) {
  if (!onPick) return <span className={className}>{children}</span>;
  return <button type="button" onClick={() => onPick(sym)} title={`Show ${sym} on the chart`} className={cx('cursor-pointer underline-offset-2 hover:underline', className)}>{children}</button>;
}

/** A market's coin logo (public/coins, the same files the chart uses). One without a file hides instead of showing a broken image. */
export function CoinIcon({ sym, className }: { sym: string; className?: string }) {
  if (!(CORE_MARKETS as readonly string[]).includes(sym)) {
    return <span aria-hidden className={cx('grid size-4 flex-none place-items-center rounded-full bg-raised-2 text-[9px] font-semibold text-fg-2', className)}>{sym.replace(/^[0-9k]+/, '').charAt(0) || sym.charAt(0)}</span>;
  }
  return <img src={`/coins/${sym}.png`} alt="" className={cx('size-4 flex-none rounded-full', className)} onError={(e) => { e.currentTarget.style.visibility = 'hidden'; }} />;
}

// The Flume mark (flume-brand-identity v1.1, 2026-12-16): the dual-stream conduit, two concentric quarter arcs rising
// from a flat base into parallel channels, the outer stream in the text colour and the inner one in Electric Cyan. Flat,
// as the brand book asks: no glow, shadow or gradient on the mark. Paths from the kit's FlumeLogo.tsx.
export const FLUME_OUTER = 'M 4 112 A 100 100 0 0 1 104 12 L 172 12 L 159.2 32 L 104 32 A 80 80 0 0 0 24 112 Z';
export const FLUME_INNER = 'M 34 112 A 70 70 0 0 1 104 42 L 152.8 42 L 140.0 62 L 104 62 A 50 50 0 0 0 54 112 Z';
/** The FLUME wordmark, in its own 348 x 60 box. Always drawn, never set as text. */
export const FLUME_WORD = [
  'M 0 60 L 0 13 Q 0 0 13 0 L 56 0 L 49.5 11.5 L 14.5 11.5 Q 11.5 11.5 11.5 14.5 L 11.5 25 L 47.5 25 L 41 36.5 L 11.5 36.5 L 11.5 60 Z',
  'M 68 0 L 79.5 0 L 79.5 45.5 Q 79.5 48.5 82.5 48.5 L 122 48.5 L 122 60 L 81 60 Q 68 60 68 47 Z',
  'M 134 0 L 145.5 0 L 145.5 44.5 Q 145.5 48.5 149.5 48.5 L 178.5 48.5 Q 182.5 48.5 182.5 44.5 L 182.5 0 L 194 0 L 194 46 Q 194 60 180 60 L 148 60 Q 134 60 134 46 Z',
  'M 208 60 L 208 0 L 220.5 0 L 243 35.5 L 265.5 0 L 278 0 L 278 60 L 266.5 60 L 266.5 19.5 L 246.5 50.5 L 239.5 50.5 L 219.5 19.5 L 219.5 60 Z',
  'M 292 47 L 292 13 Q 292 0 305 0 L 348 0 L 348 11.5 L 306.5 11.5 Q 303.5 11.5 303.5 14.5 L 303.5 24.25 L 342 24.25 L 342 35.75 L 303.5 35.75 L 303.5 45.5 Q 303.5 48.5 306.5 48.5 L 348 48.5 L 348 60 L 305 60 Q 292 60 292 47 Z',
].join(' ');

/** The icon alone, `size` pixels tall, cropped to the mark (168 x 100 units). */
export function Mark({ size = 20, className }: { size?: number; className?: string }) {
  return (
    <svg height={size} width={(size * 168) / 100} viewBox="4 12 168 100" className={className} aria-hidden>
      <path d={FLUME_OUTER} fill="var(--fg)" />
      <path d={FLUME_INNER} fill="var(--accent)" />
    </svg>
  );
}

/**
 * The horizontal lockup from the kit (icon at 0.84, wordmark at 1.15 in its 640 x 140 frame), cropped to the ink so
 * `size` is the logo's real height; the kit's navbar height is 24.
 */
export function Wordmark({ href = at('/'), size = 28 }: { href?: string; size?: number }) {
  // eflume.xyz's own lockup box, margins included: 640 x 140, drawn 128 x 28 in its bar.
  return (
    <Link href={href} className="block" aria-label="Flume home">
      <svg width={(size * 128) / 28} height={size} viewBox="0 0 640 140" className="block" aria-hidden>
        <g transform="translate(24,22) scale(0.84)">
          <path d={FLUME_OUTER} fill="var(--fg)" />
          <path d={FLUME_INNER} fill="var(--accent)" />
        </g>
        <path transform="translate(204,46) scale(1.15)" d={FLUME_WORD} fill="var(--fg)" />
      </svg>
    </Link>
  );
}

/** The head of a page that is read rather than traded from: its name and what it is for, one size on all of them. `aside` sits at the right, on the title's line. */
export function PageHead({ title, children, aside }: { title: ReactNode; children?: ReactNode; aside?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div>
        <h1 className="display text-[1.75rem]">{title}</h1>
        {children && <p className="mt-2 max-w-[80ch] text-fg-2">{children}</p>}
      </div>
      {aside}
    </header>
  );
}

/** A small (i) beside a heading: the explanation opens on hover or focus instead of sitting under every chart. */
export function Info({ children, align = 'left' }: { children: ReactNode; align?: 'left' | 'right' }) {
  return (
    <span className="group/info relative flex flex-none items-center">
      <button type="button" aria-label="What this shows" className="flex size-4 items-center justify-center rounded-full text-fg-3 transition-colors hover:text-fg focus-visible:text-fg focus-visible:outline-none">
        <svg viewBox="0 0 16 16" className="size-3.5" aria-hidden><circle cx="8" cy="8" r="6.5" fill="none" stroke="currentColor" strokeWidth="1.3" /><path d="M8 7.2v4M8 4.9v.1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" /></svg>
      </button>
      <span role="tooltip" className={cx('pointer-events-none absolute top-full z-30 mt-1.5 hidden w-72 max-w-[calc(100vw-2rem)] rounded-md border border-line-2 bg-raised px-3 py-2 text-[12px] leading-relaxed font-normal whitespace-normal text-fg-2 shadow-lg group-hover/info:block group-focus-within/info:block', align === 'right' ? 'right-0' : 'left-0')}>
        {children}
      </span>
    </span>
  );
}

/**
 * A terminal panel: hard edge, fixed header, body that scrolls on its own. `icon` (a small tile, cyan or in `hue`) and
 * `sub` (a line under the title) are for the pages that are read rather than traded from: Account, setup, analytics.
 */
export function Panel({ title, aside, info, infoAlign, icon, hue, sub, children, className, bodyClassName }: { title: ReactNode; aside?: ReactNode; info?: ReactNode; infoAlign?: 'left' | 'right'; icon?: ReactNode; hue?: string; sub?: ReactNode; children: ReactNode; className?: string; bodyClassName?: string }) {
  return (
    <section className={cx('panel', info != null && 'overflow-visible', className)}>
      <header className={cx('panel-head flex flex-none items-center justify-between gap-3 border-b border-line px-2.5', sub ? 'min-h-9 py-1.5' : 'h-9')}>
        <div className="flex min-w-0 items-center gap-2.5">
          {icon && <span aria-hidden className="panel-icon grid size-6 flex-none place-items-center rounded-md bg-accent/12 text-accent" style={hue ? { color: hue, background: `color-mix(in oklab, ${hue} 14%, transparent)` } : undefined}>{icon}</span>}
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-1.5">
              <h2 className="truncate text-[12px] font-semibold uppercase tracking-[0.06em]">{title}</h2>
              {info != null && <Info align={infoAlign}>{info}</Info>}
            </div>
            {sub && <p className="mt-0.5 truncate text-[12px] text-fg-3">{sub}</p>}
          </div>
        </div>
        {aside ? <div className="flex flex-none items-center gap-1.5 text-[13px] text-fg-3">{aside}</div> : null}
      </header>
      <div className={cx('scroll min-h-0 flex-1', bodyClassName)}>{children}</div>
    </section>
  );
}

/**
 * The terminal's grid, shared by Agentic and Trade so the two never drift: the chart card over the blotter on the left,
 * the book beside the chart (and from 1536px the tape beside the book), the right column over both rows. The blotter
 * takes what a handful of rows needs and the chart all the rest: at two fifths of the height it stood mostly empty.
 * From 992px (desk) the right column stands beside the chart and the book goes under the blotter; below that everything
 * stacks. `folded` is `cols` with the right column down to a rail. The book is 264px at 1280px, and the right column
 * 320px at 992px, so the chart keeps the 640px its full toolbar needs.
 */
export const TERMINAL = {
  page: 'flex flex-col gap-2 p-2 xl:h-[calc(100dvh-3.5rem)]',
  grid: 'grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] gap-2 md:grid-cols-2 desk:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_320px] xl:grid-rows-[minmax(0,1fr)_clamp(13rem,28vh,20rem)]',
  cols: 'xl:grid-cols-[minmax(0,1fr)_264px_340px] 2xl:grid-cols-[minmax(0,1fr)_256px_232px_340px]',
  folded: 'xl:grid-cols-[minmax(0,1fr)_264px_40px] 2xl:grid-cols-[minmax(0,1fr)_256px_232px_40px]',
  /** Visible overflow so the market picker can drop over the chart. */
  chart: 'panel h-[460px] overflow-visible md:col-span-2 xl:col-span-1 xl:col-start-1 xl:row-start-1 xl:h-auto',
  /** The market strip at the top of the chart card. */
  strip: 'flex flex-none flex-wrap items-stretch border-b border-line',
  blotter: 'panel max-h-[360px] min-h-[180px] md:col-span-2 xl:col-span-2 xl:col-start-1 xl:row-start-2 xl:max-h-none 2xl:col-span-3',
  side: 'desk:col-start-3 desk:row-span-3 desk:row-start-1 xl:row-span-2 xl:row-start-1 2xl:col-start-4',
  head: 'flex h-9 flex-none items-center justify-between border-b border-line pr-2.5',
  /** A panel's name where it has no tabs, set as a current tab is. */
  title: 'px-2.5 text-[13px] font-semibold uppercase tracking-[0.06em]',
} as const;

/** A panel header's tabs: the current one in full ink and semibold over an accent rule. Upper case inside the app (globals.css). */
export function Tabs<T extends string>({ label, tabs, value, onChange }: { label: string; tabs: readonly (readonly [T, string, (number | null)?])[]; value: T; onChange: (t: T) => void }) {
  return (
    <div role="tablist" aria-label={label} className="no-bar flex h-full min-w-0 overflow-x-auto">
      {tabs.map(([id, text, n]) => (
        <button key={id} type="button" role="tab" aria-selected={value === id} onClick={() => onChange(id)} className={cx('flex flex-none items-center gap-1.5 px-2.5 text-[13px] whitespace-nowrap', value === id ? 'font-semibold text-fg shadow-[inset_0_-2px_0_var(--accent)]' : 'text-fg-3 hover:text-fg')}>
          {text}{n != null && <span className="num text-[12px] font-normal text-fg-3">{n}</span>}
        </button>
      ))}
    </div>
  );
}

export function Field({ label, hint, error, children, htmlFor }: { label: string; hint?: ReactNode; error?: string | null; children: ReactNode; htmlFor: string }) {
  return (
    <div className="flex flex-col gap-2">
      <label htmlFor={htmlFor} className="text-[13px] font-medium">{label}</label>
      {children}
      {error ? <p role="alert" className="text-[13px] text-ask-fg">{error}</p> : hint ? <p className="text-[13px] text-fg-3">{hint}</p> : null}
    </div>
  );
}
export const INPUT = 'h-9 w-full rounded-sm border border-line-2 bg-raised px-3 text-[14px] text-fg placeholder:text-fg-3 focus:border-accent focus:outline-none';
/** The boxed controls at the header's right end (the bell, the account, the mode switch): one height, one edge. */
export const CONTROL = 'h-8 rounded-sm border border-line-2';

export function Skeleton({ className }: { className?: string }) {
  return <div className={cx('rounded-sm bg-raised motion-safe:animate-pulse', className)} aria-hidden />;
}

/** The terminal's grid before its first state arrives: the boxes the panels will fill, so nothing jumps. */
export function TerminalSkeleton() {
  return (
    <div className={TERMINAL.page}>
      <div className={cx(TERMINAL.grid, TERMINAL.cols)}>
        <Skeleton className="h-[460px] rounded-lg md:col-span-2 xl:col-span-1 xl:h-auto" />
        <Skeleton className="hidden rounded-lg xl:block 2xl:col-span-2" />
        <Skeleton className="min-h-[180px] rounded-lg md:col-span-2 xl:col-start-1 xl:row-start-2 2xl:col-span-3" />
        <Skeleton className={cx('hidden rounded-lg desk:block', TERMINAL.side)} />
      </div>
      <div className="h-5 flex-none" />
    </div>
  );
}

export function Notice({ tone = 'neutral', children, action }: { tone?: 'neutral' | 'warn' | 'ask'; children: ReactNode; action?: ReactNode }) {
  const t = { neutral: 'border-line-2 bg-raised text-fg-2', warn: 'border-warn/45 bg-warn/8 text-warn', ask: 'border-ask bg-ask-deep text-white' }[tone];
  return (
    <div role={tone === 'neutral' ? 'status' : 'alert'} className={cx('flex flex-wrap items-center justify-between gap-x-4 gap-y-2 rounded-sm border px-3 py-1.5 text-[13px]', t)}>
      <div className="min-w-0">{children}</div>
      {action}
    </div>
  );
}
