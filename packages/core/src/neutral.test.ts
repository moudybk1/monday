import { describe, expect, it } from 'vitest';
import type { VenueBook } from './book';
import { dayApr, neutralNumbers, neutralProblems, type HedgeMarket, type NeutralContext, type NeutralInput } from './neutral';
import type { MarketSpec } from './types';

const spec: MarketSpec = { sym: 'SOL', marketId: 1, priceTick: 0.01, sizeStep: 0.01, makerFeeBps: 1, takerFeeBps: 4, maxLeverage: 20, maintLeverage: 40 };
const hedge: HedgeMarket = { sym: 'SOL', szDecimals: 2, sizeStep: 0.01, maxLeverage: 20, takerFeeBps: 5, fundingHourly: 0.00003, fundingDayHourly: 0.00002, mark: 100, roomUsd: { buy: null, sell: 500 } };
const input: NeutralInput = { kind: 'neutral', sym: 'SOL', bias: 'long', marginUsd: 1_000, leverage: 2, minAprPct: 15, exitAprPct: 0, lossLimitPct: 10, expiryHours: 168, hedgeVenue: 'paradex' };

describe('Delta Neutral numbers', () => {
  it('a long earns the hedge venue\'s average less its own, a short the opposite, and neither without both', () => {
    expect(dayApr('long', 0.00001, 0.00002)).toBeCloseTo(8.76, 9);
    expect(dayApr('short', 0.00001, 0.00002)).toBeCloseTo(-8.76, 9);
    expect(dayApr('long', null, 0.00002)).toBeNull();
  });

  it('pays fees and slippage back out of the 24-hour average, not the rate now', () => {
    const book = (venue: VenueBook['venue'], takerFeeBps: number): VenueBook => ({ venue, takerFeeBps, mid: 100, bids: [{ price: 99.9, size: 1_000 }], asks: [{ price: 100.1, size: 1_000 }] });
    const n = neutralNumbers(input, spec, hedge, 100, 0.00001, 0.00001, { venue: book('hyperliquid', 4), hedge: book('paradex', 5) });
    expect(n.notionalUsd).toBe(2_000);
    expect(n.aprPct).toBeCloseTo(17.52, 9);
    expect(n.dayAprPct).toBeCloseTo(8.76, 9);
    expect(n.carryDayUsd).toBeCloseTo(0.48, 9); // $2,000 at 0.001% an hour
    expect(n.feesUsd).toBeCloseTo(3.6, 9); // 18 bps
    expect(n.slipUsd).toBeCloseTo(8, 9); // four orders' worth at 10 bps from the mid
    expect(n.breakEvenHours).toBeCloseTo((11.6 / 0.48) * 24, 6);
    // Without the history or the books: the rate now, and fees alone.
    expect(neutralNumbers(input, spec, { ...hedge, fundingDayHourly: null }, 100, 0.00001)).toMatchObject({ dayAprPct: null, slipUsd: null, breakEvenHours: expect.closeTo((3.6 / 0.96) * 24, 6) });
  });

  it('refuses a pair either venue\'s book cannot take a chunk of, on the side that leg trades', () => {
    const ctx: NeutralContext = { venueName: 'Aster', venueRoomUsd: { buy: 800, sell: 0 }, hedge, hedgeFreeUsd: 10_000, hedgeHeld: false, hedgeName: 'Paradex' };
    const thin = (marginUsd: number, bias: 'long' | 'short', c = ctx) => neutralProblems({ ...input, bias, marginUsd }, spec, 100, c).marginUsd;
    expect(thin(1_000, 'long')).toBeUndefined(); // $500 chunks: bought from $800 of asks, sold into $500 of bids
    expect(thin(1_500, 'long')).toBe('Paradex has only $500.00 of SOL within 0.3% of its price, and each order there would be $750.00. Lower the margin, or pick another market or venue.');
    expect(thin(2_000, 'long')).toMatch(/^Aster has only \$800\.00 of SOL/);
    expect(thin(100, 'short')).toMatch(/^Aster has only \$0\.00 of SOL/);
    expect(thin(9_000, 'short', { ...ctx, venueRoomUsd: { buy: null, sell: null } })).toBeUndefined(); // neither book shows enough levels to say
  });
});
