import { cron } from 'inngest';
import { and, eq, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';

import { db } from '@/db';
import { calls, deals, organizationSettings, tenants } from '@/db/schema';
import { staleClaimCutoff } from '@/lib/ai-teammates/core/runs';
import { agentActive, getAgentSettings } from '@/lib/ai-teammates/core/settings';
import { runClassifyReply, type ClassifyDeps } from '@/lib/ai-teammates/diyaa/classify';
import { runDiyaaDraft, type DraftDeps } from '@/lib/ai-teammates/diyaa/draft';
import { runWithSystemContext, tenantTransaction } from '@/lib/db-context';
import { loadActivity, uuidArrayParam } from '@/lib/focus/activity';
import { incr, runWithTrace } from '@/lib/observability';
import { isValidTz } from '@/lib/reports/manager/time';

import { callSummarizedEvent, diyaaDraftRequestedEvent, emailInboundReceivedEvent, inngest, vedaaCardReadyEvent } from '../client';
import type { WorkflowEvents } from '../events';
import type { LocalStepAPI } from '../local-step';
import { sendWorkflowEvent } from '../send';
import { eachTenant } from './each-tenant';

type DraftRequested = WorkflowEvents['ai/diyaa.draft_requested'];
type InboundReceived = WorkflowEvents['crm/email.inbound_received'];
type SendDraftRequested = (name: 'ai/diyaa.draft_requested', data: DraftRequested) => Promise<void>;

/** Idle cron: at most this many draft requests per tenant per (daily) run. */
export const IDLE_LIMIT_PER_TENANT = 50;
const DAY_MS = 86_400_000;
const DEFAULT_TZ = 'Asia/Kolkata';
/** loadActivity takes one array parameter; keep each batch a sane size. */
const ACTIVITY_BATCH = 2000;

/** Test seam (the set…DepsForTest pattern): stub the draft / classify runs and the event sender. */
export type DiyaaWorkflowDeps = {
  draft?: DraftDeps;
  classify?: ClassifyDeps & { draft?: DraftDeps };
  send?: SendDraftRequested;
};
let testDeps: DiyaaWorkflowDeps | null = null;
export function setDiyaaDepsForTest(deps: DiyaaWorkflowDeps | null): void {
  testDeps = deps;
}

const sendRequest: SendDraftRequested = (name, data) => (testDeps?.send ? testDeps.send(name, data) : sendWorkflowEvent(name, data));

type Outcome = { status: 'sent' | 'noop'; reason?: string };

/* ---------------- draft (ai/diyaa.draft_requested) ---------------- */

/**
 * One draft run. Triggers fan in here; Inngest debounces per entity + kind so a
 * burst (a call, then a reply) yields one draft. A retryable failure throws
 * INSIDE the step so Inngest retries it; skipped, succeeded and non-retryable
 * failures return normally. runDiyaaDraft does its own gating.
 */
export async function diyaaDraftHandler(args: { event: { data: DraftRequested }; step: LocalStepAPI }) {
  const { tenantId, kind, entityType, entityId, sourceRef } = args.event.data;
  return await runWithTrace({ origin: 'workflow', name: 'diyaa-draft' }, async () => {
    const r = await args.step.run('draft', async () => {
      const res = await runWithSystemContext(tenantId, () => runDiyaaDraft({ tenantId, kind, entityType, entityId, sourceRef, deps: testDeps?.draft }));
      if (res.status === 'failed' && res.retryable) {
        incr('diyaa.draft.run', 1, { status: 'retry' });
        throw new Error(`diyaa-draft: ${res.reason ?? 'retryable failure'}`);
      }
      return res;
    });
    incr('diyaa.draft.run', 1, { status: r.status });
    return r;
  });
}

export const diyaaDraft = inngest.createFunction(
  {
    id: 'diyaa-draft',
    name: 'Diyaa — draft',
    retries: 3,
    debounce: { key: 'event.data.entityId + "-" + event.data.kind', period: '10m' },
    concurrency: { key: 'event.data.tenantId', limit: 5 },
    throttle: { key: 'event.data.tenantId', limit: 200, period: '1h' },
    triggers: [diyaaDraftRequestedEvent],
  },
  async ({ event, step }) =>
    diyaaDraftHandler({ event: event as unknown as { data: DraftRequested }, step: step as unknown as LocalStepAPI }),
);

/* ---------------- inbound reply (crm/email.inbound_received) ---------------- */

/** Sort one new inbound reply (runClassifyReply gates, classifies, and may request a reply draft itself). */
export async function diyaaOnInboundReceivedHandler(args: { event: { data: InboundReceived }; step: LocalStepAPI }) {
  const { tenantId, emailId, entityType, entityId, needsReview } = args.event.data;
  return await runWithTrace({ origin: 'workflow', name: 'diyaa-on-inbound-received' }, async () => {
    // A retryable failure throws inside the step so Inngest retries it (claimRun re-claims a failed run).
    const r = await args.step.run('classify', async () => {
      const res = await runWithSystemContext(tenantId, () => runClassifyReply({ tenantId, emailId, entityType, entityId, needsReview, deps: testDeps?.classify }));
      if (res.status === 'failed' && res.retryable) {
        incr('diyaa.classify.run', 1, { status: 'retry' });
        throw new Error(`diyaa-classify: ${res.reason ?? 'retryable failure'}`);
      }
      return res;
    });
    incr('diyaa.classify.run', 1, { status: r.status });
    return r;
  });
}

export const diyaaOnInboundReceived = inngest.createFunction(
  {
    id: 'diyaa-on-inbound-received',
    name: 'Diyaa — sort inbound reply',
    retries: 3,
    concurrency: { key: 'event.data.tenantId', limit: 5 },
    triggers: [emailInboundReceivedEvent],
  },
  async ({ event, step }) =>
    diyaaOnInboundReceivedHandler({ event: event as unknown as { data: InboundReceived }, step: step as unknown as LocalStepAPI }),
);

/* ---------------- call summarized -> post_call ---------------- */

export async function diyaaOnCallSummarizedHandler(args: {
  event: { data: WorkflowEvents['crm/call.summarized'] };
  step: LocalStepAPI;
}): Promise<Outcome> {
  const { tenantId, callId } = args.event.data;
  return await runWithTrace({ origin: 'workflow', name: 'diyaa-on-call-summarized' }, async () =>
    args.step.run('request', async () =>
      runWithSystemContext(tenantId, async (): Promise<Outcome> => {
        const [c] = await tenantTransaction((tx) =>
          tx.select({ leadId: calls.leadId }).from(calls).where(and(eq(calls.tenantId, tenantId), eq(calls.id, callId))).limit(1),
        );
        if (!c?.leadId) return { status: 'noop', reason: 'no deal' };
        // Pre-check so a workspace with Diyaa off costs no draft runs; runDiyaaDraft checks again.
        const active = await agentActive(tenantId, 'diyaa', 'followup_draft', 'call_transcribed');
        if (!active.ok) return { status: 'noop', reason: active.reason };
        await sendRequest('ai/diyaa.draft_requested', { tenantId, kind: 'post_call', entityType: 'deal', entityId: c.leadId, sourceRef: callId });
        return { status: 'sent' };
      }),
    ),
  );
}

export const diyaaOnCallSummarized = inngest.createFunction(
  { id: 'diyaa-on-call-summarized', name: 'Diyaa — follow-up after a call', retries: 3, triggers: [callSummarizedEvent] },
  async ({ event, step }) =>
    diyaaOnCallSummarizedHandler({
      event: event as unknown as { data: WorkflowEvents['crm/call.summarized'] },
      step: step as unknown as LocalStepAPI,
    }),
);

/* ---------------- card ready -> first_touch ---------------- */

export async function diyaaOnCardReadyHandler(args: {
  event: { data: WorkflowEvents['ai/vedaa.card_ready'] };
  step: LocalStepAPI;
}): Promise<Outcome> {
  const { tenantId, cardId, entityType, entityId } = args.event.data;
  if (entityType !== 'prospect') return { status: 'noop', reason: 'not a prospect' };
  return await runWithTrace({ origin: 'workflow', name: 'diyaa-on-card-ready' }, async () =>
    args.step.run('request', async () =>
      runWithSystemContext(tenantId, async (): Promise<Outcome> => {
        // Pre-check (CSV imports produce many cards); runDiyaaDraft checks again, plus the unsubscribe secret.
        const active = await agentActive(tenantId, 'diyaa', 'outreach_draft', 'lead_created');
        if (!active.ok) return { status: 'noop', reason: active.reason };
        const { settings } = await getAgentSettings(tenantId, 'diyaa');
        if (!settings.firstTouchEnabled) return { status: 'noop', reason: 'first touch is turned off' };
        await sendRequest('ai/diyaa.draft_requested', { tenantId, kind: 'first_touch', entityType: 'prospect', entityId, sourceRef: cardId });
        return { status: 'sent' };
      }),
    ),
  );
}

export const diyaaOnCardReady = inngest.createFunction(
  { id: 'diyaa-on-card-ready', name: 'Diyaa — first touch for a researched prospect', retries: 3, triggers: [vedaaCardReadyEvent] },
  async ({ event, step }) =>
    diyaaOnCardReadyHandler({
      event: event as unknown as { data: WorkflowEvents['ai/vedaa.card_ready'] },
      step: step as unknown as LocalStepAPI,
    }),
);

/* ---------------- daily idle follow-ups ---------------- */

type IdleDeal = { id: string; lastActivityAt: Date };

/**
 * Open deals (not won / lost, not deleted, owner set) whose last activity is
 * older than `idleDays`, oldest first, at most IDLE_LIMIT_PER_TENANT.
 *
 * Last activity is Today's Focus's own (`loadActivity`); with none, the deal's
 * created_at (as Focus's warm_stale rule does). A deal Diyaa already handled
 * for this idle period (an idle run since that last activity that succeeded,
 * is running (a claim not yet stale), or skipped for a reason that is not transient) is left out: its
 * draft key is taken, so re-requesting it would only skip again and starve
 * the other idle deals of the daily 50.
 */
export async function idleDeals(tenantId: string, idleDays: number, now: Date): Promise<IdleDeal[]> {
  return tenantTransaction(async (tx) => {
    const [org] = await tx.select({ tz: organizationSettings.timezone }).from(organizationSettings).where(eq(organizationSettings.tenantId, tenantId)).limit(1);
    const tz = org?.tz && isValidTz(org.tz) ? org.tz : DEFAULT_TZ;

    const open = await tx
      .select({ id: deals.id, createdAt: deals.createdAt })
      .from(deals)
      .where(and(eq(deals.tenantId, tenantId), isNull(deals.deletedAt), isNotNull(deals.ownerId), notInArray(deals.stage, ['won', 'lost'])));

    const cutoff = now.getTime() - idleDays * DAY_MS;
    const idle: IdleDeal[] = [];
    for (let i = 0; i < open.length; i += ACTIVITY_BATCH) {
      const batch = open.slice(i, i + ACTIVITY_BATCH);
      // Sequential on purpose: one transaction = one connection.
      const activity = await loadActivity(tx, tenantId, batch.map((d) => d.id), tz);
      for (const d of batch) {
        const last = activity.get(d.id)?.lastActivityAt ?? d.createdAt;
        if (last.getTime() < cutoff) idle.push({ id: d.id, lastActivityAt: last });
      }
    }
    if (idle.length === 0) return [];

    const handled = (await tx.execute(sql`
      SELECT r.entity_id::text AS id, max(r.created_at) AS at
      FROM agent_runs r
      WHERE r.tenant_id = ${tenantId}::uuid AND r.agent_key = 'diyaa' AND r.trigger = 'deal_idle'
        AND r.entity_id = ANY(${uuidArrayParam(idle.map((d) => d.id))})
        AND (r.status = 'succeeded' OR (r.status = 'running' AND r.claimed_at >= ${staleClaimCutoff()}) OR (r.status = 'skipped' AND r.skip_reason IS DISTINCT FROM 'cost_cap'))
      GROUP BY r.entity_id
    `)) as unknown as Array<{ id: string; at: Date | string }>;
    const handledAt = new Map(handled.map((h) => [h.id, new Date(h.at).getTime()]));

    return idle
      .filter((d) => !((handledAt.get(d.id) ?? -Infinity) >= d.lastActivityAt.getTime()))
      .sort((a, b) => a.lastActivityAt.getTime() - b.lastActivityAt.getTime() || a.id.localeCompare(b.id))
      .slice(0, IDLE_LIMIT_PER_TENANT);
  });
}

/** One step: every tenant with Diyaa's idle trigger on gets up to 50 idle draft requests. */
export async function diyaaIdleDailyHandler(args: { step: Pick<LocalStepAPI, 'run'> }) {
  return await runWithTrace({ origin: 'cron', name: 'diyaa-idle-daily' }, async () =>
    args.step.run('idle', async () => {
      const all = await db.select({ id: tenants.id }).from(tenants);
      const now = new Date();
      const res = await eachTenant(
        all.map((t) => t.id),
        'diyaa-idle-daily',
        (tenantId) =>
          runWithSystemContext(tenantId, async () => {
            const active = await agentActive(tenantId, 'diyaa', 'followup_draft', 'deal_idle');
            if (!active.ok) return 0;
            const { settings } = await getAgentSettings(tenantId, 'diyaa');
            const list = await idleDeals(tenantId, settings.idleDays, now);
            for (const d of list) {
              await sendRequest('ai/diyaa.draft_requested', { tenantId, kind: 'idle', entityType: 'deal', entityId: d.id, sourceRef: d.lastActivityAt.toISOString() });
            }
            return list.length;
          }),
      );
      const requested = Object.values(res.ok).reduce((a, n) => a + n, 0);
      return { requested, failed: res.failed };
    }),
  );
}

export const diyaaIdleDaily = inngest.createFunction(
  {
    id: 'diyaa-idle-daily',
    name: 'Diyaa — daily idle-deal follow-ups',
    retries: 3,
    // 03:30 UTC = 09:00 IST.
    triggers: [cron('30 3 * * *')],
  },
  async ({ step }) => diyaaIdleDailyHandler({ step: step as unknown as LocalStepAPI }),
);
