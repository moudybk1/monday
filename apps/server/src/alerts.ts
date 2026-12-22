// What Flume tells a user who is not looking at the page it happened on: the list behind the bell in the app, kept per
// account, and the user's own Telegram chat once they link it.

import { randomBytes } from 'node:crypto';
import { VENUES, type Alert, type AlertFeed, type AlertView, type AppMode, type VenueId } from '@monday/core';
import { config } from './config';
import { db } from './db';

const LISTED = 50;

/**
 * Keep an alert for the account's owner, and send it to their Telegram when it should find them (`push`). The same words
 * within `everyMs` of the last time are dropped: a cause that repeats every minute (a dead connection) is told once.
 */
export function tell(ledger: number, severity: Alert['severity'], message: string, push: boolean, everyMs = 0): void {
  const now = Date.now();
  if (everyMs && db.prepare('select 1 from alerts where user_id = ? and message = ? and at > ?').get(ledger, message, now - everyMs)) return;
  db.prepare('insert into alerts (user_id, at, severity, message, push) values (?,?,?,?,?)').run(ledger, now, severity, message, push ? 1 : 0);
  if (!push) return;
  const to = db.prepare('select va.venue, va.mode, u.telegram_chat as chat from venue_accounts va join users u on u.id = va.user_id where va.ledger = ?')
    .get(ledger) as { venue: VenueId; mode: AppMode; chat: string | null } | undefined;
  if (to?.chat) void sendTelegram(to.chat, `${VENUES[to.venue].name}${to.mode === 'mainnet' ? '' : ` (${to.mode})`}\n${message}`);
}

/** The latest alerts of every account the user has, on any venue, and the last one they have seen. */
export function alertFeed(uid: number): AlertFeed {
  const u = db.prepare('select alerts_seen as seen, telegram_chat as chat from users where id = ?').get(uid) as { seen: number | null; chat: string | null } | undefined;
  const rows = db.prepare(`select a.id, a.at, a.severity, a.message, a.push, va.venue, va.mode from alerts a join venue_accounts va on va.ledger = a.user_id
    where va.user_id = ? order by a.id desc limit ?`).all(uid, LISTED) as unknown as (Omit<AlertView, 'push'> & { push: number })[];
  return { alerts: rows.map((r) => ({ ...r, push: r.push === 1 })), seen: u?.seen ?? 0, telegram: !config.telegram.token ? 'off' : u?.chat ? 'linked' : 'unlinked' };
}

export const alertsSeen = (uid: number, id: number) => void db.prepare('update users set alerts_seen = max(coalesce(alerts_seen, 0), ?) where id = ?').run(id, uid);

// ---- Telegram ----

/** One call to the Bot API. Throws with Telegram's own words, and its `code` (403: the user blocked the bot). */
async function bot<T>(method: string, body: object, ms = 10_000): Promise<T> {
  const res = await fetch(`https://api.telegram.org/bot${config.telegram.token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms),
  });
  const r = (await res.json()) as { ok: boolean; result: T; description?: string; error_code?: number };
  if (!r.ok) throw Object.assign(new Error(r.description ?? 'Telegram refused the request.'), { code: r.error_code });
  return r.result;
}

/** Send a message; it is dropped when Telegram is off or down (the list in the app has it). Someone who blocked the bot is unlinked. */
export async function sendTelegram(chat: string, text: string): Promise<void> {
  if (!config.telegram.token || !chat) return;
  await bot('sendMessage', { chat_id: chat, text }).catch((e: { code?: number }) => {
    if (e.code === 403) db.prepare('update users set telegram_chat = null where telegram_chat = ?').run(chat);
  });
}

const CODE_MS = 10 * 60_000;
const codes = new Map<string, { uid: number; until: number }>();
let botName: string | null = null;
let listening = false;
let offset = 0;

/**
 * A one-time link that opens the bot. Pressing Start there sends the code in it back from the user's own chat, which is
 * how Flume learns the chat and whose it is.
 */
export async function telegramLink(uid: number): Promise<string> {
  botName ??= (await bot<{ username: string }>('getMe', {})).username;
  for (const [code, c] of codes) if (c.uid === uid) codes.delete(code);
  const code = randomBytes(16).toString('hex');
  codes.set(code, { uid, until: Date.now() + CODE_MS });
  void listen();
  return `https://t.me/${botName}?start=${code}`;
}
export const unlinkTelegram = (uid: number) => void db.prepare('update users set telegram_chat = null where id = ?').run(uid);

const waiting = () => {
  for (const [code, c] of codes) if (c.until < Date.now()) codes.delete(code);
  return codes.size > 0;
};
/** Read the bot's messages while a link waits to be used, and only then. (One server per bot: Telegram lets one listen.) */
async function listen(): Promise<void> {
  if (listening) return;
  listening = true;
  while (waiting()) {
    try {
      const updates = await bot<{ update_id: number; message?: { text?: string; chat: { id: number; type: string } } }[]>('getUpdates', { offset, timeout: 20, allowed_updates: ['message'] }, 30_000);
      for (const { update_id, message: m } of updates) {
        offset = update_id + 1;
        const code = /^\/start ([0-9a-f]{32})$/.exec(m?.text ?? '')?.[1];
        const c = code ? codes.get(code) : undefined;
        // A private chat only: a group would show the account's results to everyone in it.
        if (!c || m!.chat.type !== 'private') continue;
        codes.delete(code!);
        db.prepare('update users set telegram_chat = ? where id = ?').run(String(m!.chat.id), c.uid);
        void sendTelegram(String(m!.chat.id), "Linked. Flume sends your accounts' warnings and results here. Unlink it from the bell in the app.");
      }
    } catch {
      await new Promise((r) => setTimeout(r, 3_000).unref());
    }
  }
  listening = false;
}
