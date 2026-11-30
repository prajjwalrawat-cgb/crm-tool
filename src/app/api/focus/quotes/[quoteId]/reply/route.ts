import { type NextRequest } from 'next/server';

import { withFocusActor, type QuoteCtx } from '@/app/api/focus/_lib/actor';
import { parseReplyBody, readJson } from '@/app/api/focus/_lib/http';
import { recordQuoteReply } from '@/lib/focus/quotes';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/focus/quotes/:quoteId/reply — { note? }. "Client replied". 200 { ok: true }. */
export function POST(req: NextRequest, ctx: QuoteCtx): Promise<Response> {
  return withFocusActor(async (actor) => {
    const { quoteId } = await ctx.params;
    const { note } = parseReplyBody(await readJson(req));
    await recordQuoteReply(actor, quoteId, note);
    return { ok: true };
  });
}
