'use client';

import { usePathname, useRouter } from 'next/navigation';
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAccount } from 'wagmi';
import { AlertsMenu } from '@/components/alerts-menu';
import { AccountMenu, AppHeader } from '@/components/app-header';
import { ModePicker } from '@/components/venue-picker';
import { Button, Kicker, Notice, Skeleton, Stacked, cx } from '@/components/ui';
import { shortAddr } from '@/lib/format';
import { safeReturnPath } from '@monday/core';
import { showAccount, showMode } from '@/lib/api';
import { currentMode, currentVenue, useAccountKey } from '@/lib/venue';
import { DEFAULT_VENUE, VENUES, type AppConfig } from '@monday/core';
import { Providers, chain, useAppConfig, useMe, useSession, useSwitchAccount, walletConnectReady } from '@/lib/wallet';

export default function AppLayout({ children }: { children: React.ReactNode }) {
  return (
    <Providers>
      <Shell>{children}</Shell>
    </Providers>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  const me = useMe();
  const cfg = useAppConfig();
  const session = useSession();
  const account = useAccountKey();
  const switchTo = useSwitchAccount();
  // A page fades in when it is opened, not when the open one turns to another account.
  const main = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    for (const a of main.current?.getAnimations({ subtree: true }) ?? []) if (a instanceof CSSAnimation && a.animationName === 'page-in') a.finish();
  }, [account]);
  const pathname = usePathname();
  const router = useRouter();
  // A key is all the terminal needs: it shows the market maker when one is set up, and Agentic Trade and TWAP plans either way.
  // Signing in needs only the wallet; the key is added in Account Settings, and each trading page asks for it until then.
  const onboarded = Boolean(me.data?.hasKey);
  // A page that sent the user here to sign in (`?next=`): returned to as soon as the wallet is signed in. Read after mount:
  // during a client navigation the new page renders before the address bar changes.
  const [next, setNext] = useState<string | null>(null);
  useEffect(() => setNext(safeReturnPath(new URLSearchParams(location.search).get('next'))), []);
  const terminal = (pathname === '/app' || pathname === '/app/trade') && onboarded;

  // Every change this tab asks for names the account it shows (see lib/api).
  const wallet = me.data?.wallet ?? null;
  useEffect(() => showAccount(wallet), [wallet]);
  // And the mode the header says. Before the page's own effects: a trading page connects as it opens.
  const mode = cfg.data?.mode ?? me.data?.mode ?? null;
  useLayoutEffect(() => showMode(mode), [mode]);

  useEffect(() => {
    if (me.data && next && pathname === '/app') router.replace(next);
  }, [me.data, next, pathname, router]);

  // A mode or venue picked earlier that this server no longer runs: back to its own mode, or to the default venue, or every page would
  // answer "not open". (Not on testnet beside paper: its venues open in the background, a few seconds after a restart.)
  useEffect(() => {
    if (!cfg.data) return;
    const m = currentMode();
    if (m && !cfg.data.modes.includes(m)) return void switchTo({ mode: cfg.data.baseMode });
    const v = currentVenue();
    if (cfg.data.mode === cfg.data.baseMode && v !== DEFAULT_VENUE && !cfg.data.venues.some((x) => x.id === v && x.enabled)) void switchTo({ venue: DEFAULT_VENUE });
  }, [cfg.data]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div data-app className="flex min-h-[100dvh] flex-col">
      <AppHeader nav={Boolean(me.data)}>
        {cfg.data && (!cfg.data.realFunds && cfg.data.modes.length > 1 ? <ModePicker cfg={cfg.data} /> : <Network cfg={cfg.data} />)}
        {me.data && <AlertsMenu wallet={me.data.wallet} mode={cfg.data?.mode} />}
        {me.data && (
          <AccountMenu
            name={me.data.demo ? 'Demo Account' : shortAddr(me.data.wallet)} mono={!me.data.demo} onSignOut={() => void session.signOut()}
            warn={onboarded ? undefined : `${VENUES[me.data.venue ?? DEFAULT_VENUE].name} not connected`}
          />
        )}
      </AppHeader>
      {/* Read pages keep the header's own margins, so they start under the logo and end under the account button. */}
      <main ref={main} className={cx('w-full flex-1', !terminal && 'mx-auto max-w-[1920px] px-5')}>
        {me.isLoading ? (
          <div className="grid gap-3 p-6">
            <Skeleton className="h-9 w-72" />
            <Skeleton className="h-64" />
          </div>
        ) : me.isError ? (
          <div className="grid max-w-[46rem] gap-3 py-16" role="status">
            <h1 className="display text-2xl">Connecting to Flume</h1>
            <p className="text-fg-2">Flume&apos;s server is not answering right now. This page keeps trying and connects by itself as soon as it can. Your bot and your funds on the exchange are not affected by this page.</p>
            <Skeleton className="mt-2 h-1.5 w-56" />
            {process.env.NODE_ENV === 'development' && <p className="mt-4 text-[13px] text-fg-3">Still here after a minute? Check that the server is running (<code className="num">npm run dev</code>).</p>}
          </div>
        ) : cfg.data && !cfg.data.sim && cfg.data.chainId !== chain.id ? (
          <div className="py-16">
            <Notice tone="warn">
              The web app is built for {chain.name} (chain {chain.id}) but the server runs on {cfg.data.networkName} (chain {cfg.data.chainId}). Set the same NETWORK for both and restart.
            </Notice>
          </div>
        ) : !me.data ? (
          <Connect sim={Boolean(cfg.data?.sim || cfg.data?.paper)} realFunds={Boolean(cfg.data?.realFunds)} />
        ) : (
          // A page belongs to one account: on a switch it starts over, so no draft, message or number of the old one stays.
          <Fragment key={account}>{children}</Fragment>
        )}
      </main>
    </div>
  );
}

/** Which network the orders go to, always in sight: a live mainnet in green with a beating dot, a paper or simulated market in amber. */
function Network({ cfg }: { cfg: AppConfig }) {
  const [name, rest] = cfg.realFunds ? [cfg.networkName] : cfg.sim ? ['Simulated', ' market'] : cfg.paper ? ['Paper', ' trading'] : [cfg.networkName];
  const pretend = !cfg.realFunds && (cfg.sim || cfg.paper);
  return (
    <span className={cx('mr-1.5 flex min-w-0 items-center gap-2 font-mono text-[12px] font-semibold uppercase leading-none tracking-[0.04em]', cfg.realFunds ? 'text-bid-fg' : pretend ? 'text-warn' : 'text-fg-2')}>
      <span aria-hidden className={cx('size-1.5 flex-none rounded-full bg-current', cfg.realFunds && 'live-dot')} />
      <span className="truncate">{name}<span className="max-sm:sr-only">{rest}</span></span>
    </span>
  );
}

/** This page's address when no wallet can connect from this browser (none installed, no WalletConnect for a phone). */
function useNoWallet(): string | null {
  const [here, setHere] = useState<string | null>(null);
  useEffect(() => {
    if (!walletConnectReady && !(window as { ethereum?: unknown }).ethereum) setHere(`${location.host}${location.pathname}${location.search}`);
  }, []);
  return here;
}

/** Say what works instead of a wallet button that would wait forever for an extension that is not there. */
function NoWallet({ here }: { here: string }) {
  const link = 'underline underline-offset-2 hover:text-fg';
  return (
    <div className="mt-6 max-w-[52ch]">
      <Notice>
        No wallet found in this browser. Install a browser wallet such as MetaMask or Rabby and reload this page, or open it in your wallet app&apos;s own browser: <a className={link} href={`https://metamask.app.link/dapp/${here}`}>open in MetaMask</a>.
      </Notice>
    </div>
  );
}

function Connect({ sim, realFunds }: { sim: boolean; realFunds: boolean }) {
  const session = useSession();
  const noWallet = useNoWallet();
  const account = useAccount();
  // Connected on another network: the wallet has been asked to switch (lib/wallet.tsx); on a phone that request waits in the
  // wallet app. Signing works on the networks the app lists (account.chain set), not on any other.
  const wrongChain = account.isConnected && account.chainId !== undefined && account.chainId !== chain.id;
  const canSignHere = account.chain !== undefined;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const demo = async () => {
    setBusy(true);
    setError(null);
    try {
      await session.demo();
    } catch (e) {
      setError(e instanceof Error ? e.message.split('\n')[0] : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  };

  return (
    // Centred both ways in the space under the 56px header: one compact block, not two columns pushed to the edges.
    <div className="page-in relative isolate mx-auto grid min-h-[calc(100dvh-3.5rem-1px)] max-w-[64rem] content-center items-center gap-10 py-12 md:grid-cols-2 md:gap-14">
      <div>
        <Kicker>Sign In</Kicker>
        <Stacked as="h1" a="Connect" b="Wallet" className="mt-6 text-[2.6rem] md:text-[3.6rem]" />
        <p className="mt-4 max-w-[52ch] text-[16px] text-fg-2">
          Flume signs you in with a message from your wallet on {chain.name}. It costs no gas and moves no funds. Your wallet key never leaves your browser.
          {realFunds && ' This server trades real funds.'}
        </p>
        <div className="mt-8 flex flex-wrap gap-2.5">
          <Button size="lg" onClick={session.signIn} disabled={busy || noWallet !== null}>Connect Wallet</Button>
          {sim && <Button size="lg" variant="ghost" onClick={demo} disabled={busy}>{busy ? 'Opening' : 'Use a Demo Account'}</Button>}
        </div>
        {error && <p role="alert" className="mt-3 text-[13px] text-ask-fg">{error}</p>}
        {wrongChain && (
          <div className="mt-4">
            <Notice tone="warn">
              {canSignHere
                ? <>Your wallet is on another network. If your wallet app asks to switch to {chain.name}, approve it; signing in works either way, so you can also just sign the message.</>
                : <>Your wallet is on a network Flume cannot sign in on. Open your wallet app and switch to {chain.name} (or Ethereum), then sign the message.</>}
            </Notice>
          </div>
        )}
        {noWallet && <NoWallet here={noWallet} />}
      </div>
      <dl className="frost text-[14px]"><div className="frost-in divide-y divide-line">
        {[
          ['Funds Stay Put','Your collateral stays in your own account on each exchange. Flume never holds it.'],
          ['Trade-Only Key','The key you give Flume can place and cancel orders, never withdraw. Flume refuses any key that could.'],
          ['One Click to Stop','Stop cancels Flume\'s orders. Kill cancels every order and closes positions. Revoking the key on the exchange cuts access at once.'],
        ].map(([t, d], i) => (
          <div key={t} className="px-5 py-4">
            <dt className="flex items-center gap-3 font-semibold uppercase tracking-[0.05em]"><span className="num text-[12px] text-accent">0{i + 1}</span>{t}</dt>
            <dd className="mt-1 text-fg-2">{d}</dd>
          </div>
        ))}
      </div></dl>
    </div>
  );
}
