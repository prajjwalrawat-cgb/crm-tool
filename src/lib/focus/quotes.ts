import 'server-only';

import { and, eq, isNull, sql } from 'drizzle-orm';

import { deals, quotes } from '@/db/schema';
import { recordActivity } from '@/lib/activity/recorder';
import { tenantTransaction } from '@/lib/db-context';
import { can } from '@/lib/rbac';

import { QUOTE_REPLY_NOTE_MAX } from './constants';
import { refreshForUser } from './generate';
import {
  activityAt,
  actorScope,
  canActFor,
  FocusError,
  inActorContext,
  isUuid,
  rescoreSafe,
  type FocusActor,
  type FocusDeps,
} from './service';

export { QUOTE_REPLY_NOTE_MAX };

/**
 * "Client replied" (no Gmail sync): marks the deal's latest sent quote as
 * answered, records a "Quote reply recorded" deal activity (counts as real
 * activity for warm_stale), then force-refreshes the deal owner's reminders
 * after the write commits. The actor must own the deal or have its owner in
 * their report scope (else not_found); viewers are forbidden. A new sent revision starts with empty reply fields.
 */
export async function recordQuoteReply(
  actor: FocusActor,
  quoteId: string,
  note?: string,
  deps: FocusDeps = {},
): Promise<void> {
  const trimmed = typeof note === 'string' ? note.trim() : '';
  if (trimmed.length > QUOTE_REPLY_NOTE_MAX) {
    throw new FocusError('validation', `Keep the note under ${QUOTE_REPLY_NOTE_MAX} characters.`);
  }
  const replyNote = trimmed === '' ? null : trimmed;
  if (!can(actor.role, 'manageDeals') || !can(actor.role, 'manageQuotes')) {
    throw new FocusError('forbidden', 'Your role cannot update quotes.');
  }
  if (!isUuid(quoteId)) throw new FocusError('not_found', 'Quote not found.');
  const now = (deps.now ?? (() => new Date()))();

  await inActorContext(actor, async () => {
    const scope = await actorScope(actor);

    const { dealId, ownerId } = await tenantTransaction(async (tx) => {
      const [q] = await tx
        .select({
          id: quotes.id,
          dealId: quotes.dealId,
          status: quotes.status,
          sentAt: quotes.sentAt,
          replyRecordedAt: quotes.replyRecordedAt,
          ownerId: deals.ownerId,
        })
        .from(quotes)
        .innerJoin(deals, and(eq(deals.id, quotes.dealId), eq(deals.tenantId, quotes.tenantId), isNull(deals.deletedAt)))
        .where(and(eq(quotes.tenantId, actor.tenantId), eq(quotes.id, quoteId)))
        .limit(1);
      if (!q || !q.dealId) throw new FocusError('not_found', 'Quote not found.');
      // A quote on a deal the actor cannot act for looks the same as a missing one.
      if (!canActFor(actor, scope, q.ownerId)) throw new FocusError('not_found', 'Quote not found.');
      if (q.status !== 'sent' || !q.sentAt) throw new FocusError('validation', 'Only a sent quote can be marked as replied.');
      if (q.replyRecordedAt) throw new FocusError('validation', 'A reply is already recorded for this quote.');

      const [newer] = (await tx.execute(sql`
        SELECT 1 AS x FROM quotes
        WHERE tenant_id = ${actor.tenantId}::uuid AND deal_id = ${q.dealId}::uuid AND id <> ${q.id}::uuid
          AND status = 'sent' AND sent_at > ${q.sentAt.toISOString()}::timestamptz
        LIMIT 1
      `)) as unknown as unknown[];
      if (newer) throw new FocusError('validation', 'A newer quote was sent on this deal.');

      const updated = await tx
        .update(quotes)
        .set({ replyRecordedAt: now, replyRecordedBy: actor.userId, replyNote })
        .where(and(eq(quotes.tenantId, actor.tenantId), eq(quotes.id, q.id), eq(quotes.status, 'sent'), isNull(quotes.replyRecordedAt)))
        .returning({ id: quotes.id });
      if (updated.length === 0) throw new FocusError('validation', 'A reply is already recorded for this quote.');

      await recordActivity(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        entityType: 'deal',
        entityId: q.dealId,
        action: 'automation_note',
        metadata: { kind: 'quote_reply_recorded', quoteId: q.id, note: replyNote },
        createdAt: activityAt(deps, now),
      });
      return { dealId: q.dealId, ownerId: q.ownerId };
    });

    if (ownerId) await refreshForUser(actor.tenantId, ownerId, { now: () => now, force: true });
    await rescoreSafe(deps, actor.tenantId, dealId, 'quote_reply_recorded');
  });
}
