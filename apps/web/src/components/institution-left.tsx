'use client';

import Link from 'next/link';
import { createContext, useContext, type ReactNode } from 'react';
import { LEFT_NOTICE, isChangePage } from '@/lib/left';
import { Alert, btnBase, btnKind } from './ui';

const LeftContext = createContext(false);

/** The dashboard shell provides this once, from `me.institution.left`. Everything below reads it through the hook. */
export function InstitutionLeftProvider({ left, children }: { left: boolean; children: ReactNode }) {
  return <LeftContext.Provider value={left}>{children}</LeftContext.Provider>;
}

export function useInstitutionLeft(): boolean {
  return useContext(LeftContext);
}

/** Renders its children only while the institution can still change data. */
export function WriteOnly({ children }: { children: ReactNode }) {
  return useInstitutionLeft() ? null : <>{children}</>;
}

/**
 * Wraps the dashboard page. When the institution has left and the address is a page that only changes data,
 * the plain notice replaces it. The shell skips its own banner on those pages so the text shows once.
 */
export function ChangePageGate({ left, path, children }: { left: boolean; path: string; children: ReactNode }) {
  if (left && isChangePage(path)) {
    return (
      <div data-left-gate="true">
        <Alert kind="info">{LEFT_NOTICE}</Alert>
        <Link href="/dashboard" className={btnBase + ' ' + btnKind.secondary + ' min-h-11'}>
          Back to the overview
        </Link>
      </div>
    );
  }
  return <>{children}</>;
}
