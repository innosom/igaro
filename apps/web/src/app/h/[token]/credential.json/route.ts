import { credentialFileProxy } from '../credential-proxy';

export const dynamic = 'force-dynamic';

export function GET(req: Request, ctx: { params: Promise<{ token: string }> }): Promise<Response> {
  return credentialFileProxy(req, ctx.params);
}
