// One reconnecting indexer WebSocket, shared by the market-data feed and each trading venue: exponential backoff capped
// at 30 s, a silence watchdog, and a check that no message went missing.

import WebSocket from 'ws';

export interface Link {
  /** False when the socket is not open; the frame is dropped. */
  send(frame: unknown): boolean;
  /** Drop the socket and come back through the normal close path (a lost message, a stale stream). */
  bounce(): void;
  /** The session is healthy: reset the reconnect backoff. */
  ok(): void;
  stop(): void;
}

export interface LinkHandlers {
  /** Socket opened: subscribe now. */
  open(): void;
  frame(msg: any): void;
  /** Socket closed. Return false to stay down. */
  closed(code: number, reason: string): boolean;
}

// Every connection here subscribes to block heights, which arrive every ~0.6 s (measured 2026-12-17), so 10 s of
// silence is a half-open connection or a stuck indexer.
const SILENCE_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;
// The indexer numbers every message on a connection (`message_id`, from 0, contiguous; checked over 3,721 messages).
// Subscription answers come back out of order while their snapshots load, so a gap is only a loss once it has stayed
// open this long. A lost book delta would leave a level that is not there, so the link is dropped and rebuilt.
const HOLE_MS = 3_000;
const MAX_HOLES = 1_000;

export function openLink(url: string, h: LinkHandlers): Link {
  let ws: WebSocket | undefined;
  let attempt = 0;
  let lastFrameAt = 0;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let maxId = -1;
  const holes = new Map<number, number>(); // message id -> when it went missing

  const connect = () => {
    const sock = (ws = new WebSocket(url));
    lastFrameAt = Date.now();
    maxId = -1;
    holes.clear();
    sock.on('open', () => h.open());
    sock.on('message', (raw) => {
      lastFrameAt = Date.now();
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        console.error('[dydx] unparseable frame from the indexer');
        return;
      }
      if (typeof msg !== 'object' || msg === null) return; // `null` is valid JSON, and reading it would throw past the catch below
      if (!track(msg.message_id)) return void sock.terminate();
      try {
        h.frame(msg);
      } catch (e) {
        // Never log the frame itself. A handler bug must not take the socket (or the process) down.
        console.error('[dydx] frame handler failed:', e instanceof Error ? e.message : e);
      }
    });
    sock.on('error', () => {}); // 'close' always follows and carries the outcome
    sock.on('close', (code, reason) => {
      if (stopped) return;
      ws = undefined;
      if (!h.closed(code, reason.toString())) return stop();
      // 1001 / 1012: the indexer is restarting; come straight back.
      retry = setTimeout(connect, code === 1001 || code === 1012 ? 0 : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt++));
    });
  };

  /** Records a message id; false when the gaps are past saving. */
  const track = (id: unknown): boolean => {
    if (typeof id !== 'number') return true;
    if (id > maxId + 1) {
      if (id - maxId - 1 > MAX_HOLES) return false;
      for (let k = maxId + 1; k < id; k++) holes.set(k, Date.now());
    } else holes.delete(id);
    maxId = Math.max(maxId, id);
    return true;
  };

  const watchdog = setInterval(() => {
    if (!ws) return;
    const now = Date.now();
    const lost = [...holes.values()].some((at) => now - at > HOLE_MS);
    if (lost) console.warn('[dydx] the indexer skipped a message; reconnecting to resync');
    if (lost || now - lastFrameAt > SILENCE_MS) ws.terminate();
  }, 1_000);

  const stop = () => {
    stopped = true;
    clearInterval(watchdog);
    clearTimeout(retry);
    ws?.terminate();
    ws = undefined;
  };

  connect();
  return {
    send(frame) {
      if (ws?.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify(frame));
      return true;
    },
    bounce: () => ws?.terminate(),
    ok: () => void (attempt = 0),
    stop,
  };
}
