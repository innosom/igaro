import type { ReactNode, SVGProps } from 'react';

/**
 * The iGARO brand-kit icons (docs/brand/v1.0/05-icons), inlined so nothing is fetched at runtime. They share lucide's
 * outline style (24px grid, round caps and joins, currentColor), so they sit beside lucide icons in one row.
 * The drawing data below is copied from the kit's SVG files; a test compares the two.
 */
export interface KitIconProps extends Omit<SVGProps<SVGSVGElement>, 'ref'> {
  size?: number | string;
  strokeWidth?: number;
  absoluteStrokeWidth?: boolean;
}

export type KitIcon = (props: KitIconProps) => ReactNode;

function kit(children: ReactNode): KitIcon {
  return function KitSvg({ size = 24, strokeWidth = 2, absoluteStrokeWidth, ...rest }) {
    const sw = absoluteStrokeWidth ? (Number(strokeWidth) * 24) / Number(size) : strokeWidth;
    return (
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={sw}
        strokeLinecap="round"
        strokeLinejoin="round"
        {...rest}
      >
        {children}
      </svg>
    );
  };
}

/** Kit icon name to the inner markup of its svg file (also used by the tests). */
export const KIT_ICON_DATA = {
  credential: '<rect x="3" y="5" width="18" height="14" rx="3"/><circle cx="9" cy="11" r="2"/><path d="M6.5 16c.5-1.5 1.5-2 2.5-2s2 .5 2.5 2M14 10h4M14 13.5h3"/>',
  holder: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.8-3.6 3.6-5.5 7-5.5s6.2 1.9 7 5.5"/>',
  institution: '<path d="M3 9l9-5 9 5M5 9v9M9.5 9v9M14.5 9v9M19 9v9M3 20h18"/>',
  issue: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19h14"/>',
  signed: '<path d="M12 3l7 3v5c0 4.5-3 8-7 10-4-2-7-5.5-7-10V6z"/><path d="M9 12l2 2 4-4"/>',
  scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3"/><path d="M8 12h8"/>',
  verified: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l3 3 5-6"/>',
  suspended: '<circle cx="12" cy="12" r="9"/><path d="M10 9v6M14 9v6"/>',
  revoked: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  expired: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5V12l3 2"/>',
  superseded: '<path d="M19 12A7 7 0 1 1 16.5 6.6"/><path d="M17 3V7H13"/>',
} as const;

export type KitIconName = keyof typeof KIT_ICON_DATA;

// The markup is a fixed constant from this file, never user input.
function fromData(name: KitIconName): KitIcon {
  return kit(<g dangerouslySetInnerHTML={{ __html: KIT_ICON_DATA[name] }} />);
}

export const KIT_ICONS: Record<KitIconName, KitIcon> = {
  credential: fromData('credential'),
  holder: fromData('holder'),
  institution: fromData('institution'),
  issue: fromData('issue'),
  signed: fromData('signed'),
  scan: fromData('scan'),
  verified: fromData('verified'),
  suspended: fromData('suspended'),
  revoked: fromData('revoked'),
  expired: fromData('expired'),
  superseded: fromData('superseded'),
};
