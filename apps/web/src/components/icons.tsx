import type { ReactNode } from 'react';
import type { IconName } from '@/lib/shell';

// Inline 24x24 stroke icons drawn for iGARO (no external host, no icon font). Decorative: labels sit beside them.
const PATHS: Record<IconName | 'menu' | 'search' | 'help' | 'user' | 'chevron' | 'close' | 'view', ReactNode> = {
  overview: <path d="M4 13h6V4H4v9Zm10 7h6V4h-6v16ZM4 20h6v-3H4v3Z" />,
  credentials: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M7 10h6M7 14h4M16 12l1.2 1.2L19.5 11" />
    </>
  ),
  issue: <path d="M12 5v14M5 12h14" />,
  holders: (
    <>
      <circle cx="9" cy="8" r="3" />
      <path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6M16 5.5a3 3 0 0 1 0 5.5M18 14.5c1.8.8 3 2.6 3 5.5" />
    </>
  ),
  import: <path d="M12 4v11m0 0-4-4m4 4 4-4M5 20h14" />,
  types: <path d="M4 7l8-4 8 4-8 4-8-4Zm0 5l8 4 8-4M4 17l8 4 8-4" />,
  audit: (
    <>
      <path d="M7 3h8l4 4v14H7V3Z" />
      <path d="M10 12h6M10 16h6M10 8h2" />
    </>
  ),
  branding: (
    <>
      <path d="M12 3a9 9 0 1 0 0 18c1.1 0 1.5-.8 1.5-1.5 0-1.2-1-1.5-1-2.5s.8-1.5 1.8-1.5H17a4 4 0 0 0 4-4c0-4.4-4-8.5-9-8.5Z" />
      <circle cx="8" cy="11" r="1" />
      <circle cx="12" cy="7.5" r="1" />
      <circle cx="16" cy="11" r="1" />
    </>
  ),
  keys: (
    <>
      <circle cx="8" cy="15" r="4" />
      <path d="M11 12l9-9m-3 3 3 3m-6-1 2 2" />
    </>
  ),
  institutions: <path d="M3 10l9-6 9 6M5 10v9M9.7 10v9M14.3 10v9M19 10v9M3 20h18" />,
  menu: <path d="M4 6h16M4 12h16M4 18h16" />,
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="m20 20-4.2-4.2" />
    </>
  ),
  help: (
    <>
      <circle cx="12" cy="12" r="9" />
      <path d="M9.5 9.5a2.5 2.5 0 1 1 3.6 2.2c-.7.4-1.1.9-1.1 1.8M12 17h.01" />
    </>
  ),
  user: (
    <>
      <circle cx="12" cy="8" r="4" />
      <path d="M4 21c0-4.4 3.6-8 8-8s8 3.6 8 8" />
    </>
  ),
  chevron: <path d="m15 6-6 6 6 6" />,
  close: <path d="M6 6l12 12M18 6 6 18" />,
  view: (
    <>
      <path d="M2 12s3.6-6.5 10-6.5S22 12 22 12s-3.6 6.5-10 6.5S2 12 2 12Z" />
      <circle cx="12" cy="12" r="3" />
    </>
  ),
};

export type AnyIcon = keyof typeof PATHS;

export function Icon({ name, className = 'h-5 w-5' }: { name: AnyIcon; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      className={`shrink-0 ${className}`}
    >
      {PATHS[name]}
    </svg>
  );
}
