import 'server-only';

import { and, desc, eq, isNull } from 'drizzle-orm';

import { deals } from '@/db/schema';
import { researchCards, type ResearchCardRow, type ResearchEntityType } from '@/db/schema/ai-teammates';
import { tenantTransaction } from '@/lib/db-context';

/** The newest research card for an entity, or null. Call inside a tenant context. */
export async function latestCard(tenantId: string, entityType: ResearchEntityType, entityId: string): Promise<ResearchCardRow | null> {
  const rows = await tenantTransaction((tx) =>
    tx
      .select()
      .from(researchCards)
      .where(and(eq(researchCards.tenantId, tenantId), eq(researchCards.entityType, entityType), eq(researchCards.entityId, entityId)))
      .orderBy(desc(researchCards.version))
      .limit(1),
  );
  return rows[0] ?? null;
}

/** A deal (lead) shows its company's card. Null when the deal has no company or no card. */
export async function cardForDeal(tenantId: string, dealId: string): Promise<ResearchCardRow | null> {
  const [deal] = await tenantTransaction((tx) =>
    tx
      .select({ companyId: deals.companyId })
      .from(deals)
      .where(and(eq(deals.tenantId, tenantId), eq(deals.id, dealId), isNull(deals.deletedAt)))
      .limit(1),
  );
  if (!deal?.companyId) return null;
  return latestCard(tenantId, 'company', deal.companyId);
}
