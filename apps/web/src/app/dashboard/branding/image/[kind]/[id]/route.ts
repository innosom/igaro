import process from 'node:process';
import { isImageKind, proxyStudioImage } from '@/lib/studio-image';

export const dynamic = 'force-dynamic';

/** /dashboard/branding/image/asset/<assetId> and /dashboard/branding/image/{front|back}/<previewId>. */
export async function GET(req: Request, ctx: { params: Promise<{ kind: string; id: string }> }): Promise<Response> {
  const { kind, id } = await ctx.params;
  if (!isImageKind(kind)) return new Response(null, { status: 404, headers: { 'Cache-Control': 'no-store' } });
  return proxyStudioImage(kind, id, req.headers.get('cookie'), {
    apiUrl: process.env.API_URL,
    storageOrigin: process.env.STORAGE_PUBLIC_ORIGIN,
  });
}
