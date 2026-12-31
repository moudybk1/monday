/** What a text box holds as a number: NaN when it is empty or not one ("47,000" is not). */
export const num = (s: string) => (s.trim() === '' ? NaN : Number(s));

/**
 * Whether an optional number box holds something Flume cannot use. Such a box must stop the order: left out, a stop loss
 * typed as "47,000" would send the order without one. A comma is not guessed at, as it is a decimal point to some.
 */
export const unreadable = (s: string) => s.trim() !== '' && !(num(s) > 0 && Number.isFinite(num(s)));
export const UNREADABLE = 'Not a number Flume can read. Type it like 47000.5, without commas.';
