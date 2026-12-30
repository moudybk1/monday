'use client';

import { CaretDownIcon, ChartLineUpIcon, CompassIcon, GearSixIcon, PlugsConnectedIcon, SignOutIcon, TerminalWindowIcon, TreeStructureIcon, UserCircleIcon } from '@phosphor-icons/react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { at } from '@/lib/hosts';
import { Dropdown, MenuRow, ModeCards, type MenuItem } from './new-menu';
import { CONTROL, Wordmark, cx } from './ui';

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

// The sections in the site header's type (eflume's), a size up at 13px: this row is read all day, and 11px was hard to
// read (2026-12-23). Set apart by space alone (the user asked for no slash between them). The current one is cyan, the
// others in full ink, the same weight, so nothing shifts.
const LINK = 'flex h-9 items-center gap-1.5 font-mono text-[13px] font-semibold uppercase leading-none tracking-[0.04em] transition-colors duration-150';
const tone = (on: boolean) => (on ? 'text-accent' : 'text-fg hover:text-accent');

/** A section with a menu: its name opens the menu. On a phone the menu hangs from the nav row's left edge, where it always fits. */
function Section({ label, on, children }: { label: string; on: boolean; children: ReactNode }) {
  return (
    <Dropdown
      current={on} className="md:relative" summaryClassName={cx(LINK, tone(on))} menuClassName="left-2 w-[19rem] md:left-0"
      summary={<>{label}<CaretDownIcon size={10} weight="bold" aria-hidden /></>}
    >
      {children}
    </Dropdown>
  );
}

/**
 * The account at the header's right end: who is signed in, the account's pages and the way out, in one menu. `mono` for
 * an address; `warn` says what is missing (no key on this venue yet) as an amber dot.
 */
export function AccountMenu({ name, mono, warn, onSignOut }: { name: string; mono: boolean; warn?: string; onSignOut: () => void }) {
  const on = usePathname().startsWith('/app/account');
  return (
    <Dropdown
      current={on} className="relative" menuClassName="right-0 w-[17rem]" summaryClassName={cx(CONTROL, 'gap-2 px-2.5 text-[13px] hover:bg-raised', on ? 'text-accent' : 'text-fg')}
      summary={(
        <>
          {warn && <span role="img" aria-label={warn} title={warn} className="size-1.5 flex-none rounded-full bg-warn" />}
          <UserCircleIcon size={16} aria-hidden className="sm:hidden" />
          <span className={cx('whitespace-nowrap max-sm:sr-only', mono && 'font-mono')}>{name}</span>
          <CaretDownIcon size={10} weight="bold" aria-hidden />
        </>
      )}
    >
      {ACCOUNT.map((m) => <MenuRow key={m.href} m={m} />)}
      <button type="button" data-close onClick={onSignOut} className="mt-1 flex w-full items-center gap-2.5 border-t border-line px-3 pb-1.5 pt-2.5 text-left text-[13px] font-semibold text-fg-2 hover:text-fg">
        <SignOutIcon size={14} aria-hidden className="mx-[7px]" />Sign Out
      </button>
    </Dropdown>
  );
}

/**
 * The app's header: the mark and the sections together on the left, the network, the alerts and the account right, 56px
 * (a step under the site header's 64, since the terminal below it needs the height). Agentic and More each open a menu
 * of their pages; Trade is one page and stays a link. Everything of the account is in its own menu at the right end.
 * On a phone the sections take a second row of their own instead of running into the account. The venue is picked in
 * the market menu above the chart, on the setup forms and on Account › Venues, not here.
 */
export function AppHeader({ nav = true, children }: { nav?: boolean; children?: ReactNode }) {
  const path = usePathname();
  // Agentic covers each mode's own setup too: the plan forms, the market maker's policy and onboarding.
  const agentic = path === '/app' || path.startsWith('/app/setup') || path === '/app/policy' || path === '/app/onboarding';
  return (
    <header className="sticky top-0 z-30 grid flex-none grid-cols-[auto_minmax(0,1fr)] border-b border-line bg-canvas pl-4 pr-5 md:h-14 md:grid-cols-[auto_minmax(0,1fr)_auto]">
      <div className="flex h-14 items-center"><Wordmark /></div>
      {nav && (
        // On a phone the row starts under the mark's own ink, which sits 5px inside its box.
        <nav aria-label="App" className="relative col-span-2 row-start-2 -ml-4 -mr-5 flex h-10 items-center gap-7 border-t border-line px-[21px] md:col-span-1 md:col-start-2 md:row-start-1 md:mx-0 md:ml-8 md:h-14 md:border-0 md:px-0">
          <Section label="Agentic" on={agentic}>
            <MenuRow m={TERMINAL_ROW} />
            <p className="label mt-1 border-t border-line px-3 pb-1 pt-2">Start a Mode</p>
            <ModeCards />
          </Section>
          <Link href={at('/app/trade')} aria-current={path === '/app/trade' ? 'page' : undefined} className={cx(LINK, tone(path === '/app/trade'))}>Trade</Link>
          <Section label="More" on={false}>
            {MORE.map((m) => <MenuRow key={m.href} m={m} />)}
          </Section>
        </nav>
      )}
      {/* Positioned, so on a phone the bell's menu can hang from this cell's edge instead of its own. */}
      <div className="relative flex h-14 items-center justify-end gap-2 md:col-start-3">
        {children}
      </div>
    </header>
  );
}
