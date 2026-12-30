import { afterEach, expect, it, vi } from 'vitest';

// Before config loads: a keyed RPC URL, as QuickNode hands them out.
Object.assign(process.env, { GOVERNOR_LLM_PROVIDER: '', VENUE: 'sim', DATABASE_PATH: ':memory:', MONAD_RPC_URL: 'https://x.monad-mainnet.quiknode.pro/0123456789abcdef/', NANSEN_API_KEY: '', LLM_API_KEY: '', TELEGRAM_BOT_TOKEN: '123456:telegramSecretToken', ENVIO_API_TOKEN: '' });
const { redact } = await import('./config');
afterEach(() => vi.unstubAllEnvs());

/** The configuration a server gets that boots with these settings on top. */
async function booted(env: Record<string, string>) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
  return (await import('./config')).config;
}

it('a failed RPC call cannot put its keyed URL, or a token, into a log line', () => {
  const viemLike = 'HTTP request failed.\n\nStatus: 429\nURL: https://x.monad-mainnet.quiknode.pro/0123456789abcdef\nRequest body: {}\n\nVersion: viem@2';
  expect(redact(viemLike)).toContain('URL: https://x.monad-mainnet.quiknode.pro/…');
  expect(redact(viemLike)).not.toContain('0123456789abcdef');
  expect(redact('fetch https://api.telegram.org/bot123456:telegramSecretToken/sendMessage')).not.toContain('telegramSecretToken');
});

it('a ceiling for real funds that cannot be read, or stands alone, stops the boot instead of leaving no ceiling', async () => {
  const real = { VENUE: 'live', NETWORK: 'mainnet', TESTNET_MODE: '', ALLOW_REAL_FUNDS: 'yes', SESSION_SECRET: 's'.repeat(48), MONDAY_MASTER_KEY: Buffer.alloc(32, 7).toString('base64') };
  const caps = (q: string, i: string, d: string) => booted({ ...real, CAP_QUOTE_USD: q, CAP_INVENTORY_USD: i, CAP_DAILY_LOSS_USD: d }).then((c) => c.caps);
  expect(await caps('', '', '')).toBeNull();
  expect(await caps('100', '2000', '50')).toEqual({ quoteSizeUsd: 100, maxInventoryUsd: 2_000, maxDailyLossUsd: 50 });
  const unreadable: Parameters<typeof caps>[] = [['100', '2,000', '50'], ['100', '$2000', '50'], ['100', '2000', ''], ['', '', '50'], ['100', '0', '50'], ['100', 'Infinity', '50']];
  for (const bad of unreadable) {
    await expect(caps(...bad)).rejects.toThrow(/CAP_INVENTORY_USD.* must all be plain numbers above zero/);
  }
});

it('a server that stores testnet keys needs a key of its own to seal them with', async () => {
  const paper = { VENUE: 'paper', NETWORK: 'mainnet', SESSION_SECRET: 's'.repeat(48), MONDAY_MASTER_KEY: '' };
  expect((await booted({ ...paper, TESTNET_MODE: '' })).modes).toEqual(['paper']);
  await expect(booted({ ...paper, TESTNET_MODE: 'yes' })).rejects.toThrow(/MONDAY_MASTER_KEY is required/);
});
