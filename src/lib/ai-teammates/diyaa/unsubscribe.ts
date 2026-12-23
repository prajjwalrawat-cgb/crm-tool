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

/** Lists the token's address for its workspace. Idempotent: a second call is still ok. */
export async function unsubscribeCore(token: string, source: 'link' | 'one_click'): Promise<{ ok: boolean }> {
  const v = verified(token);
  if (!v) return { ok: false };
  try {
    await runWithSystemContext(v.tenantId, () =>
      addSuppression({ tenantId: v.tenantId, email: v.email, reason: 'unsubscribe', source, sourceRef: null, createdBy: null }),
    );
    return { ok: true };
  } catch (err) {
    // e.g. the workspace was deleted (FK). The caller answers the same either way.
    captureError(err, { category: 'diyaa.unsubscribe', retryable: false });
    return { ok: false };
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
    captureError(err, { category: 'diyaa.unsubscribe', retryable: true });
    return null;
  }
}
