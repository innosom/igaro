import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { cloneTemplate, getBuiltIn, type CardTheme } from '@igaro/card-design/browser';
import { patchElement, sampleCardData, setElementBox, setHidden } from '@/lib/studio';
import { DesignCanvas, type CanvasProps } from './design-canvas';
import { Inspector } from './inspector';
import { ProblemList } from './design-panels';

const theme: CardTheme = {
  primaryColor: '#1e3a8a',
  secondaryColor: '#475569',
  accentColor: '#b45309',
  textColor: '#111111',
  backgroundColor: '#ffffff',
  headingFont: 'noto-sans',
  bodyFont: 'noto-sans',
};
const data = sampleCardData({
  institutionName: 'Example University',
  cardTitle: 'Student ID',
  typeName: 'Student ID',
  defs: [{ key: 'programme', label: 'Programme', type: 'string' }],
  hasLogo: false,
  hasLogoDark: false,
  verifyHost: 'verify.example',
});
const base = (over: Partial<CanvasProps> = {}): CanvasProps => ({
  template: cloneTemplate(getBuiltIn('id-classic')!.template),
  side: 'front',
  theme,
  data,
  selectedId: null,
  onSelect: () => undefined,
  onBox: () => undefined,
  grid: 1,
  snapGuides: true,
  showGrid: true,
  showSafe: true,
  showBleed: true,
  flaggedIds: new Set(),
  backgroundUrl: null,
  logoUrl: null,
  logoDarkUrl: null,
  ...over,
});

describe('DesignCanvas: a picked built-in layout (T-148 B)', () => {
  it('draws an unchanged copy like the built-in without a logo, and a changed copy as saved', () => {
    const asBuiltIn = renderToStaticMarkup(<DesignCanvas {...base({ builtInId: 'id-classic' })} />);
    expect(renderToStaticMarkup(<DesignCanvas {...base()} />)).toBe(asBuiltIn);
    const changed = cloneTemplate(getBuiltIn('id-classic')!.template);
    changed.front.elements[0] = { ...changed.front.elements[0]!, y: changed.front.elements[0]!.y + 1 };
    expect(renderToStaticMarkup(<DesignCanvas {...base({ template: changed })} />)).not.toBe(asBuiltIn);
  });
});

describe('DesignCanvas', () => {
  it('draws the sample card with the sample holder and the QR tile, using no inline style attribute', () => {
    const html = renderToStaticMarkup(<DesignCanvas {...base()} />);
    expect(html).toContain('Alex Sample');
    expect(html).toContain('SAMPLE-0000');
    expect(html).toContain('Verify only at verify.example');
    expect(html).not.toMatch(/ style="/); // strict CSP: no inline styles
    expect(html).not.toContain('<script');
  });
  it('makes every element a keyboard-reachable button with its position in the name', () => {
    const t = base().template;
    const html = renderToStaticMarkup(<DesignCanvas {...base()} />);
    const buttons = html.match(/role="button"/g) ?? [];
    expect(buttons.length).toBe(t.front.elements.length);
    expect(html).toContain('tabindex="0"');
    expect(html).toMatch(/aria-label="QR code\. X [\d.]+ mm/);
    expect(html).toContain('use the arrow keys');
  });
  it('shows guides only when asked', () => {
    const on = renderToStaticMarkup(<DesignCanvas {...base()} />);
    const off = renderToStaticMarkup(<DesignCanvas {...base({ showGrid: false, showSafe: false, showBleed: false })} />);
    expect(on).toContain('stroke-dasharray="2 1.2"'); // safe area
    expect(on).toContain('fill-rule="evenodd"'); // bleed
    expect(off).not.toContain('stroke-dasharray="2 1.2"');
    expect(off).not.toContain('fill-rule="evenodd"');
  });
  it('draws a bleed margin only for cards, not certificates', () => {
    const cert = renderToStaticMarkup(<DesignCanvas {...base({ template: cloneTemplate(getBuiltIn('cert-classic')!.template) })} />);
    expect(cert).toContain('viewBox="0 0 297 210"');
    expect(cert).not.toContain('fill-rule="evenodd"');
    expect(renderToStaticMarkup(<DesignCanvas {...base()} />)).toContain('viewBox="-3 -3 91.6 60"');
  });
  it('outlines flagged elements and shows resize handles on the selection', () => {
    const t = base().template;
    const qr = t.front.elements.find((e) => e.type === 'qr')!;
    const html = renderToStaticMarkup(<DesignCanvas {...base({ flaggedIds: new Set([qr.id]), selectedId: qr.id })} />);
    expect(html).toContain('stroke="#6d28d9"');
    expect(html).toContain('QR code (has a problem)');
    expect((html.match(/<circle/g) ?? []).length).toBeGreaterThanOrEqual(4);
  });
  it('lists hidden elements as dashed ghosts so they can be found again', () => {
    const t0 = base().template;
    const holder = t0.front.elements.find((e) => e.type === 'holderName')!;
    const html = renderToStaticMarkup(<DesignCanvas {...base({ template: setHidden(t0, 'front', holder.id, true) })} />);
    expect(html).toContain('Hidden: Holder name');
    expect(html).not.toContain('>Alex Sample<');
  });
  it('has no handles in read-only mode', () => {
    const t = base().template;
    const html = renderToStaticMarkup(<DesignCanvas {...base({ readOnly: true, selectedId: t.front.elements[0]!.id })} />);
    expect(html).not.toContain('cursor-nwse-resize');
    expect(html).toContain('tabindex="-1"');
  });
  it('draws the QR last, on top of a later element', () => {
    const t0 = base().template;
    const holder = t0.front.elements.find((e) => e.type === 'holderName')!;
    const qr = t0.front.elements.find((e) => e.type === 'qr')!;
    const t = setElementBox(t0, 'front', holder.id, { x: qr.x, y: qr.y, width: qr.width, height: 6 });
    const html = renderToStaticMarkup(<DesignCanvas {...base({ template: t })} />);
    expect(html.lastIndexOf('Alex Sample')).toBeLessThan(html.indexOf('fill="#ffffff"', html.indexOf('Alex Sample')));
  });
});

describe('Inspector', () => {
  const t = base().template;
  const el = (type: string) => t.front.elements.find((e) => e.type === type)!;
  const render = (e: ReturnType<typeof el>, ro = false) =>
    renderToStaticMarkup(<Inspector element={e} canvas={{ width: 85.6, height: 54 }} theme={theme} readOnly={ro} onPatch={() => undefined} onBox={() => undefined} />);

  it('offers font, size, colour and alignment for text', () => {
    const html = render(el('holderName'));
    for (const id of ['el-font', 'el-size', 'el-color', 'el-weight', 'el-valign']) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('Text alignment');
    expect(html).toContain('Align left');
    expect(html).toContain('Show on the card');
  });
  it('cannot hide the QR code or the verify line', () => {
    const qr = render(el('qr'));
    expect(qr).toContain('cannot be hidden');
    expect(qr).not.toContain('Show on the card');
    expect(qr).toContain('The QR code stays square.');
    expect(render(el('verifyNotice'))).toContain('cannot be hidden');
  });
  it('warns when a required element is hidden', () => {
    const hidden = patchElement(t, 'front', el('holderName').id, { hidden: true }).front.elements.find((e) => e.type === 'holderName')!;
    expect(render(hidden)).toContain('cannot be published while it is hidden');
  });
  it('is disabled while read-only', () => {
    expect(render(el('holderName'), true)).toContain('<fieldset disabled=""');
  });
});

describe('ProblemList', () => {
  it('lists QR problems first with a button to select the element', () => {
    const t = base().template;
    const qr = t.front.elements.find((e) => e.type === 'qr')!;
    const holder = t.front.elements.find((e) => e.type === 'holderName')!;
    const html = renderToStaticMarkup(
      <ProblemList
        template={t}
        onSelect={() => undefined}
        issues={[
          { path: 'x', code: 'LOW_CONTRAST', elementId: holder.id },
          { path: 'y', code: 'QR_TOO_SMALL', elementId: qr.id },
        ]}
      />,
    );
    expect(html.indexOf('smaller than 20 mm')).toBeLessThan(html.indexOf('enough contrast'));
    expect(html).toContain('Select qr code');
    expect(html).toContain('Fix these before you publish (2)');
  });
  it('renders nothing when there is nothing to fix', () => {
    expect(renderToStaticMarkup(<ProblemList template={base().template} onSelect={() => undefined} issues={[]} />)).toBe('');
  });
});
