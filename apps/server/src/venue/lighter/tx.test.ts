// The nonce rules, replayed against a fake API: nonces come from Lighter or follow one it accepted, a refused
// transaction leaves its nonce for the next, an invalid-nonce refusal resyncs, and a send whose outcome is unknown is
// looked up before its nonce is used again.

import assert from 'node:assert/strict';
import { afterEach, it, vi } from 'vitest';
import { VenueError } from '../types';
import { LighterApiError, LighterTransportError } from './rest';
import { TxSender, UnknownOutcome, type TxApi } from './tx';

afterEach(() => vi.useRealTimers());

function fakeApi(script: ((nonce: number) => string | Error)[], nonces: number[], landed = false) {
  const sent: number[] = [];
  const signed: number[] = [];
  let fetched = 0;
  const api: TxApi = {
    nextNonce: async () => nonces[Math.min(fetched++, nonces.length - 1)],
    sendTx: async (_t, info) => {
      const n = JSON.parse(info).Nonce as number;
      sent.push(n);
      const r = script.shift()?.(n) ?? `hash-${n}`;
      if (r instanceof Error) throw r;
      return r;
    },
    txExists: async () => landed,
  };
  const sign = (nonce: number) => (signed.push(nonce), { txType: 14, txInfo: JSON.stringify({ Nonce: nonce }), txHash: `local-${nonce}` });
  return { api, sent, signed, sign, fetches: () => fetched };
}

it('takes the nonce from Lighter once, then counts up from what Lighter accepted, in order', async () => {
  const { api, sent, sign, fetches } = fakeApi([], [41]);
  let requests = 0;
  const s = new TxSender(api, () => 40, () => requests++);
  const hashes = await Promise.all([s.send(sign), s.send(sign), s.send(sign, true)]);
  assert.deepEqual(sent, [41, 42, 43]);
  assert.deepEqual(hashes, ['hash-41', 'hash-42', 'hash-43']);
  assert.equal(fetches(), 1);
  assert.equal(requests, 4); // one nextNonce, three sendTx
});

it('a transaction the API refused leaves its nonce unused: the next transaction takes it', async () => {
  const { api, sent, sign, fetches } = fakeApi([() => new LighterApiError(21739, 'not enough margin to create the order')], [7]);
  const s = new TxSender(api, () => 40);
  await assert.rejects(s.send(sign), (e) => e instanceof VenueError && e.code === 'rejected' && /21739/.test(e.message));
  await s.send(sign);
  assert.deepEqual(sent, [7, 7]);
  assert.equal(fetches(), 1);
});

it('an invalid-nonce refusal reads the nonce again and signs the same intent once more', async () => {
  const { api, sent, signed, sign, fetches } = fakeApi([() => new LighterApiError(21104, 'invalid nonce')], [10, 12]);
  const s = new TxSender(api, () => 40);
  assert.equal(await s.send(sign), 'hash-12');
  assert.deepEqual([sent, signed, fetches()], [[10, 12], [10, 12], 2]);
  // Twice in a row is not retried again.
  const again = fakeApi([() => new LighterApiError(21104, 'invalid nonce'), () => new LighterApiError(21104, 'invalid nonce')], [1, 2]);
  await assert.rejects(new TxSender(again.api, () => 40).send(again.sign), /21104/);
});

it('a send with no answer is looked up by hash before its nonce is used again', async () => {
  vi.useFakeTimers();
  // It landed, though nextNonce has not counted it yet: the next transaction must not reuse 5.
  const a = fakeApi([() => new LighterTransportError('socket hang up')], [5, 5], true);
  const s = new TxSender(a.api, () => 40);
  await assert.rejects(s.send(a.sign), (e) => e instanceof UnknownOutcome && e.code === 'disconnected');
  const next = s.send(a.sign);
  await vi.advanceTimersByTimeAsync(2_000);
  await next;
  assert.deepEqual(a.sent, [5, 6]);

  // It never arrived: Lighter's nextNonce is the truth.
  const b = fakeApi([() => new LighterTransportError('timeout')], [5, 5], false);
  const t = new TxSender(b.api, () => 40);
  await assert.rejects(t.send(b.sign), UnknownOutcome);
  const retry = t.send(b.sign);
  await vi.advanceTimersByTimeAsync(2_000);
  await retry;
  assert.deepEqual(b.sent, [5, 5]);
});

it("holds to the tier's transactions a minute: orders are refused, cancels wait their turn", async () => {
  vi.useFakeTimers({ now: 0 });
  const { api, sent, sign } = fakeApi([], [0]);
  const s = new TxSender(api, () => 2);
  await s.send(sign);
  await s.send(sign);
  await assert.rejects(s.send(sign), (e) => e instanceof VenueError && e.code === 'rate_limited');
  const cancel = s.send(sign, true);
  await vi.advanceTimersByTimeAsync(59_000);
  assert.equal(sent.length, 2);
  await vi.advanceTimersByTimeAsync(1_100);
  await cancel;
  assert.deepEqual(sent, [0, 1, 2]);
});

it('a signer error sends nothing and keeps the nonce; a stopped sender sends nothing', async () => {
  const { api, sent, sign } = fakeApi([], [3]);
  const s = new TxSender(api, () => 40);
  await assert.rejects(s.send(() => { throw new Error('bad args'); }), (e) => e instanceof VenueError && e.code === 'rejected');
  await s.send(sign);
  assert.deepEqual(sent, [3]);
  s.stop();
  await assert.rejects(s.send(sign), /closed/);
  assert.deepEqual(sent, [3]);
});
