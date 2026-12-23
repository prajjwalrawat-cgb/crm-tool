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
 * GET /api/public/unsubscribe/:token: no side effect, 303 to the confirm page.
 */
export async function GET(_request: Request, ctx: Ctx) {
  const { token } = await ctx.params;
  return reply(null, 303, { Location: `/unsubscribe/${encodeURIComponent(token)}` });
}

/**
 * POST /api/public/unsubscribe/:token — the confirm page's form (`confirm=1`, 303 to the done page)
 * and RFC 8058 one-click from mail clients (`List-Unsubscribe=One-Click`, 200 "OK").
 *
 * A refused token gets exactly the response a valid one does, so tokens can't be probed. Only a
 * good token whose write failed answers differently (503 / the done page's error copy), so mailbox
 * providers retry and the person isn't told it worked.
 *
 * GET only redirects (303) to the confirm page and changes nothing, for clients that open the
 * List-Unsubscribe URL in a browser. Link scanners that follow it just land on the confirm page,
 * which needs a POST with `confirm=1`.
 *
 * Rate limits: every POST counts against a wide per-IP bucket (one-click comes from mailbox
 * providers' servers, which share IPs); form posts also count against the page's 30/min bucket.
 */
export async function POST(request: Request, ctx: Ctx) {
  const { token } = await ctx.params;
  const ip = clientIpBucket(request.headers);
  if (!(await rateLimitHit(`unsub-post:${ip}`, 300, 60))) return reply('Too many requests', 429);
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return reply('Bad request', 400);
  }
  if (form.get('List-Unsubscribe') === 'One-Click') {
    const r = await unsubscribeCore(token, 'one_click');
    return r.error ? reply('Try again later', 503, { 'Retry-After': '60' }) : reply('OK', 200);
  }
  if (!(await rateLimitHit(`unsub:${ip}`, 30, 60))) return reply('Too many requests', 429);
  if (form.get('confirm') === '1') {
    const r = await unsubscribeCore(token, 'link');
    return reply(null, 303, { Location: r.error ? '/unsubscribe/done?error=1' : '/unsubscribe/done' });
  }
  return reply('Bad request', 400);
}
