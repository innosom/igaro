import { CircleAlert, CircleHelp, TriangleAlert, type LucideIcon } from 'lucide-react';
import { KIT_ICONS, type KitIcon } from './kit-icons';
import { markSrc, type StatusMark } from '@/lib/status-marks';

const LARGE: Record<StatusMark['icon'], LucideIcon | KitIcon> = {
  verified: KIT_ICONS.verified,
  suspended: KIT_ICONS.suspended,
  revoked: KIT_ICONS.revoked,
  expired: KIT_ICONS.expired,
  superseded: KIT_ICONS.superseded,
  warning: TriangleAlert,
  question: CircleHelp,
  alert: CircleAlert,
};

/**
 * The kit's status badge as an image from our own origin. Its alt text is the status word, so it is also the accessible
 * name when the page does not state the word as text next to it. Scale by height; the pill keeps its proportions.
 */
export function StatusBadge({ mark, className = 'h-12 w-auto max-w-full' }: { mark: StatusMark; className?: string }) {
  return (
    <img
      src={markSrc(mark)}
      alt={mark.word}
      width={mark.width}
      height={mark.height}
      data-status-badge={mark.file}
      className={className}
    />
  );
}

/** The large matching outline icon. Decorative (the word is in the text and the badge), drawn in currentColor. */
export function StatusIconLarge({ mark, className = '' }: { mark: StatusMark; className?: string }) {
  const Svg = LARGE[mark.icon];
  return <Svg size={64} strokeWidth={1.8} aria-hidden="true" focusable="false" data-status-icon={mark.icon} className={className} />;
}
