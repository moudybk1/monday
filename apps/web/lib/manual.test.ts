import { expect, it } from 'vitest';
import { cancelSaid, openedLeverage } from './manual';

it('a cancel says what is still working, and never that orders are gone when they are not', () => {
  expect(cancelSaid({ cancelled: 3, left: 0 }, 3, 'Aster')).toBe('3 orders cancelled.');
  expect(cancelSaid({ cancelled: 1, left: 0 }, 1, 'Aster')).toBe('1 order cancelled.');
  expect(cancelSaid({ cancelled: 2, left: 0 }, 3, 'Aster')).toBe('2 of 3 orders cancelled; the rest had already filled or gone.');
  expect(cancelSaid({ cancelled: 0, left: 3 }, 3, 'Aster')).toEqual(new Error('3 orders are still working: Aster did not confirm the cancel. Try again.'));
  expect(cancelSaid({ cancelled: 2, left: 1 }, 3, 'Aster')).toBeInstanceOf(Error);
});

it("a position's leverage is its plan's or the market maker's while they hold it, not that of an old trade by hand", () => {
  const plan = (kind: string, leverage: number, o: object = {}, status = 'open') => ({ id: 1, status, input: { kind, sym: 'BTC', leverage, ...o } });
  const at = (o: object) => openedLeverage({ status: 'idle', plans: [], policy: { markets: [], maxLeverage: 3 }, manual: { leverage: { BTC: 20 } }, ...o } as never, 'BTC');
  expect(at({})).toBe(20);
  expect(at({ plans: [plan('trade', 5)] })).toBe(5);
  expect(at({ plans: [plan('trade', 5, {}, 'done')] })).toBe(20);
  expect(at({ plans: [plan('twap', 5, {}, 'waiting')] })).toBe(20); // holds nothing yet
  expect(at({ plans: [plan('twap', 5, { exit: { sharePct: 100, plan: null } })] })).toBe(20); // closes what was traded by hand
  expect(at({ status: 'quoting', policy: { markets: ['BTC'], maxLeverage: 3 } })).toBe(3);
  expect(at({ manual: { leverage: {} } })).toBe(3);
});
