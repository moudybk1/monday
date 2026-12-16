import Link from 'next/link';
import { at } from '@/lib/hosts';
import { NavLinks } from './nav-links';
import { FLUME_WORD, Wordmark } from './ui';

// eflume's bar: four anchors into the landing; Launch App goes straight to the app.
const LINKS = [
  { href: at('/#about'), label: 'About' },
  { href: at('/#how'), label: 'How It Works' },
  { href: at('/#terminal'), label: 'Terminal' },
  { href: at('/#modes'), label: 'Modes' },
];

/**
 * The public header, eflume.xyz's to the pixel (2026-12-16): 16px of padding over a 40px row, the 128 x 28 lockup, 11px
 * mono links with a half-tone slash that type themselves in on hover (NavLinks), and a cyan Launch App button. Glass once
 * the page scrolls past the story; over the story a fade from the page colour instead (.site-header in globals.css).
 * Below 761px only the lockup and the button stay, as on eflume.
 */
export function SiteHeader() {
  return (
    <header className="site-header sticky top-0 z-30 flex items-center gap-6">
      <span className="mr-auto"><Wordmark /></span>
      <NavLinks links={LINKS} />
      <a href={at('/app')} className="btn-launch">
        Launch App
        <span className="arrow" aria-hidden>→</span>
      </a>
    </header>
  );
}

const COLUMNS = [
  { title: 'Product', links: [{ href: at('/app'), label: 'Launch App' }] },
  { title: 'Learn', links: [{ href: at('/#modes'), label: 'Modes' }, { href: at('/#how'), label: 'How It Works' }, { href: at('/system'), label: 'System' }, { href: at('/system#llm'), label: 'LLM, the Risk Governor' }] },
  { title: 'Built On', links: [{ href: 'https://www.monad.xyz', label: 'Monad', external: true }] },
] as const;

export function SiteFooter() {
  return (
    <footer className="border-t border-line">
      <div className="px-5 md:px-9">
        <div className="grid gap-12 py-16 md:grid-cols-12">
          <div className="md:col-span-5">
            <Wordmark size={36} />
            <p className="mt-5 max-w-[38ch] text-[15px] leading-relaxed text-fg-2">
              An AI trading terminal where perps exchanges meet: a market maker, Agentic Trade, TWAP and Delta Neutral, trading from your own accounts. Built for Monad Metropolis.
            </p>
          </div>
          <nav aria-label="Footer" className="grid grid-cols-2 gap-x-8 gap-y-10 sm:grid-cols-3 md:col-span-7">
            {COLUMNS.map((c) => (
              <div key={c.title}>
                <p className="text-[13px] font-semibold uppercase tracking-[0.08em] text-fg-3">{c.title}</p>
                <ul className="mt-4 grid gap-2.5 text-[15px]">
                  {c.links.map((l) => (
                    <li key={l.label}>
                      {'external' in l
                        ? <a href={l.href} target="_blank" rel="noreferrer" className="text-fg-2 transition-colors hover:text-fg">{l.label}</a>
                        : <Link href={l.href} className="text-fg-2 transition-colors hover:text-fg">{l.label}</Link>}
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </nav>
        </div>
        {/* The close, after Solais: the name across the full column, with the year and the place it settles. */}
        <div className="flex items-end justify-between gap-6 border-t border-line pb-8 pt-10">
          <svg viewBox="0 0 348 60" className="h-auto w-[min(70%,44rem)] text-fg/90" aria-hidden><path fill="currentColor" d={FLUME_WORD} /></svg>
          <p className="hidden pb-2 text-right text-[13px] uppercase tracking-[0.08em] text-fg-3 sm:block">One Desk<br />Every Perps Exchange</p>
        </div>
      </div>
    </footer>
  );
}
