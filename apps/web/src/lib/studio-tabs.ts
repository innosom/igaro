// Tab list and keyboard movement for the branding studio (WAI-ARIA tabs pattern). Pure, so it is unit-tested.
export type StudioTab = 'theme' | 'id' | 'certificate';

export const STUDIO_TABS: { id: StudioTab; label: string }[] = [
  { id: 'theme', label: 'Theme' },
  { id: 'id', label: 'ID card' },
  { id: 'certificate', label: 'Certificate' },
];

/** The tab a key moves to (arrow keys wrap, Home and End jump), or null for any other key. */
export function nextTab(current: StudioTab, key: string): StudioTab | null {
  const i = STUDIO_TABS.findIndex((t) => t.id === current);
  if (i < 0) return null;
  const n = STUDIO_TABS.length;
  switch (key) {
    case 'ArrowRight':
      return STUDIO_TABS[(i + 1) % n]!.id;
    case 'ArrowLeft':
      return STUDIO_TABS[(i - 1 + n) % n]!.id;
    case 'Home':
      return STUDIO_TABS[0]!.id;
    case 'End':
      return STUDIO_TABS[n - 1]!.id;
    default:
      return null;
  }
}
