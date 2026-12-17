// One reconnecting Paradex WebSocket, shared by the market-data feed and the trading venue. Control traffic is JSON-RPC
// text; channel data comes as text (private channels) or as SBE binary frames (public channels, required since
// 2026-09-21), decoded by the official SDK's reader into the same objects the JSON feed carries. Liveness is protocol
// pings: the server only pings every 55 s, so Flume pings every 2 s and treats 10 s without any frame (pongs included)
// as a dead link. Reference: https://docs.paradex.trade/ws/general-information/introduction.

import { decodeSbe } from '@paradex/sdk/dist/sbe.js';
import WebSocket from 'ws';

/** A channel message: `channel` is the base name (`order_book`, `orders`, ...), `market` the market it is about. */
export interface ChannelMessage {
  channel: string;
  market?: string;
  data: any;
}

/** A JSON-RPC answer to one of our requests. */
export interface RpcAnswer {
  id: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface Link {
  /** A JSON-RPC request. False when the socket is not open; the request is dropped. */
  send(method: string, params: Record<string, unknown>, id: number): boolean;
  /** Drop the socket and come back through the normal close path (a stream went quiet, a bad session). */
  bounce(): void;
  /** The session is healthy: reset the reconnect backoff. */
  ok(): void;
  stop(): void;
  /** Receive time of the last frame of any kind on the current socket, pongs included; 0 when down. */
  lastFrameAt(): number;
}

export interface LinkHandlers {
  open(): void;
  message(m: ChannelMessage): void;
  answer(a: RpcAnswer): void;
  /** Socket closed. Return false to stay down. */
  closed(code: number, reason: string): boolean;
}

const PING_MS = 2_000;
const SILENCE_MS = 10_000;
const MAX_BACKOFF_MS = 30_000;

/** Turns one inbound frame into what it carries, or null for heartbeats and anything unreadable. Exported for tests. */
export function parseFrame(raw: Buffer, binary: boolean): ChannelMessage | RpcAnswer | null {
  if (binary) {
    const m = decodeSbe(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)); // undefined: heartbeat or subscribed
    return m ? { channel: m.base, market: m.market, data: m.data } : null;
  }
  const msg = JSON.parse(raw.toString());
  if (msg.method === 'subscription' && msg.params?.channel) {
    const data = msg.params.data;
    return { channel: String(msg.params.channel).split('.')[0], market: data?.market, data };
  }
  return typeof msg.id === 'number' ? { id: msg.id, result: msg.result, error: msg.error } : null;
}

export function openLink(url: string, h: LinkHandlers, tag: string): Link {
  let ws: WebSocket | undefined;
  let attempt = 0;
  let last = 0;
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const connect = () => {
    const sock = (ws = new WebSocket(url));
    last = Date.now();
    sock.on('open', () => h.open());
    sock.on('pong', () => (last = Date.now()));
    sock.on('message', (raw: Buffer, binary: boolean) => {
      last = Date.now();
      try {
        const m = parseFrame(raw, binary);
        if (!m) return;
        if ('channel' in m) h.message(m);
        else h.answer(m);
      } catch (e) {
        // Never log the frame itself (private channels carry account data). A handler bug must not take the socket down.
        console.error(`[paradex ${tag}] frame handler failed:`, e instanceof Error ? e.message : e);
      }
    });
    sock.on('error', () => {}); // 'close' always follows and carries the outcome
    sock.on('close', (code, reason) => {
      if (stopped || ws !== sock) return;
      ws = undefined;
      last = 0;
      if (!h.closed(code, reason.toString())) return stop();
      // 1001: the server is going away (a deployment); the docs say reconnect.
      retry = setTimeout(connect, code === 1001 ? 0 : Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt++));
    });
  };

  const watchdog = setInterval(() => {
    if (!ws) return;
    // Also a handshake that never completes: `last` was set when the attempt began.
    if (Date.now() - last > SILENCE_MS) return void ws.terminate();
    if (ws.readyState === WebSocket.OPEN) ws.ping();
  }, PING_MS);

  const stop = () => {
    stopped = true;
    clearInterval(watchdog);
    clearTimeout(retry);
    ws?.terminate();
    ws = undefined;
  };

  connect();
  return {
    send(method, params, id) {
      if (ws?.readyState !== WebSocket.OPEN) return false;
      ws.send(JSON.stringify({ jsonrpc: '2.0', method, params, id }));
      return true;
    },
    bounce: () => ws?.terminate(),
    ok: () => void (attempt = 0),
    stop,
    lastFrameAt: () => (ws?.readyState === WebSocket.OPEN ? last : 0),
  };
}
