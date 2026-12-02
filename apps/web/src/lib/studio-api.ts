// Calls of the branding studio to /api/v1 (docs/api.md "Branding studio"). Only existing endpoints. The client is
// injected so the polling and error handling are unit-tested.
import { ApiError, api as defaultApi } from './api';
import type { Canvas } from '@igaro/card-design/browser';
import type { AssetPurpose, AssetView, PreviewView } from './studio';

type Client = Pick<typeof defaultApi, 'get' | 'post' | 'upload'>;

export const assetImageUrl = (id: string): string => `/dashboard/branding/image/asset/${encodeURIComponent(id)}`;
export const previewImageUrl = (id: string, side: 'front' | 'back'): string => `/dashboard/branding/image/${side}/${encodeURIComponent(id)}`;

export async function uploadAsset(file: File, purpose: AssetPurpose, canvas: Canvas | null, c: Client = defaultApi): Promise<AssetView> {
  const q = new URLSearchParams({ purpose });
  if (purpose === 'BACKGROUND' && canvas) q.set('canvas', canvas);
  const form = new FormData();
  form.append('file', file);
  return c.upload<AssetView>(`/institution/design-assets?${q.toString()}`, form);
}

export interface PollOptions {
  intervalMs?: number;
  maxMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Poll until the worker has finished (READY or REJECTED). Throws a timeout ApiError so the UI can say "still processing". */
export async function waitForAsset(id: string, c: Client = defaultApi, o: PollOptions = {}): Promise<AssetView> {
  const interval = o.intervalMs ?? 1500;
  const max = o.maxMs ?? 90_000;
  const sleep = o.sleep ?? wait;
  let waited = 0;
  for (;;) {
    const a = await c.get<AssetView>(`/institution/design-assets/${encodeURIComponent(id)}`);
    if (a.status !== 'PROCESSING') return a;
    if (waited >= max) throw new ApiError(0, 'ASSET_TIMEOUT', 'The file is still being processed. Check again in a minute.');
    await sleep(interval);
    waited += interval;
  }
}

export async function startPreview(
  body: { kind: string; credentialTypeId?: string; template: unknown },
  c: Client = defaultApi,
): Promise<string> {
  const r = await c.post<{ previewId: string }>('/institution/card-designs/preview', body);
  return r.previewId;
}

export async function waitForPreview(id: string, c: Client = defaultApi, o: PollOptions = {}): Promise<PreviewView> {
  const interval = o.intervalMs ?? 1500;
  const max = o.maxMs ?? 60_000;
  const sleep = o.sleep ?? wait;
  let waited = 0;
  for (;;) {
    const p = await c.get<PreviewView>(`/institution/card-designs/previews/${encodeURIComponent(id)}`);
    if (p.status !== 'PENDING') return p;
    if (waited >= max) throw new ApiError(0, 'PREVIEW_TIMEOUT', 'The preview is taking too long. Try again in a minute.');
    await sleep(interval);
    waited += interval;
  }
}

/** `error.details` of a 400 INVALID_TEMPLATE or 409 DESIGN_NOT_PUBLISHABLE / THEME_BREAKS_DESIGN response. */
export function errorDetails(err: unknown): { path: string; code: string; elementId?: string }[] {
  if (!(err instanceof ApiError)) return [];
  const d = (err.body as { error?: { details?: unknown } } | undefined)?.error?.details;
  if (!Array.isArray(d)) return [];
  return d.flatMap((x) => {
    const o = x as { path?: unknown; code?: unknown; elementId?: unknown };
    return typeof o?.code === 'string'
      ? [{ path: typeof o.path === 'string' ? o.path : '', code: o.code, ...(typeof o.elementId === 'string' ? { elementId: o.elementId } : {}) }]
      : [];
  });
}

/** Friendlier wording for the codes this screen can get back; null = use the generic describeError. */
export function studioErrorText(err: unknown): string | null {
  if (!(err instanceof ApiError)) return null;
  switch (err.code) {
    case 'REVISION_CONFLICT':
      return 'This draft was changed somewhere else (another tab or person). Reload the page to get the latest version before saving.';
    case 'DRAFT_EXISTS':
      return 'There is already a draft for this card. Reload to continue with it.';
    case 'DESIGN_NOT_DRAFT':
      return 'This design is no longer a draft. Reload the page.';
    case 'DESIGN_NOT_PUBLISHABLE':
      return 'The design cannot be published yet. Fix the problems listed above and save again.';
    case 'THEME_BREAKS_DESIGN':
      return 'These colours would make your published card or certificate unreadable or unscannable. Pick other colours, or update the design first.';
    case 'LOW_CONTRAST':
      return 'The text colour is too close to the background colour. It needs at least 4.5:1.';
    case 'INSTITUTION_SUSPENDED':
      return 'Your institution is suspended, so branding changes are paused.';
    case 'UNSUPPORTED_DESIGN_FILE':
      return 'This file type is not supported. Export your design as PDF or PNG and upload that file.';
    case 'TOO_MANY_ASSETS':
      return 'You have reached the limit of 100 stored design files. Delete some you no longer use.';
    case 'TOO_MANY_PENDING':
      return 'Five files are already being processed. Wait a moment and try again.';
    case 'RATE_LIMITED':
      return 'Too many branding changes or uploads this hour. Please wait and try again.';
    case 'STORAGE_UNAVAILABLE':
    case 'QUEUE_UNAVAILABLE':
      return 'The service that processes files is not available right now. Try again in a few minutes.';
    case 'IMAGE_TOO_LARGE':
      return 'The image is too large (over 6000 px on a side or 36 megapixels). Reduce its size.';
    case 'ASSET_TIMEOUT':
    case 'PREVIEW_TIMEOUT':
      return err.message;
    default:
      return null;
  }
}
