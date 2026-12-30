'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { PageHead, cx } from '@/components/ui';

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
    <div className="page-in py-8">
      <PageHead title="Account">Your wallet, Flume&apos;s connection to each venue, and how Flume has traded for you.</PageHead>
      <nav aria-label="Account" className="mt-5 flex gap-1 border-b border-line">
        {TABS.map((t) => {
          const on = path === t.href;
          return (
            <Link key={t.href} href={t.href} aria-current={on ? 'page' : undefined} className={cx('relative -mb-px flex h-10 items-center border-b-2 px-3 text-[14px] transition-colors duration-150', on ? 'border-accent font-medium text-fg' : 'border-transparent text-fg-3 hover:text-fg')}>
              {t.label}
            </Link>
          );
        })}
      </nav>
      <div className="mt-5">{children}</div>
    </div>
  );
}
