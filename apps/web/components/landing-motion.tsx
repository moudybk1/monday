'use client';

import { ArrowRightIcon } from '@phosphor-icons/react';
import Link from 'next/link';
import { AnimatePresence, animate, motion, useInView, useMotionValue, useReducedMotion, useScroll, useSpring, useTransform, useVelocity, type MotionValue } from 'motion/react';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ModePreview } from './agent-diagram';
import { Stacked, Ticks, cx } from './ui';

/*
  The landing's motion layer (2026-12-10, second Solais pass). Everything here moves with the reader's own scroll or
  pointer, except the ticker. Reduced motion gets every part in its final place.
*/

const ease = [0.16, 1, 0.3, 1] as const;

/** Pre-layout on the client, a no-op on the server (avoids the SSR warning). */
const useIso = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** True below the width where pinned, sideways scenes stop making sense (phones, small tablets). */
function useNarrow() {
  const [n, setN] = useState(false);
  useIso(() => {
    const q = window.matchMedia('(max-width: 899px)');
    const f = () => setN(q.matches);
    f();
    q.addEventListener('change', f);
    return () => q.removeEventListener('change', f);
  }, []);
  return n;
}

// ---- Hero title: two lines that part as the page scrolls ----

/**
 * The hero headline split across the screen: the first line held top left, the second bottom right, the sun between.
 * Each rises out of its own mask on arrival; scrolling pushes them apart toward their edges.
 */
export function HeroTitle({ a, b, className }: { a: string; b: string; className?: string }) {
  const ref = useRef<HTMLHeadingElement>(null);
  const reduce = useReducedMotion();
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start start', 'end start'] });
  const left = useTransform(scrollYProgress, [0, 1], ['0%', reduce ? '0%' : '-18%']);
  const right = useTransform(scrollYProgress, [0, 1], ['0%', reduce ? '0%' : '18%']);
  return (
    <h1 ref={ref} className={cx('display pointer-events-none flex h-full flex-col justify-between', className)}>
      <motion.span style={{ x: left }} className="line"><span style={{ '--d': '160ms' } as CSSProperties}>{a}</span></motion.span>
      <motion.span style={{ x: right }} className="line md:self-end md:text-right">
        <span className="flex items-center gap-[0.3em] md:justify-end" style={{ '--d': '300ms' } as CSSProperties}>
          <span aria-hidden className="h-[0.06em] min-h-px w-[1.4em] flex-none bg-current opacity-55 max-md:hidden" />{b}
        </span>
      </motion.span>
    </h1>
  );
}

// ---- The ticker of every market ----

export interface Tick { sym: string; mark: number | null; change: number | null }

/** Every market the house venue lists running across the screen, its price and the day's move. Pauses on hover and under reduced motion. */
export function Ticker({ items, className }: { items: Tick[]; className?: string }) {
  const row = (k: string) => (
    <ul aria-hidden={k === 'b'} className="flex flex-none items-center gap-10 pr-10">
      {items.map((m) => (
        <li key={k + m.sym} className="flex items-center gap-3 whitespace-nowrap">
          <img src={`/coins/${m.sym}.png`} alt="" className="size-5 rounded-full" />
          <span className="text-[14px] font-semibold uppercase tracking-[0.06em]">{m.sym}</span>
          {m.mark != null && <span className="num text-[14px] text-fg-2">{m.mark.toLocaleString('en-US', { maximumSignificantDigits: 6 })}</span>}
          {m.change != null && <span className={cx('num text-[13px]', m.change >= 0 ? 'text-bid-fg' : 'text-ask-fg')}>{m.change >= 0 ? '▲' : '▼'} {Math.abs(m.change).toFixed(2)}%</span>}
          <span aria-hidden className="ml-6 size-1 bg-fg-3/50" />
        </li>
      ))}
    </ul>
  );
  return (
    <div className={cx('group overflow-hidden', className)}>
      <div className="ticker flex w-max group-hover:[animation-play-state:paused]">{row('a')}{row('b')}</div>
    </div>
  );
}

// ---- A statement that lights up word by word as it is read ----

/**
 * A large paragraph whose words go from dim to full ink as the reader scrolls past it. Words in `hot` take the brand
 * colour once lit. Read as plain text by a screen reader.
 */
export function WordReveal({ text, hot = [], className }: { text: string; hot?: string[]; className?: string }) {
  const ref = useRef<HTMLParagraphElement>(null);
  const reduce = useReducedMotion();
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start 0.85', 'end 0.45'] });
  const words = text.split(' ');
  return (
    <p ref={ref} className={className}>
      <span className="sr-only">{text}</span>
      <span aria-hidden>
        {words.map((w, i) => (
          <Word key={i} p={scrollYProgress} at={i / words.length} span={1 / words.length} hot={hot.includes(w.replace(/[.,]/g, ''))} still={!!reduce}>{w}</Word>
        ))}
      </span>
    </p>
  );
}

function Word({ p, at, span, hot, still, children }: { p: MotionValue<number>; at: number; span: number; hot: boolean; still: boolean; children: string }) {
  const o = useTransform(p, [at, at + span * 4], [0.14, 1]);
  return <motion.span style={{ opacity: still ? 1 : o }} className={cx('inline-block pr-[0.26em]', hot && 'text-accent')}>{children}</motion.span>;
}

// ---- The modes: a pinned room the reader scrolls sideways through ----

export interface ModeView { key: 'mm' | 'trade' | 'twap' | 'neutral'; name: string; line: string; text: string; facts: [string, string][]; href: string; cta: string }

/**
 * The four modes as wide cut panels in a row. On a wide screen the section pins and vertical scrolling moves the row
 * sideways, one mode per screen, with a counter and a progress rule; each panel shows its mode at work. Narrow screens
 * get the panels stacked.
 */
export function ModesRail({ modes, head }: { modes: ModeView[]; head: ReactNode }) {
  const narrow = useNarrow();
  const reduce = useReducedMotion();
  const ref = useRef<HTMLElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const [dist, setDist] = useState(0);
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start start', 'end end'] });
  const smooth = useSpring(scrollYProgress, { stiffness: 120, damping: 30, mass: 0.4 });
  const x = useTransform(reduce ? scrollYProgress : smooth, (v) => -v * dist);
  const bar = useTransform(scrollYProgress, [0, 1], [0, 1]);
  const [n, setN] = useState(1);
  useEffect(() => scrollYProgress.on('change', (v) => setN(Math.min(modes.length, Math.floor(v * modes.length) + 1))), [scrollYProgress, modes.length]);
  useIso(() => {
    const t = track.current;
    if (!t) return;
    const f = () => setDist(Math.max(0, t.scrollWidth - window.innerWidth));
    f();
    const ro = new ResizeObserver(f);
    ro.observe(t);
    window.addEventListener('resize', f);
    return () => { ro.disconnect(); window.removeEventListener('resize', f); };
  }, [narrow]);

  if (narrow) {
    return (
      <section id="modes" className="relative scroll-mt-20 px-4 py-24 sm:px-8">
        {head}
        <div className="mt-12 grid gap-5">{modes.map((m, i) => <ModePanel key={m.key} m={m} i={i} total={modes.length} />)}</div>
      </section>
    );
  }
  return (
    <section id="modes" ref={ref} className="relative scroll-mt-20" style={{ height: `${modes.length * 100 + 40}vh` }}>
      <div className="sticky top-0 flex h-[100svh] flex-col justify-center overflow-hidden">
        <div className="mx-auto flex w-full max-w-[1320px] items-end justify-between gap-8 px-8">
          {head}
          <div className="flex flex-none items-center gap-4 pb-2">
            <span className="num text-[15px] text-fg-3"><span className="text-fg">{String(n).padStart(2, '0')}</span> / {String(modes.length).padStart(2, '0')}</span>
            <span className="relative h-px w-40 bg-line-2"><motion.span style={{ scaleX: bar }} className="absolute inset-0 origin-left bg-accent" /></span>
          </div>
        </div>
        <motion.div ref={track} style={{ x }} className="mt-10 flex w-max gap-6 pl-[max(2rem,calc((100vw-1320px)/2+2rem))] pr-8">
          {modes.map((m, i) => <ModePanel key={m.key} m={m} i={i} total={modes.length} wide />)}
        </motion.div>
      </div>
    </section>
  );
}

function ModePanel({ m, i, total, wide }: { m: ModeView; i: number; total: number; wide?: boolean }) {
  return (
    <article className={cx('cut cut-r grid flex-none [--c:34px] [--fill:var(--canvas)]', wide ? 'h-[min(68svh,40rem)] w-[min(82vw,72rem)] grid-cols-[minmax(0,5fr)_minmax(0,6fr)]' : 'w-full')}>
      <div className="relative flex flex-col p-7 md:p-10">
        <span aria-hidden className="num pointer-events-none absolute -bottom-6 right-4 select-none text-[9rem] font-semibold leading-none tracking-[-0.06em] text-fg/[0.04] md:text-[13rem]">{String(i + 1).padStart(2, '0')}</span>
        <span className="flex items-center gap-3 text-[13px] font-medium uppercase tracking-[0.08em] text-fg-3">
          <span className="num text-accent">{String(i + 1).padStart(2, '0')} / {String(total).padStart(2, '0')}</span><span aria-hidden className="h-px w-8 bg-current" />{m.name}
        </span>
        <Stacked a={m.line.split(' ').slice(0, -1).join(' ')} b={m.line.split(' ').slice(-1)[0]} as="h3" className="mt-6 text-[clamp(2.2rem,3.6vw,3.6rem)]" />
        <p className="mt-6 max-w-[40ch] text-[16px] leading-relaxed text-fg-2 md:text-[17px]">{m.text}</p>
        <dl className="mt-auto grid gap-3 pt-8">
          {m.facts.map(([k, v]) => (
            <div key={k} className="grid grid-cols-[8rem_minmax(0,1fr)] gap-4 border-t border-line pt-3 text-[14px]">
              <dt className="uppercase tracking-[0.06em] text-fg-3">{k}</dt><dd className="text-fg">{v}</dd>
            </div>
          ))}
        </dl>
        <Link href={m.href} className="group mt-7 inline-flex w-fit items-center gap-2.5 text-[14px] font-semibold uppercase tracking-[0.06em] text-accent">
          {m.cta}<ArrowRightIcon size={15} weight="bold" className="nudge" />
        </Link>
      </div>
      <div className={cx('relative isolate flex flex-col justify-center overflow-hidden bg-raised p-7 md:p-10', !wide && 'border-t border-line')}>
        <span aria-hidden className="grid-layer [--grid:rgb(0_212_255/0.07)]" />
        <span className="mb-6 flex items-center justify-between text-[12px] font-medium uppercase tracking-[0.08em] text-fg-3">
          <span className="flex items-center gap-2"><span className="live-dot size-1.5 rounded-full bg-accent" />At Work</span><Ticks n={5} className="h-3" />
        </span>
        {m.key === 'neutral' ? <NeutralPreview /> : <ModePreview mode={m.key} />}
      </div>
    </article>
  );
}

/** Delta Neutral at work: the same size long on one venue and short on the other, so price moves cancel and the funding gap adds up. */
function NeutralPreview() {
  const reduce = useReducedMotion();
  const [k, setK] = useState(0);
  useEffect(() => {
    if (reduce) return;
    const t = setInterval(() => setK((x) => x + 1), 900);
    return () => clearInterval(t);
  }, [reduce]);
  const move = reduce ? 0.6 : Math.sin(k / 2.2);
  const earned = reduce ? 14.2 : (k % 40) * 0.37;
  const leg = (name: string, side: 'Long' | 'Short', pnl: number) => (
    <div className="cut flex items-center justify-between px-5 py-4 [--c:10px] [--fill:var(--canvas)]">
      <span>
        <span className="block text-[13px] uppercase tracking-[0.06em] text-fg-3">{name}</span>
        <span className={cx('mt-1 block text-[18px] font-semibold', side === 'Long' ? 'text-bid-fg' : 'text-ask-fg')}>{side} 1.00 ETH</span>
      </span>
      <span className={cx('num text-[18px] transition-colors', pnl >= 0 ? 'text-bid-fg' : 'text-ask-fg')}>{pnl >= 0 ? '+' : ''}{pnl.toFixed(2)}</span>
    </div>
  );
  return (
    <div className="grid gap-3">
      {leg('Hyperliquid', 'Long', move * 24)}
      {leg('Second Venue', 'Short', -move * 24)}
      <div className="mt-2 flex items-center justify-between border-t border-line pt-4">
        <span className="text-[14px] text-fg-2">Price moves net to <span className="num text-fg">0.00</span>. Funding gap kept</span>
        <span className="num text-[22px] font-semibold text-accent">+${earned.toFixed(2)}</span>
      </div>
    </div>
  );
}

// ---- Steps as cards that stack as the reader scrolls ----

/**
 * Cards that stick one under the other as the page scrolls, each pushed back and dimmed a little as the next arrives,
 * like sheets laid on a desk. Plain stacked cards under reduced motion.
 */
export function StackCards({ cards }: { cards: ReactNode[] }) {
  return (
    <div className="grid gap-6">
      {cards.map((c, i) => <StackCard key={i} i={i} n={cards.length}>{c}</StackCard>)}
    </div>
  );
}

function StackCard({ i, n, children }: { i: number; n: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start 15%', 'end 15%'] });
  const last = i === n - 1;
  const scale = useTransform(scrollYProgress, [0, 1], [1, last || reduce ? 1 : 0.92]);
  const dim = useTransform(scrollYProgress, [0, 1], [1, last || reduce ? 1 : 0.45]);
  return (
    <div ref={ref} className="md:sticky" style={{ top: `calc(14vh + ${i * 28}px)` }}>
      <motion.div style={{ scale, opacity: dim }} className="origin-top">{children}</motion.div>
    </div>
  );
}

// ---- Figures that count up to their value ----

type Fmt = 'int' | 'usd';
const fmt = (v: number, f: Fmt) => (f === 'usd' ? (v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : v >= 1e4 ? `$${Math.round(v / 1e3)}k` : `$${Math.round(v).toLocaleString('en-US')}`) : Math.round(v).toLocaleString('en-US'));

/** A figure that counts up from zero the first time it is seen. Server and first paint carry the real value. */
export function Count({ value, as = 'int', className }: { value: number; as?: Fmt; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const seen = useInView(ref, { once: true, amount: 0.6 });
  const reduce = useReducedMotion();
  useEffect(() => {
    const el = ref.current;
    if (!el || !seen || reduce) return;
    const c = animate(0, value, { duration: 1.8, ease, onUpdate: (v) => { el.textContent = fmt(v, as); } });
    return () => c.stop();
  }, [seen, reduce, value, as]);
  return <span ref={ref} className={className}>{fmt(value, as)}</span>;
}

// ---- A button that leans toward the pointer ----

/** Wraps one control: it leans a few pixels toward the pointer while the pointer is near, and springs back. */
export function Magnetic({ children, className, pull = 0.28 }: { children: ReactNode; className?: string; pull?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const mx = useMotionValue(0), my = useMotionValue(0);
  const x = useSpring(mx, { stiffness: 220, damping: 18 }), y = useSpring(my, { stiffness: 220, damping: 18 });
  const move = (e: React.PointerEvent) => {
    if (reduce || e.pointerType !== 'mouse' || !ref.current) return;
    const r = ref.current.getBoundingClientRect();
    mx.set((e.clientX - (r.left + r.width / 2)) * pull);
    my.set((e.clientY - (r.top + r.height / 2)) * pull);
  };
  return (
    <motion.div ref={ref} style={{ x, y }} onPointerMove={move} onPointerLeave={() => { mx.set(0); my.set(0); }} className={cx('inline-block', className)}>
      {children}
    </motion.div>
  );
}

// ---- The closing sun that rises as the reader arrives ----

/** The Dusk mark drawn large, its sun rising from behind the horizon as the close scrolls into view. */
export function RisingSun({ className }: { className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'end end'] });
  const y = useTransform(scrollYProgress, [0, 1], [reduce ? '0%' : '55%', '0%']);
  const bars = useTransform(scrollYProgress, [0.4, 1], [0, 1]);
  return (
    <div ref={ref} aria-hidden className={cx('relative', className)}>
      <div className="relative overflow-hidden">
        {/* The sun, its lower half cut into slits that widen toward the horizon, dimmed so it never glares. */}
        <motion.svg style={{ y }} viewBox="8 6 48 24" className="block w-full fill-accent/60">
          <defs>
            <mask id="slits">
              <rect x="8" y="6" width="48" height="24" fill="#fff" />
              {[[19.2, 0.5], [21.8, 0.8], [24.2, 1.1], [26.4, 1.4], [28.4, 1.6]].map(([y0, h]) => <rect key={y0} x="8" y={y0} width="48" height={h} fill="#000" />)}
            </mask>
          </defs>
          <path d="M10 30A22 22 0 0 1 54 30Z" mask="url(#slits)" />
        </motion.svg>
      </div>
      <span className="block h-px w-full bg-accent/70" />
      <motion.svg style={{ opacity: bars }} viewBox="8 31 48 21" className="mt-[1.5%] block w-full fill-accent">
        <rect x="10.7" y="33.5" width="42.6" height="4" rx="2" opacity=".42" /><rect x="13.9" y="40.5" width="36.21" height="4" rx="2" opacity=".35" /><rect x="21.81" y="47.5" width="20.37" height="4" rx="2" opacity=".18" />
      </motion.svg>
    </div>
  );
}


// ---- How it works: steps that take turns in the middle of a warp, after eflume.xyz ----

export interface WarpStep { n: string; tag: string; title: string; text: string }

/**
 * A pinned screen of light streaks running out from a vanishing point over a perspective floor; the streaks speed up
 * while the reader scrolls. In the middle, the section's title, then each step in turn, swapping as the page moves.
 */
export function WarpSteps({ head, steps }: { head: ReactNode; steps: WarpStep[] }) {
  const ref = useRef<HTMLElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const reduce = useReducedMotion();
  const { scrollYProgress, scrollY } = useScroll({ target: ref, offset: ['start start', 'end end'] });
  const speed = useVelocity(scrollY);
  const [i, setI] = useState(0);
  // One screen for the title and one per step; the step shown is the screen nearest the top.
  useEffect(() => scrollYProgress.on('change', (v) => setI(Math.min(steps.length, Math.round(v * steps.length)))), [scrollYProgress, steps.length]);
  useEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const x = c.getContext('2d')!;
    let raf = 0, W = 0, H = 0, boost = 0;
    const N = 700;
    const s = Array.from({ length: N }, () => ({ a: Math.random() * Math.PI * 2, r: Math.random(), v: 0.15 + Math.random() * 0.85, hot: Math.random() < 0.12 }));
    const fit = () => {
      const d = Math.min(2, window.devicePixelRatio);
      W = c.clientWidth; H = c.clientHeight;
      c.width = W * d; c.height = H * d;
      x.setTransform(d, 0, 0, d, 0, 0);
    };
    const draw = (dt: number) => {
      x.clearRect(0, 0, W, H);
      const cx = W / 2, cy = H * 0.5, R = Math.hypot(W, H) * 0.62;
      // A soft band of light along the horizon, where the streaks come from.
      const band = x.createLinearGradient(0, cy - H * 0.16, 0, cy + H * 0.16);
      band.addColorStop(0, 'rgba(0,212,255,0)');
      band.addColorStop(0.5, 'rgba(0,212,255,0.07)');
      band.addColorStop(1, 'rgba(0,212,255,0)');
      x.fillStyle = band;
      x.fillRect(0, cy - H * 0.16, W, H * 0.32);
      // The floor: rails running to the vanishing point and cross lines closing in on it.
      x.lineWidth = 1;
      x.strokeStyle = 'rgba(0,212,255,0.12)';
      for (let k = -14; k <= 14; k++) { x.beginPath(); x.moveTo(cx + k * 6, cy); x.lineTo(cx + k * W * 0.14, H); x.stroke(); }
      for (let k = 1; k < 16; k++) { const y = cy + (H - cy) * Math.pow(k / 15, 2.4); x.beginPath(); x.moveTo(0, y); x.lineTo(W, y); x.stroke(); }
      boost += (Math.min(6, Math.abs(speed.get()) / 400) - boost) * 0.08;
      for (const p of s) {
        p.r += dt * p.v * (0.08 + boost * 0.5) * (0.3 + p.r);
        if (p.r > 1) { p.r = 0.02 + Math.random() * 0.05; p.a = Math.random() * Math.PI * 2; }
        const r0 = p.r * R, r1 = r0 + (8 + p.r * 70) * (1 + boost * 0.6);
        const ca = Math.cos(p.a), sa = Math.sin(p.a) * 0.42;
        x.strokeStyle = p.hot ? `rgba(0,212,255,${0.15 + p.r * 0.55})` : `rgba(200,207,230,${0.05 + p.r * 0.35})`;
        x.lineWidth = 0.6 + p.r * 1.2;
        x.beginPath(); x.moveTo(cx + ca * r0, cy + sa * r0); x.lineTo(cx + ca * r1, cy + sa * r1); x.stroke();
      }
    };
    let last = performance.now(), on = true;
    const loop = (t: number) => { raf = 0; if (!on) return; draw(Math.min(0.05, (t - last) / 1000)); last = t; raf = requestAnimationFrame(loop); };
    const ro = new ResizeObserver(() => { fit(); if (reduce) draw(0); });
    ro.observe(c);
    fit();
    const io = new IntersectionObserver(([e]) => { on = e.isIntersecting; if (on && !reduce && !raf) { last = performance.now(); raf = requestAnimationFrame(loop); } });
    io.observe(c);
    if (reduce) draw(0);
    return () => { cancelAnimationFrame(raf); ro.disconnect(); io.disconnect(); };
  }, [reduce, speed]);

  const st = steps[i - 1];
  return (
    <section id="how" ref={ref} className="relative" style={{ height: `${(steps.length + 1) * 100}svh` }}>
      {Array.from({ length: steps.length + 1 }, (_, k) => <span key={k} aria-hidden data-snap className="pointer-events-none absolute inset-x-0 h-px" style={{ top: `${k * 100}svh` }} />)}
      <div className="sticky top-0 grid h-[100svh] place-items-center overflow-hidden">
        <canvas ref={canvas} aria-hidden className="absolute inset-0 size-full" />
        <span aria-hidden className="pointer-events-none absolute inset-0 bg-[radial-gradient(34%_30%_at_50%_50%,var(--void)_35%,transparent)]" />
        <div className="relative mx-auto max-w-[44rem] px-4 text-center">
          <AnimatePresence mode="wait">
            <motion.div key={i} initial={reduce ? false : { opacity: 0, y: 24, filter: 'blur(8px)' }} animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }} exit={reduce ? undefined : { opacity: 0, y: -24, filter: 'blur(8px)' }} transition={{ duration: 0.45, ease }}>
              {st ? (
                <>
                  <span className="inline-flex h-6 items-stretch gap-1 font-mono text-[12px] font-semibold uppercase leading-none tracking-[0.08em]">
                    <span className="grid min-w-7 place-items-center border border-fg/50 px-1">{st.n}</span>
                    <span className="flex items-center bg-fg px-2 text-canvas">{st.tag}</span>
                    <span aria-hidden className="flex gap-[3px] py-1"><i className="w-[3px] bg-fg" /><i className="w-[3px] bg-fg/45" /></span>
                  </span>
                  <h3 className="display mt-6 text-[clamp(2.4rem,5.4vw,5rem)]">{st.title}</h3>
                  <p className="mx-auto mt-6 max-w-[46ch] text-[16px] leading-relaxed text-fg-2 md:text-[17px]">{st.text}</p>
                </>
              ) : head}
            </motion.div>
          </AnimatePresence>
          <div aria-hidden className="mt-12 flex justify-center gap-2">
            {steps.map((x, k) => <span key={x.n} className={cx('h-1 w-8 transition-colors duration-300', k < i ? 'bg-accent' : 'bg-line-2')} />)}
          </div>
        </div>
      </div>
    </section>
  );
}

// ---- The name, huge, sliding with the scroll ----

/** The word set far larger than the screen and moved sideways by the scroll, two copies apart, over `children`. */
export function BigWord({ word, children }: { word: string; children?: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const reduce = useReducedMotion();
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'end start'] });
  // Smoothed, so the word glides after the wheel instead of stepping with each notch.
  const eased = useSpring(scrollYProgress, { stiffness: 90, damping: 26, mass: 0.5 });
  const x = useTransform(eased, [0, 1], reduce ? ['-10%', '-10%'] : ['0%', '-38%']);
  return (
    <section id="terminal" ref={ref} data-snap className="relative flex min-h-[100svh] flex-col justify-center gap-8 overflow-hidden pb-12 pt-24 md:gap-10">
      <motion.p aria-hidden style={{ x }} className="display flex w-max gap-[0.3em] whitespace-nowrap text-[clamp(5rem,12.5vw,13rem)] leading-[0.82] text-fg/[0.92]">
        <span>{word}</span><span>{word}</span><span>{word}</span>
      </motion.p>
      {children}
    </section>
  );
}

// ---- The modes as cards to drag ----

export interface DeckCard { n: string; name: string; title: string; text: string; note: string; href: string }

/** A row of cut cards that can be dragged sideways (or scrolled with a trackpad and arrow keys). */
export function ModeDeck({ cards }: { cards: DeckCard[] }) {
  const box = useRef<HTMLDivElement>(null);
  return (
    <div ref={box} className="relative overflow-hidden">
      <motion.ul drag="x" dragConstraints={box} dragElastic={0.08} className="flex w-max cursor-grab gap-5 active:cursor-grabbing">
        {cards.map((c, i) => (
          <motion.li key={c.n} initial={{ opacity: 0, y: 30 }} whileInView={{ opacity: 1, y: 0 }} viewport={{ once: true, amount: 0.3 }} transition={{ duration: 0.7, delay: i * 0.08, ease }}>
            <Link href={c.href} draggable={false} className="cut cut-r group flex h-[27rem] w-[19rem] select-none flex-col p-7 text-accent-fg [--c:30px] [--edge:var(--accent)] [--fill:var(--accent)] transition-[transform,filter] duration-300 hover:-translate-y-2 hover:brightness-105 sm:w-[21rem]">
              <span className="flex items-center gap-3 font-mono text-[12px] font-semibold uppercase tracking-[0.08em] text-accent-fg/65">{c.name}<span aria-hidden className="h-px w-8 bg-current" /><span>{c.n}</span></span>
              <span className="display mt-8 text-[2.1rem] leading-[1]">{c.title}</span>
              <span className="mt-6 text-[15px] leading-relaxed text-accent-fg/85">{c.text}</span>
              <span className="mt-3 text-[13px] leading-relaxed text-accent-fg/65">{c.note}</span>
              <span className="mt-auto flex items-end justify-between">
                <span className="flex items-center gap-2 font-mono text-[12px] font-semibold uppercase tracking-[0.08em]">Start <ArrowRightIcon size={14} weight="bold" className="nudge" /></span>
                <Ticks className="text-accent-fg/60" />
              </span>
            </Link>
          </motion.li>
        ))}
      </motion.ul>
    </div>
  );
}

// ---- The first moment: a short intro while the scene loads, after eflume.xyz ----

/**
 * A dark screen for about a second and a half: words type themselves in the middle, a count runs to 100 at the foot,
 * then it fades and the page is there. Once a session; never under reduced motion; and CSS hides it by itself if the
 * script never runs (`.intro` in globals.css).
 */
export function Intro({ words }: { words: string[] }) {
  const [i, setI] = useState(0);
  const [n, setN] = useState(0);
  const [out, setOut] = useState(false);
  const [gone, setGone] = useState(false);
  const [shown, setShown] = useState('');
  useEffect(() => {
    if (document.documentElement.dataset.introSeen || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return setGone(true);
    try { sessionStorage.setItem('monday-intro', '1'); } catch {}
    const t0 = performance.now();
    let raf = 0, done: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      const p = Math.min(1, (performance.now() - t0) / 1500);
      setN(Math.round(p * 100));
      setI(Math.min(words.length - 1, Math.floor(p * words.length)));
      if (p < 1) raf = requestAnimationFrame(tick);
      else { setOut(true); done = setTimeout(() => setGone(true), 600); }
    };
    raf = requestAnimationFrame(tick);
    return () => { cancelAnimationFrame(raf); clearTimeout(done); };
  }, [words.length]);
  useEffect(() => {
    const w = words[i];
    let f = 0;
    const id = setInterval(() => {
      f++;
      const k = Math.floor(f / 1.4);
      setShown(w.split('').map((c, j) => (j < k || c === ' ' ? c : '_/10'[(j + f) % 4])).join(''));
      if (k >= w.length) clearInterval(id);
    }, 24);
    return () => clearInterval(id);
  }, [i, words]);
  if (gone) return null;
  return (
    <div aria-hidden className={cx('intro fixed inset-0 z-[60] grid place-items-center bg-void transition-opacity duration-500', out && 'pointer-events-none opacity-0')}>
      <span className="font-mono text-[14px] font-semibold uppercase tracking-[0.22em] text-fg">{shown || ' '}</span>
      <span className="absolute bottom-8 font-mono text-[12px] text-fg-3">Loading… {n}</span>
    </div>
  );
}

/** A block that rises into place as it scrolls up the screen, eased after the wheel (eflume.xyz's terminal card). */
export function ScrubUp({ children, className, from = 140 }: { children: ReactNode; className?: string; from?: number }) {
  const ref = useRef<HTMLDivElement>(null);
  const reduce = useReducedMotion();
  const { scrollYProgress } = useScroll({ target: ref, offset: ['start end', 'center center'] });
  const eased = useSpring(scrollYProgress, { stiffness: 90, damping: 26, mass: 0.5 });
  const y = useTransform(eased, [0, 1], [reduce ? 0 : from, 0]);
  return <motion.div ref={ref} style={{ y }} className={className}>{children}</motion.div>;
}

// ---- Screen by screen: the landing pages like a deck, after eflume.xyz's snapping ----

/**
 * Turns the landing into screens. Every element marked `data-snap` is a stop (pinned scenes mark one per step), and so
 * is the very bottom. With a mouse or trackpad, one gesture glides to the next or previous stop in 0.9 s, eased in and
 * out, and the trailing inertia of a trackpad swipe is swallowed so one swipe is one screen. The keyboard pages too
 * (arrows, Page Up/Down, Space, Home, End), as do in-page links. If the page is left between stops some other way
 * (dragging the scrollbar), it settles to the nearest one. Touch screens get the browser's own snapping instead
 * (`.touch-snap` in globals.css); reduced motion jumps without the glide.
 */
export function ScreenPager() {
  useEffect(() => {
    const html = document.documentElement;
    if (window.matchMedia('(pointer: coarse)').matches) {
      html.classList.add('touch-snap');
      return () => html.classList.remove('touch-snap');
    }
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let raf = 0, animating = false, ours = false, animEnd = 0, lastWheel = 0, lastAbs = 0, held = false, queued = 0;
    let settle: ReturnType<typeof setTimeout> | undefined;

    const stops = () => {
      const vh = window.innerHeight, max = html.scrollHeight - vh;
      const raw = [...document.querySelectorAll<HTMLElement>('[data-snap]')].map((el) => Math.round(el.getBoundingClientRect().top + window.scrollY));
      raw.push(0, max);
      const sorted = [...new Set(raw.map((y) => Math.max(0, Math.min(max, y))))].sort((a, b) => a - b);
      // A stretch longer than a screen between two stops gets a stop every screen, so nothing is ever skipped.
      const out: number[] = [];
      for (const y of sorted) {
        const prev = out[out.length - 1];
        if (prev != null) {
          if (y - prev < 8) continue;
          for (let z = prev + vh; z < y - vh * 0.25; z += vh) out.push(Math.round(z));
        }
        out.push(y);
      }
      return out;
    };
    const glide = (to: number, ms = 900) => {
      cancelAnimationFrame(raf);
      const from = window.scrollY, d = to - from;
      if (Math.abs(d) < 2) return;
      if (reduce) return window.scrollTo(0, to);
      animating = ours = true;
      const t0 = performance.now();
      const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
      const step = (now: number) => {
        const t = Math.min(1, (now - t0) / ms);
        window.scrollTo(0, from + d * ease(t));
        if (t < 1) raf = requestAnimationFrame(step);
        else {
          animating = false;
          animEnd = performance.now();
          setTimeout(() => { ours = false; }, 120);
          // A new gesture that came while gliding is not lost: it pages on as soon as this glide lands.
          if (queued) { const q = queued; queued = 0; page(q); }
        }
      };
      raf = requestAnimationFrame(step);
    };
    const page = (dir: number) => {
      const s = stops(), y = window.scrollY;
      const to = dir > 0 ? s.find((v) => v > y + 4) : [...s].reverse().find((v) => v < y - 4);
      if (to != null) glide(to);
    };

    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      e.preventDefault();
      const now = performance.now(), abs = Math.abs(e.deltaY);
      // A new gesture: a pause since the last event, or (once the glide is over) a clear push harder than the
      // trailing inertia that follows a trackpad swipe.
      const fresh = now - lastWheel > 160 || (!animating && now - animEnd > 450 && abs > lastAbs * 1.3);
      lastWheel = now;
      lastAbs = abs;
      if (!fresh) return;
      if (animating) queued = Math.sign(e.deltaY);
      else page(Math.sign(e.deltaY));
    };
    const key = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.metaKey || e.ctrlKey || e.altKey || t.closest('input, textarea, select, [contenteditable="true"]')) return;
      if (e.key === ' ' && t.closest('button, a, [role="tab"]')) return;
      const down = e.key === 'ArrowDown' || e.key === 'PageDown' || (e.key === ' ' && !e.shiftKey);
      const up = e.key === 'ArrowUp' || e.key === 'PageUp' || (e.key === ' ' && e.shiftKey);
      if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        const s = stops();
        return glide(e.key === 'Home' ? 0 : s[s.length - 1], 1100);
      }
      if (!down && !up) return;
      e.preventDefault();
      if (!animating) page(down ? 1 : -1);
    };
    const link = (e: MouseEvent) => {
      // Any link to a section of this page: #how, or the header's /#how, or https://site/#how once the site has its host.
      const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[href*="#"]');
      const url = a ? new URL(a.href) : null;
      const id = url && url.origin === location.origin && url.pathname === location.pathname ? url.hash.slice(1) : '';
      const el = id ? document.getElementById(id) : null;
      if (!el) return;
      e.preventDefault();
      glide(Math.round(el.getBoundingClientRect().top + window.scrollY), 1100);
      history.replaceState(null, '', `#${id}`);
    };
    // Left between two stops by some other means: settle on the nearest once the page is still.
    const scroll = () => {
      if (ours || animating || held) return;
      clearTimeout(settle);
      settle = setTimeout(() => {
        // Checked again when it fires: a click on a section link starts a glide after the pointer's release asked for this.
        if (ours || animating || held) return;
        const s = stops(), y = window.scrollY;
        const near = s.reduce((a, b) => (Math.abs(b - y) < Math.abs(a - y) ? b : a), s[0]);
        if (Math.abs(near - y) > 3) glide(near, 600);
      }, 180);
    };
    const down = () => { held = true; };
    const up = () => { held = false; scroll(); };

    window.addEventListener('wheel', wheel, { passive: false });
    window.addEventListener('keydown', key);
    document.addEventListener('click', link);
    window.addEventListener('scroll', scroll, { passive: true });
    window.addEventListener('pointerdown', down);
    window.addEventListener('pointerup', up);
    return () => {
      cancelAnimationFrame(raf);
      clearTimeout(settle);
      window.removeEventListener('wheel', wheel);
      window.removeEventListener('keydown', key);
      document.removeEventListener('click', link);
      window.removeEventListener('scroll', scroll);
      window.removeEventListener('pointerdown', down);
      window.removeEventListener('pointerup', up);
    };
  }, []);
  return null;
}
