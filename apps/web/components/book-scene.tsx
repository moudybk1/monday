'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import type * as Three from 'three';
import { useLiveState } from './landing';
import { cx } from './ui';

/*
  The landing's one scene (2026-12-10, third pass, after a side-by-side with eflume.xyz). Calm and small, seen from
  above: two currents of fine white lines, buyers from one tile and sellers from another, meet at one seam; Flume's
  thread, the only colour, comes down from above and twists into that seam; your account lies in front. The camera
  hardly moves. The hero and the four steps of "What is Flume" are states of this one picture: a current dims, a
  ring appears, a tile lights, and labels pinned to points in it type themselves in.
*/

type V3 = [number, number, number];
export interface StoryStep { tag: string; title: string; text: string; anchor: string }
interface Pin { id: string; at: V3; text: Record<number, [string, string]> }

const BIDS: V3 = [-38, 0, -18];
const ASKS: V3 = [38, 0, -18];
const ACCT: V3 = [0, 0, 30];
const REF: V3 = [0, 0, -58];
const KEY: V3 = [34, 0, 36];
const SEAM: V3 = [0, 4, 8];

/**
 * The hero (2026-12-16, the multi-exchange plan): Flume as the hub where perps exchanges meet. Each venue is a station
 * on a ring round the hub, joined to it by a spoke of fine lines; prices travel in, orders travel out, and every few
 * seconds Flume routes one order to the venue with the best price. The venues are the user's examples, by name only.
 */
// Drift is gone: Velocity, its successor, went reduce-only on 2026-12-16 and closes on 2026-12-31.
const VENUES = ['Hyperliquid', 'Aster', 'Lighter', 'edgeX', 'Paradex', 'dYdX', 'GMX'];
const HUB: V3 = [SEAM[0], 7, SEAM[2]];
const RING = 46;
const STATIONS = VENUES.map((name, i) => {
  const a = (i / VENUES.length) * Math.PI * 2 + Math.PI / VENUES.length;
  return { name, at: [HUB[0] + Math.cos(a) * RING, 0, HUB[2] + Math.sin(a) * RING] as V3 };
});
const BEST_EVERY = 2.6;

const PINS: Pin[] = [
  { id: 'bids', at: [BIDS[0], 3, BIDS[2]], text: { 1: ['Buyers', 'Bids · Order Book'], 2: ['Buyers', 'Bid Stays'], 3: ['Bid', 'Cancelled · Closed'] } },
  { id: 'asks', at: [ASKS[0], 3, ASKS[2]], text: { 1: ['Sellers', 'Asks · Order Book'], 3: ['Ask', 'Cancelled · Closed'] } },
  { id: 'seam', at: [SEAM[0], SEAM[1] + 3, SEAM[2]], text: { 1: ['Flume', 'Bid 85,162.1 · Ask 85,237.9'] } },
  { id: 'ref', at: [REF[0], 3, REF[2]], text: { 2: ['Reference Market', '+4.1 bps in 3 s'] } },
  { id: 'pulled', at: [16, 7, -6], text: { 2: ['Reflex', 'Ask Pulled · Next Tick'] } },
  { id: 'acct', at: [ACCT[0], 3, ACCT[2]], text: { 3: ['Your Exchange Account', 'Funds Stay Here'], 4: ['Your Exchange Account', 'Funds Stay Here'] } },
  { id: 'ring', at: [ACCT[0] + 13, 0.6, ACCT[2] + 3], text: { 3: ['Stop Loss', '100% · Kill'] } },
  { id: 'key', at: [KEY[0], 3, KEY[2]], text: { 4: ["Flume's Trading Key", 'Yours to Revoke'] } },
];

// The camera for the hero (0) and each step: [position, target]. Close to one another on purpose: the picture stays.
const SHOTS: [V3, V3][] = [
  [[0, 84, 168], [0, -12, -2]],
  [[6, 70, 122], [18, 2, -4]],
  [[22, 72, 118], [18, 2, -12]],
  [[10, 74, 126], [18, 0, 8]],
  [[26, 72, 124], [24, 0, 10]],
];

const ease = (t: number) => t * t * (3 - 2 * t);
const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));

const LINE_V = /* glsl */ `
uniform float uT; uniform float uWob;
attribute float aU; attribute float aS;
varying float vU; varying float vS;
void main() {
  vec3 p = position;
  float w = sin(aU * 3.14159) * uWob;
  p.y += sin(aU * 6.0 + uT * 0.8 + aS * 6.2832) * 0.9 * w;
  p.x += cos(aU * 5.0 + uT * 0.6 + aS * 6.2832) * 0.9 * w;
  vU = aU; vS = aS;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
}
`;
const LINE_F = /* glsl */ `
uniform float uT; uniform vec3 uC; uniform float uO; uniform float uRun;
varying float vU; varying float vS;
void main() {
  float run = pow(fract(vU * 2.5 - uT * uRun + vS), 12.0);
  float ends = smoothstep(0.0, 0.12, vU) * (1.0 - smoothstep(0.97, 1.0, vU));
  gl_FragColor = vec4(uC, (0.16 + run * 0.75) * ends * uO);
}
`;
// Packets: soft round points of light, sized in perspective.
const DOT_V = /* glsl */ `
uniform float uScale;
attribute float aSize; attribute vec3 aCol; attribute float aA;
varying vec3 vCol; varying float vA;
void main() {
  vCol = aCol; vA = aA;
  vec4 mv = modelViewMatrix * vec4(position, 1.0);
  gl_PointSize = aSize * uScale / -mv.z;
  gl_Position = projectionMatrix * mv;
}
`;
const DOT_F = /* glsl */ `
varying vec3 vCol; varying float vA;
void main() {
  float d = length(gl_PointCoord - 0.5);
  float a = smoothstep(0.5, 0.0, d);
  gl_FragColor = vec4(vCol, a * a * vA);
}
`;
const GRID_V = /* glsl */ `
varying vec3 vW;
void main() { vec4 w = modelMatrix * vec4(position, 1.0); vW = w.xyz; gl_Position = projectionMatrix * viewMatrix * w; }
`;
const GRID_F = /* glsl */ `
uniform vec3 uCam;
varying vec3 vW;
void main() {
  vec2 g = vW.xz / 22.0;
  vec2 a = abs(fract(g - 0.5) - 0.5) / fwidth(g);
  float line = 1.0 - min(min(a.x, a.y), 1.0);
  float d = length(vW - uCam);
  gl_FragColor = vec4(0.62, 0.67, 0.82, line * (1.0 - smoothstep(110.0, 330.0, d)) * 0.16);
}
`;

/** Labels type themselves in, after eflume.xyz: random marks settle into the words from the left. */
function Scramble({ text, k }: { text: string; k: number }) {
  const [out, setOut] = useState(text);
  useEffect(() => {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return setOut(text);
    let f = 0;
    const id = setInterval(() => {
      f++;
      const done = Math.floor(f / 1.6);
      setOut(text.split('').map((c, i) => (i < done || c === ' ' ? c : '_/10'[(i + f) % 4])).join(''));
      if (done >= text.length) clearInterval(id);
    }, 28);
    return () => clearInterval(id);
  }, [text, k]);
  return <>{out}</>;
}

/**
 * The hero and "What is Flume" as one pinned room. The scene stays on screen for `steps.length + 1` screens; `hero`
 * shows over the first and fades; then `head` and each step's explanation, the step's point tied to it by one line.
 */
export function BookStory({ steps, hero, head }: { steps: StoryStep[]; hero: ReactNode; head: ReactNode }) {
  const wrap = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const heroEl = useRef<HTMLDivElement>(null);
  const storyEl = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const line = useRef<SVGLineElement>(null);
  const pins = useRef<(HTMLDivElement | null)[]>([]);
  const [active, setActive] = useState(0);
  const activeRef = useRef(0);
  const pulse = useRef<(() => void) | null>(null);
  const live = useLiveState();
  const mid = live?.markets.BTC?.mid ?? null;
  const last = useRef<number | null>(null);
  useEffect(() => {
    if (mid == null) return;
    if (last.current != null && last.current !== mid) pulse.current?.();
    last.current = mid;
  }, [mid]);
  const spins = useRef<(HTMLDivElement | null)[]>([]);
  const [best, setBest] = useState(-1);
  const bestRef = useRef(-1);

  useEffect(() => {
    const el = host.current, w = wrap.current;
    if (!el || !w) return;
    let dead = false;
    let stop = () => {};
    void Promise.all([import('three'), import('gsap'), import('gsap/ScrollTrigger')]).then(([T, { gsap }, { ScrollTrigger }]) => {
      if (dead) return;
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      // The scroll drives the tour the way eflume.xyz's does: scrubbed, so the camera eases after the wheel instead of
      // jumping with each notch, and snapped, so when the reader stops the page glides to the nearest stop.
      gsap.registerPlugin(ScrollTrigger);
      const prog = { p: 0 };
      const stops = SHOTS.length - 1;
      const scene = new T.Scene();
      const cam = new T.PerspectiveCamera(34, 1, 1, 900);
      const ink = new T.Color('#d4d9ea');
      const brand = new T.Color('#00d4ff');

      const gridU = { uCam: { value: new T.Vector3() } };
      const floor = new T.Mesh(new T.PlaneGeometry(900, 900), new T.ShaderMaterial({ uniforms: gridU, vertexShader: GRID_V, fragmentShader: GRID_F, transparent: true, depthWrite: false }));
      floor.rotation.x = -Math.PI / 2;
      scene.add(floor);

      const tmp0 = new T.Vector3();
      /** A bundle of fine lines, `path(k, u, out)` giving line k at u (0 start, 1 end). */
      const bundle = (count: number, seg: number, path: (k: number, u: number, out: Three.Vector3) => void, color: Three.Color, o: number, wob: number, run: number) => {
        const P = new Float32Array(count * seg * 6), U = new Float32Array(count * seg * 2), S = new Float32Array(count * seg * 2);
        const a = new T.Vector3(), b = new T.Vector3();
        let n = 0;
        for (let k = 0; k < count; k++) {
          const s = Math.random();
          for (let i = 0; i < seg; i++) {
            path(k, i / seg, a);
            path(k, (i + 1) / seg, b);
            P.set([a.x, a.y, a.z, b.x, b.y, b.z], n * 6);
            U.set([i / seg, (i + 1) / seg], n * 2);
            S.set([s, s], n * 2);
            n++;
          }
        }
        const g = new T.BufferGeometry();
        g.setAttribute('position', new T.BufferAttribute(P, 3));
        g.setAttribute('aU', new T.BufferAttribute(U, 1));
        g.setAttribute('aS', new T.BufferAttribute(S, 1));
        const u = { uT: { value: 0 }, uC: { value: color.clone() }, uO: { value: o }, uWob: { value: wob }, uRun: { value: run } };
        const mesh = new T.LineSegments(g, new T.ShaderMaterial({ uniforms: u, vertexShader: LINE_V, fragmentShader: LINE_F, transparent: true, depthWrite: false, blending: T.AdditiveBlending }));
        scene.add(mesh);
        return u;
      };

      // A current: lines rise out of a tile, arc over and sweep down into the seam.
      const current = (from: V3) => {
        const pts = Array.from({ length: 120 }, () => [(Math.random() - 0.5) * 9, (Math.random() - 0.5) * 9, Math.random(), (Math.random() - 0.5) * 2.4, (Math.random() - 0.5) * 2.4]);
        const c = new T.CubicBezierCurve3(new T.Vector3(), new T.Vector3(), new T.Vector3(), new T.Vector3());
        return bundle(120, 64, (k, u, out) => {
          const [dx, dz, h, ex, ez] = pts[k];
          c.v0.set(from[0] + dx, 1 + h * 2, from[2] + dz);
          c.v1.set(from[0] * 0.75 + dx * 0.6, 12 + h * 6, from[2] * 0.6 + dz * 0.6);
          c.v2.set(from[0] * 0.28 + ex, 8 + h * 3, SEAM[2] - 6 + ez);
          c.v3.set(SEAM[0] + ex * 0.4, SEAM[1] + ez * 0.3, SEAM[2] + ez * 0.4);
          c.getPoint(u, out);
        }, ink, 0.85, 1, 0.35);
      };
      const bids = current(BIDS);
      const asks = current(ASKS);

      // Flume's thread: a twisting ribbon that comes down from above, swings, and narrows into the seam.
      const spine = new T.CatmullRomCurve3([new T.Vector3(-4, 120, -40), new T.Vector3(-16, 78, -26), new T.Vector3(12, 46, -12), new T.Vector3(-7, 22, 0), new T.Vector3(...SEAM)]);
      const tw = Array.from({ length: 90 }, () => [Math.random() * Math.PI * 2, 0.4 + Math.random(), Math.random()]);
      const sp = new T.Vector3();
      const thread = bundle(90, 200, (k, u, out) => {
        const [ph, rr, j] = tw[k];
        spine.getPoint(u, sp);
        const a = u * 16 + ph;
        const r = (0.6 + Math.pow(1 - u, 1.1) * 7.5) * rr + j * 0.4;
        out.set(sp.x + Math.cos(a) * r, sp.y + Math.sin(a * 0.5) * r * 0.25, sp.z + Math.sin(a) * r);
      }, brand, 1, 0.3, 0.55);

      // The reference market's thin line, shown on step two: it moves first, straight into the seam.
      const refFlow = bundle(16, 60, (k, u, out) => {
        const j = (k / 16 - 0.5) * 3;
        out.set(REF[0] + j * (1 - u), 2 + Math.sin(u * Math.PI) * 10, REF[2] + (SEAM[2] - REF[2]) * u);
      }, brand, 0, 0.4, 0.9);

      // Tiles: flat diamonds with a lit edge.
      const tile = (at: V3, s: number) => {
        const g = new T.BoxGeometry(s, 1.2, s);
        const m = new T.Mesh(g, new T.MeshBasicMaterial({ color: 0x11161f, transparent: true }));
        const e = new T.LineSegments(new T.EdgesGeometry(g), new T.LineBasicMaterial({ color: 0x34425a, transparent: true, opacity: 0.9 }));
        m.add(e);
        m.position.set(at[0], 0.6, at[2]);
        m.rotation.y = Math.PI / 4;
        scene.add(m);
        return { m, e };
      };
      const fade = (x: { m: Three.Mesh; e: Three.LineSegments }, o: number) => {
        (x.m.material as Three.MeshBasicMaterial).opacity = o;
        (x.e.material as Three.LineBasicMaterial).opacity = 0.9 * o;
        x.m.visible = o > 0.01;
      };
      const bidTile = tile(BIDS, 11);
      const askTile = tile(ASKS, 11);
      // ---- The hero: Flume's hub, the venues round it, the spokes between, and packets travelling them ----
      const hubG = new T.Group();
      scene.add(hubG);
      const hubMats: { m: Three.Material & { opacity: number }; o: number }[] = [];
      const keep = <M extends Three.Material & { opacity: number }>(m: M, o: number) => { m.transparent = true; m.opacity = o; hubMats.push({ m, o }); return m; };
      // The hub: a lit crystal inside a cage, two gyroscope rings, a soft glow, and a line of light down to the floor.
      const core = new T.Mesh(new T.OctahedronGeometry(2.4), keep(new T.MeshBasicMaterial({ color: brand }), 1));
      const cage = new T.LineSegments(new T.EdgesGeometry(new T.OctahedronGeometry(3.6)), keep(new T.LineBasicMaterial({ color: brand }), 0.75));
      const gyroA = new T.Mesh(new T.TorusGeometry(5.6, 0.06, 8, 200), keep(new T.MeshBasicMaterial({ color: brand }), 0.8));
      const gyroB = new T.Mesh(new T.TorusGeometry(7.4, 0.045, 8, 220), keep(new T.MeshBasicMaterial({ color: ink }), 0.4));
      const hubAt = new T.Group();
      hubAt.position.set(...HUB);
      hubAt.scale.setScalar(1.45);
      hubAt.add(core, cage, gyroA, gyroB);
      const gc = document.createElement('canvas');
      gc.width = gc.height = 128;
      const gx = gc.getContext('2d')!;
      const gg = gx.createRadialGradient(64, 64, 0, 64, 64, 64);
      gg.addColorStop(0, 'rgba(0,212,255,0.6)');
      gg.addColorStop(0.4, 'rgba(0,212,255,0.14)');
      gg.addColorStop(1, 'rgba(0,212,255,0)');
      gx.fillStyle = gg;
      gx.fillRect(0, 0, 128, 128);
      const glow = new T.Sprite(new T.SpriteMaterial({ map: new T.CanvasTexture(gc), depthWrite: false, blending: T.AdditiveBlending }));
      keep(glow.material, 0.5);
      glow.scale.set(30, 30, 1);
      hubAt.add(glow);
      hubG.add(hubAt);
      const stem = new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(HUB[0], 0, HUB[2]), new T.Vector3(...HUB)]), keep(new T.LineBasicMaterial({ color: brand }), 0.35));
      const circle = (r0: number, n = 256) => new T.BufferGeometry().setFromPoints(Array.from({ length: n + 1 }, (_, i) => new T.Vector3(Math.cos((i / n) * Math.PI * 2) * r0, 0, Math.sin((i / n) * Math.PI * 2) * r0)));
      const halo = new T.Line(circle(8, 128), keep(new T.LineBasicMaterial({ color: brand }), 0.4));
      halo.position.set(HUB[0], 0.05, HUB[2]);
      // The track the venues sit on, and a slow dashed ring outside it.
      const track = new T.Line(circle(RING), keep(new T.LineBasicMaterial({ color: ink }), 0.16));
      track.position.set(HUB[0], 0.04, HUB[2]);
      const dashMat = keep(new T.LineDashedMaterial({ color: ink, dashSize: 2.2, gapSize: 3 }), 0.12);
      const dash = new T.Line(circle(RING + 8, 360), dashMat);
      dash.computeLineDistances();
      dash.position.set(HUB[0], 0.04, HUB[2]);
      hubG.add(stem, halo, track, dash);

      // The venues: a platform with a lit edge and a small beacon each, and a spoke of fine lines to the hub.
      const hub3 = new T.Vector3(...HUB);
      const spokes = STATIONS.map((st0, i) => {
        const at = new T.Vector3(...st0.at);
        const plate = new T.Mesh(new T.BoxGeometry(6.4, 0.9, 6.4), keep(new T.MeshBasicMaterial({ color: 0x11161f }), 1));
        const edgeMat = keep(new T.LineBasicMaterial({ color: 0x34425a }), 0.95);
        plate.add(new T.LineSegments(new T.EdgesGeometry(plate.geometry), edgeMat));
        plate.position.set(at.x, 0.45, at.z);
        plate.rotation.y = Math.PI / 4;
        const capMat = keep(new T.MeshBasicMaterial({ color: ink }), 0.9);
        const cap = new T.Mesh(new T.BoxGeometry(0.7, 0.7, 0.7), capMat);
        cap.position.set(at.x, 4.4, at.z);
        const pole = new T.Line(new T.BufferGeometry().setFromPoints([new T.Vector3(at.x, 0.9, at.z), new T.Vector3(at.x, 4.1, at.z)]), keep(new T.LineBasicMaterial({ color: ink }), 0.45));
        hubG.add(plate, cap, pole);
        // The spoke's curve: up from the venue, over, and down into the hub.
        const curve = new T.CubicBezierCurve3(new T.Vector3(at.x, 1.4, at.z), at.clone().lerp(hub3, 0.35).add(new T.Vector3(0, 10, 0)), at.clone().lerp(hub3, 0.78).add(new T.Vector3(0, 8, 0)), hub3.clone());
        const side = new T.Vector3().subVectors(hub3, at).cross(new T.Vector3(0, 1, 0)).normalize();
        const jit = Array.from({ length: 14 }, () => [(Math.random() - 0.5) * 2.4, (Math.random() - 0.5) * 1.6]);
        const lines = bundle(14, 60, (k, u, out) => {
          curve.getPoint(u, out);
          const w = Math.sin(u * Math.PI);
          out.addScaledVector(side, jit[k][0] * w).add(tmp0.set(0, jit[k][1] * w, 0));
        }, ink, 0.45, 0.25, 0.3);
        return { curve, lines, edgeMat, capMat, flash: 0, i };
      });

      // Packets: prices in (white) and orders out (brand), three and two per spoke, easing along it; plus the one order
      // Flume routes to the best venue every few seconds, larger.
      const PER = 5, N = STATIONS.length * PER + 1;
      const dotPos = new Float32Array(N * 3), dotCol = new Float32Array(N * 3), dotSize = new Float32Array(N), dotA = new Float32Array(N);
      const dotPh = Array.from({ length: N }, () => Math.random());
      const dotGeo = new T.BufferGeometry();
      dotGeo.setAttribute('position', new T.BufferAttribute(dotPos, 3));
      dotGeo.setAttribute('aCol', new T.BufferAttribute(dotCol, 3));
      dotGeo.setAttribute('aSize', new T.BufferAttribute(dotSize, 1));
      dotGeo.setAttribute('aA', new T.BufferAttribute(dotA, 1));
      const dotU = { uScale: { value: 600 } };
      const dots = new T.Points(dotGeo, new T.ShaderMaterial({ uniforms: dotU, vertexShader: DOT_V, fragmentShader: DOT_F, transparent: true, depthWrite: false, blending: T.AdditiveBlending }));
      dots.frustumCulled = false;
      hubG.add(dots);
      const dotP = new T.Vector3();
      let bestAt = -1, bestT0 = 0;

      /** The hero's moving parts for time `t`, faded by `hv` (1 in the hero, 0 once the tour starts). */
      const heroFrame = (t: number, dt: number, hv: number) => {
        hubG.visible = hv > 0.01;
        if (!hubG.visible) return;
        for (const x of hubMats) x.m.opacity = x.o * hv;
        core.rotation.y = t * 0.5;
        cage.rotation.y = -t * 0.3;
        cage.rotation.x = Math.sin(t * 0.4) * 0.25;
        gyroA.rotation.set(Math.PI / 2 + Math.sin(t * 0.6) * 0.5, t * 0.7, 0);
        gyroB.rotation.set(Math.PI / 2.4 + Math.cos(t * 0.45) * 0.4, -t * 0.5, t * 0.2);
        glow.material.opacity = (0.45 + Math.sin(t * 2) * 0.06) * hv;
        dash.rotation.y = t * 0.03;
        // Every few seconds, a route: the order leaves the hub for one venue and lights it when it lands.
        const slot = Math.floor(t / BEST_EVERY);
        if (slot !== bestAt) {
          bestAt = slot;
          bestT0 = slot * BEST_EVERY;
          const next = (slot * 5 + 3) % STATIONS.length;
          bestRef.current = next;
          setBest(next);
        }
        const bp = clamp((t - bestT0) / 1.1);
        const be = bp < 0.5 ? 4 * bp * bp * bp : 1 - Math.pow(-2 * bp + 2, 3) / 2;
        for (const sp of spokes) {
          sp.lines.uT.value = t;
          if (sp.i === bestRef.current && bp >= 1 && sp.flash < 0.05 && t - bestT0 < 1.3) sp.flash = 1;
          sp.flash = Math.max(0, sp.flash - dt * 0.9);
          sp.edgeMat.color.set(0x34425a).lerp(brand, sp.flash);
          sp.capMat.color.copy(ink).lerp(brand, sp.flash);
          sp.lines.uC.value.copy(ink).lerp(brand, sp.flash * 0.7);
          sp.lines.uO.value = (0.45 + sp.flash * 0.5) * hv;
        }
        let n = 0;
        spokes.forEach((sp) => {
          for (let k = 0; k < PER; k++, n++) {
            const out = k >= 3;
            const u = (dotPh[n] + t * (out ? 0.22 : 0.17)) % 1;
            const e = u * u * (3 - 2 * u);
            sp.curve.getPoint(out ? 1 - e : e, dotP);
            dotPos.set([dotP.x, dotP.y, dotP.z], n * 3);
            const c = out ? brand : ink;
            dotCol.set([c.r, c.g, c.b], n * 3);
            dotSize[n] = out ? 1.6 : 1.2;
            dotA[n] = Math.sin(u * Math.PI) * hv * (out ? 1 : 0.85);
          }
        });
        const bsp = spokes[bestRef.current];
        if (bsp && bp < 1) bsp.curve.getPoint(1 - be, dotP);
        dotPos.set([dotP.x, dotP.y, dotP.z], n * 3);
        dotCol.set([brand.r, brand.g, brand.b], n * 3);
        dotSize[n] = 3.2;
        dotA[n] = bsp && bp < 1 ? hv : 0;
        for (const a of ['position', 'aCol', 'aSize', 'aA']) (dotGeo.attributes[a] as Three.BufferAttribute).needsUpdate = true;
      };

      const acct = tile(ACCT, 13);
      const ref = tile(REF, 8);
      const key = tile(KEY, 8);
      // The seam itself: a small lit diamond where the two sides meet.
      const node = new T.Mesh(new T.OctahedronGeometry(1.1), new T.MeshBasicMaterial({ color: brand }));
      node.position.set(...SEAM);
      scene.add(node);

      // The stop loss: a ring round your account; Flume's key joined to the account by a dotted line.
      const ring = new T.Mesh(new T.TorusGeometry(13, 0.18, 6, 160), new T.MeshBasicMaterial({ color: ink, transparent: true, opacity: 0 }));
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(ACCT[0], 0.7, ACCT[2]);
      scene.add(ring);
      const linkGeo = new T.BufferGeometry().setFromPoints([new T.Vector3(KEY[0], 1.2, KEY[2]), new T.Vector3(ACCT[0] + 7, 1.2, ACCT[2] + 3)]);
      const link = new T.Line(linkGeo, new T.LineDashedMaterial({ color: brand, dashSize: 1.2, gapSize: 1, transparent: true, opacity: 0 }));
      link.computeLineDistances();
      scene.add(link);

      const r = new T.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
      r.setPixelRatio(Math.min(window.devicePixelRatio, 2));
      r.domElement.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;display:block;opacity:0;transition:opacity 1.2s ease';
      el.appendChild(r.domElement);

      const st = { asks: 1, bids: 1, ref: 0, ring: 0, key: 0 };
      const camP = new T.Vector3(), camT = new T.Vector3(), tmp = new T.Vector3();
      const look = { x: 0, y: 0 }, aim = { x: 0, y: 0 };
      let far = 1, liftHero = 0, lift = 0, sx = 0, W = 1, H = 1, raf = 0, on = true, flash = 0, prev = 0;
      pulse.current = () => { flash = 1; };
      const t0 = performance.now();
      const fit = () => {
        W = el.clientWidth; H = el.clientHeight;
        if (!W || !H) return;
        r.setSize(W, H, false);
        cam.aspect = W / H;
        // Packets keep one size on any screen: scaled by the drawing buffer's height.
        dotU.uScale.value = H * r.getPixelRatio() * 0.75;
        far = W / H < 0.9 ? 2.15 : W / H < 1.3 ? 1.3 : 1;
        // On a phone the steps' explanation sits on top: the picture goes lower and back to the middle.
        liftHero = W / H < 0.9 ? 18 : W / H < 1.45 ? 16 : 0;
        lift = W / H < 0.9 ? -14 : 0;
        sx = W / H < 0.9 ? -18 : 0;
        cam.updateProjectionMatrix();
      };
      const move = (e: PointerEvent) => { aim.x = (e.clientX / window.innerWidth) * 2 - 1; aim.y = (e.clientY / window.innerHeight) * 2 - 1; };
      window.addEventListener('pointermove', move, { passive: true });

      const frame = () => {
        raf = 0;
        if (!on || document.hidden) return;
        const t = calm ? 3 : (performance.now() - t0) / 1000;
        const dt = Math.min(0.05, t - prev);
        prev = t;
        flash = Math.max(0, flash - dt * 1.3);
        const seg = prog.p * stops;
        const k = Math.min(SHOTS.length - 2, Math.floor(seg));
        const f = ease(clamp(seg - k));
        const now = Math.min(SHOTS.length - 1, Math.round(seg - 0.05));
        if (now !== activeRef.current) { activeRef.current = now; setActive(now); }

        const [p0, q0] = SHOTS[k], [p1, q1] = SHOTS[k + 1];
        camP.set(p0[0] + (p1[0] - p0[0]) * f, p0[1] + (p1[1] - p0[1]) * f, p0[2] + (p1[2] - p0[2]) * f);
        camT.set(q0[0] + (q1[0] - q0[0]) * f, q0[1] + (q1[1] - q0[1]) * f - (liftHero + (lift - liftHero) * clamp(seg)), q0[2] + (q1[2] - q0[2]) * f);
        camP.sub(camT).multiplyScalar(far).add(camT);
        const shift = sx * clamp(seg);
        camP.x += shift; camT.x += shift;
        look.x += (aim.x - look.x) * 0.03;
        look.y += (aim.y - look.y) * 0.03;
        cam.position.copy(camP).add(tmp.set(look.x * 6, -look.y * 3, 0));
        cam.lookAt(camT);
        gridU.uCam.value.copy(cam.position);

        const go = (key2: keyof typeof st, v: number) => { st[key2] += (v - st[key2]) * 0.07; };
        go('asks', now === 2 ? 0.2 : now === 3 ? 0.25 : 1);
        go('bids', now === 3 ? 0.25 : 1);
        go('ref', now === 2 ? 1 : 0);
        go('ring', now === 3 ? 1 : 0);
        go('key', now === 4 ? 1 : 0);
        for (const u of [bids, asks, thread, refFlow]) u.uT.value = t;
        // The hero is the hub of venues; the tour, the two sides of one book. Each fades as the other comes in.
        const hv = 1 - clamp(seg * 1.6);
        heroFrame(t, dt, hv);
        for (const x of [bidTile, askTile, acct, ref, key]) fade(x, 1 - hv);
        bids.uO.value = 0.85 * st.bids * (1 - hv);
        asks.uO.value = 0.85 * st.asks * (1 - hv);
        refFlow.uO.value = st.ref;
        thread.uO.value = (1.25 + flash * 0.4) * (1 - hv);
        thread.uRun.value = 0.55 + flash * 1.1;
        node.scale.setScalar((1 + flash * 0.6 + Math.sin(t * 3) * 0.08) * Math.max(0.001, 1 - hv));
        ring.material.opacity = st.ring * 0.85;
        (link.material as Three.LineDashedMaterial).opacity = st.key;
        (key.e.material as Three.LineBasicMaterial).color.set(0x34425a).lerp(brand, st.key);
        (ref.e.material as Three.LineBasicMaterial).color.set(0x34425a).lerp(brand, st.ref);
        (acct.e.material as Three.LineBasicMaterial).color.set(0x34425a).lerp(ink, st.ring);

        r.render(scene, cam);
        r.domElement.style.opacity = '1';

        const heroO = 1 - clamp(seg * 2.4);
        if (heroEl.current) { heroEl.current.style.opacity = String(heroO); heroEl.current.style.visibility = heroO < 0.02 ? 'hidden' : 'visible'; }
        if (storyEl.current) storyEl.current.style.opacity = String(clamp((seg - 0.5) * 3));

        // Venue labels: one that would cover a label already placed, or run off the screen, stays hidden (its station
        // still shows), so a phone shows the few that fit.
        const placed: [number, number, number, number][] = [];
        STATIONS.forEach((st0, i) => {
          const d = spins.current[i];
          if (!d) return;
          tmp.set(st0.at[0], 5.6, st0.at[2]).project(cam);
          const x = ((tmp.x + 1) / 2) * W, y = ((1 - tmp.y) / 2) * H;
          const card = d.querySelector('span');
          const w2 = (card?.offsetWidth ?? 0) / 2, top = y - d.offsetHeight;
          const box: [number, number, number, number] = [x - w2 - 3, top - 3, x + w2 + 3, top + (card?.offsetHeight ?? 0) + 3];
          const fits = hv > 0.01 && box[0] > 4 && box[2] < W - 4 && !placed.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1]);
          if (fits) placed.push(box);
          d.style.opacity = String(fits ? hv : 0);
          d.style.transform = `translate3d(${x}px, ${y}px, 0)`;
        });

        const main = steps[now - 1]?.anchor;
        PINS.forEach((pin, i) => {
          const d = pins.current[i];
          if (!d) return;
          tmp.set(...pin.at).project(cam);
          d.style.opacity = pin.text[now] && tmp.z < 1 ? '1' : '0';
          d.style.transform = `translate3d(${((tmp.x + 1) / 2) * W}px, ${((1 - tmp.y) / 2) * H}px, 0)`;
          d.dataset.hot = pin.id === main ? 'true' : 'false';
        });
        const li = line.current, cd = card.current;
        const mi = PINS.findIndex((x) => x.id === main);
        if (li && cd && mi >= 0 && W >= 900) {
          tmp.set(...PINS[mi].at).project(cam);
          const cr = cd.getBoundingClientRect(), hr = el.getBoundingClientRect();
          li.setAttribute('x1', String(((tmp.x + 1) / 2) * W));
          li.setAttribute('y1', String(((1 - tmp.y) / 2) * H));
          li.setAttribute('x2', String(cr.left - hr.left));
          li.setAttribute('y2', String(cr.top - hr.top + 10));
          li.style.opacity = String(clamp((seg - 0.6) * 3));
        } else if (li) li.style.opacity = '0';

        if (!calm) raf = requestAnimationFrame(frame);
      };
      const go = () => { if (!raf) raf = requestAnimationFrame(frame); };
      const ro = new ResizeObserver(() => { fit(); go(); });
      ro.observe(el);
      const io = new IntersectionObserver(([e]) => { on = e.isIntersecting; if (on) go(); });
      io.observe(w);
      const vis = () => go();
      document.addEventListener('visibilitychange', vis);
      const tween = gsap.to(prog, {
        p: 1,
        ease: 'none',
        scrollTrigger: {
          // The page itself glides from stop to stop (ScreenPager); the camera follows it a beat behind.
          trigger: w, start: 'top top', end: 'bottom bottom', scrub: calm ? true : 0.35,
          onUpdate: () => go(),
        },
      });
      fit();
      go();
      stop = () => {
        cancelAnimationFrame(raf);
        ro.disconnect(); io.disconnect();
        document.removeEventListener('visibilitychange', vis);
        window.removeEventListener('pointermove', move);
        tween.scrollTrigger?.kill();
        tween.kill();
        pulse.current = null;
        scene.traverse((o) => { const m = o as Three.Mesh; m.geometry?.dispose(); (m.material as Three.Material | undefined)?.dispose?.(); });
        r.dispose();
        r.domElement.remove();
      };
    });
    return () => { dead = true; stop(); };
  }, [steps]);

  // eflume's header fades from the page colour while the story is under it, and turns to glass once it has passed.
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const root = document.documentElement;
    const check = () => { const r = el.getBoundingClientRect(); root.classList.toggle('in-story', r.top <= 1 && r.bottom > 72); };
    check();
    window.addEventListener('scroll', check, { passive: true });
    return () => { window.removeEventListener('scroll', check); root.classList.remove('in-story'); };
  }, []);

  const step = steps[active - 1];
  return (
    <div ref={wrap} className="relative" style={{ height: `${SHOTS.length * 100}svh` }}>
      {/* One stop per screen of the tour, for ScreenPager. */}
      {SHOTS.map((_, k) => <span key={k} id={k === 1 ? 'about' : undefined} aria-hidden data-snap className="pointer-events-none absolute inset-x-0 h-px" style={{ top: `${k * 100}svh` }} />)}
      <div className="sticky top-0 h-[100svh] overflow-hidden">
        <div ref={host} aria-hidden className="absolute inset-0" />
        <span aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 h-2/5 bg-[linear-gradient(to_top,var(--void)_12%,transparent)]" />
        <svg aria-hidden className="pointer-events-none absolute inset-0 size-full"><line ref={line} stroke="var(--fg-3)" strokeWidth="1" /></svg>
        <div aria-hidden className="pointer-events-none absolute inset-0">
          {STATIONS.map((st0, i) => {
            const on = best === i;
            return (
              <div key={st0.name} ref={(d) => { spins.current[i] = d; }} className="absolute left-0 top-0 opacity-0 transition-opacity duration-300">
                <div className="flex -translate-x-1/2 -translate-y-full flex-col items-center">
                  <span className={cx('whitespace-nowrap border px-2.5 py-1.5 font-mono text-[12px] uppercase leading-tight tracking-[0.06em] transition-colors duration-500', on ? 'border-accent bg-accent text-accent-fg' : 'border-line-2 bg-void/85 text-fg')}>
                    <span className="block font-semibold normal-case tracking-[0.02em]">{st0.name}</span>
                    <span className={cx('block transition-colors duration-500', on ? 'text-accent-fg/75' : 'text-fg-3')}>{on ? 'Best Price · Routed' : 'Perps · Live'}</span>
                  </span>
                  <span className="h-3 w-px bg-fg-3/60" />
                </div>
              </div>
            );
          })}
          {PINS.map((pin, i) => {
            const tx = pin.text[active];
            return (
              <div key={pin.id} ref={(d) => { pins.current[i] = d; }} className="group/pin absolute left-0 top-0 opacity-0 transition-opacity duration-500">
                <div className="flex -translate-x-1/2 -translate-y-full flex-col items-center">
                  <span className="whitespace-nowrap border border-line-2 bg-void/90 px-2 py-1 font-mono text-[12px] uppercase leading-snug tracking-[0.06em] text-fg group-data-[hot=true]/pin:border-accent group-data-[hot=true]/pin:bg-accent group-data-[hot=true]/pin:text-accent-fg">
                    {tx ? <><Scramble text={tx[0]} k={active} /><br /><span className="text-fg-3 group-data-[hot=true]/pin:text-accent-fg/75"><Scramble text={tx[1]} k={active} /></span></> : ' '}
                  </span>
                  <span className="h-4 w-px bg-fg-3/70" />
                  <span className="size-1.5 bg-fg group-data-[hot=true]/pin:bg-accent" />
                </div>
              </div>
            );
          })}
        </div>
        <div ref={heroEl} className="absolute inset-0">{hero}</div>
        <div ref={storyEl} className="pointer-events-none absolute inset-0 opacity-0">
          <div className="flex h-full flex-col justify-end px-5 pb-10 md:px-9 md:pb-14">{head}</div>
          <div ref={card} className={cx('pointer-events-auto absolute right-5 top-20 w-[min(25rem,calc(100%-2.5rem))] border-l border-line-2 bg-void/70 py-0.5 pl-5 md:right-9 md:top-[13vh]')} aria-live="polite">
            {step && (
              <div key={active} className="rise">
                <p className="flex items-center gap-2.5 font-mono text-[12px] font-semibold uppercase tracking-[0.08em] text-fg">
                  <span aria-hidden className="size-2 bg-accent" /><Scramble text={step.title} k={active} />
                  <span className="ml-auto pr-1 text-fg-3">{String(active).padStart(2, '0')} / {String(steps.length).padStart(2, '0')}</span>
                </p>
                <p className="mt-3 text-[15px] leading-relaxed text-fg-2">{step.text}</p>
                <p className="mt-3 font-mono text-[12px] uppercase tracking-[0.06em] text-fg-3">{step.tag}</p>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
