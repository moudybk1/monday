import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ImageResponse } from 'next/og';
import { isMarketSym } from '@monday/core';
import { FLUME_INNER, FLUME_OUTER, FLUME_WORD } from '@/components/ui';

// The shareable result card: the Run Summary popup shows this image, and Download, Copy and Share hand out the same
// PNG. Everything on it arrives preformatted in the query, so the card holds nothing the popup did not already show.

const W = 1200, H = 675;
// Flume's palette (flume-brand-identity v1.1): Obsidian, Titanium, Electric Cyan, and its green and red for P&L.
const BG = '#0A0D12', FG = '#F4F6F9', FG2 = '#A9B4C6', FG3 = '#7B879B', ACCENT = '#00D4FF', LINE = '#1D2533';
const UP = '#16C784', DOWN = '#EF4444';

const clip = (s: string | null, n: number) => (s ?? '').slice(0, n);

export async function GET(req: Request) {
  const url = new URL(req.url);
  const q = url.searchParams;
  const sym = isMarketSym(q.get('sym')) ? q.get('sym')! : null;
  // Read from disk, not by URL: next/og refuses to fetch from this same machine, and that failed the whole card.
  // Without its file (most markets have none) the card draws without the icon. A market name holds no slash, so the
  // path stays in the folder.
  const icon = sym && await readFile(join(process.cwd(), 'public/coins', `${sym}.png`), 'base64').catch(() => null);
  const title = clip(q.get('t'), 40);
  const tag = clip(q.get('tag'), 40);
  const side = q.get('side') === 'long' ? 'Long' : q.get('side') === 'short' ? 'Short' : null;
  const big = clip(q.get('big'), 16);
  const sub = clip(q.get('sub'), 48);
  const foot = clip(q.get('foot'), 80);
  const paper = q.get('paper') === '1';
  const dir = q.get('up'); // '1' up, '0' down, anything else flat
  const tone = dir === '1' ? UP : dir === '0' ? DOWN : FG;
  const stats = q.getAll('st').slice(0, 4).map((s) => {
    const [k, v] = s.split('|');
    return [clip(k, 18), clip(v, 18)] as const;
  });
  const glow = dir === '1' ? 'rgba(22,199,132,0.20)' : dir === '0' ? 'rgba(239,68,68,0.18)' : 'rgba(0,212,255,0.14)';

  return new ImageResponse(
    (
      <div
        style={{
          width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '56px 64px',
          background: BG, color: FG, fontFamily: 'sans-serif',
          backgroundImage: `radial-gradient(circle at 85% 30%, ${glow} 0%, rgba(0,0,0,0) 55%), radial-gradient(circle at 0% 100%, rgba(0,212,255,0.08) 0%, rgba(0,0,0,0) 45%)`,
        }}
      >
        {/* The brand lockup, and the honest label when no real money moved. */}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
          <svg height={40} viewBox="26 31 580 86" width={270}>
            <g transform="translate(24,22) scale(0.84)">
              <path d={FLUME_OUTER} fill={FG} />
              <path d={FLUME_INNER} fill={ACCENT} />
            </g>
            <path transform="translate(204,46) scale(1.15)" d={FLUME_WORD} fill={FG} />
          </svg>
          {paper && (
            <div style={{ display: 'flex', fontSize: 22, color: '#F59E0B', border: '2px solid rgba(245,158,11,0.45)', borderRadius: 8, padding: '6px 14px' }}>Paper Trading</div>
          )}
        </div>

        {/* What ran, and what it made. */}
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 18 }}>
            {icon && <img src={`data:image/png;base64,${icon}`} width={56} height={56} style={{ borderRadius: 28 }} />}
            <span style={{ display: 'flex', gap: 14, fontSize: 44, fontWeight: 700 }}>
              <span>{title}</span>
              {side && <span style={{ color: side === 'Long' ? UP : DOWN }}>{side}</span>}
            </span>
            {tag && <span style={{ display: 'flex', fontSize: 24, color: ACCENT, background: 'rgba(0,212,255,0.12)', border: '2px solid rgba(0,212,255,0.35)', borderRadius: 8, padding: '6px 14px' }}>{tag}</span>}
          </div>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 28, marginTop: 22 }}>
            <span style={{ fontSize: 132, fontWeight: 800, letterSpacing: -4, lineHeight: 1, color: tone }}>{big}</span>
            {sub && <span style={{ fontSize: 34, color: FG2 }}>{sub}</span>}
          </div>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 26 }}>
          {stats.length > 0 && (
            <div style={{ display: 'flex', borderTop: `2px solid ${LINE}`, borderBottom: `2px solid ${LINE}` }}>
              {stats.map(([k, v], i) => (
                <div key={k} style={{ display: 'flex', flexDirection: 'column', flex: 1, padding: '18px 0 18px', paddingLeft: i ? 28 : 0, borderLeft: i ? `2px solid ${LINE}` : 'none' }}>
                  <span style={{ fontSize: 20, color: FG3, textTransform: 'uppercase', letterSpacing: 1.5 }}>{k}</span>
                  <span style={{ fontSize: 34, fontWeight: 600, marginTop: 6 }}>{v}</span>
                </div>
              ))}
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 22, color: FG2 }}>
            <span>{foot}</span>
            <span style={{ display: 'flex', gap: 10 }}>
              <span>Flume, where perps exchanges meet</span>
            </span>
          </div>
        </div>
      </div>
    ),
    { width: W, height: H, headers: { 'Cache-Control': 'public, max-age=31536000, immutable' } },
  );
}
