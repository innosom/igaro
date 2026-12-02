import { describe, expect, it } from 'vitest';
import { brandThemeCss, fontStackCss, parsePublicTheme, parseVerifyResponse } from './verify';
import { parseHolderResponse } from './holder';

const TOKEN = 'Xq3AbCdEfGhIjKlMnOpQrS';
const inst = {
  name: 'EAU',
  slug: 'eau',
  cardTitle: 'EAU',
  primaryColor: '#112233',
  secondaryColor: '#445566',
  accentColor: '#b45309',
  textColor: '#111111',
  backgroundColor: '#ffffff',
  headingFont: 'playfair-display',
  bodyFont: 'lato',
};

describe('theme fields from the API', () => {
  it('are read on the verification page', () => {
    const d = parseVerifyResponse({ result: 'VERIFIED', institution: inst, holder: { fullName: 'A' }, proof: null })!;
    expect(d.institution).toMatchObject({ accentColor: '#b45309', headingFont: 'playfair-display', bodyFont: 'lato' });
  });
  it('are read on the holder page', () => {
    const d = parseHolderResponse({
      holder: { fullName: 'A' },
      institution: inst,
      credentials: [{ verificationToken: TOKEN, status: 'ACTIVE', type: { code: 'X', name: 'X', kind: 'ID_CARD' } }],
    })!;
    expect(d.institution.accentColor).toBe('#b45309');
    expect(d.institution.headingFont).toBe('playfair-display');
  });
  it('an older API without theme fields still works', () => {
    const t = parsePublicTheme({ name: 'x' });
    expect(t).toEqual({ accentColor: null, textColor: null, backgroundColor: null, headingFont: null, bodyFont: null });
  });
  it('drops anything that is not a hex colour or a bundled font id', () => {
    const t = parsePublicTheme({
      accentColor: 'red;}</style><script>',
      textColor: 'url(javascript:x)',
      backgroundColor: 5,
      headingFont: "x'; background:url(//evil)",
      bodyFont: '__proto__',
    });
    expect(t).toEqual({ accentColor: null, textColor: null, backgroundColor: null, headingFont: null, bodyFont: null });
  });
  it('NOT_FOUND still reveals no institution, so a failed result shows the iGARO look', () => {
    expect(parseVerifyResponse({ result: 'NOT_FOUND', institution: inst })!.institution).toBeNull();
  });
});

describe('brandThemeCss', () => {
  it('sets the header colours, accent and the two font stacks', () => {
    const css = brandThemeCss(inst);
    expect(css).toContain('--brand:#112233');
    expect(css).toContain('--brand-accent:#b45309');
    expect(css).toContain("--brand-heading-font:'Playfair Display', 'Noto Sans', 'Amiri'");
    expect(css).toContain("--brand-body-font:'Lato', 'Noto Sans', 'Amiri'");
  });
  it('picks a readable header text colour', () => {
    expect(brandThemeCss({ ...inst, primaryColor: '#ffffff' })).toContain('--brand-fg:#000000');
    expect(brandThemeCss({ ...inst, primaryColor: '#000000' })).toContain('--brand-fg:#ffffff');
  });
  it('uses the theme heading colour only when it reads on white', () => {
    expect(brandThemeCss({ ...inst, textColor: '#222222' })).toContain('--brand-ink:#222222');
    expect(brandThemeCss({ ...inst, textColor: '#cccccc' })).toContain('--brand-ink:#0f172a');
  });
  it('falls back to the secondary colour for the accent and to the iGARO defaults', () => {
    expect(brandThemeCss({ primaryColor: null, secondaryColor: '#123456' })).toContain('--brand-accent:#123456');
    expect(brandThemeCss(null)).toContain('--brand:#1e3a8a');
    expect(brandThemeCss(null)).toContain("--brand-heading-font:'Noto Sans', 'Amiri'");
  });
  it('can never carry markup, quotes from input or url()', () => {
    const css = brandThemeCss({
      primaryColor: '#fff}</style><script>alert(1)</script>',
      secondaryColor: 'expression(1)',
      accentColor: 'url(//evil)',
      textColor: '#111}body{display:none',
      headingFont: 'x}</style>',
      bodyFont: "');}",
    });
    expect(css).not.toMatch(/[<>]/);
    expect(css).not.toContain('url(');
    expect(css).not.toContain('evil');
    expect(css).toMatch(/^\.brand\{[^{}]*\}$/);
  });
  it('font stacks accept whitelisted names only', () => {
    expect(fontStackCss('inter').startsWith("'Inter', 'Noto Sans'")).toBe(true);
    expect(fontStackCss('constructor')).toBe(fontStackCss(null));
    expect(fontStackCss(undefined)).toBe(fontStackCss('noto-sans'));
  });
});
