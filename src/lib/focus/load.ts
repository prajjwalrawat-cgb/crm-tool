import 'server-only';

import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';

import { deals, organizationSettings, tasks } from '@/db/schema';
import type { DealStage } from '@/db/schema/enums';
import type { DbExecutor } from '@/lib/db-context';
import { resolveStageProbabilities } from '@/lib/deals/stage-probability';

import { loadActivity, uuidArrayParam } from './activity';
import type { DealFacts, HotReplyLabel } from './types';

const HOT_REPLY_WINDOW_MS = 7 * 86_400_000;

/** Open stages that can get reminders. Leads only with include_leads; hold / won / lost never. */
export const FOCUS_STAGES: DealStage[] = ['qualified', 'proposal', 'negotiation'];

export type LoadDealFactsOpts = {
  /** Only deals owned by these users; null = every owned deal in the tenant. */
  ownerIds: string[] | null;
  includeLeads: boolean;
};

const toDate = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));

/**
 * Everything the rules need for the eligible deals, in a fixed number of
 * batched queries (no per-deal loops). Eligible = not deleted, owner set,
 * stage in {@link FOCUS_STAGES} (+ lead when `includeLeads`).
 *
 * `tz` is the tenant timezone (date-only activity times are tenant-local).
 */
export async function loadDealFacts(
  tx: DbExecutor,
  tenantId: string,
  opts: LoadDealFactsOpts,
  now: Date,
  tz: string,
): Promise<DealFacts[]> {
  if (opts.ownerIds !== null && opts.ownerIds.length === 0) return [];
  const stages: DealStage[] = opts.includeLeads ? ['lead', ...FOCUS_STAGES] : FOCUS_STAGES;

  const [org] = await tx
    .select({ sp: organizationSettings.stageProbabilities })
    .from(organizationSettings)
    .where(eq(organizationSettings.tenantId, tenantId))
    .limit(1);
  const stageProb = resolveStageProbabilities(org?.sp);

  const dealRows = await tx
    .select({
      id: deals.id,
      ownerId: deals.ownerId,
      stage: deals.stage,
      probability: deals.probability,
      amountMinor: deals.amountMinor,
      currency: deals.currency,
      createdAt: deals.createdAt,
      expectedCloseDate: deals.expectedCloseDate,
    })
    .from(deals)
    .where(
      and(
        eq(deals.tenantId, tenantId),
        isNull(deals.deletedAt),
        isNotNull(deals.ownerId),
        inArray(deals.stage, stages),
        opts.ownerIds === null ? undefined : inArray(deals.ownerId, opts.ownerIds),
      ),
    );
  if (dealRows.length === 0) return [];
  const dealIds = dealRows.map((d) => d.id);

  // Sequential on purpose: one transaction = one connection.
  const activity = await loadActivity(tx, tenantId, dealIds, tz);
  const taskRows = await tx
    .select({ id: tasks.id, dealId: tasks.entityId, title: tasks.title, dueDate: tasks.dueDate })
    .from(tasks)
    .where(
      and(
        eq(tasks.tenantId, tenantId),
        eq(tasks.entityType, 'deal'),
        // one bound array param, however many deals (no 65k bind-param limit)
        sql`${tasks.entityId} = ANY(${uuidArrayParam(dealIds)})`,
        inArray(tasks.status, ['todo', 'in_progress']),
        isNull(tasks.deletedAt),
      ),
    );
  const meetingRows = (await tx.execute(sql`
      SELECT DISTINCT deal_id::text AS deal_id
      FROM meetings
      WHERE tenant_id = ${tenantId}::uuid AND deal_id = ANY(${uuidArrayParam(dealIds)})
        AND start_at >= ${now.toISOString()}::timestamptz AND status <> 'cancelled'
    `)) as unknown as Array<{ deal_id: string }>;
  // Latest non-superseded quote per deal, preferring the latest SENT one over a later draft.
  const quoteRows = (await tx.execute(sql`
      SELECT DISTINCT ON (deal_id) deal_id::text AS deal_id, id::text AS id, status::text AS status,
             sent_at, reply_recorded_at
      FROM quotes
      WHERE tenant_id = ${tenantId}::uuid AND deal_id = ANY(${uuidArrayParam(dealIds)}) AND status <> 'superseded'
      ORDER BY deal_id, (status = 'sent') DESC, sent_at DESC NULLS LAST, revision DESC, created_at DESC
    `)) as unknown as Array<{
    deal_id: string;
    id: string;
    status: string;
    sent_at: Date | string | null;
    reply_recorded_at: Date | string | null;
  }>;

  // Latest interested / meeting_request classification per deal (last 7 days) that nobody has
  // answered: no outbound email on the deal since it, and its reply draft not rejected.
  const hotRows = (await tx.execute(sql`
      SELECT DISTINCT ON (c.entity_id) c.entity_id::text AS deal_id, c.email_id::text AS email_id, c.label,
             COALESCE(m.sent_at, m.created_at) AS at
      FROM email_classifications c
      JOIN email_messages m ON m.id = c.email_id AND m.tenant_id = c.tenant_id
      WHERE c.tenant_id = ${tenantId}::uuid AND c.entity_type = 'deal'
        AND c.entity_id = ANY(${uuidArrayParam(dealIds)})
        AND c.label IN ('interested', 'meeting_request')
        AND COALESCE(m.sent_at, m.created_at) > ${new Date(now.getTime() - HOT_REPLY_WINDOW_MS).toISOString()}::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM email_messages o
          WHERE o.tenant_id = c.tenant_id AND o.entity_type = 'deal' AND o.entity_id = c.entity_id
            AND o.direction = 'outbound' AND o.status IN ('sent', 'delivered') AND o.created_at > COALESCE(m.sent_at, m.created_at)
        )
        AND NOT EXISTS (
          SELECT 1 FROM ai_suggestions s
          WHERE s.tenant_id = c.tenant_id AND s.agent_key = 'diyaa' AND s.status = 'rejected'
            AND s.payload->>'inReplyToEmailId' = c.email_id::text
        )
      ORDER BY c.entity_id, c.created_at DESC
    `)) as unknown as Array<{ deal_id: string; email_id: string; label: HotReplyLabel; at: Date | string }>;
  const hotByDeal = new Map(hotRows.map((h) => [h.deal_id, h]));

  const tasksByDeal = new Map<string, DealFacts['openTasks']>();
  for (const t of taskRows) {
    if (!t.dealId) continue;
    const list = tasksByDeal.get(t.dealId) ?? [];
    list.push({ id: t.id, title: t.title, dueDate: t.dueDate });
    tasksByDeal.set(t.dealId, list);
  }
  const meetingDeals = new Set(meetingRows.map((m) => m.deal_id));
  const quoteByDeal = new Map(quoteRows.map((q) => [q.deal_id, q]));

  return dealRows.map((d): DealFacts => {
    const act = activity.get(d.id);
    const q = quoteByDeal.get(d.id);
    const sentAt = q?.sent_at ? toDate(q.sent_at) : null;
    const lastInbound = act?.lastInboundAt ?? null;
    const hot = hotByDeal.get(d.id);
    return {
      dealId: d.id,
      ownerId: d.ownerId!,
      stage: d.stage,
      probability: d.probability,
      stageDefaultProbability: stageProb[d.stage],
      amountMinor: d.amountMinor,
      currency: d.currency,
      createdAt: d.createdAt,
      expectedCloseDate: d.expectedCloseDate,
      lastActivityAt: act?.lastActivityAt ?? null,
      openTasks: tasksByDeal.get(d.id) ?? [],
      hasUpcomingMeeting: meetingDeals.has(d.id),
      latestQuote: q
        ? {
            id: q.id,
            status: q.status,
            sentAt,
            replyRecordedAt: q.reply_recorded_at ? toDate(q.reply_recorded_at) : null,
            inboundSince: sentAt !== null && lastInbound !== null && lastInbound.getTime() >= sentAt.getTime(),
          }
        : null,
      hotReply: hot ? { emailId: hot.email_id, at: toDate(hot.at), label: hot.label } : null,
    };
  });
}
