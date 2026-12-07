import { cron } from 'inngest';
import { and, eq, isNull, sql } from 'drizzle-orm';

import { db } from '@/db';
import { deals, prospects, tenants } from '@/db/schema';
import { runVedaaResearch, type ResearchDeps } from '@/lib/ai-teammates/vedaa/research';
import { latestCard } from '@/lib/ai-teammates/vedaa/queries';
import type { Trigger } from '@/lib/ai-teammates/core/constants';
import { agentActive, getAgentSettings } from '@/lib/ai-teammates/core/settings';
import { runWithSystemContext, tenantTransaction } from '@/lib/db-context';
import { incr, runWithTrace } from '@/lib/observability';

import { inngest, leadCreatedEvent, prospectCreatedEvent, vedaaResearchRequestedEvent } from '../client';
import type { WorkflowEvents } from '../events';
import type { LocalStepAPI } from '../local-step';
import { sendWorkflowEvent } from '../send';

type ResearchRequested = WorkflowEvents['ai/vedaa.research_requested'];
type SendResearchRequested = (name: 'ai/vedaa.research_requested', data: ResearchRequested) => Promise<void>;

/** Refresh cron: at most this many research requests per tenant per day. */
export const REFRESH_LIMIT_PER_TENANT = 50;

/** Test seam (the set…DepsForTest pattern): stub the research run and the event sender. */
export type VedaaWorkflowDeps = {
  research?: ResearchDeps;
  send?: SendResearchRequested;
};
let testDeps: VedaaWorkflowDeps | null = null;
export function setVedaaDepsForTest(deps: VedaaWorkflowDeps | null): void {
  testDeps = deps;
}

const sendRequest: SendResearchRequested = (name, data) =>
  testDeps?.send ? testDeps.send(name, data) : sendWorkflowEvent(name, data);

/* ---------------- research (ai/vedaa.research_requested) ---------------- */

/**
 * One research run. A retryable failure throws INSIDE the step so Inngest
 * retries it; skipped, succeeded and non-retryable failures return normally.
 */
export async function vedaaResearchHandler(args: { event: { data: ResearchRequested }; step: LocalStepAPI }) {
  const { tenantId, entityType, entityId, trigger } = args.event.data;
  return await runWithTrace({ origin: 'workflow', name: 'vedaa-research' }, async () => {
    const r = await args.step.run('research', async () => {
      const res = await runWithSystemContext(tenantId, () =>
        runVedaaResearch({ tenantId, target: { type: entityType, id: entityId }, trigger, deps: testDeps?.research }),
      );
      if (res.status === 'failed' && res.retryable) {
        incr('vedaa.research.run', 1, { status: 'retry' });
        throw new Error(`vedaa-research: ${res.reason ?? 'retryable failure'}`);
      }
      return res;
    });
    incr('vedaa.research.run', 1, { status: r.status });
    return r;
  });
}

export const vedaaResearch = inngest.createFunction(
  {
    id: 'vedaa-research',
    name: 'Vedaa — research',
    retries: 3,
    concurrency: { key: 'event.data.tenantId', limit: 5 },
    // Caps the CSV fan-out at 200 runs per hour per tenant.
    throttle: { key: 'event.data.tenantId', limit: 200, period: '1h' },
    triggers: [vedaaResearchRequestedEvent],
  },
  async ({ event, step }) =>
    vedaaResearchHandler({ event: event as unknown as { data: ResearchRequested }, step: step as unknown as LocalStepAPI }),
);

/* ---------------- prospect created ---------------- */

/**
 * Cheap pre-check before fanning out. Reads the Vedaa row first so a workspace
 * that never turned Vedaa on is not touched (agentActive reads organization
 * settings, which lazily seeds a row).
 */
async function vedaaWants(tenantId: string, trigger: Trigger) {
  if (!(await getAgentSettings(tenantId, 'vedaa')).enabled) return { ok: false as const, reason: 'vedaa is turned off' };
  return agentActive(tenantId, 'vedaa', 'research', trigger);
}

type Outcome = { status: 'sent' | 'noop'; reason?: string };

export async function vedaaOnProspectCreatedHandler(args: {
  event: { data: WorkflowEvents['crm/prospect.created'] };
  step: LocalStepAPI;
}): Promise<Outcome> {
  const { tenantId, prospectId } = args.event.data;
  return await runWithTrace({ origin: 'workflow', name: 'vedaa-on-prospect-created' }, async () =>
    args.step.run('request', async () =>
      runWithSystemContext(tenantId, async (): Promise<Outcome> => {
        const [p] = await tenantTransaction((tx) =>
          tx
            .select({ importId: prospects.importId })
            .from(prospects)
            .where(and(eq(prospects.tenantId, tenantId), eq(prospects.id, prospectId), isNull(prospects.deletedAt)))
            .limit(1),
        );
        if (!p) return { status: 'noop', reason: 'prospect gone' };
        const trigger = p.importId ? 'csv_import' : 'lead_created';
        const active = await vedaaWants(tenantId, trigger);
        if (!active.ok) return { status: 'noop', reason: active.reason };
        await sendRequest('ai/vedaa.research_requested', { tenantId, entityType: 'prospect', entityId: prospectId, trigger, requestedBy: null });
        return { status: 'sent' };
      }),
    ),
  );
}

export const vedaaOnProspectCreated = inngest.createFunction(
  { id: 'vedaa-on-prospect-created', name: 'Vedaa — research new prospect', retries: 3, triggers: [prospectCreatedEvent] },
  async ({ event, step }) =>
    vedaaOnProspectCreatedHandler({
      event: event as unknown as { data: WorkflowEvents['crm/prospect.created'] },
      step: step as unknown as LocalStepAPI,
    }),
);

/* ---------------- lead created ---------------- */

export async function vedaaOnLeadCreatedHandler(args: {
  event: { data: WorkflowEvents['crm/lead.created'] };
  step: LocalStepAPI;
}): Promise<Outcome> {
  const { tenantId, dealId } = args.event.data;
  return await runWithTrace({ origin: 'workflow', name: 'vedaa-on-lead-created' }, async () =>
    args.step.run('request', async () =>
      runWithSystemContext(tenantId, async (): Promise<Outcome> => {
        const [d] = await tenantTransaction((tx) =>
          tx
            .select({ companyId: deals.companyId })
            .from(deals)
            .where(and(eq(deals.tenantId, tenantId), eq(deals.id, dealId), isNull(deals.deletedAt)))
            .limit(1),
        );
        if (!d?.companyId) return { status: 'noop', reason: 'no company' };
        const card = await latestCard(tenantId, 'company', d.companyId);
        if (card && !(card.staleAfter && card.staleAfter.getTime() < Date.now())) return { status: 'noop', reason: 'card is fresh' };
        const active = await vedaaWants(tenantId, 'lead_created');
        if (!active.ok) return { status: 'noop', reason: active.reason };
        await sendRequest('ai/vedaa.research_requested', { tenantId, entityType: 'company', entityId: d.companyId, trigger: 'lead_created', requestedBy: null });
        return { status: 'sent' };
      }),
    ),
  );
}

export const vedaaOnLeadCreated = inngest.createFunction(
  { id: 'vedaa-on-lead-created', name: 'Vedaa — research new lead company', retries: 3, triggers: [leadCreatedEvent] },
  async ({ event, step }) =>
    vedaaOnLeadCreatedHandler({
      event: event as unknown as { data: WorkflowEvents['crm/lead.created'] },
      step: step as unknown as LocalStepAPI,
    }),
);

/* ---------------- daily refresh ---------------- */

/** Companies with an open deal whose newest card is stale, oldest stale_after first. */
async function staleCompanyIds(tenantId: string): Promise<string[]> {
  const rows = (await tenantTransaction((tx) =>
    tx.execute(sql`
      SELECT c.entity_id AS id
      FROM research_cards c
      WHERE c.tenant_id = ${tenantId}
        AND c.entity_type = 'company'
        AND c.version = (
          SELECT max(x.version) FROM research_cards x
          WHERE x.tenant_id = ${tenantId} AND x.entity_type = 'company' AND x.entity_id = c.entity_id
        )
        AND c.stale_after < now()
        AND EXISTS (
          SELECT 1 FROM companies co
          WHERE co.tenant_id = ${tenantId} AND co.id = c.entity_id AND co.deleted_at IS NULL
        )
        AND EXISTS (
          SELECT 1 FROM deals d
          WHERE d.tenant_id = ${tenantId} AND d.company_id = c.entity_id
            AND d.deleted_at IS NULL AND d.stage NOT IN ('won', 'lost')
        )
      ORDER BY c.stale_after ASC
      LIMIT ${REFRESH_LIMIT_PER_TENANT}
    `),
  )) as unknown as Array<{ id: string }>;
  return rows.map((r) => r.id);
}

/** One step: every tenant with Vedaa on gets up to 50 refresh requests. */
export async function vedaaRefreshDailyHandler(args: { step: Pick<LocalStepAPI, 'run'> }) {
  return await runWithTrace({ origin: 'cron', name: 'vedaa-refresh-daily' }, async () =>
    args.step.run('refresh', async () => {
      const all = await db.select({ id: tenants.id }).from(tenants);
      let requested = 0;
      for (const t of all) {
        const ids = await runWithSystemContext(t.id, async () => {
          const active = await vedaaWants(t.id, 'scheduled_refresh');
          return active.ok ? staleCompanyIds(t.id) : [];
        });
        for (const entityId of ids) {
          await sendRequest('ai/vedaa.research_requested', {
            tenantId: t.id,
            entityType: 'company',
            entityId,
            trigger: 'scheduled_refresh',
            requestedBy: null,
          });
          requested++;
        }
      }
      return { requested };
    }),
  );
}

export const vedaaRefreshDaily = inngest.createFunction(
  {
    id: 'vedaa-refresh-daily',
    name: 'Vedaa — daily refresh of stale cards',
    retries: 3,
    // 21:00 UTC = 02:30 IST.
    triggers: [cron('0 21 * * *')],
  },
  async ({ step }) => vedaaRefreshDailyHandler({ step: step as unknown as LocalStepAPI }),
);
