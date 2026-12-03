import process from 'node:process';
import { proxyHolderPhoto } from '@/lib/holder-photo';

export const dynamic = 'force-dynamic';

/** /dashboard/holders/<holderId>/photo: the holder's photo for the profile page, same-origin. */
export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }): Promise<Response> {
  const { id } = await ctx.params;
  return proxyHolderPhoto(id, req.headers.get('cookie'), {
    apiUrl: process.env.API_URL,
    storageOrigin: process.env.STORAGE_PUBLIC_ORIGIN,
  });
}
