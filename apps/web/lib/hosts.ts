// In production the site and the app each have a host of their own (mondaytrade.xyz, app.).
// Locally, or before those hosts exist, both are one origin: these are empty and every link stays relative.
const SITE = process.env.NEXT_PUBLIC_SITE_URL ?? '';
const APP = process.env.NEXT_PUBLIC_APP_URL ?? '';

/** A page's address on the host that serves it: signed-in pages on the app's, everything else on the site's. */
export function at(path: string): string {
  return (/^\/app(?=[/?#]|$)/.test(path) ? APP : SITE) + path;
}
