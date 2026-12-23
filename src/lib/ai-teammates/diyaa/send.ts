import 'server-only';

import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { aiSuggestions, emailMessages, memberships, tenants, users, type EmailMessage } from '@/db/schema';
import { recordActivity } from '@/lib/activity/recorder';
import { suggestionOwnerId, suggestionScope } from '@/lib/ai/suggestions/service';
import { attachOutboundMessageToThread } from '@/lib/communications/send-integration';
import { tenantTransaction } from '@/lib/db-context';
import { buildFromHeader, type OutboundMeta } from '@/lib/email/from';
import { getEmailProvider, getSenderIdentity } from '@/lib/email/providers/factory';
import { deliverEmail } from '@/lib/email/sender';

import { DIYAA_ACTOR } from '../core/constants';
import { realDate, type DraftPayload } from './schema';
import { isSuppressed, normaliseEmail } from './suppressions';
import { signUnsubscribeToken, unsubscribeBaseOk, unsubscribePageUrl, unsubscribeUrl } from './unsubscribe-token';

/**
 * Approve & send for Diyaa's email drafts. Only the record's owner sends, and
 * always to the drafted recipient (`payload.to.email`): edits can change the
 * subject, body and next-step date, never who it goes to. The mail goes out
 * under the owner's name (From display name, Reply-To their address) through
 * the normal email_messages -> deliverEmail path. One email_messages row per
 * suggestion (idempotency key `diyaa:<suggestionId>`), so double clicks, two
 * tabs and retries after a failure all land on the same row.
 */

export type DraftEdits = { subject?: string; body?: string; nextStepDate?: string };

export type SendDraftResult =
  | { ok: true; emailId: string }
  | { ok: false; code: 'not_found' | 'not_owner' | 'suppressed' | 'not_pending' | 'invalid' | 'send_failed'; message: string };

const CONTROL = /[\u0000-\u001f\u007f]/;

const editsSchema = z
  .strictObject({
    subject: z
      .string()
      .trim()
      .min(1, 'Subject is required.')
      .max(150, 'Subject must be 150 characters or fewer.')
      .refine((v) => !CONTROL.test(v), 'Subject must be a single line.')
      .optional(),
    body: z.string().trim().min(1, 'Body is required.').max(10_000, 'Body must be 10,000 characters or fewer.').optional(),
    nextStepDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'Next-step date must be YYYY-MM-DD.')
      .refine(realDate, 'Next-step date must be YYYY-MM-DD.')
      .optional(),
  })
  .optional();

function parseEdits(edits: unknown): { ok: true; edits: DraftEdits | undefined } | { ok: false; message: string } {
  const r = editsSchema.safeParse(edits);
  if (!r.success) return { ok: false, message: r.error.issues[0]?.message ?? 'Invalid edits.' };
  return { ok: true, edits: r.data };
}

const uuid = z.uuid();
const recipient = z.email();

type DraftRow = {
  id: string;
  status: string;
  entityType: string;
  entityId: string;
  payload: DraftPayload;
  editedPayload: DraftPayload | null;
};

/** The Diyaa email_draft row, or null when missing or not a Diyaa draft. */
async function loadDraft(tenantId: string, suggestionId: string): Promise<DraftRow | null> {
  if (!uuid.safeParse(suggestionId).success) return null;
  const [row] = await tenantTransaction((tx) =>
    tx
      .select({
        id: aiSuggestions.id,
        status: aiSuggestions.status,
        entityType: aiSuggestions.entityType,
        entityId: aiSuggestions.entityId,
        suggestionType: aiSuggestions.suggestionType,
        agentKey: aiSuggestions.agentKey,
        payload: aiSuggestions.payload,
        editedPayload: aiSuggestions.editedPayload,
      })
      .from(aiSuggestions)
      .where(and(eq(aiSuggestions.tenantId, tenantId), eq(aiSuggestions.id, suggestionId)))
      .limit(1),
  );
  if (!row || row.suggestionType !== 'email_draft' || row.agentKey !== 'diyaa') return null;
  if (!row.payload || typeof row.payload !== 'object') return null;
  return {
    id: row.id,
    status: row.status,
    entityType: row.entityType,
    entityId: row.entityId,
    payload: row.payload as DraftPayload,
    editedPayload: row.editedPayload && typeof row.editedPayload === 'object' ? (row.editedPayload as DraftPayload) : null,
  };
}

/** The draft as it stands (saved edits over the original), with edits applied. The recipient is always the original's. */
function applyEdits(row: DraftRow, edits: DraftEdits | undefined): DraftPayload {
  const base = { ...row.payload, ...(row.editedPayload ?? {}) };
  return {
    ...base,
    to: row.payload.to,
    ...(edits?.subject !== undefined && { subject: edits.subject }),
    ...(edits?.body !== undefined && { body: edits.body }),
    ...(edits?.nextStepDate !== undefined && { next_step: { ...base.next_step, date: edits.nextStepDate } }),
  };
}

function hasEdits(edits: DraftEdits | undefined): edits is DraftEdits {
  return !!edits && (edits.subject !== undefined || edits.body !== undefined || edits.nextStepDate !== undefined);
}

async function senderParts(tenantId: string, ownerId: string): Promise<{ ownerName: string; ownerEmail: string; workspace: string } | null> {
  const [u, t] = await Promise.all([
    tenantTransaction((tx) => tx.select({ email: users.email, firstName: users.firstName, lastName: users.lastName }).from(users).where(eq(users.id, ownerId)).limit(1)),
    tenantTransaction((tx) => tx.select({ name: tenants.name }).from(tenants).where(eq(tenants.id, tenantId)).limit(1)),
  ]);
  const user = u[0];
  if (!user) return null;
  const full = [user.firstName, user.lastName].map((p) => p?.trim()).filter(Boolean).join(' ');
  return { ownerName: full || user.email, ownerEmail: user.email, workspace: t[0]?.name ?? '' };
}

function isIdempotencyConflict(err: unknown): boolean {
  const e = err as { code?: string; constraint_name?: string; message?: string; cause?: { code?: string; constraint_name?: string; message?: string } } | null;
  for (const x of [e, e?.cause]) {
    if (!x) continue;
    if (x.code === '23505' && x.constraint_name === 'email_messages_idempotency_idx') return true;
    if (typeof x.message === 'string' && x.message.includes('email_messages_idempotency_idx')) return true;
  }
  return false;
}

async function readEmail(tenantId: string, where: { id: string } | { key: string }): Promise<EmailMessage | null> {
  const [row] = await tenantTransaction((tx) =>
    tx
      .select()
      .from(emailMessages)
      .where(and(eq(emailMessages.tenantId, tenantId), 'id' in where ? eq(emailMessages.id, where.id) : eq(emailMessages.idempotencyKey, where.key)))
      .limit(1),
  );
  return row ?? null;
}

const SETTLE_TIMEOUT_MS = 20_000;

/** Another request is delivering this row: wait for its outcome instead of sending again. */
async function waitForSettle(tenantId: string, emailId: string): Promise<EmailMessage | null> {
  const until = Date.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    const row = await readEmail(tenantId, { id: emailId });
    if (!row || row.status !== 'sending' || Date.now() > until) return row;
    await new Promise((r) => setTimeout(r, 150));
  }
}

export async function sendDiyaaDraftCore(input: { tenantId: string; userId: string; suggestionId: string; edits?: DraftEdits }): Promise<SendDraftResult> {
  const { tenantId, userId, suggestionId } = input;
  const parsed = parseEdits(input.edits);
  if (!parsed.ok) return { ok: false, code: 'invalid', message: parsed.message };
  const edits = parsed.edits;

  const row = await loadDraft(tenantId, suggestionId);
  if (!row) return { ok: false, code: 'not_found', message: 'Draft not found.' };
  if ((await suggestionOwnerId(tenantId, row.id)) !== userId) return { ok: false, code: 'not_owner', message: 'Only the record owner can send this draft.' };
  if (row.status !== 'pending') return { ok: false, code: 'not_pending', message: 'This draft was already decided.' };

  const to = typeof row.payload.to?.email === 'string' ? row.payload.to.email.trim() : '';
  if (!recipient.safeParse(to).success) return { ok: false, code: 'invalid', message: 'The draft has no valid recipient.' };
  const draft = applyEdits(row, edits);
  if (typeof draft.subject !== 'string' || !draft.subject.trim() || CONTROL.test(draft.subject) || typeof draft.body !== 'string' || !draft.body.trim()) {
    return { ok: false, code: 'invalid', message: 'The draft has no subject or body.' };
  }

  const sup = await isSuppressed(tenantId, to);
  if (sup.suppressed) {
    const since = sup.since ? sup.since.toISOString().slice(0, 10) : 'unknown';
    return { ok: false, code: 'suppressed', message: `${normaliseEmail(to)} is on the do-not-email list (since ${since}).` };
  }

  const who = await senderParts(tenantId, userId);
  if (!who) return { ok: false, code: 'send_failed', message: 'The owner account could not be found.' };

  let text = `${draft.body}\n\n${who.ownerName}\n${who.workspace}`;
  const outbound: OutboundMeta = { from: buildFromHeader(who.ownerName, getSenderIdentity()), replyTo: who.ownerEmail };
  if (row.payload.kind === 'first_touch') {
    const token = signUnsubscribeToken({ tenantId, email: to });
    if (!unsubscribeBaseOk()) return { ok: false, code: 'send_failed', message: 'The app URL is not an https address, so first-touch emails cannot be sent.' };
    if (!token) return { ok: false, code: 'send_failed', message: 'Unsubscribe links are not configured, so first-touch emails cannot be sent.' };
    text += `\n\n—\nDon't want these emails? Unsubscribe: ${unsubscribePageUrl(token)}`;
    outbound.headers = { 'List-Unsubscribe': `<${unsubscribeUrl(token)}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' };
  }

  const entityType = row.entityType === 'prospect' ? 'prospect' : 'deal';
  const idempotencyKey = `diyaa:${row.id}`;
  const content = { subject: draft.subject, textBody: text, metadata: { outbound, diyaaSuggestionId: row.id } };

  // Insert the queued row; a duplicate key means an earlier attempt (or a
  // concurrent one) owns the row, which is reused instead of inserting again.
  let email: EmailMessage | null = null;
  // True when this request wrote the row's content (insert or re-queue), so its edits are what went out.
  let fresh = false;
  try {
    const [inserted] = await tenantTransaction((tx) =>
      tx
        .insert(emailMessages)
        .values({
          tenantId,
          actorUserId: userId,
          provider: getEmailProvider().name,
          direction: 'outbound',
          status: 'queued',
          ...content,
          htmlBody: null,
          sender: getSenderIdentity(),
          toRecipients: [to],
          ccRecipients: [],
          bccRecipients: [],
          entityType,
          entityId: row.entityId,
          idempotencyKey,
        })
        .returning(),
    );
    email = inserted ?? null;
    fresh = !!email;
  } catch (err) {
    if (!isIdempotencyConflict(err)) throw err;
    email = await readEmail(tenantId, { key: idempotencyKey });
  }
  if (!email) return { ok: false, code: 'send_failed', message: 'Could not queue the email.' };

  // A failed earlier attempt: refresh its content (edits may differ) and re-queue it.
  // Only one of two concurrent retries wins this flip; the other sees 'queued' or 'sending'.
  if (!fresh && email.status === 'failed') {
    const [requeued] = await tenantTransaction((tx) =>
      tx
        .update(emailMessages)
        .set({ ...content, status: 'queued', error: null, updatedAt: new Date() })
        .where(and(eq(emailMessages.id, email!.id), eq(emailMessages.tenantId, tenantId), eq(emailMessages.status, 'failed')))
        .returning(),
    );
    if (requeued) fresh = true;
    email = requeued ?? (await readEmail(tenantId, { id: email.id })) ?? email;
  }

  // deliverEmail's queued -> sending guard lets exactly one caller reach the provider.
  // A caller that loses that race (or finds the row in flight) waits for the
  // winner's outcome instead of sending again.
  let settled: EmailMessage | null = email;
  let reason = 'The email could not be sent.';
  if (email.status === 'queued') {
    const outcome = await deliverEmail(tenantId, email.id);
    if (outcome.status === 'failed') reason = outcome.reason;
    settled = await readEmail(tenantId, { id: email.id });
  }
  if (settled?.status === 'sending') settled = await waitForSettle(tenantId, email.id);
  const sent = settled?.status === 'sent' || settled?.status === 'delivered';
  if (!sent) {
    if (settled?.status === 'sending') reason = 'The email is still sending. Check again in a moment.';
    else if (settled?.status === 'failed' && settled.error) reason = settled.error;
    return { ok: false, code: 'send_failed', message: reason };
  }

  // Accept only while still pending; the request that flips it logs the activity.
  const accepted = await tenantTransaction(async (tx) => {
    const r = await tx
      .update(aiSuggestions)
      .set({ status: 'accepted', decidedBy: userId, decidedAt: new Date(), ...(hasEdits(edits) && fresh && { editedPayload: draft }) })
      .where(and(eq(aiSuggestions.id, row.id), eq(aiSuggestions.tenantId, tenantId), eq(aiSuggestions.status, 'pending')))
      .returning({ id: aiSuggestions.id });
    if (!r.length) return false;
    await recordActivity(tx, {
      tenantId,
      actorUserId: null,
      entityType,
      entityId: row.entityId,
      action: 'agent_email_sent',
      metadata: {
        actor: DIYAA_ACTOR,
        sentBy: userId,
        subject: draft.subject,
        suggestionId: row.id,
        emailId: email!.id,
        summary: `Diyaa drafted, ${who.ownerName} sent: ${draft.subject}`,
      },
    });
    return true;
  });

  // Thread + relationship side effects, once per suggestion: by the request that accepted it.
  // A failure here must not mask the send outcome.
  if (accepted) {
    try {
      const finalRow = await readEmail(tenantId, { id: email.id });
      if (finalRow) {
        await attachOutboundMessageToThread({
          tenantId,
          actorUserId: userId,
          message: finalRow,
          delivery: { status: 'sent', providerName: finalRow.provider, reason: null },
        });
      }
    } catch (err) {
      console.error('[diyaa] thread attach failed for message', email.id, err);
    }
  }

  return { ok: true, emailId: email.id };
}

/** Save edits without sending: the owner, or a manager/admin whose scope includes the owner. */
export async function saveDraftEditsCore(input: { tenantId: string; userId: string; suggestionId: string; edits: DraftEdits }): Promise<{ ok: true } | { ok: false; message: string }> {
  const { tenantId, userId, suggestionId } = input;
  const parsed = parseEdits(input.edits);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  if (!hasEdits(parsed.edits)) return { ok: false, message: 'Nothing to save.' };

  const row = await loadDraft(tenantId, suggestionId);
  if (!row || row.status !== 'pending') return { ok: false, message: 'Draft not found, or already decided.' };
  const ownerId = await suggestionOwnerId(tenantId, row.id);
  if (ownerId !== userId) {
    const [m] = await tenantTransaction((tx) =>
      tx.select({ role: memberships.role }).from(memberships).where(and(eq(memberships.tenantId, tenantId), eq(memberships.userId, userId), eq(memberships.status, 'active'))).limit(1),
    );
    if (!m || m.role === 'viewer' || !ownerId) return { ok: false, message: 'You cannot edit this draft.' };
    const scope = await suggestionScope(tenantId, { userId, role: m.role });
    if (scope.userIds !== null && !scope.userIds.includes(ownerId)) return { ok: false, message: 'You cannot edit this draft.' };
  }

  const saved = await tenantTransaction((tx) =>
    tx
      .update(aiSuggestions)
      .set({ editedPayload: applyEdits(row, parsed.edits) })
      .where(and(eq(aiSuggestions.id, row.id), eq(aiSuggestions.tenantId, tenantId), eq(aiSuggestions.status, 'pending')))
      .returning({ id: aiSuggestions.id }),
  );
  return saved.length ? { ok: true } : { ok: false, message: 'Draft was already decided.' };
}
