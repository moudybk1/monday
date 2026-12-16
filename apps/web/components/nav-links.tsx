'use client';

import { useEffect, useRef } from 'react';

/**
 * The header's links with eflume.xyz's typing effect: on pointer enter a link's label scrambles through 0 1 / _ and
 * types itself back in from the left over 0.8 s (GSAP ScrambleText, speed 0.5, as eflume runs it). Not with reduced motion.
 */
export function NavLinks({ links }: { links: { href: string; label: string }[] }) {
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = nav.current;
    if (!el || matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let dead = false;
    let off = () => {};
    void Promise.all([import('gsap'), import('gsap/ScrambleTextPlugin')]).then(([{ gsap }, { ScrambleTextPlugin }]) => {
      if (dead) return;
      gsap.registerPlugin(ScrambleTextPlugin);
      const as = [...el.querySelectorAll<HTMLAnchorElement>('a')];
      const enter = (e: PointerEvent) => {
        const a = e.currentTarget as HTMLAnchorElement;
        gsap.to(a, { duration: 0.8, overwrite: true, scrambleText: { text: a.dataset.scramble ?? '', chars: '01/_', speed: 0.5 } });
      };
      as.forEach((a) => a.addEventListener('pointerenter', enter));
      off = () => { as.forEach((a) => a.removeEventListener('pointerenter', enter)); gsap.killTweensOf(as); };
    });
    return () => { dead = true; off(); };
  }, []);
  return (
    <nav ref={nav} className="nav-links" aria-label="Main">
      {links.map((l) => <a key={l.href} href={l.href} data-scramble={l.label} aria-label={l.label}>{l.label}</a>)}
    </nav>
  );
}
