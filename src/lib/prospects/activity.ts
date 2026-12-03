import 'server-only';

import { and, eq } from 'drizzle-orm';

import { prospects } from '@/db/schema';
import type { DbExecutor } from '@/lib/db-context';

import { canSeeProspect } from './rules';
import type { ProspectScope } from './visibility';

/** User-facing text for a non-ok touch result (comment create/edit/delete). */
export const PROSPECT_TOUCH_MESSAGE = {
  not_found: 'Prospect not found.',
  read_only: 'This prospect is read-only.',
} as const;

/**
 * Bump `last_activity_at` for a prospect inside the caller's transaction.
 * Promoted or deleted prospects are read-only: nothing is written. A prospect
 * outside the caller's scope is 'not_found'.
 */
export async function touchProspectActivity(
  tx: DbExecutor,
  tenantId: string,
  prospectId: string,
  scope: ProspectScope,
): Promise<'ok' | 'not_found' | 'read_only'> {
  const [cur] = await tx
    .select({
      promotedDealId: prospects.promotedDealId,
      deletedAt: prospects.deletedAt,
      createdBy: prospects.createdBy,
      claimedBy: prospects.claimedBy,
      claimExpiresAt: prospects.claimExpiresAt,
    })
    .from(prospects)
    .where(and(eq(prospects.tenantId, tenantId), eq(prospects.id, prospectId)))
    .limit(1)
    .for('update');
  if (!cur || !canSeeProspect(cur, scope.onlyUserId)) return 'not_found';
  if (cur.deletedAt || cur.promotedDealId) return 'read_only';
  const now = new Date();
  await tx
    .update(prospects)
    .set({ lastActivityAt: now, updatedAt: now })
    .where(and(eq(prospects.tenantId, tenantId), eq(prospects.id, prospectId)));
  return 'ok';
}
