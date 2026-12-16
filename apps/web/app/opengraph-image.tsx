import { ImageResponse } from 'next/og';
import { FLUME_INNER, FLUME_OUTER, FLUME_WORD } from '@/components/ui';

// The card a shared link shows on X, Discord, Telegram and the like, in Flume's brand (flume-brand-identity v1.1).
// Drawn here, not the kit's PNG, because the kit's card names the Solana venues and this site's copy does not.
export const alt = 'Flume, where perps exchanges meet';
export const size = { width: 1200, height: 630 };
export const contentType = 'image/png';

const BG = '#0A0D12', FG = '#F4F6F9', FG2 = '#A9B4C6', CYAN = '#00D4FF', LINE = '#1D2533';

export default function Image() {
  return new ImageResponse(
    (
      <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '72px 80px', background: BG, color: FG, fontFamily: 'sans-serif', borderLeft: `8px solid ${CYAN}` }}>
        <svg height={44} width={297} viewBox="26 31 580 86">
          <g transform="translate(24,22) scale(0.84)">
            <path d={FLUME_OUTER} fill={FG} />
            <path d={FLUME_INNER} fill={CYAN} />
          </g>
          <path transform="translate(204,46) scale(1.15)" d={FLUME_WORD} fill={FG} />
        </svg>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 24 }}>
          <div style={{ display: 'flex', fontSize: 78, fontWeight: 600, lineHeight: 1.05, letterSpacing: -2 }}>Where perps exchanges meet.</div>
          <div style={{ display: 'flex', fontSize: 30, lineHeight: 1.4, color: FG2, maxWidth: 980 }}>
            One AI trading terminal for Hyperliquid, Aster and more. Flume never holds your funds or your wallet&apos;s key. Trading perps carries risk of loss.
          </div>
        </div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', borderTop: `2px solid ${LINE}`, paddingTop: 26, fontSize: 22, color: FG }}>
          <div style={{ display: 'flex', gap: 34 }}>
            {['Market Maker', 'Agentic Trade', 'TWAP', 'Delta Neutral'].map((m, i) => (
              <span key={m} style={{ display: 'flex', gap: 10 }}><span style={{ color: CYAN }}>0{i + 1}</span>{m.toUpperCase()}</span>
            ))}
          </div>
        </div>
      </div>
    ),
    size,
  );
}
