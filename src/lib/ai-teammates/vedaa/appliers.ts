import 'server-only';

import { and, eq, sql } from 'drizzle-orm';

import { companies, type SuggestionEntityType, type SuggestionField } from '@/db/schema';
import { tenantTransaction } from '@/lib/db-context';
import type { Appliers } from '@/lib/ai/suggestions/service';

type Tx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];

/**
 * Appliers for company fields, used when a USER accepts a company_industry /
 * company_domain suggestion (as the accepting user; the stale check in
 * decideSuggestion has already run). Companies have no session-free update
 * helper, so this writes the one column directly, tenant-scoped.
 */
function viaCompanyColumn(column: 'industry' | 'domain') {
  return async ({ tenantId, userId, suggestion, value }: Parameters<NonNullable<Appliers['company_industry']>>[0]) => {
    const rows = await tenantTransaction((tx) =>
      tx
        .update(companies)
        .set({ [column]: String(value), updatedBy: userId, updatedAt: new Date() })
        .where(and(eq(companies.id, suggestion.entityId), eq(companies.tenantId, tenantId), sql`${companies.deletedAt} IS NULL`))
        .returning({ id: companies.id }),
    );
    return rows.length ? ({ ok: true } as const) : ({ ok: false, message: 'Company not found.' } as const);
  };
}

export const companyAppliers: Pick<Appliers, 'company_industry' | 'company_domain'> = {
  company_industry: viaCompanyColumn('industry'),
  company_domain: viaCompanyColumn('domain'),
};

/** Whitelist of what an agent may auto-fill: table + column per (entity, field). Identifiers are never user input. */
const FILL_TARGETS: Partial<Record<SuggestionEntityType, Partial<Record<SuggestionField, { table: string; column: string }>>>> = {
  prospect: {
    industry: { table: 'prospects', column: 'industry' },
    size_band: { table: 'prospects', column: 'size_band' },
  },
  company: {
    company_industry: { table: 'companies', column: 'industry' },
    company_domain: { table: 'companies', column: 'domain' },
  },
};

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
  const target = FILL_TARGETS[a.entityType]?.[a.field];
  if (!target) return 'unsupported';
  const table = sql.identifier(target.table);
  const col = sql.identifier(target.column);
  const locked = (await tx.execute(sql`
    SELECT ${col} AS v FROM ${table}
    WHERE id = ${a.entityId}::uuid AND tenant_id = ${a.tenantId}::uuid AND deleted_at IS NULL
    FOR UPDATE
  `)) as unknown as Array<{ v: string | null }>;
  if (!locked[0]) return 'not_found';
  const cur = locked[0].v;
  if (cur !== null && String(cur).trim() !== '') return 'not_empty';
  const upd = (await tx.execute(sql`
    UPDATE ${table} SET ${col} = ${a.value}, updated_at = now()
    WHERE id = ${a.entityId}::uuid AND tenant_id = ${a.tenantId}::uuid AND (${col} IS NULL OR btrim(${col}) = '')
    RETURNING id
  `)) as unknown as unknown[];
  return upd.length ? 'applied' : 'not_empty';
}
