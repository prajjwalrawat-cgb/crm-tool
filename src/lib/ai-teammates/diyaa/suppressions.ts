import 'server-only';

import { and, desc, eq, inArray, sql } from 'drizzle-orm';

import { aiSuggestions, emailSuppressions, type EmailSuppression } from '@/db/schema';
import { tenantTransaction } from '@/lib/db-context';

type Tx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];

export function normaliseEmail(e: string): string {
  return e.trim().toLowerCase();
}

/** Run on the given tx, or open a tenant transaction (caller must be in a tenant context). */
function withTx<T>(tx: Tx | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return tx ? fn(tx) : tenantTransaction(fn);
}

export async function isSuppressed(tenantId: string, email: string, tx?: Tx): Promise<{ suppressed: boolean; since: Date | null }> {
  const e = normaliseEmail(email);
  const rows = await withTx(tx, (t) =>
    t.select({ createdAt: emailSuppressions.createdAt }).from(emailSuppressions).where(and(eq(emailSuppressions.tenantId, tenantId), eq(emailSuppressions.email, e))).limit(1),
  );
  return rows[0] ? { suppressed: true, since: rows[0].createdAt } : { suppressed: false, since: null };
}

export async function suppressedAmong(tenantId: string, emails: string[]): Promise<Map<string, Date>> {
  const list = [...new Set(emails.map(normaliseEmail).filter(Boolean))];
  const out = new Map<string, Date>();
  if (list.length === 0) return out;
  const rows = await tenantTransaction((t) =>
    t.select({ email: emailSuppressions.email, createdAt: emailSuppressions.createdAt }).from(emailSuppressions).where(and(eq(emailSuppressions.tenantId, tenantId), inArray(emailSuppressions.email, list))),
  );
  for (const r of rows) out.set(r.email, r.createdAt);
  return out;
}

/** Pending email drafts to this address are dead the moment it is listed. */
export async function supersedePendingDraftsTo(tx: Tx, tenantId: string, email: string): Promise<number> {
  const e = normaliseEmail(email);
  const rows = await tx
    .update(aiSuggestions)
    .set({ status: 'superseded', decidedAt: new Date(), decisionNote: 'do-not-email' })
    .where(
      and(
        eq(aiSuggestions.tenantId, tenantId),
        eq(aiSuggestions.suggestionType, 'email_draft'),
        eq(aiSuggestions.status, 'pending'),
        sql`lower(btrim(${aiSuggestions.payload}->'to'->>'email')) = ${e}`,
      ),
    )
    .returning({ id: aiSuggestions.id });
  return rows.length;
}

export async function addSuppression(
  input: {
    tenantId: string;
    email: string;
    reason: 'unsubscribe' | 'manual';
    source: 'link' | 'one_click' | 'reply' | 'manual';
    sourceRef?: string | null;
    createdBy?: string | null;
  },
  tx?: Tx,
): Promise<{ added: boolean }> {
  const email = normaliseEmail(input.email);
  return withTx(tx, async (t) => {
    const rows = await t
      .insert(emailSuppressions)
      .values({ tenantId: input.tenantId, email, reason: input.reason, source: input.source, sourceRef: input.sourceRef ?? null, createdBy: input.createdBy ?? null })
      .onConflictDoNothing({ target: [emailSuppressions.tenantId, emailSuppressions.email] })
      .returning({ id: emailSuppressions.id });
    if (rows.length === 0) return { added: false };
    await supersedePendingDraftsTo(t, input.tenantId, email);
    return { added: true };
  });
}

export async function removeSuppression(tenantId: string, id: string): Promise<boolean> {
  const rows = await tenantTransaction((t) =>
    t.delete(emailSuppressions).where(and(eq(emailSuppressions.tenantId, tenantId), eq(emailSuppressions.id, id))).returning({ id: emailSuppressions.id }),
  );
  return rows.length > 0;
}

export async function listSuppressions(tenantId: string, limit = 500): Promise<EmailSuppression[]> {
  return tenantTransaction((t) =>
    t.select().from(emailSuppressions).where(eq(emailSuppressions.tenantId, tenantId)).orderBy(desc(emailSuppressions.createdAt)).limit(limit),
  );
}
