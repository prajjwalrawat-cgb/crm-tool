import { withFocusActor } from '@/app/api/focus/_lib/actor';
import { refreshForUser } from '@/lib/focus/generate';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/focus/refresh → { ok }. Forces the caller's own refresh (no
 * throttle) after a Log call / Add note from the panel so the row updates.
 * Only ever refreshes the caller.
 */
export function POST(): Promise<Response> {
  return withFocusActor(async (actor) => {
    await refreshForUser(actor.tenantId, actor.userId, { force: true });
    return { ok: true };
  });
}
