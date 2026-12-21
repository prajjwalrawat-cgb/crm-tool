import 'server-only';

import { and, eq, gte, sql } from 'drizzle-orm';

import { agentRuns } from '@/db/schema/ai-teammates';
import { tenantTransaction } from '@/lib/db-context';

import { MODEL_PRICES, WEB_SEARCH_USD_PER_USE } from './constants';
import { getWorkspaceCostCapUsd } from './settings';

export type CostUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  webSearchUses: number;
};

/** Exact id, else the longest known id that is a prefix (dated ids), else Sonnet. */
function priceFor(model: string) {
  const exact = MODEL_PRICES[model];
  if (exact) return exact;
  const key = Object.keys(MODEL_PRICES)
    .filter((k) => model.startsWith(k))
    .sort((a, b) => b.length - a.length)[0];
  return MODEL_PRICES[key ?? 'claude-sonnet-5-5']!;
}

/** USD for one call, rounded to 6 decimals. Unknown models are priced as Sonnet. */
export function costUsd(model: string, u: CostUsage): number {
  const p = priceFor(model);
  const usd =
    (u.inputTokens * p.in + u.outputTokens * p.out + u.cacheReadTokens * p.cacheRead + u.cacheWriteTokens * p.in * 1.25) / 1e6 +
    u.webSearchUses * WEB_SEARCH_USD_PER_USE;
  return Math.round(usd * 1e6) / 1e6;
}

/** Sum of today's (UTC day) agent_runs.cost_usd for the tenant. */
export async function spendTodayUsd(tenantId: string): Promise<number> {
  const rows = await tenantTransaction((tx) =>
    tx
      .select({ total: sql<string>`coalesce(sum(${agentRuns.costUsd}), 0)` })
      .from(agentRuns)
      .where(and(eq(agentRuns.tenantId, tenantId), gte(agentRuns.createdAt, sql`date_trunc('day', now() at time zone 'UTC') at time zone 'UTC'`))),
  );
  return Number(rows[0]?.total ?? 0);
}

export async function checkCap(
  tenantId: string,
  estimateUsd: number,
): Promise<{ ok: true } | { ok: false; spent: number; cap: number }> {
  const [spent, cap] = await Promise.all([spendTodayUsd(tenantId), getWorkspaceCostCapUsd(tenantId)]);
  return spent + estimateUsd > cap ? { ok: false, spent, cap } : { ok: true };
}
