import { swatchClass } from '@/lib/holders';

/**
 * A group tag. The name is rendered as a React text child (escaped), in Ink on the panel, with a colour swatch beside it.
 * The swatch is decoration, so the tag is readable and distinct without colour.
 */
export function GroupTag({ group }: { group: { name: string; colour: string } | null | undefined }) {
  if (!group) return <span className="text-sm text-muted">No group</span>;
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-line-strong bg-subtle px-2 py-0.5 text-xs font-semibold text-ink">
      <span aria-hidden="true" className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${swatchClass(group.colour)}`} />
      <span className="truncate">{group.name}</span>
    </span>
  );
}
