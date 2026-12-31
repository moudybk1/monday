import { afterEach, beforeEach, expect, test, vi } from 'vitest';

// The tab's account decides whose orders a click moves, so: it is the tab's own, and every call names it.
const store = new Map<string, string>();
const calls: { headers: Record<string, string>; init: RequestInit }[] = [];

beforeEach(() => {
  vi.resetModules();
  store.clear();
  calls.length = 0;
  vi.stubGlobal('window', {});
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
  vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
    calls.push({ headers: init.headers as Record<string, string>, init });
    return new Response('{}');
  });
});
afterEach(() => vi.unstubAllGlobals());

test('a tab opens on the stored account and keeps it when another tab switches', async () => {
  store.set('flume.venue', 'paradex');
  const { accountKey, currentVenue, showOn } = await import('./venue');
  expect(currentVenue()).toBe('paradex');
  store.set('flume.venue', 'aster'); // another tab
  expect(currentVenue()).toBe('paradex');
  showOn({ venue: 'dydx', mode: 'testnet' });
  expect(accountKey()).toBe('testnet:dydx');
  expect([store.get('flume.venue'), store.get('flume.mode')]).toEqual(['dydx', 'testnet']);
});

test('a call names the shown account, or the one it was given, and never as a fetch option', async () => {
  const { showOn } = await import('./venue');
  const { api } = await import('./api');
  showOn({ venue: 'paradex', mode: 'paper' });
  await api('/state');
  await api('/policy/confirm', { method: 'POST', body: {}, venue: 'aster', mode: 'testnet' });
  expect(calls.map((c) => [c.headers['x-flume-venue'], c.headers['x-flume-mode']])).toEqual([['paradex', 'paper'], ['aster', 'testnet']]);
  for (const c of calls) expect(Object.keys(c.init)).not.toEqual(expect.arrayContaining(['mode'])); // fetch has a `mode` of its own
});

test("a tab's own calls name its account there; another venue's go to the first one, unless told which", async () => {
  const { accountKey, showOn } = await import('./venue');
  const { api } = await import('./api');
  showOn({ venue: 'paradex', mode: 'paper', slot: 2 });
  expect(accountKey()).toBe('paper:paradex:2');
  await api('/state');
  await api('/account', { venue: 'aster' });
  await api('/account', { venue: 'aster', slot: 1 });
  expect(calls.map((c) => [c.headers['x-flume-venue'], c.headers['x-flume-slot']])).toEqual([['paradex', '2'], ['aster', '0'], ['aster', '1']]);
});

test('each venue opens on the account last shown there', async () => {
  const { currentSlot, lastSlot, showOn } = await import('./venue');
  showOn({ venue: 'paradex', mode: 'paper', slot: 2 });
  showOn({ venue: 'aster', mode: 'paper', slot: 0 });
  expect(currentSlot()).toBe(0);
  expect([lastSlot('paradex', 'paper'), lastSlot('paradex', 'testnet'), lastSlot('aster', 'paper')]).toEqual([2, 0, 0]);
});

test('a tab that picked no mode names the one its page was drawn in, and lets go of one the server refuses', async () => {
  const { currentMode, showOn } = await import('./venue');
  const { ACCOUNT_CHANGED, api, showMode } = await import('./api');
  const modes = () => calls.splice(0).map((c) => c.headers['x-flume-mode']);
  await api('/config');
  showMode('paper');
  await api('/manual/orders', { method: 'POST', body: {} });
  await api('/policy/confirm', { method: 'POST', body: {}, mode: null }); // as a page that signs for minutes remembers it
  showOn({ venue: 'paradex', mode: 'testnet' });
  showMode('testnet');
  await api('/manual/orders', { method: 'POST', body: {} });
  await api('/policy/confirm', { method: 'POST', body: {}, mode: null }); // begun before the switch: not testnet's
  expect(modes()).toEqual([undefined, 'paper', 'paper', 'testnet', undefined]);

  const heard: string[] = [];
  vi.stubGlobal('window', { dispatchEvent: (e: Event) => void heard.push(e.type) });
  vi.stubGlobal('fetch', async () => new Response('{"error":"mode_changed","message":"This page is out of date."}', { status: 409 }));
  await expect(api('/agent/start', { method: 'POST', body: {} })).rejects.toThrow('out of date');
  expect([currentMode(), store.get('flume.mode'), heard]).toEqual([null, undefined, [ACCOUNT_CHANGED]]);
});
