// One reconnecting JSON WebSocket to Lighter's /stream, shared by the market-data feed and the account socket:
// exponential backoff capped at 30 s, a keep-alive ping, a silence watchdog, and an early reconnect when a server
// announces it is draining (`shutdown`). Reference: https://docs.lighter.xyz/api/websocket

import WebSocket from 'ws';

export interface Link {
  /** False when the socket is not open; the frame is dropped. */
  send(frame: unknown): boolean;
  /** Drop the socket and come back through the normal close path (book gaps, token refresh). */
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

// Both sockets subscribe to `height`, which Lighter pushes every 0.5 s, so 10 s of silence is a dead connection.
const SILENCE_MS = 10_000;
// Lighter closes a connection that sent nothing for 2 minutes. Protocol pings keep it open without spending the
// 200-messages-a-minute budget that application pings count against.
const PING_MS = 30_000;
const MAX_BACKOFF_MS = 30_000;

export function openLink(url: string, h: LinkHandlers): Link {
  let ws: WebSocket | undefined;
  let attempt = 0;
  let lastFrameAt = 0;
  let pingedAt = 0;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const connect = () => {
    const sock = (ws = new WebSocket(url, { perMessageDeflate: true }));
    lastFrameAt = Date.now();
    sock.on('open', () => h.open());
    sock.on('pong', () => (lastFrameAt = Date.now()));
    sock.on('message', (raw) => {
      lastFrameAt = Date.now();
      let msg: any;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return console.error('[lighter] unparseable frame dropped');
      }
      // A draining server closes within close_in_ms (5-14 s). Reconnect now; the load balancer routes to a live one.
      if (msg?.type === 'shutdown') return void sock.terminate();
      try {
        h.frame(msg);
      } catch (e) {
        // Never log the frame itself. A handler bug must not take the socket (or the process) down.
        console.error('[lighter] frame handler failed:', e instanceof Error ? e.message : e);
      }
    });
    sock.on('error', () => {}); // 'close' always follows and carries the outcome
    sock.on('close', (code, reason) => {
      if (stopped) return;
      ws = undefined;
      if (!h.closed(code, reason.toString())) return stop();
      // 1012 = a server restarting for a deployment: reconnect at once, the next server is up.
      retry = setTimeout(connect, code === 1012 || code === 1001 ? 250 : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt++));
    });
  };

  const timer = setInterval(() => {
    if (!ws) return;
    if (Date.now() - lastFrameAt > SILENCE_MS) return void ws.terminate();
    if (ws.readyState === WebSocket.OPEN && Date.now() - pingedAt >= PING_MS) {
      pingedAt = Date.now();
      ws.ping();
    }
  }, 2_000);

  const stop = () => {
    stopped = true;
    clearInterval(timer);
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
