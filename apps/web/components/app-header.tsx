'use client';

import { CaretDownIcon, ChartLineUpIcon, CompassIcon, GearSixIcon, PlugsConnectedIcon, TerminalWindowIcon, TreeStructureIcon } from '@phosphor-icons/react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { at } from '@/lib/hosts';
import { Dropdown, MenuRow, ModeCards, type MenuItem } from './new-menu';
import { Wordmark, cx } from './ui';

// The navbar's menus. Every row is a page that already exists; none of them is a section of its own.
// Agentic is where Flume trades for you, and where each mode is started.
const TERMINAL_ROW: MenuItem = { icon: TerminalWindowIcon, title: 'Terminal', text: 'What is running, with the chart, the book and your orders.', href: at('/app') };
const ACCOUNT: MenuItem[] = [
  { icon: GearSixIcon, title: 'Settings', text: 'Your wallet and the network you are signed in on.', href: at('/app/account') },
  { icon: PlugsConnectedIcon, title: 'Venues', text: "Flume's connection to each venue, and what each needs.", href: at('/app/account/venues') },
  { icon: ChartLineUpIcon, title: 'Performance', text: 'How Flume has traded for you.', href: at('/app/account/performance') },
];
const MORE: MenuItem[] = [
  { icon: CompassIcon, title: 'Modes', text: 'Four ways to trade, across every exchange you connect.', href: at('/#modes') },
  { icon: TreeStructureIcon, title: 'System', text: 'How Flume works: the engine, the reflexes, the LLM as the risk governor, the risk controls.', href: at('/system') },
];

// The sections in the site header's type (eflume's): 11px mono, set apart by space alone (the user asked for no slash
// between them, 2026-12-22). The current one is cyan, the others in full ink, the same weight, so nothing shifts.
const LINK = 'flex h-9 items-center gap-1 font-mono text-[11px] font-semibold uppercase leading-none tracking-[0.08em] transition-colors duration-150';
const tone = (on: boolean) => (on ? 'text-accent' : 'text-fg hover:text-accent');

/** A section with a menu: its name opens the menu. Below 1024px the menu hangs from the nav row's left edge, where it always fits. */
function Section({ label, on, className, children }: { label: string; on: boolean; className?: string; children: ReactNode }) {
  return (
    <Dropdown
      current={on} className={cx('lg:relative', className)} summaryClassName={cx(LINK, tone(on))} menuClassName="left-2 w-[19rem] lg:left-0"
      summary={<>{label}<CaretDownIcon size={10} weight="bold" aria-hidden /></>}
    >
      {children}
    </Dropdown>
  );
}

/**
 * The app's header: the mark and the sections together on the left, status and account right, 56px (a step under the
 * site header's 64, since the terminal below it needs the height). Agentic, Account and More each open a menu of their
 * pages; Trade is one page and stays a link.
 * Below 1024px the sections take a second row of their own instead of running into the account. The venue is picked
 * under the market's name on the terminal and on Account › Venues, not here.
 */
export function AppHeader({ nav = true, children }: { nav?: boolean; children?: ReactNode }) {
  const path = usePathname();
  // Agentic covers each mode's own setup too: the plan forms, the market maker's policy and onboarding.
  const agentic = path === '/app' || path.startsWith('/app/setup') || path === '/app/policy' || path === '/app/onboarding';
  return (
    <header className="sticky top-0 z-30 grid flex-none grid-cols-[auto_minmax(0,1fr)] border-b border-line bg-canvas px-4 lg:h-14 lg:grid-cols-[auto_minmax(0,1fr)_auto]">
      <div className="flex h-14 items-center"><Wordmark /></div>
      {nav && (
        <nav aria-label="App" className="relative col-span-2 row-start-2 -mx-4 flex h-10 items-center gap-5 border-t border-line px-4 sm:gap-7 lg:col-span-1 lg:col-start-2 lg:row-start-1 lg:mx-0 lg:ml-8 lg:h-14 lg:border-0 lg:px-0">
          <Section label="Agentic" on={agentic}>
            <MenuRow m={TERMINAL_ROW} />
            <p className="label mt-1 border-t border-line px-3 pb-1 pt-2">Start a Mode</p>
            <ModeCards />
          </Section>
          <Link href={at('/app/trade')} aria-current={path === '/app/trade' ? 'page' : undefined} className={cx(LINK, tone(path === '/app/trade'))}>Trade</Link>
          <Section label="Account" on={path.startsWith('/app/account')}>
            {ACCOUNT.map((m) => <MenuRow key={m.href} m={m} />)}
          </Section>
          <Section label="More" on={false}>
            {MORE.map((m) => <MenuRow key={m.href} m={m} />)}
          </Section>
        </nav>
      )}
      <div className="flex h-14 items-center justify-end gap-2 lg:col-start-3">
        {children}
      </div>
    </header>
  );
}
