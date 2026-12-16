import { ArrowRightIcon } from '@phosphor-icons/react/dist/ssr';
import Link from 'next/link';
import type { CSSProperties } from 'react';
import { BookStory, type StoryStep } from '@/components/book-scene';
import { HeroTerminal, LiveProvider, Reveal } from '@/components/landing';
import { BigWord, Intro, Magnetic, ModeDeck, ScreenPager, ScrubUp, WarpSteps, type DeckCard, type WarpStep } from '@/components/landing-motion';
import { SiteFooter, SiteHeader } from '@/components/site-header';
import { Kicker, Stacked } from '@/components/ui';
import { at } from '@/lib/hosts';

/*
  The landing, after eflume.xyz (2026-12-10), in Flume's own Dusk brand. One 3D scene of Flume's world (the hub where perps exchanges meet, an order book,
  Flume's quotes in the spread, the reference market, your account, the key) carries the hero and "What is Flume",
  the camera touring it step by step with labels pinned to the scene. Then the steps to start in the middle of a warp,
  the name huge over the live terminal, the modes as cards to drag, and the start.
*/

// Full width with one pair of margins, as eflume.xyz sets its page: 20px on a phone, 36px from a tablet up.
const WRAP = 'px-5 md:px-9';
const BTN = 'group inline-flex h-10 items-center gap-2.5 px-4 font-mono text-[12px] font-semibold uppercase tracking-[0.08em] transition-[filter,background-color,border-color] duration-200 active:translate-y-px';
const CTA = `${BTN} bg-accent text-accent-fg hover:brightness-110`;
const LINE = `${BTN} border border-fg/40 text-fg hover:border-fg hover:bg-fg/5`;
const arrow = <ArrowRightIcon size={13} weight="bold" className="nudge" />;

const STORY: StoryStep[] = [
  { anchor: 'seam', title: 'Quote Both Sides', tag: 'Market Maker · Every Second', text: 'Flume rests one bid and one ask round the mid, post-only, and moves them only when the book, the reference market or its own position change enough to matter.' },
  { anchor: 'pulled', title: 'Step Aside First', tag: 'Reflex · Next Tick', text: 'A faster venue moves first. On the next one-second tick the reflex pulls the quote about to be run over, and the decision is kept with its reason.' },
  { anchor: 'ring', title: 'One Limit, One Kill', tag: 'Risk · Your Limits', text: 'A stop loss on the margin. At it Flume cancels its orders and closes its positions. Kill does the same at any moment, in one click.' },
  { anchor: 'key', title: 'Your Funds Stay Put', tag: 'Custody · Trade-Only Key', text: 'Flume never holds your funds or your wallet\'s key. It trades through a key you create on each exchange, and you can revoke it there at any time.' },
];

const STEPS: WarpStep[] = [
  { n: '01', tag: 'Sign In', title: 'Sign In With a Wallet', text: 'One message from your wallet on Monad. It costs no gas, moves no funds, and your wallet key never leaves your browser.' },
  { n: '02', tag: 'Connect', title: 'Connect Exchanges', text: 'Add a trading key for each exchange you use. You create it on the exchange, and you can revoke it there at any time.' },
  { n: '03', tag: 'Limits', title: 'Set Your Limits', text: 'Markets, margin, leverage and a stop loss. Flume and its LLM are held to these numbers on every order.' },
  { n: '04', tag: 'Start', title: 'Start a Mode', text: 'Market maker, Agentic Trade, TWAP or Delta Neutral, side by side. Stop pulls the orders; Kill also closes the positions.' },
];

const MODES: DeckCard[] = [
  { n: '01', name: 'Market Maker', title: 'Quote Both Sides', text: 'Rests a bid and an ask in the markets you choose and earns the spread, with no view on direction.', note: 'An LLM reviews spread and size every 15 minutes, inside hard bounds.', href: at('/app/onboarding') },
  { n: '02', name: 'Agentic Trade', title: 'Scalp Your Bias', text: 'Works your long or short view on one market, entry by entry, on a short timeframe.', note: 'Each scalp\'s stop and target rest on the exchange from its fill.', href: at('/app/setup/trade') },
  { n: '03', name: 'TWAP', title: 'Build in Slices', text: 'Builds a large position in slices, as maker orders where it can, so one order does not move a thin book.', note: 'A price it must not pass while building.', href: at('/app/setup/twap') },
  { n: '04', name: 'Delta Neutral', title: 'Earn the Funding Gap', text: 'The same size long on one venue and short on another: price moves cancel, the funding gap is kept.', note: 'Before fees and price moves. Funding rates change; a pair earns only while the gap lasts.', href: at('/app/setup/neutral') },
];

export default function Landing() {
  return (
    <div data-theme="dark" className="bg-void text-fg">
      <Intro words={['Your Account', 'Your Limits', 'Your Keys', 'Flume']} />
      <ScreenPager />
      <SiteHeader />
      <main className="-mt-[72px] overflow-x-clip">
        <LiveProvider>
          {/* The hero and "What is Flume" share one scene: two currents and one seam (BookStory). */}
          <BookStory
            steps={STORY}
            hero={
              <div className={`${WRAP} flex h-full flex-col justify-end pb-10 md:pb-14`}>
                <div className="grid items-end gap-6 xl:gap-8 xl:grid-cols-[minmax(0,1fr)_23rem]">
                  <div>
                    <Kicker tone="light" className="enter [--d:80ms]">AI Trading Terminal</Kicker>
                    <h1 className="display mt-5 text-[clamp(1.85rem,5.6vw,5.75rem)]">
                      <span className="line"><span style={{ '--d': '160ms' } as CSSProperties}>Where Perps</span></span>
                      <span className="line"><span style={{ '--d': '260ms' } as CSSProperties}>Exchanges Meet</span></span>
                    </h1>
                  </div>
                  <div className="enter max-w-[34rem] [--d:420ms] xl:max-w-none">
                    <p className="text-[15px] leading-relaxed text-fg-2 md:text-[16px]">Flume brings Hyperliquid, Aster and more into one AI trading terminal. Make markets, scalp a bias, build in slices or earn funding gaps across venues, from your own accounts, inside limits you set.</p>
                    <div className="mt-6 flex flex-wrap gap-3">
                      <Magnetic><Link href={at('/app')} className={CTA}>Launch App{arrow}</Link></Magnetic>
                      <Link href="#how" className={LINE}>How It Works{arrow}</Link>
                    </div>
                  </div>
                </div>
              </div>
            }
            head={<><Kicker tone="light">Understanding</Kicker><Stacked as="h2" a="What Is" b="Flume?" className="mt-5 text-[clamp(2.4rem,5.6vw,5.75rem)]" /></>}
          />

          <WarpSteps
            steps={STEPS}
            head={
              <>
                <Kicker tone="light">How It Works</Kicker>
                <Stacked a="Sign In Once" b="Run All Four" className="mt-6 text-[clamp(2.6rem,6vw,5.5rem)]" />
                <p className="mx-auto mt-6 max-w-[42ch] text-[16px] leading-relaxed text-fg-2 md:text-[17px]">From a wallet to a running desk in four steps. Nothing trades until you start it.</p>
              </>
            }
          />

          {/* The name, larger than the screen, over the real terminal streaming live. */}
          <BigWord word="Flume">
            <div className={`${WRAP} relative`}>
              <ScrubUp><HeroTerminal /></ScrubUp>
            </div>
          </BigWord>

          {/* The modes, after "Find your fit": the claim on the left, the cards to drag on the right. */}
          <section id="modes" data-snap className="relative isolate flex min-h-[100svh] items-center overflow-hidden bg-canvas py-24">
            <span aria-hidden className="grid-layer" />
            <div className={`${WRAP} grid w-full gap-12 lg:grid-cols-[minmax(0,4fr)_minmax(0,8fr)] lg:items-center`}>
              <Reveal>
                <Kicker tone="light">Who It Is For</Kicker>
                <Stacked a="Find Your" b="Mode" className="mt-6 text-[clamp(2.6rem,5vw,5rem)]" />
                <p className="mt-6 max-w-[36ch] text-[16px] leading-relaxed text-fg-2">Four ways to trade, across every exchange you connect. Run them side by side, each in markets of its own.</p>
                <div className="mt-8 flex items-center gap-6">
                  <Link href={at('/app')} className={LINE}>Launch App{arrow}</Link>
                  <span aria-hidden className="font-mono text-[12px] uppercase tracking-[0.1em] text-fg-3">← Drag →</span>
                </div>
              </Reveal>
              <div className="-mr-4 sm:-mr-8"><ModeDeck cards={MODES} /></div>
            </div>
          </section>

          {/* The start: the claim and the one action, beside the count of modes set huge. */}
          <section data-snap className="relative flex min-h-[100svh] items-center py-24">
            <div className={`${WRAP} w-full`}>
              <div className="grid items-end gap-10 lg:grid-cols-2">
                <Reveal>
                  <Kicker tone="light">Get Started</Kicker>
                  <Stacked a="Your Account" b="Your Limits" className="mt-6 text-[clamp(2.6rem,5vw,5rem)]" />
                  <p className="mt-6 max-w-[42ch] text-[16px] leading-relaxed text-fg-2">Flume never holds your funds or your wallet&apos;s key. Trading perps carries risk of loss; the stop loss you set ends the trading.</p>
                  <Magnetic className="mt-8"><Link href={at('/app')} className={CTA}>Launch App{arrow}</Link></Magnetic>
                </Reveal>
                <Reveal delay={0.1} className="flex items-end justify-end gap-6">
                  <span className="pb-4 text-right font-mono text-[12px] uppercase leading-relaxed tracking-[0.08em] text-fg-3">Modes<br />One Account</span>
                  <span className="num text-[clamp(9rem,22vw,20rem)] font-semibold leading-[0.8] tracking-[-0.06em] text-fg">04</span>
                </Reveal>
              </div>
            </div>
          </section>
        </LiveProvider>
      </main>
      <div data-snap-end><SiteFooter /></div>
    </div>
  );
}
