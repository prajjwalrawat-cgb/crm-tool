import { type NextRequest } from 'next/server';

import { withFocusActor, type DealCtx } from '@/app/api/focus/_lib/actor';
import { parseNextStepBody, readJson } from '@/app/api/focus/_lib/http';
import { setNextStep } from '@/lib/focus/service';
import { recordNotificationSafe } from '@/lib/notifications/recorder';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/focus/deals/:dealId/next-step — { text, dueDate: 'YYYY-MM-DD' }.
 * Creates a follow-up task for the deal owner and sets the deal's next-step
 * text. When a manager sets it on a rep's deal, the owner gets a
 * `task_assigned` notification (best-effort, after the write commits).
 * 200 { ok: true, taskId }.
 */
export function POST(req: NextRequest, ctx: DealCtx): Promise<Response> {
  return withFocusActor(async (actor) => {
    const { dealId } = await ctx.params;
    const res = await setNextStep(actor, dealId, parseNextStepBody(await readJson(req)));
    if (res.ownerId && res.ownerId !== actor.userId) {
      await recordNotificationSafe({
        tenantId: actor.tenantId,
        recipientUserId: res.ownerId,
        actorUserId: actor.userId,
        type: 'task_assigned',
        title: `New task: ${res.title}`,
        subtitle: `Due ${res.dueDate}`,
        entityType: 'task',
        entityId: res.taskId,
        metadata: { priority: 'medium', linkedEntityType: 'deal', linkedEntityId: dealId, source: 'focus_next_step' },
      });
    }
    return { ok: true, taskId: res.taskId };
  });
}
