import { unsubscribeCore } from '@/lib/ai-teammates/diyaa/unsubscribe';
import { clientIpBucket, rateLimitHit } from '@/lib/lead-capture/rate-limit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ token: string }> };

function reply(body: string | null, status: number, extra: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: { 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; charset=utf-8', ...extra },
  });
}

/**
 * POST /api/public/unsubscribe/:token — the confirm page's form (`confirm=1`, 303 to the done page)
 * and RFC 8058 one-click from mail clients (`List-Unsubscribe=One-Click`, 200 "OK").
 *
 * A refused token gets exactly the response a valid one does, so tokens can't be probed. There is
 * deliberately no GET: link scanners follow links, and Next answers 405 for unexported methods.
 */
export async function POST(request: Request, ctx: Ctx) {
  const { token } = await ctx.params;
  if (!(await rateLimitHit(`unsub:${clientIpBucket(request.headers)}`, 30, 60))) {
    return reply('Too many requests', 429);
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return reply('Bad request', 400);
  }
  if (form.get('List-Unsubscribe') === 'One-Click') {
    await unsubscribeCore(token, 'one_click');
    return reply('OK', 200);
  }
  if (form.get('confirm') === '1') {
    await unsubscribeCore(token, 'link');
    return reply(null, 303, { Location: '/unsubscribe/done' });
  }
  return reply('Bad request', 400);
}
