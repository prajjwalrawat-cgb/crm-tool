import 'server-only';

import { and, eq, sql } from 'drizzle-orm';

import {
  aiSuggestions,
  type SuggestionEntityType,
  type SuggestionField,
  type SuggestionType,
  type SuggestionValue,
} from '@/db/schema';
import { recordActivity } from '@/lib/activity/recorder';
import { insertSuggestion } from '@/lib/ai/suggestions/service';
import { runWithSystemContext, tenantTransaction } from '@/lib/db-context';
import { captureError } from '@/lib/observability';

import { applyAgentFieldFill } from '../vedaa/appliers';
import { VEDAA_ACTOR, type AgentKey } from './constants';

type Tx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];

export type Evidence = { event_id?: string; event_type?: string; quote?: string; source_url?: string };

export type CreateSuggestionInput = {
  tenantId: string;
  agent: AgentKey;
  runId: string;
  type: SuggestionType;
  entityType: SuggestionEntityType;
  entityId: string;
  field?: SuggestionField;
  current?: SuggestionValue;
  value?: SuggestionValue;
  payload?: Record<string, unknown>;
  evidence: Evidence[];
  evidenceQuote?: string;
  confidence: number;
};

/**
 * The one way an agent writes a review-queue row. No evidence, no
 * field_update. Returns the id, or null when an identical pending suggestion
 * (same entity, field or type, value or payload) already exists.
 */
export async function createSuggestion(tx: Tx, s: CreateSuggestionInput): Promise<string | null> {
  if (s.type === 'field_update' && s.evidence.length === 0) throw new Error('field_update suggestion needs evidence');
  if (s.type === 'field_update' && !s.field) throw new Error('field_update suggestion needs a field');

  const same = s.field
    ? and(eq(aiSuggestions.field, s.field), sql`${aiSuggestions.suggestedValue} IS NOT DISTINCT FROM ${JSON.stringify(s.value ?? null)}::jsonb`)
    : and(
        eq(aiSuggestions.suggestionType, s.type),
        sql`${aiSuggestions.payload} IS NOT DISTINCT FROM ${s.payload === undefined ? null : JSON.stringify(s.payload)}::jsonb`,
      );
  const dup = await tx
    .select({ id: aiSuggestions.id })
    .from(aiSuggestions)
    .where(and(eq(aiSuggestions.tenantId, s.tenantId), eq(aiSuggestions.entityId, s.entityId), eq(aiSuggestions.status, 'pending'), same))
    .limit(1);
  if (dup.length) return null;

  const quote =
    s.evidenceQuote ?? s.evidence.find((e) => e.quote)?.quote ?? s.evidence.find((e) => e.source_url)?.source_url ?? null;
  return await insertSuggestion(
    tx,
    { tenantId: s.tenantId, sourceType: 'agent', sourceId: s.runId, model: `agent:${s.agent}` },
    {
      entityType: s.entityType,
      entityId: s.entityId,
      field: s.field ?? null,
      current: s.current ?? null,
      value: s.value ?? null,
      evidenceQuote: quote,
      confidence: s.confidence,
      agentKey: s.agent,
      suggestionType: s.type,
      payload: s.payload,
      evidence: s.evidence,
      agentRunId: s.runId,
    },
  );
}

/**
 * Vedaa's single exception to "agents propose, people approve": an EMPTY
 * field is filled when confidence >= minConfidence (0.8). The live value is
 * re-read under a row lock; the fill, the suggestion's acceptance and the
 * activity entry commit together.
 */
export async function autofillIfEmpty(args: {
  tenantId: string;
  suggestionId: string;
  minConfidence?: number;
}): Promise<'applied' | 'not_empty' | 'low_confidence' | 'failed'> {
  const min = args.minConfidence ?? 0.8;
  try {
    return await runWithSystemContext(args.tenantId, () =>
      tenantTransaction(async (tx) => {
        const [s] = await tx
          .select()
          .from(aiSuggestions)
          .where(and(eq(aiSuggestions.id, args.suggestionId), eq(aiSuggestions.tenantId, args.tenantId), eq(aiSuggestions.status, 'pending')));
        if (!s || !s.field || s.suggestedValue === null || typeof s.suggestedValue === 'object') return 'failed' as const;
        if (s.confidence < min) return 'low_confidence' as const;
        const value = String(s.suggestedValue).trim();
        if (!value) return 'failed' as const;
        const r = await applyAgentFieldFill(tx, { tenantId: args.tenantId, entityType: s.entityType, entityId: s.entityId, field: s.field, value });
        if (r === 'not_empty') return 'not_empty' as const;
        if (r !== 'applied') return 'failed' as const;
        await tx
          .update(aiSuggestions)
          .set({ status: 'accepted', decidedBy: VEDAA_ACTOR, decidedAt: new Date(), decisionNote: 'Auto-filled an empty field', appliedValue: value })
          .where(eq(aiSuggestions.id, s.id));
        const sourceUrl = (s.evidence as Evidence[]).find((e) => e.source_url)?.source_url ?? null;
        await recordActivity(tx, {
          tenantId: args.tenantId,
          actorUserId: VEDAA_ACTOR,
          entityType: s.entityType === 'company' || s.entityType === 'prospect' || s.entityType === 'contact' ? s.entityType : 'deal',
          entityId: s.entityId,
          action: 'agent_autofilled',
          metadata: { aiOriginated: true, field: s.field, source_url: sourceUrl, suggestionId: s.id, confidence: s.confidence, value },
        });
        return 'applied' as const;
      }),
    );
  } catch (err) {
    captureError(err, { category: 'ai.teammates.autofill', retryable: false, fields: { suggestionId: args.suggestionId } });
    return 'failed';
  }
}
