import 'server-only';

import { and, asc, eq, isNull, sql } from 'drizzle-orm';

import { companies, contacts, offerings, prospects, type SuggestionField } from '@/db/schema';
import { agentRuns, researchCards, type ResearchEntityType } from '@/db/schema/ai-teammates';
import { recordActivity } from '@/lib/activity/recorder';
import { validateFieldValue } from '@/lib/ai/suggestions/validate';
import { runWithSystemContext, tenantTransaction } from '@/lib/db-context';
import type { WorkflowEvents } from '@/lib/inngest/events';
import { captureError, logger } from '@/lib/observability';

import { fastModel, reasoningModel, VEDAA_ACTOR, type Trigger } from '../core/constants';
import { buildContext, type TimelineEvent } from '../core/context-builder';
import { checkCap } from '../core/cost';
import { bannedClaimHit, isHttpUrl, normaliseUrl, type OfferClaims } from '../core/guardrails';
import { callStructured, type LlmCreate, type LlmUsage } from '../core/llm';
import { loadPrompt } from '../core/prompts';
import { claimRun, contentHash, finishRun, idempotencyKey } from '../core/runs';
import { agentActive, getAgentSettings } from '../core/settings';
import { autofillIfEmpty, createSuggestion } from '../core/suggestions';
import { AnthropicWebSearchProvider } from '../core/tools/anthropic-web';
import { apolloProvider } from '../core/tools/enrichment';
import { toResearchSubject, type ResearchProvider, type ResearchSource, type ResearchSubject } from '../core/tools/types';
import { WebsiteFetchProvider } from '../core/tools/website-fetch';
import { postProcessCard, ResearchCardSchema, type CardField, type ResearchCard } from './schema';

/**
 * Vedaa's research run: public sources + CRM context -> one structured Claude
 * call -> deterministic guardrails -> a versioned research card, review-queue
 * field suggestions (auto-filled only when the workspace opted in and the field
 * is empty) and an `ai/vedaa.card_ready` event.
 *
 * Prompt-injection posture: the system prompt is fixed; sources, CRM context
 * and the subject sit only in the user turn, inside tags whose closing
 * sequences are neutralised in the data (as in prospects/enrich.ts). The
 * model's output is used only after ResearchCardSchema parses and
 * postProcessCard runs; source URLs are checked against what the providers
 * returned, never against the model's own citations. Providers receive only
 * toResearchSubject(...): company name, domain, person name and title.
 */

const COST_ESTIMATE_USD = 0.1;
const PROVIDER_TIMEOUT_MS = 90_000;
const STALE_AFTER_DAYS = 30;
const MAX_SOURCES = 20;
const SOURCE_TEXT_CAP = 4_000;

export type ResearchTarget = { type: ResearchEntityType; id: string };

type SendCardReady = (name: 'ai/vedaa.card_ready', data: WorkflowEvents['ai/vedaa.card_ready']) => Promise<void>;

export type ResearchDeps = {
  create?: LlmCreate;
  providers?: ResearchProvider[];
  now?: () => Date;
  send?: SendCardReady;
};

export type ResearchResult = {
  status: 'succeeded' | 'skipped' | 'failed';
  runId?: string;
  cardId?: string;
  reason?: string;
  retryable?: boolean;
};

/** Fields Vedaa may suggest per research target (controller ruling 2). */
const TARGET_FIELDS: Record<ResearchEntityType, readonly CardField[]> = {
  prospect: ['industry', 'size_band', 'product_fit', 'icp_score'],
  company: ['company_industry', 'company_domain'],
  contact: ['contact_designation'],
};

type Facts = {
  subject: ResearchSubject;
  /** Shown to Claude only, never to providers. */
  label: string;
  current: Partial<Record<CardField, string | number | null>>;
};

async function loadFacts(tenantId: string, target: ResearchTarget): Promise<Facts | null> {
  return tenantTransaction(async (tx) => {
    if (target.type === 'prospect') {
      const [p] = await tx
        .select({
          companyName: prospects.companyName,
          domain: prospects.domain,
          contactName: prospects.contactName,
          contactDesignation: prospects.contactDesignation,
          industry: prospects.industry,
          sizeBand: prospects.sizeBand,
          productFit: prospects.productFitOfferingId,
          icpScore: prospects.icpScore,
        })
        .from(prospects)
        .where(and(eq(prospects.tenantId, tenantId), eq(prospects.id, target.id), isNull(prospects.deletedAt)))
        .limit(1);
      if (!p) return null;
      return {
        subject: toResearchSubject({ companyName: p.companyName, domain: p.domain, personName: p.contactName, personTitle: p.contactDesignation }),
        label: 'prospect',
        current: { industry: p.industry, size_band: p.sizeBand, product_fit: p.productFit, icp_score: p.icpScore },
      };
    }
    if (target.type === 'company') {
      const [c] = await tx
        .select({ name: companies.name, domain: companies.domain, industry: companies.industry })
        .from(companies)
        .where(and(eq(companies.tenantId, tenantId), eq(companies.id, target.id), isNull(companies.deletedAt)))
        .limit(1);
      if (!c) return null;
      return {
        subject: toResearchSubject({ companyName: c.name, domain: c.domain }),
        label: 'company',
        current: { company_industry: c.industry, company_domain: c.domain },
      };
    }
    const [ct] = await tx
      .select({ firstName: contacts.firstName, lastName: contacts.lastName, title: contacts.title, companyName: companies.name, domain: companies.domain })
      .from(contacts)
      .leftJoin(companies, and(eq(companies.id, contacts.companyId), eq(companies.tenantId, contacts.tenantId), isNull(companies.deletedAt)))
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, target.id), isNull(contacts.deletedAt)))
      .limit(1);
    if (!ct) return null;
    const personName = [ct.firstName, ct.lastName].filter(Boolean).join(' ') || null;
    return {
      subject: toResearchSubject({ companyName: ct.companyName ?? '', domain: ct.domain, personName, personTitle: ct.title }),
      label: 'contact',
      current: { contact_designation: ct.title },
    };
  });
}

type OfferRow = {
  id: string;
  name: string;
  oneLiner: string | null;
  targetPersonas: string[];
  painPoints: string[];
  approvedClaims: unknown[];
  bannedClaims: string[];
};

async function loadOfferings(tenantId: string): Promise<OfferRow[]> {
  return tenantTransaction((tx) =>
    tx
      .select({
        id: offerings.id,
        name: offerings.name,
        oneLiner: offerings.oneLiner,
        targetPersonas: offerings.targetPersonas,
        painPoints: offerings.painPoints,
        approvedClaims: offerings.approvedClaims,
        bannedClaims: offerings.bannedClaims,
      })
      .from(offerings)
      .where(and(eq(offerings.tenantId, tenantId), eq(offerings.active, true)))
      .orderBy(asc(offerings.name), asc(offerings.id)),
  );
}

async function latestCardMeta(tenantId: string, target: ResearchTarget): Promise<{ version: number; staleAfter: Date | null } | null> {
  const [row] = await tenantTransaction((tx) =>
    tx
      .select({ version: researchCards.version, staleAfter: researchCards.staleAfter })
      .from(researchCards)
      .where(and(eq(researchCards.tenantId, tenantId), eq(researchCards.entityType, target.type), eq(researchCards.entityId, target.id)))
      .orderBy(sql`${researchCards.version} DESC`)
      .limit(1),
  );
  return row ?? null;
}

// ---------- prompt assembly ----------

/**
 * Data can't close or fake-open a wrapper: `</sources`, `</ sources` and `<sources`
 * (any of our tag names, any case) inside data become `<\/sources` / `<\sources`.
 */
const neutralise = (s: string) =>
  s
    .replace(/<\s*\/\s*(sources|crm_context|subject|offer_library)/gi, '<\\/$1')
    .replace(/<\s*(sources|crm_context|subject|offer_library)/gi, '<\\$1');
const show = (v: string | number | null | undefined) => (v == null || v === '' ? 'unknown' : neutralise(String(v)));
const claimText = (c: unknown): string => (typeof c === 'string' ? c : JSON.stringify(c) ?? '');

/** Stable (sorted by name) so the cached system prefix does not churn. */
function offerLibraryBlock(offers: OfferRow[]): string {
  if (!offers.length) return '<offer_library>\n(no offerings: offer_fit must be an empty list and product_fit must not be suggested)\n</offer_library>';
  const lines = offers.map((o) =>
    [
      `- id: ${o.id} | name: ${neutralise(o.name)}`,
      `  one_liner: ${show(o.oneLiner)}`,
      `  personas: ${o.targetPersonas.length ? neutralise(o.targetPersonas.join('; ')) : 'none'}`,
      `  pain_points: ${o.painPoints.length ? neutralise(o.painPoints.join('; ')) : 'none'}`,
      `  approved_claims: ${o.approvedClaims.length ? neutralise(o.approvedClaims.map(claimText).join('; ')) : 'none'}`,
    ].join('\n'),
  );
  return `Offer library (offer_fit.offer_key and product_fit must be one of these ids):\n<offer_library>\n${lines.join('\n')}\n</offer_library>`;
}

function userTurn(facts: Facts, target: ResearchTarget, sources: ResearchSource[], events: TimelineEvent[]): string {
  const s = facts.subject;
  const fieldLines = TARGET_FIELDS[target.type].map((f) => `- ${f}: current CRM value ${show(facts.current[f])}`);
  const subject = [
    `Record type: ${facts.label}`,
    `Company: ${show(s.companyName)}`,
    `Domain: ${show(s.domain)}`,
    `Person: ${show(s.personName)}`,
    `Person title: ${show(s.personTitle)}`,
    'Fields you may suggest for this record:',
    ...fieldLines,
  ].join('\n');
  const src = sources.length
    ? sources
        .map((x, i) =>
          [`[${i + 1}] url: ${neutralise(x.url)}`, `title: ${show(x.title)}`, `kind: ${x.kind} | fetched: ${neutralise(String(x.fetchedAt ?? '').slice(0, 10))}`, neutralise(x.text.slice(0, SOURCE_TEXT_CAP))].join('\n'),
        )
        .join('\n---\n')
    : '(no public sources were found; field suggestions, signals and hooks are not possible)';
  const crm = events.length ? events.map((e) => `[${e.eventId}] ${e.at.slice(0, 10)} ${neutralise(e.text)}`).join('\n') : '(nothing in the CRM yet)';
  return [
    `<subject>\n${subject}\n</subject>`,
    '',
    `<sources>\n${src}\n</sources>`,
    '',
    `<crm_context>\n${crm}\n</crm_context>`,
    '',
    'Write the Research Card for this subject, following your rules.',
  ].join('\n');
}

// ---------- providers ----------

function defaultProviders(): ResearchProvider[] {
  const list: ResearchProvider[] = [new WebsiteFetchProvider(), new AnthropicWebSearchProvider()];
  const apollo = apolloProvider();
  if (apollo) {
    list.push({
      id: 'apollo',
      async gather(subject) {
        const r = await apollo.enrich(subject);
        return { sources: r ? [r.source] : [] };
      },
    });
  }
  return list;
}

type Gathered = { sources: ResearchSource[]; usage: LlmUsage | null; notes: string[] };

async function gatherAll(providers: ResearchProvider[], subject: ResearchSubject): Promise<Gathered> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), PROVIDER_TIMEOUT_MS);
  try {
    const settled = await Promise.allSettled(providers.map((p) => p.gather(subject, { signal: ac.signal })));
    const byUrl = new Map<string, ResearchSource>();
    const notes: string[] = [];
    const u = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearchUses: 0, latencyMs: 0, costUsd: 0 };
    let model: string | null = null;
    settled.forEach((r, i) => {
      const id = providers[i]!.id;
      if (r.status === 'rejected') {
        notes.push(`${id}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`.slice(0, 300));
        return;
      }
      for (const src of r.value.sources ?? []) {
        // Only http(s) sources are stored or shown to the model (render paths re-check anyway).
        if (!src?.url || !isHttpUrl(src.url)) continue;
        const key = normaliseUrl(src.url);
        const cur = byUrl.get(key);
        if (!cur || (cur.kind !== 'website' && src.kind === 'website')) byUrl.set(key, src);
      }
      const pu = r.value.usage;
      if (pu) {
        u.inputTokens += pu.inputTokens ?? 0;
        u.outputTokens += pu.outputTokens ?? 0;
        u.cacheReadTokens += pu.cacheReadTokens ?? 0;
        u.cacheWriteTokens += pu.cacheWriteTokens ?? 0;
        u.webSearchUses += pu.webSearchUses ?? 0;
        u.latencyMs = Math.max(u.latencyMs, pu.latencyMs ?? 0);
        u.costUsd += pu.costUsd ?? 0;
        model ??= pu.model ?? null;
      }
    });
    const spent = u.costUsd > 0 || u.inputTokens > 0 || u.webSearchUses > 0;
    return {
      sources: [...byUrl.values()].slice(0, MAX_SOURCES),
      usage: spent ? { model: model ?? fastModel(), ...u, costUsd: round6(u.costUsd) } : null,
      notes,
    };
  } finally {
    clearTimeout(timer);
  }
}

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;

function mergeUsage(a: LlmUsage | null, b: LlmUsage | null, latencyMs: number): LlmUsage | undefined {
  if (!a && !b) return undefined;
  const z = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, webSearchUses: 0, costUsd: 0 };
  const x = a ?? { model: '', ...z, latencyMs: 0 };
  const y = b ?? { model: '', ...z, latencyMs: 0 };
  return {
    model: y.model || x.model,
    inputTokens: x.inputTokens + y.inputTokens,
    outputTokens: x.outputTokens + y.outputTokens,
    cacheReadTokens: x.cacheReadTokens + y.cacheReadTokens,
    cacheWriteTokens: x.cacheWriteTokens + y.cacheWriteTokens,
    webSearchUses: x.webSearchUses + y.webSearchUses,
    latencyMs,
    costUsd: round6(x.costUsd + y.costUsd),
  };
}

// ---------- field suggestions ----------

const norm = (v: string | number | null | undefined) => (v == null ? '' : String(v).trim().toLowerCase());

type PlannedSuggestion = {
  field: SuggestionField;
  current: string | number | null;
  value: string | number;
  evidence: Array<{ source_url: string; quote?: string }>;
  confidence: number;
};

/** On-target, valid, different-from-CRM suggestions only. Counts the rest in `dropped`. */
function planSuggestions(card: ResearchCard, facts: Facts, target: ResearchTarget, offeringIds: string[], today: string, dropped: Record<string, number>): PlannedSuggestion[] {
  const allowed = new Set<CardField>(TARGET_FIELDS[target.type]);
  const out: PlannedSuggestion[] = [];
  const seen = new Set<string>();
  dropped.field_suggestions_off_target = 0;
  dropped.field_suggestions_invalid = 0;
  dropped.field_suggestions_unchanged = 0;
  dropped.field_suggestions_duplicate = 0;
  for (const fs of card.field_suggestions) {
    if (!allowed.has(fs.field)) {
      dropped.field_suggestions_off_target++;
      continue;
    }
    const checked = validateFieldValue(fs.field, fs.suggested_value, { today, offeringIds });
    if (!checked.ok || checked.value === null || typeof checked.value === 'object') {
      dropped.field_suggestions_invalid++;
      continue;
    }
    const current = facts.current[fs.field] ?? null;
    if (seen.has(fs.field)) {
      dropped.field_suggestions_duplicate++;
      continue;
    }
    if (norm(current) === norm(checked.value)) {
      dropped.field_suggestions_unchanged++;
      continue;
    }
    seen.add(fs.field);
    const quote = fs.quote?.trim();
    out.push({
      field: fs.field,
      current,
      value: checked.value,
      evidence: [{ source_url: fs.source_url, ...(quote && { quote: quote.slice(0, 500) }) }],
      confidence: fs.confidence ?? card.confidence,
    });
  }
  return out;
}

// ---------- the run ----------

export async function runVedaaResearch(args: { tenantId: string; target: ResearchTarget; trigger: Trigger; nonce?: string; deps?: ResearchDeps }): Promise<ResearchResult> {
  return runWithSystemContext(args.tenantId, () => research(args));
}

async function research({ tenantId, target, trigger, nonce, deps = {} }: { tenantId: string; target: ResearchTarget; trigger: Trigger; nonce?: string; deps?: ResearchDeps }): Promise<ResearchResult> {
  const now = deps.now ?? (() => new Date());
  const t0 = Date.now();

  // 1. Gate.
  const active = await agentActive(tenantId, 'vedaa', 'research', trigger);
  if (!active.ok) return { status: 'skipped', reason: active.reason };

  // 2. Subject facts.
  const facts = await loadFacts(tenantId, target);
  if (!facts) return { status: 'skipped', reason: 'not_found' };
  if (!facts.subject.companyName && !facts.subject.domain) return { status: 'skipped', reason: 'no_subject' };

  // 3. Claim. The key covers the subject and the card generation this run would
  // replace: a fresh latest card counts as its predecessor's generation, so a
  // rerun right after a run is idempotent, while a stale card (or any change in
  // the subject's facts) gets a new key.
  const prompt = loadPrompt('vedaa/prompts/research.md');
  const latest = await latestCardMeta(tenantId, target);
  const startedAt = now();
  const refreshOf = !latest ? 0 : latest.staleAfter && latest.staleAfter > startedAt ? latest.version - 1 : latest.version;
  // A manual request carries its request minute, so a deliberate re-research on unchanged data still runs.
  const hashParts: unknown[] = [target.type, facts.subject, facts.current, refreshOf];
  if (trigger === 'manual' && nonce) hashParts.push(nonce);
  const hash = contentHash(hashParts);
  const key = idempotencyKey('vedaa', 'research', target.id, hash);
  const claim = await claimRun({ tenantId, agent: 'vedaa', skill: 'research', trigger, entityType: target.type, entityId: target.id, key });
  if (!claim.claimed) return { status: 'skipped', runId: claim.runId, reason: `already_ran:${claim.status}` };
  const runId = claim.runId;

  let providerUsage: LlmUsage | null = null;
  try {
    // 4. Cost cap (pre-estimate).
    const cap = await checkCap(tenantId, COST_ESTIMATE_USD);
    if (!cap.ok) {
      await finishRun(tenantId, runId, { status: 'skipped', skipReason: 'cost_cap', promptVersion: prompt.version });
      await releaseKey(tenantId, runId, key);
      return { status: 'skipped', runId, reason: 'cost_cap' };
    }

    // 5 + 6. Public sources (providers see only the subject) and CRM context.
    const [gathered, context, offers] = await Promise.all([
      gatherAll(deps.providers ?? defaultProviders(), facts.subject),
      buildContext(tenantId, target),
      loadOfferings(tenantId),
    ]);
    providerUsage = gathered.usage;
    for (const n of gathered.notes) logger.warn('vedaa research provider failed', { tenantId, runId, note: n });
    const notes = gathered.notes.length ? gathered.notes.join('; ').slice(0, 1000) : undefined;

    if (gathered.sources.length === 0 && context.events.length === 0) {
      // A provider failure is probably transient: fail retryably (claimRun re-claims failed runs).
      if (gathered.notes.length) {
        await finishRun(tenantId, runId, { status: 'failed', error: `no_sources: ${notes ?? ''}`.slice(0, 1000), usage: mergeUsage(providerUsage, null, Date.now() - t0), promptVersion: prompt.version });
        return { status: 'failed', runId, reason: 'no_sources', retryable: true };
      }
      // Genuinely nothing to go on: skip, but free the key so later data or sources can be tried.
      await finishRun(tenantId, runId, { status: 'skipped', skipReason: 'no_sources', usage: mergeUsage(providerUsage, null, Date.now() - t0), promptVersion: prompt.version });
      await releaseKey(tenantId, runId, key);
      return { status: 'skipped', runId, reason: 'no_sources' };
    }

    // The real guard before the Claude call: provider spend so far + the estimate.
    const capBefore = await checkCap(tenantId, (providerUsage?.costUsd ?? 0) + COST_ESTIMATE_USD);
    if (!capBefore.ok) {
      await finishRun(tenantId, runId, { status: 'skipped', skipReason: 'cost_cap', error: notes, usage: mergeUsage(providerUsage, null, Date.now() - t0), promptVersion: prompt.version });
      await releaseKey(tenantId, runId, key);
      return { status: 'skipped', runId, reason: 'cost_cap' };
    }

    // 7. One structured call.
    const result = await callStructured({
      model: reasoningModel(),
      system: prompt.text,
      cacheableBlocks: [offerLibraryBlock(offers)],
      user: userTurn(facts, target, gathered.sources, context.events),
      schema: ResearchCardSchema,
      create: deps.create,
    });
    if (!result.ok) {
      const error = `${result.error}: ${result.message}`.slice(0, 1000);
      await finishRun(tenantId, runId, { status: 'failed', error, usage: mergeUsage(providerUsage, result.usage, Date.now() - t0), promptVersion: prompt.version });
      return { status: 'failed', runId, reason: result.error, retryable: result.retryable };
    }
    const usage = mergeUsage(providerUsage, result.usage, Date.now() - t0);

    // 8. Guardrails. Allowed URLs come from the providers only.
    const offeringIds = offers.map((o) => o.id);
    const post = postProcessCard(result.data, {
      allowedUrls: new Set(gathered.sources.map((x) => x.url)),
      offeringIds: new Set(offeringIds),
      now: startedAt,
    });
    const claims: OfferClaims[] = offers.map((o) => ({ offerKey: o.id, approved: [], banned: o.bannedClaims }));
    const hooks = post.card.personalisation_hooks.filter((h) => bannedClaimHit(h.hook, claims) === null);
    const dropped = { ...post.dropped, hooks_banned: post.card.personalisation_hooks.length - hooks.length };
    const card: ResearchCard = { ...post.card, personalisation_hooks: hooks };
    const planned = planSuggestions(card, facts, target, offeringIds, startedAt.toISOString().slice(0, 10), dropped);

    // 9. Re-check the cap with the real spend. The Claude call is already paid
    // for, so the card is still stored; going over is logged for the admin page.
    const capAfter = await checkCap(tenantId, usage?.costUsd ?? 0);
    if (!capAfter.ok) logger.warn('vedaa research went over the daily cost cap', { tenantId, runId, spent: capAfter.spent, cap: capAfter.cap });

    // 10. Card + suggestions + activity, together.
    const staleAfter = new Date(startedAt.getTime() + STALE_AFTER_DAYS * 86_400_000);
    const storedSources = gathered.sources.map((x) => ({ url: x.url, title: x.title, kind: x.kind, fetchedAt: x.fetchedAt }));
    const { cardId, suggestionIds } = await tenantTransaction(async (tx) => {
      const [v] = await tx
        .select({ next: sql<number>`coalesce(max(${researchCards.version}), 0) + 1` })
        .from(researchCards)
        .where(and(eq(researchCards.tenantId, tenantId), eq(researchCards.entityType, target.type), eq(researchCards.entityId, target.id)));
      const [row] = await tx
        .insert(researchCards)
        .values({
          tenantId,
          entityType: target.type,
          entityId: target.id,
          version: Number(v?.next ?? 1),
          card,
          icpScore: card.icp_score,
          confidence: card.confidence,
          sources: storedSources,
          staleAfter,
          createdByRunId: runId,
        })
        .returning({ id: researchCards.id });
      const ids: string[] = [];
      for (const p of planned) {
        const id = await createSuggestion(tx, {
          tenantId,
          agent: 'vedaa',
          runId,
          type: 'field_update',
          entityType: target.type,
          entityId: target.id,
          field: p.field,
          current: p.current,
          value: p.value,
          evidence: p.evidence,
          confidence: p.confidence,
        });
        if (id) ids.push(id);
      }
      await recordActivity(tx, {
        tenantId,
        actorUserId: VEDAA_ACTOR,
        entityType: target.type,
        entityId: target.id,
        action: 'agent_researched',
        metadata: { signals: card.signals.length, icp: card.icp_score, actor: VEDAA_ACTOR, aiOriginated: true, cardId: row!.id, runId, suggestions: ids.length, dropped },
      });
      return { cardId: row!.id, suggestionIds: ids };
    });

    // 11. Opt-in auto-fill of empty fields (confidence >= 0.8 is checked inside).
    // The step-1 gate is minutes old by now: re-check it right before writing, so
    // turning AI or Vedaa off stops in-flight runs from filling records.
    if (suggestionIds.length) {
      const [gateNow, { settings }] = await Promise.all([agentActive(tenantId, 'vedaa', 'research', trigger), getAgentSettings(tenantId, 'vedaa')]);
      if (gateNow.ok && settings.autofillEmptyFields) {
        for (const id of suggestionIds) await autofillIfEmpty({ tenantId, suggestionId: id });
      }
    }

    // 12 + 13.
    await finishRun(tenantId, runId, { status: 'succeeded', usage, promptVersion: prompt.version, error: notes });
    try {
      await (deps.send ?? defaultSend)('ai/vedaa.card_ready', { tenantId, cardId, entityType: target.type, entityId: target.id });
    } catch (err) {
      // The card is stored and the run is closed: a lost event must not fail it.
      captureError(err, { category: 'ai-teammates.vedaa.card_ready', retryable: false, fields: { runId, cardId } });
    }
    return { status: 'succeeded', runId, cardId };
  } catch (err) {
    captureError(err, { category: 'ai-teammates.vedaa.research', retryable: true, fields: { runId } });
    const error = (err instanceof Error ? err.message : String(err)).slice(0, 1000);
    try {
      await finishRun(tenantId, runId, { status: 'failed', error, usage: mergeUsage(providerUsage, null, Date.now() - t0), promptVersion: prompt.version });
    } catch (finishErr) {
      captureError(finishErr, { category: 'ai-teammates.vedaa.research.finish', retryable: false, fields: { runId } });
    }
    return { status: 'failed', runId, reason: 'error', retryable: true };
  }
}

const defaultSend: SendCardReady = async (name, data) => {
  const { sendWorkflowEvent } = await import('@/lib/inngest/send');
  await sendWorkflowEvent(name, data);
};

/**
 * A cost-cap or no-sources skip must not block the same research later (the cap
 * resets daily; sources appear): the skipped row keeps its audit data but gives
 * up the idempotency key.
 */
async function releaseKey(tenantId: string, runId: string, key: string): Promise<void> {
  await tenantTransaction((tx) =>
    tx
      .update(agentRuns)
      .set({ idempotencyKey: `${key}#skipped:${runId}` })
      .where(and(eq(agentRuns.tenantId, tenantId), eq(agentRuns.id, runId))),
  );
}
