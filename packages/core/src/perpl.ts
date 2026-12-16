// Perpl helpers the trading side still uses. The public Perpl analytics that lived here were removed on 2026-12-16.

/**
 * The factor Perpl's candle volume overstates a market by. Candle `v` should be traded notional in wire units, but for
 * some markets (ETH on mainnet: exactly 10x, checked against on-chain fills back to May 2026) it is off by a power of
 * ten. Calibrated against the ticker's 24h volume, which matches the trades; anything not within 20% of a power of ten
 * is left alone, since a real difference (a volume spike at the window edge) must not be "corrected".
 */
export function candleScale(candle24hUsd: number, ticker24hUsd: number): number {
  if (!(ticker24hUsd >= 10_000) || !(candle24hUsd > 0)) return 1; // too thin to compare
  const exp = Math.log10(candle24hUsd / ticker24hUsd);
  return Math.abs(exp - Math.round(exp)) <= Math.log10(1.2) ? 10 ** Math.round(exp) : 1;
}

/** Perpl's liquidation price (dex-sdk Position::liquidation_price): entry moved by the margin above maintenance, per unit. */
export function liquidationPrice(long: boolean, entry: number, size: number, deposit: number, premiumPnl: number, maintLeverage: number): number {
  if (!(size > 0) || !(maintLeverage > 0)) return 0;
  const mmr = (entry * size) / maintLeverage;
  const px = entry + ((long ? 1 : -1) * (mmr - deposit - premiumPnl)) / size;
  return Math.max(0, px);
}
