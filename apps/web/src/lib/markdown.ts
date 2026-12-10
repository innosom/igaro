// A small, safe Markdown parser for the legal pages (T-106). It produces a plain data tree, never HTML, so raw HTML in the
// file is shown as text and can never run. Supported: # to ### headings, paragraphs, bullet and numbered lists, block quotes,
// **bold**, *italic*, `code` and [links](https://...). Links may only be https, http, mailto or a path on this site.

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'strong'; c: Inline[] }
  | { t: 'em'; c: Inline[] }
  | { t: 'code'; v: string }
  | { t: 'link'; href: string; c: Inline[] };

export type Block =
  | { t: 'h'; level: 1 | 2 | 3; c: Inline[] }
  | { t: 'p'; c: Inline[] }
  | { t: 'ul'; items: Inline[][] }
  | { t: 'ol'; items: Inline[][] }
  | { t: 'quote'; c: Inline[] };

export function safeHref(href: string): string | null {
  const h = href.trim();
  if (/^https?:\/\/[^\s]+$/i.test(h) || /^mailto:[^\s]+$/i.test(h)) return h;
  if (/^\/(?![\/\\])[^\s\\]*$/.test(h)) return h;
  return null;
}

const MAX_DEPTH = 4;

export function parseInline(src: string, depth = 0): Inline[] {
  const out: Inline[] = [];
  let text = '';
  const flush = () => {
    if (text) out.push({ t: 'text', v: text });
    text = '';
  };
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    let m: RegExpExecArray | null;
    if (depth < MAX_DEPTH && (m = /^\*\*([^*]+?)\*\*/.exec(rest))) {
      flush();
      out.push({ t: 'strong', c: parseInline(m[1]!, depth + 1) });
      i += m[0].length;
    } else if (depth < MAX_DEPTH && (m = /^\*([^*\s][^*]*?)\*/.exec(rest))) {
      flush();
      out.push({ t: 'em', c: parseInline(m[1]!, depth + 1) });
      i += m[0].length;
    } else if ((m = /^`([^`]+)`/.exec(rest))) {
      flush();
      out.push({ t: 'code', v: m[1]! });
      i += m[0].length;
    } else if (depth < MAX_DEPTH && (m = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(rest))) {
      const href = safeHref(m[2]!);
      if (href) {
        flush();
        out.push({ t: 'link', href, c: parseInline(m[1]!, depth + 1) });
      } else {
        text += m[1]!; // an unsafe link is shown as its plain text
      }
      i += m[0].length;
    } else {
      text += src[i]!;
      i += 1;
    }
  }
  flush();
  return out;
}

export function parseMarkdown(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: { kind: 'ul' | 'ol'; items: string[] } | null = null;
  const flushPara = () => {
    if (para.length) blocks.push({ t: 'p', c: parseInline(para.join(' ')) });
    para = [];
  };
  const flushList = () => {
    if (list) blocks.push({ t: list.kind, items: list.items.map((x) => parseInline(x)) });
    list = null;
  };
  for (const raw of lines) {
    const line = raw.trimEnd();
    let m: RegExpExecArray | null;
    if (line.trim() === '') {
      flushPara();
      flushList();
    } else if ((m = /^(#{1,3})\s+(.+)$/.exec(line))) {
      flushPara();
      flushList();
      blocks.push({ t: 'h', level: m[1]!.length as 1 | 2 | 3, c: parseInline(m[2]!.trim()) });
    } else if ((m = /^\s*[-*]\s+(.+)$/.exec(line))) {
      flushPara();
      if (list?.kind !== 'ul') {
        flushList();
        list = { kind: 'ul', items: [] };
      }
      list.items.push(m[1]!);
    } else if ((m = /^\s*\d+[.)]\s+(.+)$/.exec(line))) {
      flushPara();
      if (list?.kind !== 'ol') {
        flushList();
        list = { kind: 'ol', items: [] };
      }
      list.items.push(m[1]!);
    } else if ((m = /^>\s?(.*)$/.exec(line))) {
      flushPara();
      flushList();
      blocks.push({ t: 'quote', c: parseInline(m[1]!) });
    } else {
      flushList();
      para.push(line.trim());
    }
  }
  flushPara();
  flushList();
  return blocks;
}
