// T-138: one shared rule for an institution that has left iGARO. No React, no network.
// Reads, the holders export, holder erasure and account actions stay; every change is hidden or disabled.

export const LEFT_NOTICE = 'Your institution has left iGARO. Your data is read-only.';

/** Pages that exist only to change data. Opened by address, they show the notice instead of the page. */
export const CHANGE_PAGES = ['/dashboard/credentials/new', '/dashboard/import', '/dashboard/branding'] as const;

export function isChangePage(path: string | null | undefined): boolean {
  if (!path) return false;
  const p = path.length > 1 ? path.replace(/\/+$/, '') : path;
  return CHANGE_PAGES.some((c) => p === c || p.startsWith(c + '/'));
}

/** True only for an institution admin whose institution has left (platform admins have no institution). */
export function institutionHasLeft(me: { institution?: { left?: boolean } | null } | null | undefined): boolean {
  return me?.institution?.left === true;
}
