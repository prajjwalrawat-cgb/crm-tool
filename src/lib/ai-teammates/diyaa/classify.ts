import 'server-only';

import { and, asc, eq, isNull, sql } from 'drizzle-orm';

import { contacts, deals, emailClassifications, emailMessages } from '@/db/schema';
import type { ReplyLabel } from '@/db/schema/diyaa';
import { recordActivity } from '@/lib/activity/recorder';
import { runWithSystemContext, tenantTransaction } from '@/lib/db-context';
import { getMessageBodyText } from '@/lib/email/gmail/client';
import { getAccessToken, getConnection } from '@/lib/email/gmail/connections';
import { refreshForUser } from '@/lib/focus/generate';
import { captureError } from '@/lib/observability';

import { DIYAA_ACTOR, fastModel } from '../core/constants';
import { checkCap } from '../core/cost';
import { callStructured, type LlmCreate, type LlmUsage } from '../core/llm';
import { loadPrompt } from '../core/prompts';
import { claimRun, contentHash, finishRun, idempotencyKey } from '../core/runs';
import { agentActive } from '../core/settings';
import { createSuggestion } from '../core/suggestions';
import { firstTouchActive, releaseKey, runDiyaaDraft, type DraftDeps } from './draft';
import { dealIsOpen } from './recipients';
import { ClassifyOutputSchema } from './schema';
import { addSuppression, normaliseEmail } from './suppressions';

/**
 * Diyaa's reply sorting: gate -> load the inbound email -> claim -> fetch the
 * body at run time (snippet on failure) -> cost cap -> one Haiku call -> store
 * the label -> act on it -> finish.
 *
 * With reply sorting off but first touch on, only the free keyword check for
 * an unsubscribe runs (no Claude call, no draft): a first-touch recipient who
 * replies "unsubscribe" must still be listed.
 *
 * PRIVACY: the fetched body lives only in local variables and the Claude
 * request and, for a reply draft, the draft's prompt (in memory). It is never
 * written to the DB, logged or put in an error; a fetch failure is recorded as
 * `fetch_failed: <error class>` only.
 */

/** Below this the label is treated as `other`. */
export const MIN_CLASSIFY_CONFIDENCE = 0.6;
/** Pre-call estimate for the cost cap: one short Haiku call, rounded up. */
const COST_ESTIMATE_USD = 0.01;
const OOO_FALLBACK_DAYS = 7;
/** Confidence stored for a keyword-detected unsubscribe (no model call was made). */
export const KEYWORD_CONFIDENCE = 1;
const UNSUBSCRIBE_PATTERNS = [
  /\bunsubscribe\b/,
  /\bremove me from\b/,
  /\btake me off\b/,
  /\bstop (emailing|e-mailing|mailing|sending|contacting)\b/,
  /\b(do not|don't|dont|never) (email|e-mail|mail|contact|message) me\b/,
  /\bopt(-| )?out\b/,
];

/** Deterministic, case-insensitive unsubscribe check, used when the cost cap blocks the Claude call. */
export function looksLikeUnsubscribe(text: string): boolean {
  const t = text.toLowerCase().replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ');
  return UNSUBSCRIBE_PATTERNS.some((re) => re.test(t));
}
const DRAFT_LABELS = new Set<ReplyLabel>(['interested', 'meeting_request', 'not_now', 'objection', 'wrong_person']);
const HOT_LABELS = new Set<ReplyLabel>(['interested', 'meeting_request']);

export type ClassifyDeps = {
  create?: LlmCreate;
  fetchBody?: (tenantId: string, actorUserId: string, providerMessageId: string) => Promise<string>;
  /** Clock for the out-of-office due date. */
  now?: () => Date;
};

export type ClassifyInput = {
  tenantId: string;
  emailId: string;
  entityType: 'deal' | 'contact';
  entityId: string;
  needsReview: boolean;
  deps?: ClassifyDeps & { draft?: DraftDeps };
};

export type ClassifyAction = 'suppressed' | 'ooo_task' | 'draft' | 'none';

export type ClassifyResult = {
  status: 'succeeded' | 'skipped' | 'failed';
  label?: ReplyLabel;
  action?: ClassifyAction;
  reason?: string;
  /** On `failed`: a later retry may succeed (the workflow throws so Inngest retries). */
  retryable?: boolean;
};

class NoGmailConnection extends Error {}

async function defaultFetchBody(tenantId: string, actorUserId: string, providerMessageId: string): Promise<string> {
  const conn = await getConnection(tenantId, actorUserId);
  if (!conn) throw new NoGmailConnection('no Gmail connection for the mailbox owner');
  return getMessageBodyText(await getAccessToken(conn), providerMessageId);
}

export async function runClassifyReply(input: ClassifyInput): Promise<ClassifyResult> {
  return runWithSystemContext(input.tenantId, () => classify(input));
}

const errorClass = (err: unknown) => (err instanceof Error ? err.constructor.name || 'Error' : typeof err);
/** The reply text as a data block; a literal closing tag in it cannot end the block early. */
const emailBlock = (text: string) => `<email>\n${text.replace(/<\/email>/gi, '&lt;/email>')}\n</email>`;
/** "Name <a@b.com>" or "a@b.com" -> "a@b.com", or null. */
function senderAddress(sender: string | null): string | null {
  const raw = /<([^>]+)>/.exec(sender ?? '')?.[1] ?? sender ?? '';
  const e = normaliseEmail(raw);
  return e.includes('@') ? e : null;
}
const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (day: string, n: number) => isoDay(new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000));

/** return_date + 1 day; with no date (or one already past), today + 7. */
export function oooDueDate(returnDate: string | null, now: Date): string {
  const today = isoDay(now);
  const due = returnDate ? addDays(returnDate, 1) : null;
  return due && due > today ? due : addDays(today, OOO_FALLBACK_DAYS);
}

async function classify(input: ClassifyInput): Promise<ClassifyResult> {
  const { tenantId, emailId, entityType, entityId, deps = {} } = input;
  const skip = (reason: string): ClassifyResult => ({ status: 'skipped', reason });

  // 1. Gate: classification rides on the follow-up skill's email trigger. Without it, an
  // active first touch still gets the free keyword unsubscribe check.
  let keywordOnly = false;
  if (!(await agentActive(tenantId, 'diyaa', 'followup_draft', 'email_received')).ok) {
    if (!(await firstTouchActive(tenantId))) return skip('ai_off');
    keywordOnly = true;
  }

  // 2. The inbound email.
  const [mail] = await tenantTransaction((tx) =>
    tx
      .select({ direction: emailMessages.direction, sender: emailMessages.sender, snippet: emailMessages.textBody, actorUserId: emailMessages.actorUserId, providerMessageId: emailMessages.providerMessageId })
      .from(emailMessages)
      .where(and(eq(emailMessages.tenantId, tenantId), eq(emailMessages.id, emailId)))
      .limit(1),
  );
  if (!mail) return skip('not_found');
  if (mail.direction !== 'inbound') return skip('not_inbound');

  // 3. Claim: one classification per email.
  const prompt = loadPrompt('diyaa/prompts/classify.md');
  const key = idempotencyKey('diyaa', 'classify_reply', emailId, contentHash([emailId]));
  const claimed = await claimRun({ tenantId, agent: 'diyaa', skill: 'classify_reply', trigger: 'email_received', entityType, entityId, key });
  if (!claimed.claimed) return skip(`already_ran:${claimed.status}`);
  const runId = claimed.runId;

  let usage: LlmUsage | undefined;
  /** The fetched body, kept only for the reply draft's prompt; never stored. */
  let inboundBody = '';
  let fetchError: string | undefined;
  const store = (label: ReplyLabel, confidence: number, bodySource: 'gmail' | 'snippet') => {
    const row = { entityType, entityId, label, confidence, bodySource, runId };
    return tenantTransaction((tx) =>
      tx
        .insert(emailClassifications)
        .values({ tenantId, emailId, ...row })
        .onConflictDoUpdate({ target: [emailClassifications.tenantId, emailClassifications.emailId], set: row }),
    );
  };
  try {
    // 4. Body at run time; the stored snippet when that fails or is empty.
    let text = '';
    let bodySource: 'gmail' | 'snippet' = 'snippet';
    if (mail.providerMessageId) {
      try {
        text = (await (deps.fetchBody ?? defaultFetchBody)(tenantId, mail.actorUserId, mail.providerMessageId)).trim();
        if (text) bodySource = 'gmail';
      } catch (err) {
        fetchError = `fetch_failed: ${errorClass(err)}`;
      }
    }
    if (bodySource === 'snippet') text = (mail.snippet ?? '').trim();

    // 5. Cost cap, or reply sorting off (first touch only). Either way no Claude call is made, but an
    // unsubscribe is honoured now by a free keyword check. A run that did nothing gives up its key
    // so the email can be classified later.
    const capped = !keywordOnly && !(await checkCap(tenantId, COST_ESTIMATE_USD)).ok;
    if (keywordOnly || capped) {
      const unsubscribe = looksLikeUnsubscribe(text);
      text = '';
      let action: ClassifyAction | undefined;
      if (unsubscribe) {
        await store('unsubscribe', KEYWORD_CONFIDENCE, bodySource);
        action = (await listUnsubscribe(input, mail.sender)).action;
      }
      const reason = capped ? 'cost_cap' : 'ai_off';
      if (keywordOnly && unsubscribe) {
        await finishRun(tenantId, runId, { status: 'succeeded', error: fetchError, promptVersion: prompt.version });
        return { status: 'succeeded', label: 'unsubscribe', ...(action && { action }) };
      }
      await finishRun(tenantId, runId, { status: 'skipped', skipReason: reason, error: fetchError, promptVersion: prompt.version });
      await releaseKey(tenantId, runId, key);
      return { status: 'skipped', reason, ...(action && { label: 'unsubscribe' as const, action }) };
    }

    // 6. One Haiku call.
    const res = await callStructured({ model: fastModel(), system: prompt.text, user: emailBlock(text), schema: ClassifyOutputSchema, maxTokens: 1_000, effort: 'low', create: deps.create });
    if (bodySource === 'gmail') inboundBody = text;
    text = '';
    usage = res.usage;
    if (!res.ok) {
      await finishRun(tenantId, runId, { status: 'failed', error: `${res.error}: ${res.message}`.slice(0, 1000), usage, promptVersion: prompt.version });
      return { status: 'failed', reason: res.error, retryable: res.retryable };
    }
    const out = res.data;
    // Low confidence means `other`, except unsubscribe: listing an address is always the safe side.
    const label: ReplyLabel = out.label === 'unsubscribe' || out.confidence >= MIN_CLASSIFY_CONFIDENCE ? out.label : 'other';

    // 7. Store the label (never the body).
    await store(label, out.confidence, bodySource);

    // 8. Act. A retryable draft failure throws, so the run is marked failed and re-claimed on retry
    // (everything act() does is safe to repeat: the suppression upsert, the OOO suggestion dedup, the keyed draft run).
    const result = await act({ input, label, confidence: out.confidence, returnDate: out.return_date, sender: mail.sender, snippet: mail.snippet ?? '', inboundBody, runId, now: (deps.now ?? (() => new Date()))() });
    inboundBody = '';

    // 9.
    await finishRun(tenantId, runId, { status: 'succeeded', error: fetchError, usage, promptVersion: prompt.version });
    return { status: 'succeeded', label, ...result };
  } catch (err) {
    captureError(err, { category: 'ai-teammates.diyaa.classify', retryable: true, fields: { runId } });
    try {
      await finishRun(tenantId, runId, { status: 'failed', error: `error: ${errorClass(err)}`, usage, promptVersion: prompt.version });
    } catch (finishErr) {
      captureError(finishErr, { category: 'ai-teammates.diyaa.classify.finish', retryable: false, fields: { runId } });
    }
    return { status: 'failed', reason: 'error', retryable: true };
  }
}

/** List the sender on the do-not-email list, with an activity row. */
async function listUnsubscribe(input: ClassifyInput, sender: string | null): Promise<{ action: ClassifyAction; reason?: string }> {
  const { tenantId, emailId, entityType, entityId } = input;
  const email = senderAddress(sender);
  if (!email) return { action: 'none', reason: 'no_sender' };
  await tenantTransaction(async (tx) => {
    const { added } = await addSuppression({ tenantId, email, reason: 'unsubscribe', source: 'reply', sourceRef: emailId, createdBy: DIYAA_ACTOR }, tx);
    await recordActivity(tx, { tenantId, actorUserId: null, entityType, entityId, action: 'agent_unsubscribed', metadata: { actor: DIYAA_ACTOR, emailId, added } });
  });
  return { action: 'suppressed' };
}

async function act(a: {
  input: ClassifyInput;
  label: ReplyLabel;
  confidence: number;
  returnDate: string | null;
  sender: string | null;
  snippet: string;
  inboundBody: string;
  runId: string;
  now: Date;
}): Promise<{ action: ClassifyAction; reason?: string }> {
  const { tenantId, emailId, entityType, entityId, needsReview, deps = {} } = a.input;
  const email = senderAddress(a.sender);

  // Unsubscribe always acts, even on a reply attached to a contact or a guessed deal.
  if (a.label === 'unsubscribe') return listUnsubscribe(a.input, a.sender);

  // Everything else only on a confidently matched, open deal.
  if (entityType !== 'deal' || needsReview) return { action: 'none' };
  const [deal] = await tenantTransaction((tx) =>
    tx
      .select({ stage: deals.stage, deletedAt: deals.deletedAt, ownerId: deals.ownerId })
      .from(deals)
      .where(and(eq(deals.tenantId, tenantId), eq(deals.id, entityId)))
      .limit(1),
  );
  if (!deal || !dealIsOpen(deal)) return { action: 'none' };

  if (a.label === 'ooo') {
    const name = (email && (await contactName(tenantId, email))) || email || 'the contact';
    const id = await tenantTransaction((tx) =>
      createSuggestion(tx, {
        tenantId,
        agent: 'diyaa',
        runId: a.runId,
        type: 'field_update',
        entityType: deal.stage === 'lead' ? 'lead' : 'deal',
        entityId,
        field: 'follow_up_task',
        current: null,
        value: { title: `Follow up with ${name} (back from out-of-office)`.slice(0, 200), due_date: oooDueDate(a.returnDate, a.now) },
        evidence: [{ event_id: `email:${emailId}`, quote: a.snippet }],
        confidence: a.confidence,
      }),
    );
    return { action: 'ooo_task', ...(!id && { reason: 'duplicate' }) };
  }

  if (!DRAFT_LABELS.has(a.label)) return { action: 'none' };
  const draft = await runDiyaaDraft({ tenantId, kind: 'reply', entityType: 'deal', entityId, sourceRef: emailId, classification: { label: a.label, confidence: a.confidence }, inboundBody: a.inboundBody || undefined, deps: deps.draft });
  if (draft.status === 'failed' && draft.retryable) throw new Error(`draft failed (retryable): ${draft.reason ?? 'error'}`);

  if (HOT_LABELS.has(a.label)) {
    await tenantTransaction((tx) =>
      recordActivity(tx, { tenantId, actorUserId: null, entityType: 'deal', entityId, action: 'agent_hot_reply', metadata: { actor: DIYAA_ACTOR, emailId, label: a.label } }),
    );
    if (deal.ownerId) {
      try {
        await refreshForUser(tenantId, deal.ownerId);
      } catch (err) {
        captureError(err, { category: 'ai-teammates.diyaa.classify.focus', retryable: true, fields: { emailId } });
      }
    }
  }
  return { action: 'draft', ...(draft.status !== 'succeeded' && { reason: `draft_${draft.status}:${draft.reason ?? ''}` }) };
}

async function contactName(tenantId: string, email: string): Promise<string | null> {
  const [c] = await tenantTransaction((tx) =>
    tx
      .select({ first: contacts.firstName, last: contacts.lastName })
      .from(contacts)
      .where(and(eq(contacts.tenantId, tenantId), isNull(contacts.deletedAt), sql`lower(btrim(${contacts.email})) = ${email}`))
      .orderBy(asc(contacts.createdAt))
      .limit(1),
  );
  return c ? [c.first, c.last].filter((x) => x && x.trim()).join(' ').trim() || null : null;
}
