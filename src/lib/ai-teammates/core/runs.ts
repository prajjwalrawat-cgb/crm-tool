import 'server-only';

import { createHash } from 'node:crypto';

import { and, eq, lt, or, sql } from 'drizzle-orm';

import { agentRuns } from '@/db/schema/ai-teammates';
import { recordAiInvocation } from '@/lib/ai/audit';
import { tenantTransaction } from '@/lib/db-context';
import { captureError } from '@/lib/observability';

import { STALE_RUN_MINUTES, type AgentKey, type Skill, type Trigger } from './constants';
import type { LlmUsage } from './llm';

/** JSON with object keys sorted at every level, so equal data hashes equal. */
function stableStringify(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v) ?? 'null';
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(',')}]`;
  const o = v as Record<string, unknown>;
  const keys = Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(o[k])}`).join(',')}}`;
}

/** sha256 of the stable JSON of `parts`, first 16 hex chars. */
export function contentHash(parts: unknown[]): string {
  return createHash('sha256').update(stableStringify(parts)).digest('hex').slice(0, 16);
}

export function idempotencyKey(agent: AgentKey, skill: Skill, entityId: string, hash: string): string {
  return `${agent}:${skill}:${entityId}:${hash}`;
}

export type ClaimArgs = {
  tenantId: string;
  agent: AgentKey;
  skill: Skill;
  trigger: Trigger;
  entityType: string;
  entityId: string;
  key: string;
};

export type ClaimResult = { claimed: true; runId: string } | { claimed: false; runId: string; status: string };

/** SQL: a claim older than STALE_RUN_MINUTES. */
export const staleClaimCutoff = () => sql`now() - make_interval(mins => ${STALE_RUN_MINUTES})`;

/**
 * Claim one run for an idempotency key. Exactly one concurrent caller wins
 * (INSERT ... ON CONFLICT DO NOTHING). A previous attempt that ended `failed`,
 * or one still `running` whose claim is older than STALE_RUN_MINUTES (it
 * crashed or timed out without closing the row), is re-claimed: same row,
 * back to `running` with a fresh claimed_at, in one conditional UPDATE so two
 * claimers cannot both win (the loser re-checks the WHERE against the updated
 * row and matches nothing). Any other existing status means the work is
 * already running or done. Usage columns are kept: finishRun adds each
 * attempt's spend to them. Call inside a tenant context.
 */
export async function claimRun(args: ClaimArgs): Promise<ClaimResult> {
  return tenantTransaction(async (tx) => {
    const inserted = await tx
      .insert(agentRuns)
      .values({
        tenantId: args.tenantId,
        agentKey: args.agent,
        skill: args.skill,
        trigger: args.trigger,
        entityType: args.entityType,
        entityId: args.entityId,
        idempotencyKey: args.key,
        status: 'running',
      })
      .onConflictDoNothing({ target: [agentRuns.tenantId, agentRuns.idempotencyKey] })
      .returning({ id: agentRuns.id });
    if (inserted[0]) return { claimed: true as const, runId: inserted[0].id };

    // Compare-and-set: only one caller can flip failed (or stale running) -> running.
    const retried = await tx
      .update(agentRuns)
      .set({ status: 'running', error: null, skipReason: null, finishedAt: null, trigger: args.trigger, claimedAt: sql`now()` })
      .where(
        and(
          eq(agentRuns.tenantId, args.tenantId),
          eq(agentRuns.idempotencyKey, args.key),
          or(eq(agentRuns.status, 'failed'), and(eq(agentRuns.status, 'running'), lt(agentRuns.claimedAt, staleClaimCutoff()))),
        ),
      )
      .returning({ id: agentRuns.id });
    if (retried[0]) return { claimed: true as const, runId: retried[0].id };

    const [existing] = await tx
      .select({ id: agentRuns.id, status: agentRuns.status })
      .from(agentRuns)
      .where(and(eq(agentRuns.tenantId, args.tenantId), eq(agentRuns.idempotencyKey, args.key)));
    if (!existing) throw new Error('claimRun: conflicting run vanished');
    return { claimed: false as const, runId: existing.id, status: existing.status };
  });
}

export type FinishPatch = {
  status: 'succeeded' | 'failed' | 'skipped';
  skipReason?: string;
  error?: string;
  usage?: LlmUsage;
  promptVersion?: string;
};

/**
 * Close a run. Writes usage and prompt version to agent_runs and, when a Claude
 * call was made (usage given), one `agent` row in ai_invocations. Tokens, web
 * searches and cost are ADDED to the row, so a re-claimed run keeps every
 * attempt's spend and the daily cap (sum of cost_usd) sees all of it; model and
 * latency describe the latest attempt. The audit write never fails the run.
 * Call inside a tenant context.
 */
export async function finishRun(tenantId: string, runId: string, patch: FinishPatch): Promise<void> {
  const u = patch.usage;
  const [row] = await tenantTransaction((tx) =>
    tx
      .update(agentRuns)
      .set({
        status: patch.status,
        skipReason: patch.skipReason ?? null,
        error: patch.error ?? null,
        promptVersion: patch.promptVersion ?? null,
        finishedAt: new Date(),
        ...(u
          ? {
              model: u.model,
              inputTokens: sql`${agentRuns.inputTokens} + ${u.inputTokens}`,
              outputTokens: sql`${agentRuns.outputTokens} + ${u.outputTokens}`,
              cacheReadTokens: sql`${agentRuns.cacheReadTokens} + ${u.cacheReadTokens}`,
              webSearchUses: sql`${agentRuns.webSearchUses} + ${u.webSearchUses}`,
              costUsd: sql`${agentRuns.costUsd} + ${u.costUsd.toFixed(6)}::numeric`,
              latencyMs: u.latencyMs,
            }
          : {}),
      })
      .where(and(eq(agentRuns.tenantId, tenantId), eq(agentRuns.id, runId)))
      .returning({ agent: agentRuns.agentKey, skill: agentRuns.skill }),
  );
  if (!u || !row) return;

  await recordAiInvocation({
    tenantId,
    actorUserId: null,
    kind: 'agent',
    model: u.model,
    promptTokens: u.inputTokens,
    completionTokens: u.outputTokens,
    totalTokens: u.inputTokens + u.outputTokens,
    latencyMs: u.latencyMs,
    status: patch.status === 'succeeded' ? 'success' : patch.status === 'skipped' ? 'skipped' : 'error',
    error: patch.error ?? null,
    metadata: { agentRunId: runId, agent: row.agent, skill: row.skill, status: patch.status },
  }).catch((err) => captureError(err, { category: 'ai-teammates.run.audit', retryable: false }));
}
