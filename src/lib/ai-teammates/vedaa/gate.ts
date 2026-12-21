import 'server-only';

import { and, eq, isNull } from 'drizzle-orm';

import { prospects } from '@/db/schema';
import { tenantTransaction } from '@/lib/db-context';

import type { Trigger } from '../core/constants';
import { agentActive, getAgentSettings } from '../core/settings';

/**
 * Would Vedaa research under this trigger? Reads the Vedaa row first so a
 * workspace that never turned Vedaa on is not touched (agentActive reads
 * organization settings, which lazily seeds a row).
 */
export async function vedaaWants(tenantId: string, trigger: Trigger): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (!(await getAgentSettings(tenantId, 'vedaa')).enabled) return { ok: false, reason: 'vedaa is turned off' };
  return agentActive(tenantId, 'vedaa', 'research', trigger);
}

/**
 * The single decision for a newly created prospect: which trigger Vedaa uses
 * and whether it will take the prospect. Used by both the fan-out handler and
 * the old enrichment, so enrichment yields only when Vedaa really runs.
 */
export async function vedaaProspectDecision(
  tenantId: string,
  prospectId: string,
): Promise<{ take: true; trigger: Trigger } | { take: false; reason: string }> {
  const [p] = await tenantTransaction((tx) =>
    tx
      .select({ importId: prospects.importId })
      .from(prospects)
      .where(and(eq(prospects.tenantId, tenantId), eq(prospects.id, prospectId), isNull(prospects.deletedAt)))
      .limit(1),
  );
  if (!p) return { take: false, reason: 'prospect gone' };
  const trigger: Trigger = p.importId ? 'csv_import' : 'lead_created';
  const active = await vedaaWants(tenantId, trigger);
  return active.ok ? { take: true, trigger } : { take: false, reason: active.reason };
}
