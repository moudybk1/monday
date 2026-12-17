'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { at } from '@/lib/hosts';
import { Wordmark, cx } from './ui';

// Agentic is where Flume trades for you, and where each mode is started (its New menu).
const NAV = [
  { href: '/app', label: 'Agentic' },
  { href: '/app/trade', label: 'Trade' },
];
// Agentic covers each mode's own setup too: the plan forms, the market maker's policy and onboarding.
const isOn = (href: string, path: string) =>
  href === '/app' ? path === '/app' || path.startsWith('/app/setup') || path === '/app/policy' || path === '/app/onboarding'
  : path === href;

/**
 * The app's header: the mark left, the sections centred, status and account right, 56px (a step
 * under the site header's 64, since the terminal below it needs the height).
 * Below 1024px the sections take a second row of their own instead of running into the account, and the venue picker
 * (`venue`) moves to that row's right end: the first row has no room for it beside the network and the account.
 */
export function AppHeader({ nav = true, venue, children }: { nav?: boolean; venue?: ReactNode; children?: ReactNode }) {
  const path = usePathname();
  return (
    <header className="sticky top-0 z-30 grid flex-none grid-cols-[auto_minmax(0,1fr)] border-b border-line bg-canvas px-4 lg:h-14 lg:grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)]">
      <div className="flex h-14 items-center"><Wordmark /></div>
      {/* The sections as the site header's links (eflume's): 11px mono, a half-tone slash between them. The current one is
          cyan, the others in full ink, the same weight, so nothing shifts when it changes. */}
      {nav && (
        <nav aria-label="App" className="relative col-span-2 row-start-2 -mx-4 flex items-center justify-center gap-1 border-t border-line py-1.5 lg:col-span-1 lg:col-start-2 lg:row-start-1 lg:mx-0 lg:border-0 lg:py-0">
          {NAV.map((n, i) => {
            const on = isOn(n.href, path);
            return (
              <span key={n.href} className="flex items-center">
                {i > 0 && <span aria-hidden className="mx-3 font-mono text-[11px] opacity-50">/</span>}
                <Link href={at(n.href)} aria-current={on ? 'page' : undefined} className={cx('flex h-9 items-center font-mono text-[11px] font-semibold uppercase leading-none tracking-[0.08em] transition-colors duration-150', on ? 'text-accent' : 'text-fg hover:text-accent')}>
                  {n.label}
                </Link>
              </span>
            );
          })}
          {venue && <span className="absolute right-4 lg:hidden">{venue}</span>}
        </nav>
      )}
      <div className="flex h-14 items-center justify-end gap-2 lg:col-start-3">
        {venue && <span className="hidden lg:block">{venue}</span>}
        {children}
      </div>
    </header>
  );
}
