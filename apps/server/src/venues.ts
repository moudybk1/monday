// The venues this server opens: Perpl's driver (sim, paper or live, as VENUE says) and one driver per other venue that
// VENUES switches on and that has an adapter. A venue without one is listed to the web app as coming, never opened.

import { DEFAULT_VENUE, VENUE_LIST, type AppMode, type VenueId, type VenueView } from '@monday/core';
import { createPaperDriver } from './venue/paper';
import type { SimStore, SimWorld } from './venue/sim';
import type { VenueDriver } from './venue/types';

export type Drivers = ReadonlyMap<VenueId, VenueDriver>;

/**
 * Builds a venue's live driver (kind 'live') on one network. Paper trading wraps that same driver: its real market data,
 * simulated orders. Each venue's adapter lives in venue/<id>/ and exports one of these.
 */
export type AdapterFactory = (opts: { network: 'mainnet' | 'testnet' }) => VenueDriver | Promise<VenueDriver>;

/** One entry per venue whose adapter is built. Loaded lazily, so a venue's SDK is only imported when it is switched on. */
const ADAPTERS: Partial<Record<VenueId, AdapterFactory>> = {
  hyperliquid: async (o) => (await import('./venue/hyperliquid/index')).createHyperliquidDriver(o),
  paradex: async (o) => (await import('./venue/paradex/index')).createParadexDriver(o),
  aster: async (o) => (await import('./venue/aster/index')).createAsterDriver(o),
  dydx: async (o) => (await import('./venue/dydx/index')).createDydxDriver(o),
  lighter: async (o) => (await import('./venue/lighter/index')).createLighterDriver(o),
  gmx: async (o) => (await import('./venue/gmx/index')).createGmxDriver(o),
};

/**
 * A simulated account's store, scoped to one venue: paper balances and positions are kept per wallet, and the same
 * wallet trading two venues on paper must not share one account.
 */
export const scopedStore = (store: SimStore, venue: VenueId): SimStore => ({
  load: (wallet) => store.load(`${venue}:${wallet}`),
  save: (wallet, balance, positions, orders) => store.save(`${venue}:${wallet}`, balance, positions, orders),
  saveOrders: (wallet, orders) => store.saveOrders(`${venue}:${wallet}`, orders),
});

/**
 * A venue on paper: its real feed, orders simulated against that feed's book and prints. No key is needed: connecting
 * opens a paper account for the signed-in wallet.
 */
export function paperVenue(live: VenueDriver, venue: VenueId, store: SimStore): VenueDriver {
  const paper = createPaperDriver(live, scopedStore(store, venue));
  return { ...paper, venue, keyFields: [], credentialsFrom: (_body, wallet) => ({ wallet, accountId: 0, token: 'paper', secret: 'paper' }) };
}

/** Every mode's venues: the server's own mode, and testnet beside paper when TESTNET_MODE is on. */
export type Desks = ReadonlyMap<AppMode, Drivers>;

/**
 * Open one venue into `out`, live or on paper. A venue that fails to start is left out, logged and tried again every
 * minute until it opens, so one venue's outage never stops the server; index.ts refuses to boot instead while a
 * real-funds account on a venue that is not open has quotes, cleanup or a plan at stake.
 */
function openInto(out: Map<VenueId, VenueDriver>, v: VenueId, make: AdapterFactory, live: boolean, network: 'mainnet' | 'testnet', store: SimStore): Promise<void> {
  const open = async (): Promise<void> => {
    try {
      const d = await make({ network: live ? network : 'mainnet' });
      await d.feed.start();
      out.set(v, live ? d : paperVenue(d, v, store));
      console.log(JSON.stringify({ service: 'venues', event: 'open', venue: v, orders: live ? 'live' : 'paper', network: live ? network : 'mainnet' }));
    } catch (e) {
      console.error(JSON.stringify({ service: 'venues', event: 'start_failed', venue: v, orders: live ? 'live' : 'paper', error: e instanceof Error ? e.message : String(e) }));
      setTimeout(() => void open(), 60_000).unref();
    }
  };
  return open();
}

/** The simulator stands in for the default venue on VENUE=sim: one click opens a simulated account, as on paper. */
export function simVenue(world: SimWorld): VenueDriver {
  return Object.assign(world, {
    venue: DEFAULT_VENUE,
    keyFields: [],
    credentialsFrom: (_body: unknown, wallet: string) => ({ wallet, accountId: 0, token: 'sim', secret: 'sim' }),
  });
}

/**
 * The server's own desk: the default venue, which must open (the house account and the landing's preview run on it, so
 * the boot fails after a few tries, as it did on Perpl), plus every venue in `wanted` that has an adapter, opened or
 * retried in the background. Simulated orders on mainnet's real data unless `live`, and then live orders on `network`.
 */
export async function openBase(
  world: SimWorld | null, wanted: VenueId[], store: SimStore, live: boolean, network: 'mainnet' | 'testnet', adapters = ADAPTERS,
): Promise<Drivers> {
  const out = new Map<VenueId, VenueDriver>();
  if (world) out.set(DEFAULT_VENUE, simVenue(world));
  else {
    const make = adapters[DEFAULT_VENUE];
    if (!make) throw new Error(`The default venue (${DEFAULT_VENUE}) has no adapter.`);
    for (let attempt = 1; !out.has(DEFAULT_VENUE); attempt++) {
      try {
        const d = await make({ network: live ? network : 'mainnet' });
        await d.feed.start();
        out.set(DEFAULT_VENUE, live ? d : paperVenue(d, DEFAULT_VENUE, store));
      } catch (e) {
        if (attempt >= 5) throw e;
        console.error(JSON.stringify({ service: 'venues', event: 'default_retry', venue: DEFAULT_VENUE, attempt, error: e instanceof Error ? e.message : String(e) }));
        await new Promise((r) => setTimeout(r, 3_000 * attempt));
      }
    }
  }
  for (const v of wanted) {
    if (v === DEFAULT_VENUE) continue;
    const make = adapters[v];
    if (!make) console.warn(JSON.stringify({ service: 'venues', event: 'not_built', venue: v }));
    else await openInto(out, v, make, live, network, store);
  }
  return out;
}

/**
 * The testnet desk beside a paper server (TESTNET_MODE): the default venue and every venue in `wanted`, all live on their
 * testnets with test money. Opened in the background: a testnet that cannot be reached never holds up the paper server.
 */
export function openTestnet(wanted: VenueId[], store: SimStore, adapters = ADAPTERS): Drivers {
  const out = new Map<VenueId, VenueDriver>();
  void (async () => {
    for (const v of [DEFAULT_VENUE, ...wanted.filter((x) => x !== DEFAULT_VENUE)]) {
      const make = adapters[v];
      if (make) await openInto(out, v, make, true, 'testnet', store);
    }
  })();
  return out;
}

/**
 * Every venue Flume knows, with whether this server opened it and, for a real key, the form it takes. On testnet the
 * venue's link is its testnet app (where testnet keys and test money come from), or its docs where it names none.
 */
export const venueViews = (drivers: Drivers, mode: AppMode = 'paper'): VenueView[] => VENUE_LIST.map((v) => {
  const d = drivers.get(v.id);
  const paper = Boolean(d && d.kind !== 'live');
  const appUrl = mode === 'testnet' ? v.testnetAppUrl ?? v.docsUrl : v.appUrl;
  return { ...v, appUrl, enabled: Boolean(d), paper, keyFields: d && !paper ? d.keyFields ?? [] : [] };
});
