import type { MetadataRoute } from 'next';
import { at } from '@/lib/hosts';

// The signed-in app and the API are not for search engines; the site is.
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: '*', allow: '/', disallow: ['/app', '/api/'] }, sitemap: at('/sitemap.xml') };
}
