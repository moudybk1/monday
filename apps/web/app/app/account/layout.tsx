'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { cx } from '@/components/ui';

// Everything about the signed-in reader's own account in one place: its settings, and how Flume has traded for it.
const TABS = [
  { href: '/app/account', label: 'Settings' },
  { href: '/app/account/venues', label: 'Venues' },
  { href: '/app/account/portfolio', label: 'Portfolio' },
  { href: '/app/account/performance', label: 'Performance' },
  { href: '/app/account/bots', label: 'Bots' },
] as const;

export default function AccountLayout({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  return (
    <div className="page-in py-10 md:py-14">
      <header>
        <h1 className="display text-3xl md:text-4xl">Account</h1>
        <p className="mt-3 text-fg-2">Your wallet, Flume&apos;s connection to each venue, and how Flume has traded for you.</p>
      </header>
      <nav aria-label="Account" className="mt-6 flex gap-1 border-b border-line">
        {TABS.map((t) => {
          const on = path === t.href;
          return (
            <Link key={t.href} href={t.href} aria-current={on ? 'page' : undefined} className={cx('relative -mb-px flex h-10 items-center border-b-2 px-3 text-[14px] transition-colors duration-150', on ? 'border-accent font-medium text-fg' : 'border-transparent text-fg-3 hover:text-fg')}>
              {t.label}
            </Link>
          );
        })}
      </nav>
      <div className="mt-8">{children}</div>
    </div>
  );
}
