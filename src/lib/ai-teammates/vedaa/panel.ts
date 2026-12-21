import 'server-only';

import { and, eq, gte } from 'drizzle-orm';

import type { MembershipRole } from '@/db/schema';
import { agentRuns, offerings } from '@/db/schema';
import type { ResearchEntityType } from '@/db/schema/ai-teammates';
import { getCompanyById } from '@/lib/companies/queries';
import { getDealById } from '@/lib/deals/queries';
import { tenantTransaction } from '@/lib/db-context';
import type { WorkflowEvents } from '@/lib/inngest/events';
import { sendWorkflowEvent } from '@/lib/inngest/send';
import { getProspect } from '@/lib/prospects/queries';
import { prospectScope } from '@/lib/prospects/visibility';

import { staleClaimCutoff } from '../core/runs';
import { vedaaWants } from './gate';
import { latestCard } from './queries';
import { ResearchCardSchema, type ResearchCard } from './schema';

/**
 * Query and authorisation logic behind the Vedaa research panel. Takes an
 * explicit tenant and user; the 'use server' actions resolve the session and
 * call in here inside a tenant context.
 */

export type PanelUser = { tenantId: string; userId: string; role: MembershipRole };
export type PanelEntityType = 'prospect' | 'company' | 'deal';
export type PanelInput = { entityType: PanelEntityType; entityId: string };

/** Plain, serialisable view of a research card. */
export type ResearchCardView = {
  card: ResearchCard;
  /** ISO timestamp. */
  generatedAt: string;
  version: number;
  icpScore: number | null;
  sources: unknown[];
  /** offer_key (offering id) to the offering's name. */
  offerNames: Record<string, string>;
};

export type PanelData = { enabled: boolean; card: ResearchCardView | null; running: boolean };

type Target = { type: ResearchEntityType; id: string };

/** The entity the card belongs to, or null when the user cannot see the entity (or a deal has no company). */
async function resolveTarget(user: PanelUser, input: PanelInput): Promise<Target | null> {
  const { tenantId } = user;
  if (input.entityType === 'prospect') {
    const p = await getProspect(tenantId, prospectScope({ userId: user.userId, role: user.role }), input.entityId);
    return p ? { type: 'prospect', id: p.id } : null;
  }
  if (input.entityType === 'company') {
    const c = await getCompanyById(tenantId, input.entityId);
    return c ? { type: 'company', id: c.id } : null;
  }
  const d = await getDealById(tenantId, input.entityId);
  return d?.companyId ? { type: 'company', id: d.companyId } : null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const EMPTY = (enabled: boolean): PanelData => ({ enabled, card: null, running: false });

/** Call inside a tenant context. */
export async function loadPanel(user: PanelUser, input: PanelInput): Promise<PanelData> {
  // The same gate a request goes through: both switches, plus the manual trigger and research skill.
  const enabled = (await vedaaWants(user.tenantId, 'manual')).ok;
  if (!enabled || !UUID.test(input.entityId)) return EMPTY(enabled);
  const target = await resolveTarget(user, input);
  if (!target) return EMPTY(enabled);

  const [row, running, offers] = await Promise.all([
    latestCard(user.tenantId, target.type, target.id),
    tenantTransaction((tx) =>
      tx
        .select({ id: agentRuns.id })
        .from(agentRuns)
        .where(
          and(
            eq(agentRuns.tenantId, user.tenantId),
            eq(agentRuns.agentKey, 'vedaa'),
            eq(agentRuns.entityType, target.type),
            eq(agentRuns.entityId, target.id),
            eq(agentRuns.status, 'running'),
            // A claim older than STALE_RUN_MINUTES is a dead run (claimRun re-claims it): not "researching".
            gte(agentRuns.claimedAt, staleClaimCutoff()),
          ),
        )
        .limit(1),
    ),
    tenantTransaction((tx) =>
      tx
        .select({ id: offerings.id, name: offerings.name })
        .from(offerings)
        .where(eq(offerings.tenantId, user.tenantId)), // inactive ones too: an older card may name them
    ),
  ]);

  const parsed = row ? ResearchCardSchema.safeParse(row.card) : null;
  if (!row || !parsed?.success) return { enabled, card: null, running: running.length > 0 };
  return {
    enabled,
    running: running.length > 0,
    card: {
      card: parsed.data,
      generatedAt: row.createdAt.toISOString(),
      version: row.version,
      icpScore: row.icpScore,
      sources: row.sources,
      offerNames: Object.fromEntries(offers.map((o) => [o.id, o.name])),
    },
  };
}

type SendRequest = (name: 'ai/vedaa.research_requested', data: WorkflowEvents['ai/vedaa.research_requested']) => Promise<unknown>;

/** The request time truncated to the minute, UTC: YYYY-MM-DDTHH:MM. */
export const minuteNonce = (at: Date): string => at.toISOString().slice(0, 16);

/** Call inside a tenant context. */
export async function requestResearch(
  user: PanelUser,
  input: PanelInput,
  deps: { send?: SendRequest; now?: () => Date } = {},
): Promise<{ ok: true } | { ok: false; message: string }> {
  if (!UUID.test(input.entityId)) return { ok: false, message: 'Not found.' };
  const target = await resolveTarget(user, input);
  if (!target) return { ok: false, message: 'Not found.' };
  const gate = await vedaaWants(user.tenantId, 'manual');
  if (!gate.ok) return { ok: false, message: `Vedaa can't research right now: ${gate.reason}.` };

  const busy = await loadPanel(user, input);
  if (busy.running) return { ok: false, message: 'Vedaa is already researching this.' };

  const send: SendRequest = deps.send ?? ((name, data) => sendWorkflowEvent(name, data));
  const now = deps.now ?? (() => new Date());
  await send('ai/vedaa.research_requested', {
    tenantId: user.tenantId,
    entityType: target.type,
    entityId: target.id,
    trigger: 'manual',
    requestedBy: user.userId,
    nonce: minuteNonce(now()),
  });
  return { ok: true };
}
