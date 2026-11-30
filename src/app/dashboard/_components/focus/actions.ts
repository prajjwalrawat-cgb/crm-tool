'use server';

import { logDealActivityAction } from '@/app/dashboard/deals/[id]/actions';
import { createNoteAction } from '@/app/dashboard/notes/actions';
import { auth } from '@/lib/auth/server';
import { refreshAfterActivity } from '@/lib/focus/service';
import { getCurrentTenant } from '@/lib/tenant';

/**
 * Panel wrappers around the existing deal actions: on success, refresh the
 * caller's own reminders server-side (10 s floor, so repeats coalesce) so the
 * panel's refetch shows the updated row. No client-callable force refresh.
 */

type Result = { ok: true } | { ok: false; message: string };

async function refreshMine(): Promise<void> {
  try {
    const { userId } = await auth();
    const tenant = await getCurrentTenant();
    if (userId && tenant) await refreshAfterActivity({ tenantId: tenant.id, userId });
  } catch {
    // best-effort: the activity has committed; the next page load refreshes
  }
}

export async function focusLogCallAction(input: {
  dealId: string;
  occurredAt: string | null;
  notes: string | null;
}): Promise<Result> {
  const r = await logDealActivityAction({ ...input, type: 'call' });
  if (!r.ok) return r;
  await refreshMine();
  return { ok: true };
}

export async function focusAddNoteAction(input: { dealId: string; body: string }): Promise<Result> {
  const r = await createNoteAction({ body: input.body, entityType: 'deal', entityId: input.dealId });
  if (!r.ok) return { ok: false, message: r.message };
  await refreshMine();
  return { ok: true };
}
