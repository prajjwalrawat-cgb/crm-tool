import 'server-only';

import { auth } from '@/lib/auth/server';
import { runWithTenantContext } from '@/lib/db-context';
import type { FocusActor } from '@/lib/focus/service';
import { getCurrentMembership } from '@/lib/membership';
import { captureError } from '@/lib/observability';
import { getCurrentTenant } from '@/lib/tenant';

import { errorBody, focusErrorResponse, jsonResponse, setFocusErrorReporter } from './http';

setFocusErrorReporter((err) => captureError(err, { category: 'focus.route_failed', severity: 'medium' }));

/**
 * auth, tenant, active membership, then run `fn` under the tenant context.
 * Ownership / scope checks live in the service. `fn` returns the JSON payload
 * (200) or a ready Response; thrown errors are mapped (FocusError
 * forbidden 403 / not_found 404 / validation 400, zod 400, else 500).
 */
export async function withFocusActor(fn: (actor: FocusActor) => Promise<unknown>): Promise<Response> {
  try {
    const { userId } = await auth();
    if (!userId) return errorBody('Sign in again to continue.', 401);
    const tenant = await getCurrentTenant();
    if (!tenant) return errorBody('Choose a workspace first.', 401);

    return await runWithTenantContext({ tenantId: tenant.id, userId }, async () => {
      const membership = await getCurrentMembership();
      if (!membership || membership.status !== 'active') return errorBody('You do not have permission.', 403);
      const out = await fn({ tenantId: tenant.id, userId, role: membership.role });
      return out instanceof Response ? out : jsonResponse(out);
    });
  } catch (err) {
    return focusErrorResponse(err);
  }
}

export type DealCtx = { params: Promise<{ dealId: string }> };
export type QuoteCtx = { params: Promise<{ quoteId: string }> };
