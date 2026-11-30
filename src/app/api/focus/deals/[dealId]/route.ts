import { type NextRequest } from 'next/server';

import { withFocusActor, type DealCtx } from '@/app/api/focus/_lib/actor';
import { parseActionBody, readJson } from '@/app/api/focus/_lib/http';
import { actOnDeal } from '@/lib/focus/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/focus/deals/:dealId — { kind: 'snooze', until: '1d'|'3d'|'1w' }
 * | { kind: 'done' } | { kind: 'dismiss', reason }. Acts on the caller's own
 * open reminders on the deal. 200 { ok: true }.
 */
export function POST(req: NextRequest, ctx: DealCtx): Promise<Response> {
  return withFocusActor(async (actor) => {
    const { dealId } = await ctx.params;
    await actOnDeal(actor, dealId, parseActionBody(await readJson(req)));
    return { ok: true };
  });
}
