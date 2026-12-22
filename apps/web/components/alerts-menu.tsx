'use client';

import { BellIcon } from '@phosphor-icons/react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { VENUES, type AlertFeed, type AlertView, type AppMode } from '@monday/core';
import { api } from '@/lib/api';
import { ago } from '@/lib/format';
import { Dropdown } from './new-menu';
import { Button, ButtonLink, cx } from './ui';
import { MODE_NAMES } from './venue-picker';

const DOT = { info: 'bg-accent', warn: 'bg-warn', critical: 'bg-ask' } as const;

/** Whether this browser shows alerts itself: the user turned it on here, and the browser allows it. */
const NOTIFY = 'flume.notify';
function notifies(): boolean {
  try {
    return typeof Notification !== 'undefined' && Notification.permission === 'granted' && localStorage.getItem(NOTIFY) === '1';
  } catch {
    return false;
  }
}
/** False where the browser has the API but shows nothing from a page (Chrome on Android). */
function show(title: string, body: string, tag: string): boolean {
  try {
    const n = new Notification(title, { body, tag }); // the tag makes one of what several open tabs show
    n.onclick = () => {
      window.focus();
      n.close();
    };
    return true;
  } catch {
    return false;
  }
}

/**
 * The bell in the header: what Flume told the user on any of their accounts, on every page of the app, and the places it
 * can reach them away from it. The server keeps the list and the Telegram chat; the browser's switch is this browser's.
 */
export function AlertsMenu({ wallet, mode }: { wallet: string; mode?: AppMode }) {
  const qc = useQueryClient();
  const key = ['alerts', wallet];
  const [browser, setBrowser] = useState(false);
  useEffect(() => setBrowser(notifies()), []);
  // The link that connects Telegram, from pressing Connect until the server hears from the chat.
  const [link, setLink] = useState<string | null>(null);
  const feed = useQuery({
    queryKey: key, queryFn: () => api<AlertFeed>('/alerts'),
    refetchInterval: link ? 4_000 : 20_000, refetchIntervalInBackground: browser || link != null,
  }).data;
  useEffect(() => {
    if (feed?.telegram === 'linked') setLink(null);
  }, [feed?.telegram]);

  const told = useRef<number | null>(null);
  useEffect(() => {
    if (!feed) return;
    const newest = feed.alerts[0]?.id ?? 0;
    const from = told.current ?? newest; // what was there when the page opened is not news
    told.current = Math.max(from, newest);
    if (!browser || document.hasFocus()) return;
    for (const a of feed.alerts) if (a.push && a.id > from) show(`Flume · ${VENUES[a.venue].name}`, a.message, `flume-${a.id}`);
  }, [feed, browser]);

  const fresh = feed?.alerts.filter((a) => a.id > feed.seen) ?? [];
  const seen = (id: number) => {
    qc.setQueryData<AlertFeed>(key, (f) => f && { ...f, seen: Math.max(f.seen, id) });
    void api('/alerts/seen', { method: 'POST', body: { id } }).catch(() => {}); // the next poll shows them as new again
  };
  return (
    // On a phone the header's first row is full, so the bell sits at the end of the row of sections under it.
    <Dropdown
      className="absolute right-4 top-[63px] sm:relative sm:right-auto sm:top-auto" menuClassName="right-0 w-[min(22rem,calc(100vw-2rem))] !py-0"
      summaryClassName="relative size-7 justify-center rounded-sm border border-line-2 text-fg-2 hover:bg-raised hover:text-fg"
      summary={(
        <>
          <BellIcon size={14} aria-hidden />
          <span className="sr-only">Alerts{fresh.length ? `, ${fresh.length} new` : ''}</span>
          {fresh.length > 0 && (
            <span aria-hidden className={cx('num absolute -right-1.5 -top-1.5 grid h-4 min-w-4 place-items-center rounded-full px-1 text-[10px] font-semibold leading-none', fresh.some((a) => a.severity === 'critical') ? 'bg-ask-deep text-white' : 'bg-accent text-accent-fg')}>
              {fresh.length > 9 ? '9+' : fresh.length}
            </span>
          )}
        </>
      )}
    >
      {feed ? <List feed={feed} mode={mode} onSeen={seen} /> : <p className="px-3 py-3 text-[13px] text-fg-3">Loading alerts</p>}
      <Channels
        telegram={feed?.telegram ?? 'off'} link={link} onLink={setLink} onChange={() => qc.invalidateQueries({ queryKey: key })}
        browser={browser} onBrowser={setBrowser}
      />
    </Dropdown>
  );
}

function List({ feed, mode, onSeen }: { feed: AlertFeed; mode?: AppMode; onSeen: (id: number) => void }) {
  // What was new when the menu opened stays marked while it is open.
  const [was] = useState(feed.seen);
  const newest = feed.alerts[0]?.id ?? 0;
  useEffect(() => {
    if (newest > feed.seen) onSeen(newest);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once for each new alert that arrives while it is open
  }, [newest]);
  if (!feed.alerts.length) return <p className="px-3 py-3 text-[13px] text-fg-2">Nothing yet. Flume writes here when a plan ends, a limit stops it, or an exchange stops answering.</p>;
  const when = (t: number) => (Date.now() - t < 86_400_000 ? `${ago(t)} ago` : new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }));
  const where = (a: AlertView) => `${VENUES[a.venue].name}${mode && a.mode !== mode ? ` ${MODE_NAMES[a.mode]}` : ''}`;
  return (
    <ul className="scroll max-h-[min(24rem,50dvh)] divide-y divide-line">
      {feed.alerts.map((a) => (
        <li key={a.id} className="flex gap-2.5 px-3 py-2">
          <span aria-hidden className={cx('mt-[7px] size-1.5 flex-none rounded-full', a.id > was || a.severity === 'critical' ? DOT[a.severity] : 'bg-line-2')} />
          <span className="min-w-0">
            <span className={cx('num block text-[13px] leading-snug [overflow-wrap:anywhere]', a.id > was ? 'text-fg' : 'text-fg-2')}>{a.message}</span>
            <span className="mt-0.5 block text-[12px] text-fg-3">{where(a)} · <span className="num">{when(a.at)}</span></span>
          </span>
        </li>
      ))}
    </ul>
  );
}

/** Where else the alerts that matter go: a plan that ended, a limit that stopped the market maker, a connection that is down. */
function Channels({ telegram, link, onLink, onChange, browser, onBrowser }: {
  telegram: AlertFeed['telegram']; link: string | null; onLink: (url: string | null) => void; onChange: () => void; browser: boolean; onBrowser: (on: boolean) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState(() => typeof Notification !== 'undefined' && Notification.permission === 'denied');
  const canShow = typeof Notification !== 'undefined';
  if (telegram === 'off' && !canShow) return null;

  const call = async (method: 'POST' | 'DELETE') => {
    setBusy(true);
    setError(null);
    try {
      const r = await api<{ url?: string }>('/alerts/telegram', { method });
      onLink(r.url ?? null);
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Request failed.');
    } finally {
      setBusy(false);
    }
  };
  const toggle = async () => {
    setError(null);
    if (!browser) {
      const allowed = await Notification.requestPermission();
      setBlocked(allowed === 'denied');
      if (allowed !== 'granted') return;
      // The first one says it works, and finds out where it does not.
      if (!show('Flume', 'Alerts are on in this browser.', 'flume-on')) return setError('This browser shows no notifications from a page. Use Telegram, or Flume on a computer.');
    }
    localStorage.setItem(NOTIFY, browser ? '0' : '1');
    onBrowser(!browser);
  };

  return (
    <div className="border-t border-line-2 pb-1">
      <p className="label px-3 pb-0.5 pt-2">Also Send Them To</p>
      {telegram !== 'off' && (
        <Channel
          title="Telegram"
          text={telegram === 'linked' ? 'Connected to your chat.' : link ? 'Press Start in the chat that opens. The link works once, for 10 minutes.' : 'Your own chat with the Flume bot.'}
        >
          {telegram === 'linked' ? <Button size="xs" variant="ghost" disabled={busy} onClick={() => void call('DELETE')}>Disconnect</Button>
            : link ? <ButtonLink size="xs" href={link} target="_blank" rel="noopener noreferrer">Open Telegram</ButtonLink>
              : <Button size="xs" variant="ghost" disabled={busy} onClick={() => void call('POST')}>Connect</Button>}
        </Channel>
      )}
      {canShow && (
        <Channel title="This Browser" text={blocked ? "Blocked in this browser's settings for the site." : 'While a Flume tab is open and you look at something else.'}>
          <Button size="xs" variant="ghost" disabled={blocked} aria-pressed={browser} onClick={() => void toggle()}>{browser ? 'Turn Off' : 'Turn On'}</Button>
        </Channel>
      )}
      {error && <p role="alert" className="px-3 pb-1.5 text-[12px] text-ask-fg">{error}</p>}
    </div>
  );
}

function Channel({ title, text, children }: { title: string; text: string; children: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 px-3 py-1.5">
      <span className="min-w-0">
        <span className="block text-[13px] font-semibold text-fg">{title}</span>
        <span className="mt-0.5 block text-[12px] leading-snug text-fg-2">{text}</span>
      </span>
      {children}
    </div>
  );
}
