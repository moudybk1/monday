// One reconnecting JSON WebSocket for Aster's market and user-data streams: exponential backoff capped at 30 s, our own
// pings, and a silence watchdog. The URL may be async (a user stream needs a fresh listenKey from REST each time).

import WebSocket from 'ws';

export interface Link {
  /** Drop the socket and come back through the normal close path (a book gap, an expired listenKey). */
  bounce(): void;
  /** Send a JSON message (a SUBSCRIBE) on the open socket. False when none is open: the message is dropped. */
  send(msg: unknown): boolean;
  stop(): void;
}

export interface LinkHandlers {
  open(): void;
  frame(msg: any): void;
  /**
   * The socket closed, or its URL could not be had (`err`). Return false to stay down. `seenAt`: when the socket last
   * showed life; a link that died silently closes up to `silenceMs` and a ping later.
   */
  closed(code: number, reason: string, err?: unknown, seenAt?: number): boolean;
}

export interface LinkOptions {
  name: string; // for logs: never the URL, which carries a listenKey
  /** No frame and no pong for this long means a half-open connection. */
  silenceMs: number;
}

// Aster pings every 5 minutes and drops a client that has not answered in 15; `ws` answers on its own. Our own pings
// are for us: a quiet user stream still gets a pong back, so silence really is a dead link.
const PING_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;

export function openLink(url: string | (() => Promise<string>), h: LinkHandlers, opts: LinkOptions): Link {
  let ws: WebSocket | undefined;
  let attempt = 0;
  let lastSeen = Date.now();
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const schedule = (code: number) => {
    // A socket that stayed up a minute was healthy: start the backoff over.
    retry = setTimeout(connect, code === 1001 ? 0 : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt++));
  };

  const connect = async () => {
    let target: string;
    try {
      target = typeof url === 'string' ? url : await url();
    } catch (e) {
      if (stopped) return;
      if (!h.closed(0, 'no stream url', e)) return stop();
      return schedule(0);
    }
    if (stopped) return;
    const sock = (ws = new WebSocket(target));
    const openedAt = Date.now();
    lastSeen = openedAt;
    sock.on('open', () => h.open());
    sock.on('pong', () => (lastSeen = Date.now()));
    sock.on('ping', () => (lastSeen = Date.now()));
    sock.on('message', (raw) => {
      lastSeen = Date.now();
      let msg: unknown;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return console.error(`[aster] ${opts.name}: unreadable frame`);
      }
      try {
        h.frame(msg);
      } catch (e) {
        // Never log the frame itself. A handler bug must not take the socket (or the process) down.
        console.error(`[aster] ${opts.name} frame handler failed:`, e instanceof Error ? e.message : e);
      }
    });
    sock.on('error', () => {}); // 'close' always follows and carries the outcome
    sock.on('close', (code, reason) => {
      if (stopped || ws !== sock) return;
      ws = undefined;
      if (Date.now() - openedAt > 60_000) attempt = 0;
      if (!h.closed(code, reason.toString(), undefined, lastSeen)) return stop();
      schedule(code);
    });
  };

  const watchdog = setInterval(() => {
    if (!ws) return;
    if (Date.now() - lastSeen > opts.silenceMs) ws.terminate();
    else if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, PING_MS < opts.silenceMs / 2 ? PING_MS : Math.max(1_000, Math.floor(opts.silenceMs / 3)));
  watchdog.unref?.();

  const stop = () => {
    stopped = true;
    clearInterval(watchdog);
    clearTimeout(retry);
    ws?.terminate();
    ws = undefined;
  };

  const send = (msg: unknown) => {
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  };

  void connect();
  return { bounce: () => ws?.terminate(), send, stop };
}
