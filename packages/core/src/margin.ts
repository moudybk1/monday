// Margin arithmetic the trading side shares across venues.

/**
 * The price at which an isolated position is liquidated: its entry moved by the margin it holds above maintenance, per
 * unit (the formula Perpl's dex-sdk used; the venues Flume trades now liquidate at their maintenance margin the same way).
 */
export function liquidationPrice(long: boolean, entry: number, size: number, deposit: number, premiumPnl: number, maintLeverage: number): number {
  if (!(size > 0) || !(maintLeverage > 0)) return 0;
  const mmr = (entry * size) / maintLeverage;
  const px = entry + ((long ? 1 : -1) * (mmr - deposit - premiumPnl)) / size;
  return Math.max(0, px);
}
