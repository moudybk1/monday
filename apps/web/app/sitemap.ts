import type { MetadataRoute } from 'next';
import { at } from '@/lib/hosts';

// The public pages, each on the host that serves it. Decision pages are reached from these.
export default function sitemap(): MetadataRoute.Sitemap {
  return ['/', '/system'].map((p) => ({ url: at(p) }));
}
