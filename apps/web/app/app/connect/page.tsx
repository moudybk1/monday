'use client';

import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

/** Keys live on Account → Venues, one per venue. Old links land there. */
export default function Connect() {
  const router = useRouter();
  useEffect(() => router.replace('/app/account/venues'), [router]);
  return null;
}
