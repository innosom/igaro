// Template + theme + data + images -> one HTML document (T-077). Shared by card.render and card.preview so a preview
// is drawn by exactly the code that draws a real card. Pure apart from reading bundled font files through the loader.
import { layoutTemplate, type CardData, type CardTheme, type FontId, type Layout, type Placed, type Template, resolveColour } from '@igaro/card-design';
import { renderDesignHtml, type DesignImages } from './card-design-html.js';
import { cssFontStack, needsScriptFallback, type FontLoader } from './card-fonts.js';
import { assertVerifyUrl, effectiveBleedMm } from './card-template.js';

export interface ComposeInput {
  template: Template;
  theme: CardTheme;
  data: Omit<CardData, 'has' | 'verifyHost'>;
  /** The ONLY content of the QR. Built by the caller from VERIFY_BASE_URL and the credential's verification token. */
  verifyUrl: string;
  images: DesignImages;
  bleedMm: number;
  fonts: FontLoader;
  /** Set only when the template is a built-in drawn as shipped (T-147): closes the empty logo space when there is no logo. */
  builtInId?: string | null;
  /** Previews only. */
  watermark?: string | null;
}

export interface Composed {
  html: string;
  layout: Layout;
}

function allTexts(layouts: (Placed[] | null)[]): string[] {
  const out: string[] = [];
  for (const side of layouts) for (const p of side ?? []) if (p.kind === 'text') out.push(...p.lines);
  return out;
}

export function composeCardHtml(i: ComposeInput): Composed {
  assertVerifyUrl(i.verifyUrl);
  const full: CardData = {
    ...i.data,
    verifyHost: new URL(i.verifyUrl).host,
    has: { logo: i.images.logo !== null, logoDark: i.images.logoDark !== null, photo: i.images.photo !== null },
  };
  const layout = layoutTemplate(i.template, i.theme, full, { builtInId: i.builtInId ?? null });
  const used = new Set<FontId>([i.theme.headingFont, i.theme.bodyFont]);
  for (const side of [layout.front, layout.back]) for (const p of side ?? []) if (p.kind === 'text') used.add(p.font);
  const fontCss = i.fonts.css([...used], needsScriptFallback(allTexts([layout.front, layout.back])));
  const html = renderDesignHtml({
    template: i.template,
    layout,
    title: i.data.institutionName,
    verifyUrl: i.verifyUrl,
    images: i.images,
    bleedMm: effectiveBleedMm(i.template.canvas, i.bleedMm),
    fontCss,
    defaultFont: cssFontStack(i.theme.bodyFont),
    watermark: i.watermark ?? null,
    frontColor: resolveColour(i.template.front.backgroundColor, i.theme),
    backColor: i.template.back ? resolveColour(i.template.back.backgroundColor, i.theme) : '#ffffff',
  });
  return { html, layout };
}
