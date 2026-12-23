'use server';

import { revalidatePath } from 'next/cache';
import { z } from 'zod';

import type { ReviewReasonCode } from '@/db/schema';
import { saveDraftEditsCore, sendDiyaaDraftCore, type DraftEdits, type SendDraftResult } from '@/lib/ai-teammates/diyaa/send';
import { withTenantSession } from '@/lib/auth-guard';
import { defaultAppliers } from '@/lib/ai/suggestions/appliers';
import { bulkDecideSuggestionsCore, decideSuggestion, type BulkResult, type DecideResult } from '@/lib/ai/suggestions/service';
import { requireMembership } from '@/lib/membership';

/**
 * Review actions for AI suggestions. They run as the signed-in user: the
 * suggestion must be in their scope (own records, their reports' records for
 * managers, everything for admins), and the change is applied through the
 * normal edit server actions (see lib/ai/suggestions/appliers.ts), so stage
 * gates and permissions are the same as a manual edit.
 */

const id = z.uuid();
const note = z.string().max(500).nullish();

function revalidateQueue() {
  revalidatePath('/dashboard/suggestions');
  revalidatePath('/dashboard/deals', 'layout');
  revalidatePath('/dashboard/prospects');
}

async function run(input: { id: string; action: 'accept' | 'reject' | 'edit'; value?: unknown; note?: string | null; reasonCode?: ReviewReasonCode | null }): Promise<DecideResult> {
  if (!id.safeParse(input.id).success) return { ok: false, message: 'Invalid suggestion.' };
  if (!note.safeParse(input.note).success) return { ok: false, message: 'Note is too long.' };
  const out = await withTenantSession(async ({ tenant, userId }) => {
    const m = await requireMembership();
    return await decideSuggestion({ tenantId: tenant.id, viewer: { userId, role: m.role }, ...input }, defaultAppliers);
  });
  revalidateQueue();
  return out;
}

export async function acceptSuggestion(suggestionId: string, decisionNote?: string | null): Promise<DecideResult> {
  return run({ id: suggestionId, action: 'accept', note: decisionNote });
}

/** Agent rows (Vedaa, Diyaa) need a reason code from REVIEW_REASON_CODES; legacy rows do not. Validated in decideSuggestion. */
export async function rejectSuggestion(suggestionId: string, decisionNote?: string | null, reasonCode?: ReviewReasonCode | null): Promise<DecideResult> {
  return run({ id: suggestionId, action: 'reject', note: decisionNote, reasonCode });
}

export async function editAndAcceptSuggestion(suggestionId: string, value: unknown, decisionNote?: string | null): Promise<DecideResult> {
  return run({ id: suggestionId, action: 'edit', value, note: decisionNote });
}

/**
 * Send a Diyaa email draft. Owner only (sendDiyaaDraftCore checks); the
 * recipient is always the drafted one, so there is no recipient argument.
 */
export async function sendDiyaaDraftAction(suggestionId: string, edits?: DraftEdits): Promise<SendDraftResult> {
  const out = await withTenantSession(async ({ tenant, userId }) => {
    const m = await requireMembership();
    if (m.role === 'viewer') return { ok: false as const, code: 'not_owner' as const, message: 'Viewers cannot send drafts.' };
    return await sendDiyaaDraftCore({ tenantId: tenant.id, userId, suggestionId, edits });
  });
  revalidatePath('/dashboard/suggestions');
  revalidatePath('/dashboard/deals', 'layout');
  revalidatePath('/dashboard/prospects');
  return out;
}

/** Save edits to a Diyaa draft without sending (owner, or a manager / admin in scope). */
export async function saveDraftEditsAction(suggestionId: string, edits: DraftEdits): Promise<{ ok: true } | { ok: false; message: string }> {
  const out = await withTenantSession(async ({ tenant, userId }) => {
    await requireMembership();
    return await saveDraftEditsCore({ tenantId: tenant.id, userId, suggestionId, edits });
  });
  revalidatePath('/dashboard/suggestions');
  return out;
}

export type { BulkResult };

/**
 * Bulk accept / reject (at most 50). Accept takes only field updates with
 * confidence >= 0.8, checked on the server; reject needs a reason code for
 * agent rows. Each item goes through the single-item path and its checks.
 */
export async function bulkDecideSuggestions(ids: string[], action: 'accept' | 'reject', reasonCode?: ReviewReasonCode | null): Promise<BulkResult> {
  if (action !== 'accept' && action !== 'reject') return { accepted: 0, rejected: 0, failed: [{ id: '*', message: 'Invalid action.' }] };
  const out = await withTenantSession(async ({ tenant, userId }) => {
    const m = await requireMembership();
    return await bulkDecideSuggestionsCore({ tenantId: tenant.id, viewer: { userId, role: m.role }, ids, action, reasonCode }, defaultAppliers);
  });
  revalidateQueue();
  return out;
}
