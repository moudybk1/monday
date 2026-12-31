import { expect, it, vi } from 'vitest';

// The governor against an OpenAI-compatible LLM, with the network replaced: what each kind of review asks for.
Object.assign(process.env, {
  VENUE: 'sim', DATABASE_PATH: ':memory:', GOVERNOR_LLM_PROVIDER: '', LLM_PROVIDER: 'openai-compatible', LLM_BASE_URL: 'https://llm.test/v1', LLM_API_KEY: 'k', LLM_MODEL: 'test-model', LLM_THINKING_OFF: 'yes',
});
const { decide, fallbackDecision, sameMarket } = await import('./governor');
const { PRESETS } = await import('@monday/core');

const w = { netUsd: 0, grossUsd: 0, imbalance: 0, z: 0, n: 0 };
const params = { spread_mult: 1, skew_bias_bps: 0, size_mult: 1, max_inventory_usd: 225, ttl_min: 15, regime: 'calm' as const, market: 'BTC' as const, enabled: true };
const ctx = {
  market: 'BTC' as const, signal: { sym: 'BTC' as const, at: 0, stale: false, S: 0, w5: w, w15: w, w60: w }, topTrades: [], mark: 85_000, sigma1mBps: 2,
  sigmaMedianBps: 2, fundingRate: 0, inventoryUsd: 0, pnlTodayUsd: 0, feesUsd: 0, avgMarkout1mBps: null, lossLimitUsedPct: 0, policy: PRESETS.balanced,
  lean: false, prev: null, fills1h: 0, markoutSamples1h: 0, quotedPct1h: null, inventoryAgeMin: null, inventoryStage: 'normal', feedAgeMs: 50,
  orderLatencyMs: null, proposal: params,
};

it('asks the LLM to reason on a scheduled review and not on an early one', async () => {
  const bodies: Record<string, unknown>[] = [];
  const answer = { market: 'BTC', enabled: true, spread_mult: 2, skew_bias_bps: 0, size_mult: 0.5, max_inventory_usd: 100, ttl_min: 15, regime: 'active', reason: 'Selling picked up.' };
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(answer) } }] }));
  });
  expect((await decide(ctx)).source).toBe('governor');
  expect((await decide(ctx, true)).source).toBe('governor');
  expect(bodies[0]).not.toHaveProperty('thinking'); // scheduled: the LLM thinks it through
  expect(bodies[1]).toMatchObject({ model: 'test-model', thinking: { type: 'disabled' } }); // early: an answer in seconds
  vi.unstubAllGlobals();
});

it('pays for so many reviews a day: accounts that are free to open share a quarter, and a new runner does not ask again', async () => {
  vi.resetModules();
  process.env.GOVERNOR_DAILY_CAP = '8';
  vi.useFakeTimers({ toFake: ['Date'], now: Date.UTC(2026, 0, 1, 12) });
  const { decide } = await import('./governor');
  let calls = 0;
  vi.stubGlobal('fetch', async () => {
    calls++;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ...params, reason: 'Quiet market.' }) } }] }));
  });
  const review = async (ledger: number, real: boolean) => (await decide(ctx, false, { ledger, real })).source;
  expect([await review(1, false), await review(1, false)]).toEqual(['governor', 'fallback']); // the key removed and added again
  expect([await review(2, false), await review(3, false), await review(4, false)]).toEqual(['governor', 'fallback', 'fallback']); // 2 of 8
  const real = [];
  for (let i = 10; i < 20; i++) real.push(await review(i, true));
  expect(real.filter((s) => s === 'governor')).toHaveLength(6);
  expect(calls).toBe(8);
  vi.setSystemTime(Date.UTC(2026, 0, 2));
  expect([await review(1, false), await review(10, true)]).toEqual(['governor', 'governor']); // a new day
  vi.useRealTimers();
  vi.unstubAllGlobals();
  delete process.env.GOVERNOR_DAILY_CAP;
});

it('tells the LLM about Smart Traders only while their feed is on', async () => {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => {
    asked.push(init.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ...params, reason: 'Quiet market.' }) } }] }));
  });
  await decide(ctx);
  await decide({ ...ctx, noSmartMoney: true });
  const flow = /smart.?trader|lean_allowed|largest_recent_trades|last_60m/i;
  expect(asked[0]).toMatch(flow);
  expect(asked[1]).not.toMatch(flow); // off: no zeros for the model to report as "Smart Traders traded $0"
  expect(asked[1]).toMatch(/volatility_1m_bps/);
  await decide({ ...ctx, sigma1mBps: 0, sigmaMedianBps: 0 });
  expect(JSON.parse(JSON.parse(asked[2]).messages[1].content)).toMatchObject({ volatility_1m_bps: null, typical_volatility_1m_bps: null }); // unknown is not zero
  expect(fallbackDecision({ ...ctx, noSmartMoney: true }).params.reason).not.toMatch(flow);
  vi.unstubAllGlobals();
});

it('takes the answer for a market whose name is not all capital letters, and never one for another market', async () => {
  for (const market of ['kPEPE', '1000PEPE', 'AI16Z']) {
    // The model answers with the market exactly as it was asked.
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ ...params, market, reason: 'Quiet market.' }) } }] })));
    expect([market, (await decide({ ...ctx, market } as never)).source]).toEqual([market, 'governor']);
  }
  vi.unstubAllGlobals();
  for (const said of ['SOL', 'sol', 'SOL-PERP', 'SOL/USD', 'SOLUSDT', 'SOL-USD-PERP']) expect([said, sameMarket(said, 'SOL')]).toEqual([said, true]);
  for (const said of ['SOLV', 'BTC', 'SO', 'SOL2-PERP', '']) expect([said, sameMarket(said, 'SOL')]).toEqual([said, false]);
  expect(sameMarket('KPEPE', 'kPEPE')).toBe(true);
  expect(sameMarket('PEPE', 'kPEPE')).toBe(false); // a thousandth of the size
});
