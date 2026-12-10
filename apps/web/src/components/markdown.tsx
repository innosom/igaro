import type { ReactNode } from 'react';
import { parseMarkdown, type Block, type Inline } from '@/lib/markdown';
import { linkClass } from './ui';

function inline(nodes: Inline[]): ReactNode[] {
  return nodes.map((n, i) => {
    switch (n.t) {
      case 'text':
        return n.v;
      case 'strong':
        return <strong key={i}>{inline(n.c)}</strong>;
      case 'em':
        return <em key={i}>{inline(n.c)}</em>;
      case 'code':
        return (
          <code key={i} className="break-words rounded bg-subtle px-1 font-mono text-sm">
            {n.v}
          </code>
        );
      case 'link': {
        const external = /^https?:\/\//i.test(n.href);
        return (
          <a key={i} href={n.href} className={`${linkClass} break-words`} {...(external ? { rel: 'noopener noreferrer' } : {})}>
            {inline(n.c)}
          </a>
        );
      }
    }
  });
}

function block(b: Block, i: number): ReactNode {
  switch (b.t) {
    case 'h':
      return b.level === 1 ? (
        <h1 key={i} className="mb-4 text-ink">
          {inline(b.c)}
        </h1>
      ) : b.level === 2 ? (
        <h2 key={i} className="mb-2 mt-6 text-ink">
          {inline(b.c)}
        </h2>
      ) : (
        <h3 key={i} className="mb-2 mt-4 text-lg font-semibold text-ink">
          {inline(b.c)}
        </h3>
      );
    case 'p':
      return (
        <p key={i} className="mb-4 break-words text-ink">
          {inline(b.c)}
        </p>
      );
    case 'ul':
      return (
        <ul key={i} className="mb-4 list-disc space-y-1 pl-6 text-ink">
          {b.items.map((x, j) => (
            <li key={j} className="break-words">
              {inline(x)}
            </li>
          ))}
        </ul>
      );
    case 'ol':
      return (
        <ol key={i} className="mb-4 list-decimal space-y-1 pl-6 text-ink">
          {b.items.map((x, j) => (
            <li key={j} className="break-words">
              {inline(x)}
            </li>
          ))}
        </ol>
      );
    case 'quote':
      return (
        <blockquote key={i} className="mb-4 border-l-4 border-line-strong pl-4 text-ink">
          {inline(b.c)}
        </blockquote>
      );
  }
}

/** Renders Markdown as React elements (no raw HTML, only safe links). */
export function Markdown({ source }: { source: string }) {
  return <>{parseMarkdown(source).map(block)}</>;
}
