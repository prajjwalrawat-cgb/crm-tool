import 'server-only';

import { and, eq, sql } from 'drizzle-orm';

import { aiSuggestions } from '@/db/schema';
import { agentRuns } from '@/db/schema/ai-teammates';
import type { ReplyLabel } from '@/db/schema/diyaa';
import { recordActivity } from '@/lib/activity/recorder';
import { runWithSystemContext, tenantTransaction } from '@/lib/db-context';
import { captureError } from '@/lib/observability';

import { DIYAA_ACTOR, reasoningModel, type Skill, type Trigger } from '../core/constants';
import { checkCap } from '../core/cost';
import { hookReusedRecently } from '../core/guardrails';
import { callStructured, type LlmCreate, type LlmUsage } from '../core/llm';
import { loadPrompt } from '../core/prompts';
import { claimRun, contentHash, finishRun, idempotencyKey } from '../core/runs';
import { agentActive, getAgentSettings } from '../core/settings';
import { createSuggestion, type Evidence } from '../core/suggestions';
import { checkDraft, type CheckDraftResult } from './check-draft';
import { loadDraftContext } from './draft-context';
import { resolveRecipient, type Recipient } from './recipients';
import { DraftOutputSchema, type DraftKind, type DraftOutput, type DraftPayload } from './schema';
import { isSuppressed, normaliseEmail } from './suppressions';
import { signUnsubscribeToken, unsubscribeBaseOk } from './unsubscribe-token';

/**
 * Diyaa's draft run: gate -> recipient -> do-not-email check -> claim -> cost
 * cap -> context -> one Sonnet call (+ one corrective retry) -> deterministic
 * checks -> hook reuse -> do-not-email re-check -> supersede + suggestion +
 * activity in one transaction -> finish. A human reviews every draft; nothing
 * is sent here.
 */

/** Pre-call estimate for the cost cap: one Sonnet draft call, generously rounded up. */
const COST_ESTIMATE_USD = 0.05;
const HOOK_REUSE_DAYS = 30;

const SKILL: Record<DraftKind, Skill> = { post_call: 'followup_draft', reply: 'followup_draft', idle: 'followup_draft', first_touch: 'outreach_draft' };
const TRIGGER: Record<DraftKind, Trigger> = { post_call: 'call_transcribed', reply: 'email_received', idle: 'deal_idle', first_touch: 'lead_created' };

export type DraftRequest = {
  tenantId: string;
  kind: DraftKind;
  entityType: 'deal' | 'prospect';
  entityId: string;
  /** The callId (post_call), inbound emailId (reply), cardId (first_touch) or the deal's last activity ISO time (idle). */
  sourceRef: string | null;
};

export type DraftDeps = { create?: LlmCreate; now?: () => Date };

export type DraftSkipReason =
  | 'ai_off'
  | 'no_recipient'
  | 'suppressed'
  | 'deal_closed'
  | 'cost_cap'
  | 'unsourced_claims'
  | 'banned_claim'
  | 'hook_reused'
  | 'no_unsubscribe_secret'
  | 'no_unsubscribe_base_url'
  | 'first_touch_off'
  | 'not_found';

export type DraftResult = {
  status: 'succeeded' | 'skipped' | 'failed';
  runId?: string;
  suggestionId?: string;
  reason?: string;
  retryable?: boolean;
};

type DraftArgs = DraftRequest & {
  classification?: { label: ReplyLabel; confidence: number };
  /** Reply drafts only: the inbound email's fetched text. In-memory; goes into the prompt and nowhere else. */
  inboundBody?: string;
  deps?: DraftDeps;
};

/** First-touch drafting is on: the outreach skill's lead trigger and the first-touch switch. */
export async function firstTouchActive(tenantId: string): Promise<boolean> {
  if (!(await agentActive(tenantId, 'diyaa', 'outreach_draft', 'lead_created')).ok) return false;
  const { settings } = await getAgentSettings(tenantId, 'diyaa');
  return !!settings.firstTouchEnabled;
}

export async function runDiyaaDraft(req: DraftArgs): Promise<DraftResult> {
  return runWithSystemContext(req.tenantId, () => draft(req));
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
function addUsage(a: LlmUsage | undefined, b: LlmUsage): LlmUsage {
  if (!a) return b;
  return {
    model: b.model || a.model,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    webSearchUses: a.webSearchUses + b.webSearchUses,
    latencyMs: a.latencyMs + b.latencyMs,
    costUsd: round6(a.costUsd + b.costUsd),
  };
}

const reSubject = (s: string) => (/^\s*re:/i.test(s) ? s.trim() : `Re: ${s.trim()}`).slice(0, 150);
const uniq = (xs: Array<string | undefined>) => [...new Set(xs.filter((x): x is string => !!x))];

async function draft(args: DraftArgs): Promise<DraftResult> {
  const { tenantId, kind, entityType, entityId, sourceRef, classification, deps = {} } = args;
  const now = deps.now ?? (() => new Date());
  const skill = SKILL[kind];
  const trigger = TRIGGER[kind];
  const skip = (reason: DraftSkipReason, runId?: string): DraftResult => ({ status: 'skipped', reason, ...(runId && { runId }) });

  // 1. Gate.
  const active = await agentActive(tenantId, 'diyaa', skill, trigger);
  if (!active.ok) return skip('ai_off');
  if (kind === 'first_touch') {
    const { settings } = await getAgentSettings(tenantId, 'diyaa');
    if (!settings.firstTouchEnabled) return skip('first_touch_off');
    // The real token is signed at send time; this only proves a secret is configured.
    if (!signUnsubscribeToken({ tenantId, email: 'gate@check.invalid' })) return skip('no_unsubscribe_secret');
    if (!unsubscribeBaseOk()) return skip('no_unsubscribe_base_url');
  }

  const prompt = loadPrompt('diyaa/prompts/draft.md');
  const keyFor = (hashParts: unknown[]) => idempotencyKey('diyaa', skill, entityId, contentHash(hashParts));
  const claim = (key: string) => claimRun({ tenantId, agent: 'diyaa', skill, trigger, entityType, entityId, key });
  /** A skip before the main claim is still recorded once per request and reason (no Claude call was made). */
  const skipWithRun = async (reason: DraftSkipReason): Promise<DraftResult> => {
    const c = await claim(keyFor([kind, sourceRef, `skip:${reason}`]));
    if (c.claimed) await finishRun(tenantId, c.runId, { status: 'skipped', skipReason: reason, promptVersion: prompt.version });
    return skip(reason, c.runId);
  };

  // 2. Recipient, then the do-not-email list.
  const resolved = await tenantTransaction((tx) => resolveRecipient(tx, { tenantId, kind, entityType, entityId, sourceRef }));
  if ('skip' in resolved) return skipWithRun(resolved.skip);
  const r: Recipient = resolved;
  if ((await isSuppressed(tenantId, r.email)).suppressed) return skipWithRun('suppressed');

  // 3. Claim.
  const key = keyFor([kind, sourceRef, r.email]);
  const claimed = await claim(key);
  if (!claimed.claimed) return { status: 'skipped', runId: claimed.runId, reason: `already_ran:${claimed.status}` };
  const runId = claimed.runId;

  let usage: LlmUsage | undefined;
  const finishSkip = async (reason: DraftSkipReason, error?: string): Promise<DraftResult> => {
    await finishRun(tenantId, runId, { status: 'skipped', skipReason: reason, error: error?.slice(0, 1000), usage, promptVersion: prompt.version });
    return skip(reason, runId);
  };

  try {
    // 4. Cost cap. A capped run gives up its key so the same draft can run tomorrow.
    const cap = await checkCap(tenantId, COST_ESTIMATE_USD);
    if (!cap.ok) {
      await finishSkip('cost_cap');
      await releaseKey(tenantId, runId, key);
      return skip('cost_cap', runId);
    }

    // 5. Context, research card, offerings, sender.
    const ctx = await loadDraftContext({ tenantId, kind, entityType, entityId, sourceRef, recipient: r, classification, inboundBody: args.inboundBody, now: now() });
    const checkCtx = { kind, allowedEventIds: ctx.allowedEventIds, allowedUrls: ctx.allowedUrls, offers: ctx.offers, today: ctx.today };

    // 6. One call; on a soft failure, one more with the errors fed back.
    const call = async (user: string) => {
      const res = await callStructured({ model: reasoningModel(), system: prompt.text, cacheableBlocks: [ctx.offerBlock], user, schema: DraftOutputSchema, create: deps.create });
      usage = addUsage(usage, res.usage);
      return res;
    };
    let out: DraftOutput | null = null;
    let verdict: CheckDraftResult = { ok: true };
    for (let attempt = 0; attempt < 2; attempt++) {
      const user = attempt === 0 || verdict.ok ? ctx.user : `${ctx.user}\n\nYour previous draft failed these checks:\n${verdict.errors.map((e) => `- ${e}`).join('\n')}\nWrite the draft again and fix every one.`;
      const res = await call(user);
      if (!res.ok) {
        await finishRun(tenantId, runId, { status: 'failed', error: `${res.error}: ${res.message}`.slice(0, 1000), usage, promptVersion: prompt.version });
        return { status: 'failed', runId, reason: res.error, retryable: res.retryable };
      }
      verdict = checkDraft(res.data, checkCtx);
      if (verdict.ok) {
        out = res.data;
        break;
      }
      if (verdict.hard) return finishSkip('banned_claim', verdict.errors.join('; '));
    }
    if (!out) return finishSkip('unsourced_claims', verdict.ok ? undefined : verdict.errors.join('; '));

    // 7. Hook reuse.
    if (out.hook && (await hookReusedRecently(tenantId, r.companyId, r.contactId, out.hook, HOOK_REUSE_DAYS, { recipientEmail: r.email, prospectId: r.prospectId }))) {
      return finishSkip('hook_reused');
    }

    // 8. The address may have been listed while Claude was writing.
    if ((await isSuppressed(tenantId, r.email)).suppressed) return finishSkip('suppressed');

    // 9. Supersede + suggestion + activity, together.
    const payload: DraftPayload = {
      channel: 'email',
      kind,
      to: { contactId: r.contactId, email: r.email, name: r.name },
      contactId: r.contactId,
      companyId: r.companyId,
      prospectId: r.prospectId,
      dealId: r.dealId,
      subject: kind === 'reply' && r.replySubject?.trim() ? reSubject(r.replySubject) : out.subject,
      body: out.body,
      reasoning: out.reasoning,
      cited_event_ids: uniq(out.claims.map((c) => c.event_id)),
      cited_source_urls: uniq(out.claims.map((c) => c.source_url)),
      cta: out.cta,
      next_step: out.next_step,
      confidence: out.confidence,
      hook: out.hook,
      ...(classification && { classification }),
      ...(kind === 'reply' && sourceRef && { inReplyToEmailId: sourceRef }),
    };
    const evidence: Evidence[] = out.claims.map((c) => ({ ...(c.event_id && { event_id: c.event_id }), ...(c.source_url && { source_url: c.source_url }), quote: c.text }));
    const email = normaliseEmail(r.email);
    const suggestionId = await tenantTransaction(async (tx) => {
      await tx
        .update(aiSuggestions)
        .set({ status: 'superseded', decidedAt: new Date(), decisionNote: 'superseded by a newer draft' })
        .where(
          and(
            eq(aiSuggestions.tenantId, tenantId),
            eq(aiSuggestions.agentKey, 'diyaa'),
            eq(aiSuggestions.suggestionType, 'email_draft'),
            eq(aiSuggestions.status, 'pending'),
            eq(aiSuggestions.entityId, entityId),
            sql`lower(btrim(${aiSuggestions.payload}->'to'->>'email')) = ${email}`,
          ),
        );
      const id = await createSuggestion(tx, {
        tenantId,
        agent: 'diyaa',
        runId,
        type: 'email_draft',
        entityType,
        entityId,
        payload: payload as unknown as Record<string, unknown>,
        evidence,
        confidence: out.confidence,
      });
      if (id) {
        await recordActivity(tx, { tenantId, actorUserId: null, entityType, entityId, action: 'agent_drafted', metadata: { actor: DIYAA_ACTOR, kind, suggestionId: id } });
      }
      return id;
    });

    // 10.
    await finishRun(tenantId, runId, { status: 'succeeded', usage, promptVersion: prompt.version });
    return { status: 'succeeded', runId, ...(suggestionId && { suggestionId }) };
  } catch (err) {
    captureError(err, { category: 'ai-teammates.diyaa.draft', retryable: true, fields: { runId } });
    try {
      await finishRun(tenantId, runId, { status: 'failed', error: (err instanceof Error ? err.message : String(err)).slice(0, 1000), usage, promptVersion: prompt.version });
    } catch (finishErr) {
      captureError(finishErr, { category: 'ai-teammates.diyaa.draft.finish', retryable: false, fields: { runId } });
    }
    return { status: 'failed', runId, reason: 'error', retryable: true };
  }
}

/** Same as vedaa/research.ts: a cost-cap skip keeps its audit row but frees the key. */
export async function releaseKey(tenantId: string, runId: string, key: string): Promise<void> {
  await tenantTransaction((tx) =>
    tx
      .update(agentRuns)
      .set({ idempotencyKey: `${key}#skipped:${runId}` })
      .where(and(eq(agentRuns.tenantId, tenantId), eq(agentRuns.id, runId))),
  );
}
