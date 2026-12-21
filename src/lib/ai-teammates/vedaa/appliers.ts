import 'server-only';

import { sql } from 'drizzle-orm';

import type { SuggestionEntityType, SuggestionField } from '@/db/schema';
import type { tenantTransaction } from '@/lib/db-context';
import type { Appliers } from '@/lib/ai/suggestions/service';

type Tx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];

type PatchCompany = (input: { id: string; industry?: string; domain?: string }) => Promise<{ ok: true } | { ok: false; message: string }>;

/**
 * Appliers for company fields, used when a USER accepts a company_industry /
 * company_domain suggestion: the same `patchCompanyAction` an inline edit
 * calls (manageCompanies check, activity row, realtime event, revalidation),
 * as the accepting user. The action is session-bound, so it is imported lazily
 * (keeps the auto-fill path free of it) and can be swapped in tests.
 */
export function makeCompanyAppliers(patch?: PatchCompany): Pick<Appliers, 'company_industry' | 'company_domain'> {
  const run: PatchCompany = patch ?? (async (input) => (await import('@/app/dashboard/companies/actions')).patchCompanyAction(input));
  return {
    async company_industry({ suggestion, value }) {
      const r = await run({ id: suggestion.entityId, industry: String(value) });
      return r.ok ? { ok: true } : r;
    },
    async company_domain({ suggestion, value }) {
      const r = await run({ id: suggestion.entityId, domain: String(value) });
      return r.ok ? { ok: true } : r;
    },
  };
}

export const companyAppliers = makeCompanyAppliers();

/**
 * Whitelist of what an agent may auto-fill: table + column per (entity, field).
 * Identifiers are never user input. company_domain is deliberately absent: the
 * domain drives dedup and every later website fetch, so a poisoned web page
 * must not be able to set it; it is only ever suggested for review.
 */
const FILL_TARGETS: Partial<Record<SuggestionEntityType, Partial<Record<SuggestionField, { table: string; column: string }>>>> = {
  prospect: {
    industry: { table: 'prospects', column: 'industry' },
    size_band: { table: 'prospects', column: 'size_band' },
  },
  company: {
    company_industry: { table: 'companies', column: 'industry' },
  },
};

/** Fields an agent never auto-fills, whatever the confidence: review only. */
export const NEVER_AUTOFILL: ReadonlySet<SuggestionField> = new Set<SuggestionField>(['company_domain']);

export type FillResult = 'applied' | 'not_empty' | 'not_found' | 'unsupported';

/**
 * Vedaa's single exception to "agents propose, people approve": write an
 * EMPTY field. Locks the target row, re-reads the live value (empty = NULL or
 * blank), and updates only under a `col IS NULL OR btrim(col) = ''` guard.
 * `updateProspect` accepts a system role but overwrites unconditionally, so
 * this narrow writer is used for prospects as well.
 */
export async function applyAgentFieldFill(
  tx: Tx,
  a: { tenantId: string; entityType: SuggestionEntityType; entityId: string; field: SuggestionField; value: string },
): Promise<FillResult> {
  const byField = Object.hasOwn(FILL_TARGETS, a.entityType) ? FILL_TARGETS[a.entityType] : undefined;
  const target = byField && Object.hasOwn(byField, a.field) ? byField[a.field] : undefined;
  if (!target) return 'unsupported';
  // A promoted prospect is read-only (updateProspect refuses it too).
  const notPromoted = target.table === 'prospects' ? sql`AND promoted_at IS NULL` : sql``;
  const table = sql.identifier(target.table);
  const col = sql.identifier(target.column);
  const locked = (await tx.execute(sql`
    SELECT ${col} AS v FROM ${table}
    WHERE id = ${a.entityId}::uuid AND tenant_id = ${a.tenantId}::uuid AND deleted_at IS NULL ${notPromoted}
    FOR UPDATE
  `)) as unknown as Array<{ v: string | null }>;
  if (!locked[0]) return 'not_found';
  const cur = locked[0].v;
  if (cur !== null && String(cur).trim() !== '') return 'not_empty';
  const upd = (await tx.execute(sql`
    UPDATE ${table} SET ${col} = ${a.value}, updated_at = now()
    WHERE id = ${a.entityId}::uuid AND tenant_id = ${a.tenantId}::uuid AND (${col} IS NULL OR btrim(${col}) = '') ${notPromoted}
    RETURNING id
  `)) as unknown as unknown[];
  return upd.length ? 'applied' : 'not_empty';
}
