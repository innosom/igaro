'use client';

import { useEffect, useRef, useState } from 'react';
import { searchHref } from '@/lib/shell';
import { Icon, IconButton } from './icons';

/**
 * Top-bar credential search. From 480 px up it is the inline field. Below 480 px it collapses to a 44 px icon
 * button; pressing it opens a full-width field over the bar (the header is `relative`) with a Close button.
 */
export function TopSearch({ onGo, defaultOpen = false }: { onGo: (href: string) => void; defaultOpen?: boolean }) {
  const [open, setOpen] = useState(defaultOpen);
  const [text, setText] = useState('');
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);

  const formCls = open
    ? 'flex min-w-0 flex-1 items-center gap-2 max-[479px]:absolute max-[479px]:inset-0 max-[479px]:z-10 max-[479px]:bg-igaro-amber max-[479px]:px-3 min-[480px]:mx-auto min-[480px]:max-w-xl'
    : 'hidden min-w-0 flex-1 items-center min-[480px]:mx-auto min-[480px]:flex min-[480px]:max-w-xl';

  return (
    <>
      <button
        type="button"
        aria-label="Search credentials"
        title="Search credentials"
        aria-expanded={open}
        aria-controls="shell-search-form"
        onClick={() => setOpen(true)}
        className={`ml-auto flex h-11 w-11 shrink-0 items-center justify-center rounded-md hover:bg-black/10 min-[480px]:hidden ${open ? 'max-[479px]:hidden' : ''}`}
      >
        <Icon name="search" size={22} />
      </button>
      <form
        id="shell-search-form"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          onGo(searchHref(text));
          setOpen(false);
        }}
        onKeyDown={(e) => e.key === 'Escape' && setOpen(false)}
        className={formCls}
      >
        <label htmlFor="shell-search" className="sr-only">
          Search credentials by number or holder name
        </label>
        <div className="relative w-full">
          <Icon name="search" size={18} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted" />
          <input
            ref={input}
            id="shell-search"
            type="search"
            value={text}
            maxLength={100}
            onChange={(e) => setText(e.target.value)}
            placeholder="Search credentials"
            className="min-h-11 w-full rounded-md border border-line-strong bg-panel py-2 pl-9 pr-3 text-base text-ink min-[480px]:min-h-0 min-[480px]:text-sm"
          />
        </div>
        <IconButton
          icon="close"
          label="Close search"
          onClick={() => setOpen(false)}
          className="flex h-11 w-11 shrink-0 items-center justify-center min-[480px]:hidden"
        />
      </form>
    </>
  );
}
