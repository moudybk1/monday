import { describe, expect, it } from 'vitest';
import { costBps, hourlyProfile, marketStats, plannedCurve, preTrade, scaleLadder, sliceShare, sliceWeights, vwapOf } from './algo';

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

describe('TWAP schedules', () => {
  it('even splits equally; a tilt moves size to the front or the back and keeps the total', () => {
    expect(sliceWeights(4, { trajectory: 'even', tilt: 0, target: 0.5 })).toEqual([0.25, 0.25, 0.25, 0.25]);
    const front = sliceWeights(10, { trajectory: 'even', tilt: 1, target: 0.5 });
    const back = sliceWeights(10, { trajectory: 'even', tilt: -1, target: 0.5 });
    expect(sum(front)).toBeCloseTo(1, 12);
    expect(front[0]).toBeGreaterThan(front[9] * 5);
    expect(back[9]).toBeGreaterThan(back[0] * 5);
    expect(Math.min(...front)).toBeGreaterThan(0); // never an empty slice
  });

  it('target puts most of the size around the moment chosen', () => {
    const w = sliceWeights(20, { trajectory: 'target', tilt: 0, target: 0.75 });
    const peak = w.indexOf(Math.max(...w));
    expect(peak === 14 || peak === 15).toBe(true);
    expect(sum(w.slice(12, 18))).toBeGreaterThan(0.6); // the middle fifth around 75%
    expect(w[0]).toBeLessThan(1e-6);
  });

  it('volume follows the profile, and falls back to even without one', () => {
    const w = sliceWeights(2, { trajectory: 'volume', tilt: 0, target: 0.5 }, (f) => (f < 0.5 ? 3 : 1));
    expect(w).toEqual([0.75, 0.25]);
    expect(sliceWeights(2, { trajectory: 'volume', tilt: 0, target: 0.5 }, null)).toEqual([0.5, 0.5]);
  });

  it('each slice takes its weight of what is left, so a shortfall spreads over the rest; the last takes all', () => {
    const w = [0.1, 0.2, 0.3, 0.4];
    expect(sliceShare(w, 0)).toBeCloseTo(0.1);
    expect(sliceShare(w, 2)).toBeCloseTo(0.3 / 0.7);
    expect(sliceShare(w, 3)).toBe(1);
    expect(plannedCurve(w).map((x) => +x.toFixed(6))).toEqual([0, 0.1, 0.3, 0.6, 1]);
  });

  it('reads the hour-of-day profile from hourly bars, and nothing from bars without volume', () => {
    const t0 = Date.UTC(2026, 11, 1);
    const bars = Array.from({ length: 48 }, (_, i) => ({ t: t0 + i * 3_600_000, o: 1, h: 1, l: 1, c: 1, v: i % 24 === 13 ? 300 : 100 }));
    const p = hourlyProfile(bars)!;
    expect(p[13] / p[0]).toBeCloseTo(3);
    expect(sum(p) / 24).toBeCloseTo(1);
    expect(hourlyProfile(bars.map(({ v: _, ...b }) => b))).toBeNull();
  });
});

describe('execution numbers', () => {
  it('cost is side-adjusted: paying up on a buy and selling low are both positive', () => {
    expect(costBps('long', 101, 100)).toBeCloseTo(99.5, 1);
    expect(costBps('short', 99, 100)).toBeCloseTo(100.5, 1);
    expect(costBps('long', 99, 100)).toBeLessThan(0);
  });

  it('VWAP weights typical prices by volume, and averages them without volume', () => {
    expect(vwapOf([{ t: 0, o: 0, h: 12, l: 9, c: 9, v: 1 }, { t: 1, o: 0, h: 21, l: 18, c: 18, v: 3 }])).toEqual({ price: 16.75, volumeUsd: 4 });
    expect(vwapOf([{ t: 0, o: 0, h: 12, l: 9, c: 9 }, { t: 1, o: 0, h: 21, l: 18, c: 18 }])).toEqual({ price: 14.5, volumeUsd: null });
  });

  it('pre-trade: the order against the volume over its duration, and the usual move over it', () => {
    const bars = Array.from({ length: 25 }, (_, i) => ({ t: i, o: 1, h: 1, l: 1, c: i % 2 ? 101 : 100, v: 1_000 }));
    const s = marketStats(bars);
    expect(s.volume24hUsd).toBe(24_000);
    expect(s.hourlyVolPct).toBeGreaterThan(0.9);
    const p = preTrade(s, 500, 120);
    expect(p.participationPct).toBeCloseTo(25); // $500 against $2,000 over two hours
    expect(p.moveOverDurationPct!).toBeCloseTo(s.hourlyVolPct! * Math.SQRT2);
  });
});

describe('scale orders', () => {
  const spec = { priceTick: 0.1, sizeStep: 0.001 };
  it('spaces prices evenly and splits the size equally with no skew', () => {
    const l = scaleLadder({ count: 5, from: 100, to: 96, priceSkew: 0, sizeSkew: 0, size: 1 }, spec);
    expect(l.map((o) => o.price)).toEqual([100, 99, 98, 97, 96]);
    expect(l.map((o) => o.size)).toEqual([0.2, 0.2, 0.2, 0.2, 0.2]);
  });

  it('price skew bunches orders towards one end; size skew grows the ends or the middle', () => {
    const near = scaleLadder({ count: 5, from: 100, to: 96, priceSkew: 1, sizeSkew: 0, size: 1 }, spec).map((o) => o.price);
    expect(near[0] - near[1]).toBeGreaterThan(near[3] - near[4]); // denser at `to`
    const ends = scaleLadder({ count: 5, from: 100, to: 96, priceSkew: 0, sizeSkew: 1, size: 1 }, spec).map((o) => o.size);
    expect(ends[0]).toBeGreaterThan(ends[2]);
    const mid = scaleLadder({ count: 5, from: 100, to: 96, priceSkew: 0, sizeSkew: -1, size: 1 }, spec).map((o) => o.size);
    expect(mid[2]).toBeGreaterThan(mid[0]);
  });

  it('never adds up to more than the size, on the size step', () => {
    for (const z of [-1, -0.3, 0, 0.7, 1]) {
      const l = scaleLadder({ count: 7, from: 50, to: 60, priceSkew: z, sizeSkew: z, size: 0.0137 }, spec);
      const total = sum(l.map((o) => o.size));
      expect(total).toBeLessThanOrEqual(0.0137 + 1e-12);
      expect(total).toBeGreaterThan(0.0137 - 0.001);
      for (const o of l) expect(Math.abs(o.size / 0.001 - Math.round(o.size / 0.001))).toBeLessThan(1e-6);
    }
  });
});
