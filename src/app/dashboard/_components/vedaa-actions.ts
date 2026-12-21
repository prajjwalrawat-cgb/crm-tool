'use server';

import { z } from 'zod';

import { checkPermission } from '@/lib/auth-guard';
import { runWithTenantContext } from '@/lib/db-context';
import { requireMembership } from '@/lib/membership';
import { captureError } from '@/lib/observability';
import { requireTenant } from '@/lib/tenant';
import {
  loadPanel,
  requestResearch as requestPanelResearch,
  type PanelData,
  type PanelUser,
} from '@/lib/ai-teammates/vedaa/panel';

/**
 * Server actions behind the Vedaa research panel. Visibility rules live in
 * `lib/ai-teammates/vedaa/panel.ts`; these resolve the session, validate the
 * input and enter the tenant context.
 */

const inputSchema = z.object({
  entityType: z.enum(['prospect', 'company', 'deal']),
  entityId: z.string().min(1).max(64),
});

const HIDDEN: PanelData = { enabled: false, card: null, running: false };

/** Any signed-in member may read the panel; what they see is limited by entity visibility. */
export async function loadResearchPanel(input: unknown): Promise<PanelData> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return HIDDEN;
  try {
    const tenant = await requireTenant();
    const membership = await requireMembership();
    const user: PanelUser = { tenantId: tenant.id, userId: membership.userId, role: membership.role };
    return await runWithTenantContext({ tenantId: tenant.id, userId: user.userId }, () => loadPanel(user, parsed.data));
  } catch (err) {
    captureError(err, { category: 'vedaa.panel.load' });
    return HIDDEN;
  }
}

/** Asking for research spends money, so it needs write access (not a viewer). */
export async function requestResearch(input: unknown): Promise<{ ok: true } | { ok: false; message: string }> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success) return { ok: false, message: 'Not found.' };
  const g = await checkPermission('manageProspects');
  if (!g.ok) return { ok: false, message: g.message };
  const user: PanelUser = { tenantId: g.tenant.id, userId: g.membership.userId, role: g.membership.role };
  try {
    return await runWithTenantContext({ tenantId: user.tenantId, userId: user.userId }, () => requestPanelResearch(user, parsed.data));
  } catch (err) {
    captureError(err, { category: 'vedaa.panel.request' });
    return { ok: false, message: 'Could not reach Vedaa just now. Try again in a moment.' };
  }
}
