import { describe, expect, it, vi } from 'vitest';
import { ApiError } from './api';
import {
  assetImageUrl,
  errorDetails,
  previewImageUrl,
  studioErrorText,
  uploadAsset,
  waitForAsset,
  waitForPreview,
} from './studio-api';
import type { AssetView } from './studio';

const asset = (status: AssetView['status'], rejectionCode: string | null = null) => ({ id: 'a1', status, rejectionCode }) as AssetView;
const noSleep = () => Promise.resolve();

describe('upload', () => {
  it('posts one file part with the purpose and canvas in the query', async () => {
    const upload = vi.fn(async () => asset('PROCESSING'));
    const file = new File([new Uint8Array([1])], 'bg.png', { type: 'image/png' });
    await uploadAsset(file, 'BACKGROUND', 'A4_LANDSCAPE', { upload } as never);
    const [path, form] = upload.mock.calls[0] as unknown as [string, FormData];
    expect(path).toBe('/institution/design-assets?purpose=BACKGROUND&canvas=A4_LANDSCAPE');
    expect([...form.keys()]).toEqual(['file']);
    await uploadAsset(file, 'LOGO', 'A4_LANDSCAPE', { upload } as never);
    expect((upload.mock.calls[1] as unknown as [string])[0]).toBe('/institution/design-assets?purpose=LOGO');
  });
});

describe('polling', () => {
  it('waits until the worker has finished', async () => {
    const get = vi.fn().mockResolvedValueOnce(asset('PROCESSING')).mockResolvedValueOnce(asset('PROCESSING')).mockResolvedValueOnce(asset('READY'));
    const a = await waitForAsset('a1', { get } as never, { sleep: noSleep });
    expect(a.status).toBe('READY');
    expect(get).toHaveBeenCalledTimes(3);
    expect(get.mock.calls[0]![0]).toBe('/institution/design-assets/a1');
  });
  it('returns a rejected file so the reason can be shown', async () => {
    const get = vi.fn().mockResolvedValue(asset('REJECTED', 'SVG_UNSAFE'));
    expect((await waitForAsset('a1', { get } as never, { sleep: noSleep })).rejectionCode).toBe('SVG_UNSAFE');
  });
  it('gives up with a clear message', async () => {
    const get = vi.fn().mockResolvedValue(asset('PROCESSING'));
    await expect(waitForAsset('a1', { get } as never, { sleep: noSleep, intervalMs: 10, maxMs: 30 })).rejects.toMatchObject({ code: 'ASSET_TIMEOUT' });
  });
  it('polls a preview until it is ready or failed', async () => {
    const get = vi.fn().mockResolvedValueOnce({ status: 'PENDING' }).mockResolvedValueOnce({ status: 'READY', front: 'x' });
    expect((await waitForPreview('p1', { get } as never, { sleep: noSleep })).status).toBe('READY');
    expect(get.mock.calls[0]![0]).toBe('/institution/card-designs/previews/p1');
  });
});

describe('error text', () => {
  it('reads details of a failed publish', () => {
    const err = new ApiError(409, 'DESIGN_NOT_PUBLISHABLE', 'x', {
      error: { code: 'DESIGN_NOT_PUBLISHABLE', details: [{ path: 'front.elements[3]', code: 'QR_OVERLAP', elementId: 'qr' }, { nope: 1 }, 'bad'] },
    });
    expect(errorDetails(err)).toEqual([{ path: 'front.elements[3]', code: 'QR_OVERLAP', elementId: 'qr' }]);
    expect(errorDetails(new Error('x'))).toEqual([]);
    expect(errorDetails(new ApiError(500, 'X', 'x'))).toEqual([]);
  });
  it('words the codes this screen can get back', () => {
    for (const c of ['REVISION_CONFLICT', 'DRAFT_EXISTS', 'DESIGN_NOT_PUBLISHABLE', 'THEME_BREAKS_DESIGN', 'LOW_CONTRAST', 'UNSUPPORTED_DESIGN_FILE', 'INSTITUTION_SUSPENDED', 'TOO_MANY_ASSETS']) {
      expect(studioErrorText(new ApiError(409, c, 'raw'))).toBeTruthy();
    }
    expect(studioErrorText(new ApiError(404, 'NOT_FOUND', 'raw'))).toBeNull();
    expect(studioErrorText(new Error('x'))).toBeNull();
  });
  it('builds same-origin image urls', () => {
    expect(assetImageUrl('abc')).toBe('/dashboard/branding/image/asset/abc');
    expect(previewImageUrl('p 1', 'back')).toBe('/dashboard/branding/image/back/p%201');
  });
});
