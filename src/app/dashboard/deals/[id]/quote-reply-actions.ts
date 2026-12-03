'use server';

import { revalidatePath } from 'next/cache';

import { checkPermission } from '@/lib/auth-guard';
import { FocusError } from '@/lib/focus/constants';
import { recordQuoteReply } from '@/lib/focus/quotes';
import { can } from '@/lib/rbac';

export type QuoteReplyResult = { ok: true } | { ok: false; message: string };

/**
 * "Client replied" on a sent quote. Needs manageDeals and manageQuotes; the
 * service re-checks both and that the caller owns the deal (or has its owner
 * in their report scope).
 */
export async function recordQuoteReplyAction(input: {
  quoteId: string;
  dealId: string;
  note?: string;
}): Promise<QuoteReplyResult> {
  const gate = await checkPermission('manageDeals');
  if (!gate.ok) return { ok: false, message: 'Your role cannot update quotes.' };
  const { tenant, membership } = gate;
  if (!can(membership.role, 'manageQuotes')) return { ok: false, message: 'Your role cannot update quotes.' };
  try {
    await recordQuoteReply(
      { tenantId: tenant.id, userId: membership.userId, role: membership.role },
      input.quoteId,
      input.note,
    );
  } catch (e) {
    if (e instanceof FocusError) {
      return {
        ok: false,
        message:
          e.code === 'forbidden'
            ? 'Your role cannot update quotes.'
            : e.code === 'not_found'
              ? 'That quote was not found. Refresh and try again.'
              : e.message,
      };
    }
    throw e;
  }
  revalidatePath(`/dashboard/deals/${input.dealId}`);
  return { ok: true };
}
