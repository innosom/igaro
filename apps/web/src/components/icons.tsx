import {
  Activity,
  Ban,
  Building2,
  CircleHelp,
  CircleUser,
  Download,
  Eye,
  FilePlus2,
  IdCard,
  KeyRound,
  Layers,
  LayoutDashboard,
  Menu,
  Monitor,
  MoreVertical,
  Moon,
  Palette,
  PanelLeft,
  PauseCircle,
  PlayCircle,
  RefreshCw,
  ScrollText,
  Search,
  Sun,
  Upload,
  Users,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';

/**
 * The one icon set for the whole app (lucide-react, ISC, bundled: no runtime requests).
 * Outline only: 2px stroke, rounded ends, never filled or multicolour. Colour comes from `currentColor`
 * (iGARO grey #4D4D4D in light, near-white in dark, via `text-ink`); Revoke is the only coloured one.
 * Icons are decorative (aria-hidden): the accessible name always comes from the label beside them.
 */
export const ICONS = {
  overview: LayoutDashboard,
  credentials: IdCard,
  issue: FilePlus2,
  holders: Users,
  import: Upload,
  types: Layers,
  audit: ScrollText,
  branding: Palette,
  keys: KeyRound,
  institutions: Building2,
  platformOverview: LayoutDashboard,
  collapse: PanelLeft,
  menu: Menu,
  search: Search,
  help: CircleHelp,
  user: CircleUser,
  status: Activity,
  view: Eye,
  download: Download,
  suspend: PauseCircle,
  reinstate: PlayCircle,
  reissue: RefreshCw,
  revoke: Ban,
  more: MoreVertical,
  sun: Sun,
  moon: Moon,
  monitor: Monitor,
} as const satisfies Record<string, LucideIcon>;

export type AnyIcon = keyof typeof ICONS;

/** Pixel sizes from the design: 20 in the sidebar, table rows and status bar; 22 in the top bar. */
export const ICON_SIZE = { row: 20, bar: 22 } as const;

export function Icon({
  name,
  size = ICON_SIZE.row,
  className = '',
}: {
  name: AnyIcon;
  size?: number;
  className?: string;
}) {
  const Svg = ICONS[name];
  return (
    <Svg
      size={size}
      strokeWidth={2}
      absoluteStrokeWidth
      aria-hidden="true"
      focusable="false"
      data-icon={name}
      className={`shrink-0 ${className}`}
    />
  );
}

/** A button that shows only an icon. `label` is required, so it cannot be built without an accessible name. */
export function IconButton({
  icon,
  label,
  size = ICON_SIZE.bar,
  className = '',
  ...rest
}: {
  icon: AnyIcon;
  label: string;
  size?: number;
  className?: string;
  onClick?: () => void;
  'aria-expanded'?: boolean;
  'aria-controls'?: string;
  'aria-pressed'?: boolean;
  'aria-haspopup'?: boolean | 'true';
}): ReactNode {
  return (
    <button type="button" aria-label={label} title={label} className={`rounded-md p-2 hover:bg-black/10 ${className}`} {...rest}>
      <Icon name={icon} size={size} />
    </button>
  );
}
