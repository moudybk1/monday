import type { Metadata } from 'next';
import { Inter, JetBrains_Mono, Space_Grotesk } from 'next/font/google';
import './globals.css';

// Flume's type (brand book, 2026-12-16): Space Grotesk for display headings, Inter for the interface, JetBrains Mono
// for every figure (.num, tabular) and for hashes and addresses.
const headline = Space_Grotesk({ subsets: ['latin'], weight: ['500', '600', '700'], variable: '--font-headline', display: 'swap' });
const sans = Inter({ subsets: ['latin'], variable: '--font-text', display: 'swap' });
const numbers = JetBrains_Mono({ subsets: ['latin'], weight: ['400', '500', '600', '700'], variable: '--font-numbers', display: 'swap' });
const mono = JetBrains_Mono({ subsets: ['latin'], weight: ['400', '500', '600'], variable: '--font-figures', display: 'swap', preload: false });

const description = 'An AI trading terminal where perps exchanges meet: a market maker, Agentic Trade, TWAP and Delta Neutral, trading from your own accounts inside limits you set.';
export const metadata: Metadata = {
  metadataBase: process.env.NEXT_PUBLIC_SITE_URL ? new URL(process.env.NEXT_PUBLIC_SITE_URL) : undefined,
  title: { default: 'Flume - AI trading terminal for perps', template: '%s - Flume' },
  description,
  openGraph: { type: 'website', siteName: 'Flume', title: 'Flume - AI trading terminal for perps', description },
  twitter: { card: 'summary_large_image', title: 'Flume - AI trading terminal for perps', description },
};

// Always dark: the theme switch was removed at the user's request (2026-11-15), so a light choice saved before is ignored.
export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" data-theme="dark" className={`${headline.variable} ${sans.variable} ${numbers.variable} ${mono.variable}`} suppressHydrationWarning>
      {/* Before the first paint: a visitor who already saw the landing's intro this session skips it (Intro). */}
      <head><script dangerouslySetInnerHTML={{ __html: "try{if(sessionStorage.getItem('monday-intro'))document.documentElement.dataset.introSeen='1'}catch(e){}" }} /></head>
      <body>{children}</body>
    </html>
  );
}
