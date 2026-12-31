import { exitOf, unstarted, type DashboardState, type MarketSym } from '@monday/core';

/** What a cancel of `asked` orders came to: an Error while the venue left some of them working. */
export function cancelSaid(r: { cancelled: number; left: number }, asked: number, venue: string): string | Error {
  if (r.left) return new Error(`${r.left} order${r.left === 1 ? ' is' : 's are'} still working: ${venue} did not confirm the cancel. Try again.`);
  if (r.cancelled < asked) return `${r.cancelled} of ${asked} order${asked === 1 ? '' : 's'} cancelled; the rest had already filled or gone.`;
  return `${r.cancelled} order${r.cancelled === 1 ? '' : 's'} cancelled.`;
}

/**
 * The leverage the position in `sym` was opened with: its plan's or the market maker's while they hold the market, else
 * the Trade tab's. A TWAP that closes a position traded by hand did not open it.
 */
export function openedLeverage(state: Pick<DashboardState, 'status' | 'plans' | 'policy' | 'manual'>, sym: MarketSym): number {
  const plan = state.plans.find((p) => p.status !== 'done' && !unstarted(p) && p.input.sym === sym && exitOf(p.input)?.plan !== null);
  if (plan) return plan.input.leverage;
  const maker = state.status === 'quoting' && state.policy.markets.includes(sym);
  return (maker ? undefined : state.manual.leverage[sym]) ?? Math.max(1, state.policy.maxLeverage);
}
