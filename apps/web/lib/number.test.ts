import { expect, it } from 'vitest';
import { num, unreadable } from './number';

it('an optional price that cannot be read is told apart from an empty one, so it is never dropped in silence', () => {
  for (const s of ['47,000', '0,2345', '1.234,5', '47 000', 'abc', '0', '-5', 'Infinity']) expect([s, unreadable(s)]).toEqual([s, true]);
  for (const s of ['', '  ', '47000', ' 47000.5 ', '0.2345']) expect([s, unreadable(s)]).toEqual([s, false]);
  expect(num('47,000')).toBeNaN();
});
