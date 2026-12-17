// Account streams for every Hyperliquid account this server trades, on one shared WebSocket: clearinghouseState
// (positions and margin), openOrders (the whole list, pushed when it changes), spotState (the balance of a unified or
// portfolio-margin account) and userFills. All four name the user they are about; `orderUpdates` and `userEvents` do
// not, which is why they are not used: one socket carries many users.
//
// Hyperliquid tracks at most 10 unique users per IP across user subscriptions. Past USER_CAP an account is not
// subscribed and its venue polls REST instead; an account the server refuses with an error is moved to polling too.

import { openLink, type Link } from '../../link';

/** Below the venue's 10 so another process on the same IP (a smoke test, a second server) still fits. */
export const USER_CAP = 8;
// The link drops a socket after 10 s without a frame. A few quiet accounts can be silent far longer, so the socket
// pings often enough that the pongs keep it alive (about 12 frames a minute, of the 2,000 allowed).
const PING_MS = 4_000;
const STREAMS = ['clearinghouseState', 'openOrders', 'spotState', 'userFills'] as const;

export interface UserHandlers {
  state(st: any): void;
  spot(st: any): void;
  orders(list: any[]): void;
  /** `snapshot`: the fills the subscription restates on (re)connect, history mixed with any missed while down. */
  fills(fills: any[], snapshot: boolean): void;
  /** Every stream has delivered since the last (re)connect, or the socket dropped / the server refused the account. */
  live(on: boolean): void;
}

interface Watch {
  handlers: Set<UserHandlers>;
  got: Set<string>;
  live: boolean;
}

export class UserHub {
  private link: Link | null = null;
  private ping?: ReturnType<typeof setInterval>;
  private users = new Map<string, Watch>();
  /** Accounts the server refused (its per-IP user cap): they poll until their venue reconnects. */
  private refused = new Set<string>();

  constructor(private wsUrl: string, private cap = USER_CAP) {}

  /** Stream `user`'s account to `h`. False: no room on the socket, the caller polls. */
  watch(user: string, h: UserHandlers): boolean {
    const u = user.toLowerCase();
    let w = this.users.get(u);
    if (!w) {
      if (this.refused.has(u) || this.users.size >= this.cap) return false;
      this.users.set(u, (w = { handlers: new Set(), got: new Set(), live: false }));
      this.ensureLink();
      this.subscribe(u, 'subscribe');
    }
    w.handlers.add(h);
    if (w.live) h.live(true);
    return true;
  }

  unwatch(user: string, h: UserHandlers): void {
    const u = user.toLowerCase();
    this.refused.delete(u);
    const w = this.users.get(u);
    if (!w?.handlers.delete(h) || w.handlers.size) return;
    this.users.delete(u);
    this.subscribe(u, 'unsubscribe');
    if (!this.users.size) {
      clearInterval(this.ping);
      this.link?.stop();
      this.link = null;
    }
  }

  private ensureLink(): void {
    if (this.link) return;
    this.link = openLink(this.wsUrl, {
      open: () => {
        for (const u of this.users.keys()) this.subscribe(u, 'subscribe');
      },
      frame: (m) => {
        try {
          this.onFrame(m);
        } catch (e) {
          console.error('[hyperliquid] account frame failed:', e instanceof Error ? e.message : e);
        }
      },
      closed: () => {
        for (const w of this.users.values()) this.setLive(w, false);
        return this.users.size > 0;
      },
    });
    clearInterval(this.ping);
    this.ping = setInterval(() => this.link?.send({ method: 'ping' }), PING_MS);
    this.ping.unref();
  }

  private subscribe(user: string, method: 'subscribe' | 'unsubscribe'): void {
    const w = this.users.get(user);
    if (w && method === 'subscribe') {
      w.got.clear();
      this.setLive(w, false);
    }
    for (const type of STREAMS) this.link?.send({ method, subscription: { type, user } });
  }

  private onFrame(m: { channel?: string; data?: any }): void {
    if (m.channel === 'pong') return void this.link?.ok();
    if (m.channel === 'error') return this.onError(String(m.data));
    const stream = STREAMS.find((s) => s === m.channel);
    const w = stream && this.users.get(String(m.data?.user ?? '').toLowerCase());
    if (!stream || !w) return;
    this.link?.ok();
    for (const h of w.handlers) {
      if (stream === 'clearinghouseState') h.state(m.data.clearinghouseState);
      else if (stream === 'openOrders') h.orders(m.data.orders ?? []);
      else if (stream === 'spotState') h.spot(m.data.spotState);
      else h.fills(m.data.fills ?? [], Boolean(m.data.isSnapshot));
    }
    w.got.add(stream);
    if (w.got.size === STREAMS.length) this.setLive(w, true);
  }

  /** An error that names one of our accounts (the request echoes its subscription) moves that account to polling. */
  private onError(text: string): void {
    const u = [...this.users.keys()].find((addr) => text.toLowerCase().includes(addr));
    if (!u) return void console.warn('[hyperliquid] account socket:', text.slice(0, 200));
    console.warn(`[hyperliquid] account socket refused ${u.slice(0, 8)}; polling it instead: ${text.slice(0, 160)}`);
    const w = this.users.get(u)!;
    this.users.delete(u);
    this.refused.add(u);
    this.subscribe(u, 'unsubscribe');
    this.setLive(w, false);
  }

  private setLive(w: Watch, on: boolean): void {
    if (w.live === on) return;
    w.live = on;
    for (const h of w.handlers) h.live(on);
  }
}
