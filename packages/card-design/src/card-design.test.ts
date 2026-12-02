import { describe, expect, it } from 'vitest';
import {
  BUILT_INS,
  cloneTemplate,
  contrastRatio,
  publishIssues,
  templateSha256,
  validateTemplate,
  type SaveContext,
  type Template,
  type Theme,
} from './index.js';

const DEFAULT_THEME: Theme = {
  primaryColor: '#1d4ed8',
  secondaryColor: '#0f172a',
  accentColor: '#1d4ed8',
  textColor: '#0f172a',
  backgroundColor: '#ffffff',
};
const ctxFor = (kind: 'ID_CARD' | 'CERTIFICATE'): SaveContext => ({ kind, assets: new Map(), attributeKeys: null });
const idCard = (): Template => cloneTemplate(BUILT_INS.find((b) => b.id === 'id-classic')!.template);
const codes = (t: unknown, kind: 'ID_CARD' | 'CERTIFICATE' = 'ID_CARD') => validateTemplate(t, ctxFor(kind)).issues.map((i) => i.code);

// Themes the migration can produce plus extremes: very light, very dark and mid-grey primaries.
const THEMES: Theme[] = [
  DEFAULT_THEME,
  { ...DEFAULT_THEME, primaryColor: '#ffffff', accentColor: '#ffffff' },
  { ...DEFAULT_THEME, primaryColor: '#000000', accentColor: '#000000' },
  { ...DEFAULT_THEME, primaryColor: '#777777', secondaryColor: '#777777', accentColor: '#777777', textColor: '#111111' },
  { ...DEFAULT_THEME, primaryColor: '#ffff00', accentColor: '#00ffff', textColor: '#767676' },
];

describe('contrast maths', () => {
  it('matches WCAG reference values, unrounded', () => {
    expect(contrastRatio('#000000', '#ffffff')).toBeCloseTo(21, 5);
    expect(contrastRatio('#777777', '#ffffff')).toBeLessThan(4.5); // 4.48
    expect(contrastRatio('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5); // 4.54
  });
});

describe('built-in layouts', () => {
  for (const b of BUILT_INS) {
    it(`${b.id} passes save validation and publishes with every theme`, () => {
      const r = validateTemplate(b.template, ctxFor(b.kind));
      expect(r.issues).toEqual([]);
      for (const theme of THEMES) {
        expect(publishIssues(b.template, { kind: b.kind, theme, assets: new Map() }), JSON.stringify(theme)).toEqual([]);
      }
    });
  }
  it('has three per kind', () => {
    expect(BUILT_INS.filter((b) => b.kind === 'ID_CARD')).toHaveLength(3);
    expect(BUILT_INS.filter((b) => b.kind === 'CERTIFICATE')).toHaveLength(3);
  });
});

describe('save validation', () => {
  it('rejects no QR, two QRs, QR on the back, elements outside the canvas', () => {
    const none = idCard();
    none.front.elements = none.front.elements.filter((e) => e.type !== 'qr');
    expect(codes(none)).toContain('QR_COUNT');

    const two = idCard();
    two.front.elements.push({ ...two.front.elements.find((e) => e.type === 'qr')!, id: 'qr2' });
    expect(codes(two)).toContain('QR_COUNT');

    const back = idCard();
    const q = back.front.elements.find((e) => e.type === 'qr')!;
    back.front.elements = back.front.elements.filter((e) => e !== q);
    back.back = { backgroundColor: 'theme.background', backgroundAssetId: null, elements: [q] };
    expect(codes(back)).toContain('QR_ON_BACK');

    const out = idCard();
    out.front.elements[0]!.width = 90;
    expect(codes(out)).toContain('OUT_OF_BOUNDS');
  });

  it('rejects unknown and missing properties, forbidden keys, non-finite numbers, bad colours, URLs in text', () => {
    const extra = idCard() as unknown as Record<string, unknown>;
    extra.extra = 1;
    expect(codes(extra)).toContain('UNKNOWN_PROPERTY');

    const proto = JSON.parse(JSON.stringify(idCard())) as Record<string, unknown>;
    Object.defineProperty(proto, '__proto__', { value: {}, enumerable: true, configurable: true });
    expect(codes(proto)).toContain('FORBIDDEN_KEY');

    const nan = idCard();
    (nan.front.elements[0] as { x: number }).x = Number.POSITIVE_INFINITY; // what 1e400 parses to
    expect(validateTemplate(nan, ctxFor('ID_CARD')).issues.length).toBeGreaterThan(0);

    const colour = idCard();
    (colour.front.elements[0] as { fill: string }).fill = '#fff;background:url(x)';
    expect(codes(colour)).toContain('INVALID_COLOR');
    const upper = idCard();
    upper.front.backgroundColor = '#FFFFFF';
    expect(codes(upper)).toContain('INVALID_COLOR');

    const missing = idCard();
    delete (missing.front.elements[1] as unknown as Record<string, unknown>).variant;
    expect(codes(missing)).toContain('MISSING_PROPERTY');

    const cert = cloneTemplate(BUILT_INS.find((b) => b.id === 'cert-classic')!.template);
    const text = cert.front.elements.find((e) => e.type === 'text')! as { content: string };
    for (const bad of ['see https://x.test', 'evil.example', 'WWW.evil', 'javascript:alert(1)']) {
      text.content = bad;
      expect(codes(cert, 'CERTIFICATE'), bad).toContain('TEXT_CONTAINS_URL');
    }
    text.content = 'a‮b';
    expect(codes(cert, 'CERTIFICATE')).toContain('INVALID_TEXT');
  });

  it('enforces canvas/kind, back only for CR80, three decimals, id uniqueness, photo ratio', () => {
    expect(codes(idCard(), 'CERTIFICATE')).toContain('CANVAS_KIND_MISMATCH');
    const cert = cloneTemplate(BUILT_INS.find((b) => b.id === 'cert-classic')!.template);
    cert.back = { backgroundColor: 'theme.background', backgroundAssetId: null, elements: [] };
    expect(codes(cert, 'CERTIFICATE')).toContain('BACK_NOT_ALLOWED');

    const t = idCard();
    t.front.elements[0]!.x = 1.005;
    expect(codes(t)).toContain('TOO_MANY_DECIMALS');
    const d = idCard();
    d.front.elements[1]!.id = d.front.elements[0]!.id;
    expect(codes(d)).toContain('DUPLICATE_ID');
    const p = idCard();
    p.front.elements.find((e) => e.type === 'photo')!.height = 30;
    expect(codes(p)).toContain('PHOTO_RATIO');
  });

  it('checks attribute keys for a type-scoped design and background assets', () => {
    const t = idCard();
    t.front.elements.push({
      id: 'attr', type: 'attribute', x: 4, y: 41, width: 20, height: 4, key: 'program', showLabel: true,
      font: 'body', size: 7, weight: 400, color: 'theme.text', align: 'left', verticalAlign: 'middle',
      uppercase: false, fill: null, maxLines: 1,
    });
    expect(validateTemplate(t, { kind: 'ID_CARD', assets: new Map(), attributeKeys: ['faculty'] }).issues.map((i) => i.code)).toContain('UNKNOWN_ATTRIBUTE');
    expect(validateTemplate(t, { kind: 'ID_CARD', assets: new Map(), attributeKeys: ['program'] }).issues).toEqual([]);

    const bg = idCard();
    bg.front.backgroundAssetId = '33333333-3333-4333-8333-333333333333';
    expect(codes(bg)).toContain('ASSET_NOT_FOUND');
    const mk = (status: 'READY' | 'PROCESSING', canvas: 'CR80_LANDSCAPE' | 'A4_LANDSCAPE') =>
      validateTemplate(bg, { kind: 'ID_CARD', attributeKeys: null, assets: new Map([[bg.front.backgroundAssetId!, { purpose: 'BACKGROUND', canvas, status, luminanceGrid: null }]]) }).issues.map((i) => i.code);
    expect(mk('PROCESSING', 'CR80_LANDSCAPE')).toContain('ASSET_NOT_READY');
    expect(mk('READY', 'A4_LANDSCAPE')).toContain('ASSET_CANVAS_MISMATCH');
    expect(mk('READY', 'CR80_LANDSCAPE')).toEqual([]);
  });

  it('rejects an oversized template', () => {
    const t = idCard();
    t.front.elements.push(...Array.from({ length: 80 }, (_, i) => ({ ...t.front.elements[0]!, id: `r${i}` })));
    expect(codes(t)).toContain('TOO_MANY_ELEMENTS');
    expect(codes({ schema: 'igaro.card-design.v1', pad: 'x'.repeat(70000) })).toContain('TEMPLATE_TOO_LARGE');
  });
});

describe('publish rules', () => {
  const issues = (t: Template, theme = DEFAULT_THEME) => publishIssues(t, { kind: 'ID_CARD', theme, assets: new Map() }).map((i) => i.code);
  const qrOf = (t: Template) => t.front.elements.find((e) => e.type === 'qr')!;

  it('QR size: 19.9 fails, 20 passes', () => {
    const t = idCard();
    qrOf(t).width = 19.9;
    qrOf(t).height = 19.9;
    expect(issues(t)).toContain('QR_TOO_SMALL');
    qrOf(t).width = 20;
    qrOf(t).height = 20;
    expect(issues(t)).toEqual([]);
  });

  it('QR overlap: 0.1 mm fails, touching edges pass', () => {
    const t = idCard();
    const notice = t.front.elements.find((e) => e.type === 'verifyNotice')!;
    notice.x = 60; notice.width = 3.6 + 0.1; notice.y = 31; notice.height = 4; // ends at 63.7: 0.1 into the QR at 63.6
    expect(issues(t)).toContain('QR_OVERLAP');
    notice.width = 3.6; // ends exactly at 63.6: touching
    expect(issues(t)).not.toContain('QR_OVERLAP');
  });

  it('QR edge distance, colour and notice placement', () => {
    const t = idCard();
    qrOf(t).x = 65.1; // right edge at 85.1: 0.5 mm from the trim
    expect(issues(t)).toContain('QR_TOO_CLOSE_TO_EDGE');
    const c = idCard();
    (qrOf(c) as { color: string }).color = '#aaaaaa';
    expect(issues(c)).toContain('QR_LOW_CONTRAST');
    const inv = idCard();
    (qrOf(inv) as { color: string }).color = 'theme.background'; // white on white tile
    expect(issues(inv)).toContain('QR_LOW_CONTRAST');
  });

  it('the verification notice may not be covered by an element drawn after it (reviewer M2)', () => {
    const t = idCard();
    const notice = t.front.elements.find((e) => e.type === 'verifyNotice')! as { x: number; y: number; width: number; height: number };
    const cover = { id: 'cover', type: 'rect', x: notice.x, y: notice.y - 1, width: 10, height: 1.1, hidden: false, fill: '#ffffff', stroke: null, strokeWidth: 0.1, radius: 0 } as const;
    t.front.elements.push({ ...cover }); // 0.1 mm into the notice, drawn after it
    expect(issues(t)).toContain('NOTICE_COVERED');
    const touching = idCard();
    touching.front.elements.push({ ...cover, height: 1 }); // touching edges only
    expect(issues(touching)).toEqual([]);
    const transparent = idCard();
    transparent.front.elements.push({ ...cover, fill: null }); // an unfilled rect does not hide anything
    expect(issues(transparent)).toEqual([]);
    const below = idCard(); // drawn BEFORE the notice: a background panel is fine
    below.front.elements.unshift({ ...cover });
    expect(issues(below)).toEqual([]);
    const hiddenCover = idCard();
    hiddenCover.front.elements.push({ ...cover, hidden: true });
    expect(issues(hiddenCover)).toEqual([]);
  });

  it('font sizes: holder name 5.5 pt fails, 6 passes', () => {
    const t = idCard();
    const name = t.front.elements.find((e) => e.type === 'holderName')! as { size: number };
    name.size = 5.5;
    expect(issues(t)).toContain('FONT_TOO_SMALL');
    name.size = 6;
    expect(issues(t)).toEqual([]);
  });

  it('required elements', () => {
    const t = idCard();
    t.front.elements = t.front.elements.filter((e) => e.type !== 'photo' && e.type !== 'credentialNumber');
    expect(issues(t)).toEqual(['REQUIRED_ELEMENT_MISSING', 'REQUIRED_ELEMENT_MISSING']);
  });

  it('text contrast: own fill, rect below, side background, background image grid', () => {
    const t = idCard();
    const name = t.front.elements.find((e) => e.type === 'holderName')! as { color: string };
    name.color = '#777777'; // 4.48:1 on white
    expect(issues(t)).toContain('LOW_CONTRAST');
    name.color = '#767676';
    expect(issues(t)).toEqual([]);

    const title = t.front.elements.find((e) => e.type === 'cardTitle')! as { color: string };
    title.color = '#1d4ed8'; // on the primary header: 1:1
    expect(issues(t)).toContain('LOW_CONTRAST');
    title.color = 'theme.onPrimary';

    // Background asset: worst-case luminance grid cell (min AND max) under the box decides.
    const bg = idCard();
    bg.front.backgroundAssetId = '33333333-3333-4333-8333-333333333333';
    const grid = (min: number, max: number) => ({ cellMm: 1, cols: 86, rows: 54, min: Array<number>(86 * 54).fill(min), max: Array<number>(86 * 54).fill(max) });
    const run = (g: ReturnType<typeof grid> | null) =>
      publishIssues(bg, {
        kind: 'ID_CARD',
        theme: DEFAULT_THEME,
        assets: new Map([[bg.front.backgroundAssetId!, { purpose: 'BACKGROUND' as const, canvas: 'CR80_LANDSCAPE' as const, status: 'READY' as const, luminanceGrid: g }]]),
      }).filter((i) => i.code === 'LOW_CONTRAST' && i.elementId === 'holder-name');
    expect(run(grid(10000, 10000))).toHaveLength(0); // white image under dark text
    expect(run(grid(0, 10000))).toHaveLength(1); // dark patches under dark text
    expect(run(null)).toHaveLength(1); // no grid: cannot prove contrast
  });
});

describe('templateSha256', () => {
  it('is the SHA-256 of the JCS bytes, independent of key order', () => {
    const t = idCard();
    const reordered = JSON.parse(JSON.stringify({ back: t.back, front: t.front, canvas: t.canvas, schema: t.schema })) as Template;
    expect(templateSha256(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(templateSha256(reordered)).toBe(templateSha256(t));
  });
});
