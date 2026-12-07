'use client';

import { useEffect, useState } from 'react';
import { formatExact, formatRelative, formatShortDate } from '@/lib/relative-time';

/**
 * Relative time with the exact local time in `title`. Hydration safe: the server render and the first client render both
 * use a fixed locale and UTC (deterministic); the viewer's locale and time zone are applied after mount, in the browser only.
 */
export function RelativeTime({ iso, className }: { iso: string; className?: string }) {
  const [text, setText] = useState<{ label: string; title: string } | null>(null);
  useEffect(() => {
    const now = new Date();
    setText({ label: formatRelative(iso, now), title: formatExact(iso) });
  }, [iso]);
  const first = { locale: 'en-GB', timeZone: 'UTC' };
  const label = text?.label ?? formatShortDate(iso, new Date(iso), first);
  const title = text?.title ?? formatExact(iso, first);
  return (
    <time dateTime={iso} title={title} className={className} suppressHydrationWarning>
      {label}
    </time>
  );
}
