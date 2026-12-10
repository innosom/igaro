// Legal pages (T-106). The text lives in apps/web/content/legal/*.md so the owner can replace it without touching code.

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';

// Server only (reads files). Client components import the links from components/legal-links.tsx instead.
export const LEGAL_DOCS = {
  privacy: { file: 'privacy.md', title: 'Privacy Policy' },
  terms: { file: 'terms.md', title: 'Terms of Service' },
} as const;
export type LegalDoc = keyof typeof LEGAL_DOCS;

export const LEGAL_FALLBACK = 'The final text will be published here before launch.';

/** Reads the Markdown for a legal page. A missing file never breaks the page: it shows the placeholder line. */
export async function loadLegal(doc: LegalDoc, dir = path.join(process.cwd(), 'content', 'legal')): Promise<string> {
  try {
    // The path only ever names one of two fixed files; tell the bundler not to trace the whole project for it.
    const file = path.join(/* turbopackIgnore: true */ dir, LEGAL_DOCS[doc].file);
    const text = await readFile(/* turbopackIgnore: true */ file, 'utf8');
    return text.trim() ? text : `# ${LEGAL_DOCS[doc].title}\n\n${LEGAL_FALLBACK}\n`;
  } catch {
    return `# ${LEGAL_DOCS[doc].title}\n\n${LEGAL_FALLBACK}\n`;
  }
}
