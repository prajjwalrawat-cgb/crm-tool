import 'server-only';

import { eq } from 'drizzle-orm';

import { tenants } from '@/db/schema';
import { runWithSystemContext, tenantTransaction } from '@/lib/db-context';
import { captureError } from '@/lib/observability';

import { addSuppression } from './suppressions';
import { maskEmail, verifyUnsubscribeToken } from './unsubscribe-token';

/**
 * The public unsubscribe surface (page + endpoint) calls only these two. Both take the raw token
 * from the URL, never throw, and say nothing about why a token was refused.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function verified(token: string): { tenantId: string; email: string } | null {
  const v = verifyUnsubscribeToken(token);
  // A validly signed token still gets its tenant id checked before it reaches the database.
  return v && UUID.test(v.tenantId) ? v : null;
}

/**
 * Logs a failure without the underlying error: a driver error's message carries the SQL params
 * (tenant id, email), and no token or email may reach the logs. Only the Postgres error code goes.
 */
function logFailure(stage: 'insert' | 'preview', err: unknown): void {
  const e = err as { code?: unknown; cause?: { code?: unknown } } | null;
  const raw = e?.cause?.code ?? e?.code;
  const pgCode = typeof raw === 'string' && /^[0-9A-Z]{5}$/.test(raw) ? raw : undefined;
  captureError(new Error(`unsubscribe ${stage} failed`), { category: 'diyaa.unsubscribe', retryable: true, fields: { pgCode } });
}

/**
 * Lists the token's address for its workspace. Idempotent: a second call is still ok.
 * A refused token, or one for a workspace that no longer exists, is `{ok:false}` and logs nothing.
 * `error: true` means the token was good but the write failed, so the caller should ask for a retry.
 */
export async function unsubscribeCore(token: string, source: 'link' | 'one_click'): Promise<{ ok: boolean; error?: true }> {
  const v = verified(token);
  if (!v) return { ok: false };
  try {
    return await runWithSystemContext(v.tenantId, () =>
      tenantTransaction(async (tx) => {
        const t = await tx.select({ id: tenants.id }).from(tenants).where(eq(tenants.id, v.tenantId)).limit(1);
        if (!t[0]) return { ok: false };
        await addSuppression({ tenantId: v.tenantId, email: v.email, reason: 'unsubscribe', source, sourceRef: null, createdBy: null }, tx);
        return { ok: true };
      }),
    );
  } catch (err) {
    logFailure('insert', err);
    return { ok: false, error: true };
  }
}

/** What the confirm page may show: the masked address and the workspace name, nothing else. Read-only. */
export async function unsubscribePreview(token: string): Promise<{ maskedEmail: string; workspaceName: string } | null> {
  const v = verified(token);
  if (!v) return null;
  try {
    const rows = await runWithSystemContext(v.tenantId, () =>
      tenantTransaction((tx) => tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, v.tenantId)).limit(1)),
    );
    const name = rows[0]?.name;
    if (!name) return null;
    return { maskedEmail: maskEmail(v.email), workspaceName: name };
  } catch (err) {
    logFailure('preview', err);
    return null;
  }
}
