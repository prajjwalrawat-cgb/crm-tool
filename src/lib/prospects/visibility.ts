import 'server-only';

import { and, eq, gt, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';

import { memberships, prospects } from '@/db/schema';
import type { DbExecutor } from '@/lib/db-context';
import { personaOf } from '@/lib/personas';

import { canSeeProspect, type Actor } from './rules';

/**
 * Who sees which prospects. A prospect belongs to its creator and to the
 * holder of its live claim (the same rule as the board's "Mine" filter):
 *
 *   owner / admin / manager → every prospect (as with deals)
 *   member / viewer         → their own
 *
 * Unlike deals, unclaimed prospects get no exception. This is only who sees a
 * prospect: releasing, reassigning or promoting over someone else's live claim
 * still follows the manager's reporting line (scopeUsers).
 *
 * The row-level twin of the SQL below is `canSeeProspect` in rules.ts; writes
 * check it on the locked row and answer
 * "not found", so a hidden prospect looks the same as a missing one.
 */
export type ProspectScope = {
  /** Only this user's prospects; null = every prospect. */
  onlyUserId: string | null;
};

export function prospectScope(actor: Actor): ProspectScope {
  return { onlyUserId: personaOf(actor.role) === 'sales' ? actor.userId : null };
}

/** The visibility WHERE condition on `prospects`; undefined = no restriction. */
export function visibleProspects({ onlyUserId }: ProspectScope): SQL | undefined {
  if (onlyUserId === null) return undefined;
  return or(
    eq(prospects.createdBy, onlyUserId),
    and(
      eq(prospects.claimedBy, onlyUserId),
      or(isNull(prospects.claimExpiresAt), gt(prospects.claimExpiresAt, sql`now()`)),
    ),
  );
}

/**
 * Of `userIds`, those who can see the prospect (e.g. who may be told about an
 * @mention on it). Someone without a membership in the tenant follows the rep
 * rule. A missing prospect leaves no one.
 */
export async function prospectViewers(
  tx: DbExecutor,
  tenantId: string,
  prospectId: string,
  userIds: string[],
): Promise<string[]> {
  if (userIds.length === 0) return [];
  const [p] = await tx
    .select({ createdBy: prospects.createdBy, claimedBy: prospects.claimedBy, claimExpiresAt: prospects.claimExpiresAt })
    .from(prospects)
    .where(and(eq(prospects.tenantId, tenantId), eq(prospects.id, prospectId)))
    .limit(1);
  if (!p) return [];
  const roles = await tx
    .select({ userId: memberships.userId, role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.tenantId, tenantId), inArray(memberships.userId, userIds)));
  const roleOf = new Map(roles.map((r) => [r.userId, r.role]));
  return userIds.filter((userId) =>
    canSeeProspect(p, prospectScope({ userId, role: roleOf.get(userId) ?? 'viewer' }).onlyUserId),
  );
}
