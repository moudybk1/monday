import { afterEach, expect, it, vi } from 'vitest';

// Before config loads: nothing in this test may touch a real database, chain or bot.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', NANSEN_API_KEY: '', LLM_API_KEY: '', MONDAY_REGISTRY_ADDRESS: '', ENVIO_API_TOKEN: '', TELEGRAM_BOT_TOKEN: 'test-bot-token', TELEGRAM_CHAT_ID: '' });
const { alertFeed, alertsSeen, telegramLink, tell, unlinkTelegram } = await import('./alerts');
const { saveVenueKey } = await import('./accounts');
const { upsertUser } = await import('./db');

afterEach(() => void vi.unstubAllGlobals());
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((ok) => setImmediate(ok));
};
const account = (uid: number, venue: 'hyperliquid' | 'aster', mode: 'paper' | 'testnet' = 'paper') => saveVenueKey(uid, venue, mode, { wallet: `0x${uid}`, accountId: 0, token: 't', secret: 's' });

/** Telegram as a script: what it was asked, and what the bot's users have written to it since. */
function telegram() {
  const calls: { method: string; body: Record<string, unknown> }[] = [];
  const inbox: { update_id: number; message: { text?: string; chat: { id: number; type: string } } }[] = [];
  let blocked: string | null = null;
  vi.stubGlobal('fetch', async (url: string, init: { body: string }) => {
    const method = url.split('/').at(-1)!;
    const body = JSON.parse(init.body) as Record<string, unknown>;
    expect(url).toBe(`https://api.telegram.org/bottest-bot-token/${method}`);
    calls.push({ method, body });
    await new Promise((ok) => setImmediate(ok)); // long polling waits; here just long enough for the test to go on
    const ok = (result: unknown) => ({ json: async () => ({ ok: true, result }) });
    if (method === 'getMe') return ok({ username: 'flume_test_bot' });
    if (method === 'getUpdates') return ok(inbox.filter((u) => u.update_id >= Number(body.offset)));
    if (body.chat_id === blocked) return { json: async () => ({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }) };
    return ok({});
  });
  let n = 100;
  return {
    calls, sent: () => calls.filter((c) => c.method === 'sendMessage').map((c) => [c.body.chat_id, c.body.text]),
    write: (chat: number, text: string, type = 'private') => void inbox.push({ update_id: n++, message: { text, chat: { id: chat, type } } }),
    block: (chat: string) => void (blocked = chat),
  };
}

it("lists what Flume told a user about any of their accounts, newest first, and nobody else's", () => {
  const [a, b] = [upsertUser('0xalerta'), upsertUser('0xalertb')];
  tell(account(a, 'hyperliquid'), 'info', 'first', false);
  tell(account(a, 'aster', 'testnet'), 'critical', 'second', true);
  tell(account(b, 'hyperliquid'), 'warn', 'not theirs', true);
  const feed = alertFeed(a);
  expect(feed.alerts.map((x) => [x.venue, x.mode, x.severity, x.message, x.push])).toEqual([['aster', 'testnet', 'critical', 'second', true], ['hyperliquid', 'paper', 'info', 'first', false]]);
  expect(feed).toMatchObject({ seen: 0, telegram: 'unlinked' });
  // Seen moves forward only: an older tab does not bring the dots back.
  alertsSeen(a, feed.alerts[0].id);
  alertsSeen(a, feed.alerts[1].id);
  expect(alertFeed(a).seen).toBe(feed.alerts[0].id);
  expect(alertFeed(b).seen).toBe(0);
});

it('tells the same thing once within its time, per account', () => {
  const uid = upsertUser('0xnag');
  const [hl, aster] = [account(uid, 'hyperliquid'), account(uid, 'aster')];
  for (let i = 0; i < 3; i++) tell(hl, 'warn', 'connection down', true, 3_600_000);
  tell(aster, 'warn', 'connection down', true, 3_600_000);
  tell(hl, 'info', 'closed', true);
  tell(hl, 'info', 'closed', true); // a result is never taken for a repeat
  expect(alertFeed(uid).alerts.map((x) => `${x.venue} ${x.message}`)).toEqual(['hyperliquid closed', 'hyperliquid closed', 'aster connection down', 'hyperliquid connection down']);
});

it("links the chat that sends the code back, once and only a private one, then sends it the account's pushes until unlinked", async () => {
  const tg = telegram();
  const uid = upsertUser('0xtelegram');
  const ledger = account(uid, 'hyperliquid');
  const url = await telegramLink(uid);
  const code = /^https:\/\/t\.me\/flume_test_bot\?start=([0-9a-f]{32})$/.exec(url)![1];
  tg.write(-5, `/start ${code}`, 'group');
  tg.write(666, '/start 00000000000000000000000000000000');
  await settle();
  expect(alertFeed(uid).telegram).toBe('unlinked');
  tg.write(42, `/start ${code}`);
  await settle();
  expect(alertFeed(uid).telegram).toBe('linked');
  expect(tg.sent()).toEqual([['42', expect.stringMatching(/^Linked\./)]]);
  // The code is spent, and with none left waiting nobody reads the bot's messages.
  tg.write(666, `/start ${code}`);
  await settle();
  const asked = tg.calls.length;
  await settle();
  expect(tg.calls.length).toBe(asked);

  tell(ledger, 'info', 'only listed', false);
  tell(ledger, 'info', 'TWAP long BTC: done', true);
  await settle();
  expect(tg.sent().slice(1)).toEqual([['42', 'Hyperliquid (paper)\nTWAP long BTC: done']]);

  tg.block('42');
  tell(ledger, 'warn', 'blocked', true);
  await settle();
  expect(alertFeed(uid).telegram).toBe('unlinked'); // they blocked the bot: Flume stops writing to them
  unlinkTelegram(uid);
  tell(ledger, 'warn', 'after', true);
  await settle();
  expect(tg.sent()).toHaveLength(3);
});
