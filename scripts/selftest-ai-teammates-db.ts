import { config } from 'dotenv';
import { sql } from 'drizzle-orm';

config({ path: '.env.local' });
config();
// .env.local may hold a real key: no test path here may reach Claude.
process.env.ANTHROPIC_API_KEY = '';

/**
 * DB-backed self-test for AI Teammates (0085+). Two throwaway tenants, deleted at the end.
 * Later tasks append named sections (async function sectionX(ctx)) and call them from main().
 *
 *   npx tsx --require ./scripts/_shim-server-only.cjs scripts/selftest-ai-teammates-db.ts
 */

if (!(process.env.DATABASE_URL ?? '').includes(':15434/crm_test')) {
  console.error('refusing to run: DATABASE_URL is not the :15434/crm_test test DB');
  process.exit(1);
}

let passed = 0;
let failed = 0;
function check(name: string, ok: boolean, detail?: unknown) {
  if (ok) {
    passed++;
    console.log(`PASS  ${name}`);
  } else {
    failed++;
    console.log(`FAIL  ${name}${detail === undefined ? '' : ' ' + JSON.stringify(detail)}`);
  }
}

async function throws(fn: () => Promise<unknown>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch {
    return true;
  }
}

/** Shared tenant setup handed to every section. */
type Ctx = {
  A: string;
  B: string;
  inTenant: <T>(tenantId: string, fn: (tx: any) => Promise<T>) => Promise<T>; // eslint-disable-line @typescript-eslint/no-explicit-any
  s: typeof import('../src/db/schema');
  db: typeof import('../src/db/index').db;
};

async function sectionSchema(ctx: Ctx) {
  const { A, B, inTenant, s } = ctx;
  const key = `vedaa:research:e1:${Date.now()}`;
  const mkRun = (idem: string) =>
    inTenant(A, (tx) =>
      tx
        .insert(s.agentRuns)
        .values({ tenantId: A, agentKey: 'vedaa', skill: 'research', trigger: 'manual', idempotencyKey: idem })
        .returning(),
    );

  const [run] = (await mkRun(key)) as Array<{ id: string; status: string }>;
  check('schema: agent_runs defaults', run?.status === 'queued', run);
  check('schema: agent_runs unique idempotency', await throws(() => mkRun(key)));
  check(
    'schema: agent_runs skill CHECK',
    await throws(() =>
      inTenant(A, (tx) =>
        tx.insert(s.agentRuns).values({ tenantId: A, agentKey: 'vedaa', skill: 'bogus' as never, trigger: 'manual', idempotencyKey: `${key}-x` }),
      ),
    ),
  );

  await inTenant(A, (tx) =>
    tx.insert(s.researchCards).values({
      tenantId: A,
      entityType: 'prospect',
      entityId: '00000000-0000-0000-0000-0000000000aa',
      version: 1,
      card: { hello: 'world' },
      createdByRunId: run!.id,
    }),
  );
  const seenByA = await inTenant<unknown[]>(A, (tx) => tx.select().from(s.researchCards));
  const seenByB = await inTenant<unknown[]>(B, (tx) => tx.select().from(s.researchCards));
  check('schema: rls isolates research_cards', seenByA.length === 1 && seenByB.length === 0, { a: seenByA.length, b: seenByB.length });

  const base = {
    tenantId: A,
    entityType: 'deal' as const,
    entityId: '00000000-0000-0000-0000-0000000000bb',
    sourceType: 'agent' as const,
    sourceId: 'src1',
    confidence: 0.9,
    model: 'stub',
  };
  const [old] = (await inTenant(A, (tx) =>
    tx
      .insert(s.aiSuggestions)
      .values({ ...base, field: 'stage', suggestedValue: 'won', evidenceQuote: 'q' })
      .returning(),
  )) as Array<{ suggestionType: string }>;
  check('schema: existing field_update rows still valid', old?.suggestionType === 'field_update', old);

  const draft = await throws(() =>
    inTenant(A, (tx) =>
      tx.insert(s.aiSuggestions).values({ ...base, sourceId: 'src2', suggestionType: 'email_draft', suggestedValue: null, field: null, evidenceQuote: null }),
    ),
  );
  check('schema: email_draft allows null field', !draft);
  check('schema: email_draft allows null suggested_value', !draft);
  check(
    'schema: field_update null suggested_value violates CHECK',
    await throws(() =>
      inTenant(A, (tx) =>
        tx.insert(s.aiSuggestions).values({ ...base, sourceId: 'src4', field: 'stage', evidenceQuote: 'q', suggestedValue: null }),
      ),
    ),
  );
  check(
    'schema: field_update with null field violates CHECK',
    await throws(() =>
      inTenant(A, (tx) =>
        tx.insert(s.aiSuggestions).values({ ...base, sourceId: 'src3', suggestionType: 'field_update', suggestedValue: null, field: null, evidenceQuote: null }),
      ),
    ),
  );
}

async function sectionSettings(ctx: Ctx) {
  const { A, db } = ctx;
  const { runWithSystemContext } = await import('../src/lib/db-context');
  const st = await import('../src/lib/ai-teammates/core/settings');
  const inA = <T>(fn: () => Promise<T>) => runWithSystemContext(A, fn);

  const r0 = await inA(() => st.agentActive(A, 'vedaa', 'research'));
  check('settings: no row -> defaults, inactive', !r0.ok, r0);
  const g0 = await inA(() => st.getAgentSettings(A, 'vedaa'));
  check('settings: no row returns defaults', g0.enabled === false && g0.settings.idleDays === 7);

  await inA(() => st.updateAgentSettings(A, 'vedaa', { enabled: true, settings: { skills: { research: { enabled: true } } } }, 'user-1'));
  const r1 = await inA(() => st.agentActive(A, 'vedaa', 'research', 'lead_created'));
  check('settings: enable then active', r1.ok === true, r1);
  const r1b = await inA(() => st.agentActive(A, 'vedaa', 'enrich'));
  check('settings: other skill still inactive', !r1b.ok, r1b);

  await inA(() => st.updateAgentSettings(A, 'vedaa', { settings: { triggers: { lead_created: false } } }, 'user-1'));
  const r1c = await inA(() => st.agentActive(A, 'vedaa', 'research', 'lead_created'));
  const g1 = await inA(() => st.getAgentSettings(A, 'vedaa'));
  check('settings: trigger toggle blocks, skill kept', !r1c.ok && g1.settings.skills.research.enabled === true, { r1c, g1 });

  const prevCap = process.env.AGENT_DAILY_COST_CAP_USD;
  delete process.env.AGENT_DAILY_COST_CAP_USD;
  check('settings: cost cap default 5', (await inA(() => st.getWorkspaceCostCapUsd(A))) === 5);
  await inA(() => st.updateAgentSettings(A, 'vedaa', { settings: { dailyCostCapUsd: 12 } }, 'user-1'));
  check('settings: cost cap from vedaa row', (await inA(() => st.getWorkspaceCostCapUsd(A))) === 12);
  if (prevCap !== undefined) process.env.AGENT_DAILY_COST_CAP_USD = prevCap;

  delete process.env.AGENTS_FULL_AUTO;
  check(
    'settings: full_auto rejected without flag',
    await throws(() => inA(() => st.updateAgentSettings(A, 'vedaa', { settings: { skills: { research: { autonomy: 'full_auto' } } } }, 'user-1'))),
  );

  await db.execute(sql`INSERT INTO organization_settings (tenant_id) VALUES (${A}) ON CONFLICT (tenant_id) DO NOTHING`);
  await db.execute(sql`UPDATE organization_settings SET ai_enabled = false WHERE tenant_id = ${A}`);
  const r2 = await inA(() => st.agentActive(A, 'vedaa', 'research'));
  check('settings: org ai off blocks', !r2.ok && r2.reason.includes('AI is turned off'), r2);
  await db.execute(sql`UPDATE organization_settings SET ai_enabled = true WHERE tenant_id = ${A}`);
}

async function sectionCost(ctx: Ctx) {
  const { A, db, inTenant, s } = ctx;
  const { runWithSystemContext } = await import('../src/lib/db-context');
  const { checkCap, spendTodayUsd } = await import('../src/lib/ai-teammates/core/cost');
  const inA = <T>(fn: () => Promise<T>) => runWithSystemContext(A, fn);
  const prevCap = process.env.AGENT_DAILY_COST_CAP_USD;
  process.env.AGENT_DAILY_COST_CAP_USD = '5';
  const stamp = Date.now();
  const mk = (idem: string, cost: string, createdAt?: Date) =>
    inTenant(A, (tx) =>
      tx.insert(s.agentRuns).values({
        tenantId: A, agentKey: 'vedaa', skill: 'research', trigger: 'manual', idempotencyKey: `cost-${stamp}-${idem}`,
        costUsd: cost, ...(createdAt ? { createdAt } : {}),
      }),
    );
  await db.execute(sql`DELETE FROM agent_runs WHERE tenant_id = ${A}`);
  await db.execute(sql`DELETE FROM agent_settings WHERE tenant_id = ${A}`);
  await mk('today', '4.99');
  const over = await inA(() => checkCap(A, 0.02));
  const under = await inA(() => checkCap(A, 0.005));
  check('cost: cap skip', !over.ok && over.spent === 4.99 && over.cap === 5, over);
  check('cost: under cap ok', under.ok === true, under);
  await mk('old', '100', new Date(Date.now() - 2 * 86_400_000));
  const spent = await inA(() => spendTodayUsd(A));
  check('cost: yesterday not counted', spent === 4.99, spent);
  if (prevCap === undefined) delete process.env.AGENT_DAILY_COST_CAP_USD;
  else process.env.AGENT_DAILY_COST_CAP_USD = prevCap;
}

async function sectionRuns(ctx: Ctx) {
  const { A, B, db, inTenant, s } = ctx;
  const { runWithSystemContext } = await import('../src/lib/db-context');
  const { claimRun, finishRun, idempotencyKey } = await import('../src/lib/ai-teammates/core/runs');
  const stamp = Date.now();
  const entityId = '00000000-0000-4000-8000-000000000001';
  const args = (tenantId: string, key: string) => ({
    tenantId, agent: 'vedaa' as const, skill: 'research' as const, trigger: 'manual' as const, entityType: 'prospect', entityId, key,
  });
  const inT = <T>(t: string, fn: () => Promise<T>) => runWithSystemContext(t, fn);

  const k1 = idempotencyKey('vedaa', 'research', entityId, `c1-${stamp}`);
  const [r1, r2] = await Promise.all([inT(A, () => claimRun(args(A, k1))), inT(A, () => claimRun(args(A, k1)))]);
  const wins = [r1, r2].filter((r) => r.claimed);
  check('runs: same idempotency key claims once', wins.length === 1 && r1.runId === r2.runId, { r1, r2 });
  const loser = [r1, r2].find((r) => !r.claimed);
  check('runs: loser sees running status', loser !== undefined && !loser.claimed && loser.status === 'running', loser);

  const kOther = await inT(B, () => claimRun(args(B, k1)));
  check('runs: same key in another tenant claims independently', kOther.claimed === true, kOther);

  const k2 = idempotencyKey('vedaa', 'research', entityId, `c2-${stamp}`);
  const f1 = await inT(A, () => claimRun(args(A, k2)));
  if (!f1.claimed) throw new Error('setup claim failed');
  await inT(A, () => finishRun(A, f1.runId, { status: 'failed', error: 'boom' }));
  const f2 = await inT(A, () => claimRun(args(A, k2)));
  check('runs: failed run can be re-claimed', f2.claimed && f2.runId === f1.runId, f2);
  const [reRow] = await inTenant<Array<typeof s.agentRuns.$inferSelect>>(A, (tx) => tx.select().from(s.agentRuns).where(sql`id = ${f1.runId}`));
  check('runs: re-claim resets to running', reRow?.status === 'running' && reRow.finishedAt === null && reRow.error === null, reRow);

  const k3 = idempotencyKey('vedaa', 'research', entityId, `c3-${stamp}`);
  const g1 = await inT(A, () => claimRun(args(A, k3)));
  if (!g1.claimed) throw new Error('setup claim failed');
  const usage = { model: 'claude-sonnet-5-5', inputTokens: 100, outputTokens: 50, cacheReadTokens: 10, cacheWriteTokens: 0, webSearchUses: 2, latencyMs: 1234, costUsd: 0.0123 };
  await inT(A, () => finishRun(A, g1.runId, { status: 'succeeded', usage, promptVersion: 'vedaa-research@1' }));
  const g2 = await inT(A, () => claimRun(args(A, k3)));
  check('runs: succeeded run is not re-claimed', !g2.claimed && g2.runId === g1.runId && g2.status === 'succeeded', g2);
  const [row] = await inTenant<Array<typeof s.agentRuns.$inferSelect>>(A, (tx) => tx.select().from(s.agentRuns).where(sql`id = ${g1.runId}`));
  check(
    'runs: finishRun writes usage',
    row?.status === 'succeeded' && row.model === 'claude-sonnet-5-5' && row.inputTokens === 100 && row.outputTokens === 50 && row.cacheReadTokens === 10 &&
      row.webSearchUses === 2 && Number(row.costUsd) === 0.0123 && row.latencyMs === 1234 && row.promptVersion === 'vedaa-research@1' && row.finishedAt !== null,
    row,
  );
  const inv = (await db.execute(sql`SELECT kind, status, metadata FROM ai_invocations WHERE tenant_id = ${A} AND metadata->>'agentRunId' = ${g1.runId}`)) as unknown as Array<{ kind: string; status: string; metadata: Record<string, unknown> }>;
  check('runs: finishRun records an agent invocation', inv.length === 1 && inv[0]!.kind === 'agent' && inv[0]!.status === 'success' && inv[0]!.metadata.skill === 'research', inv);

  const k4 = idempotencyKey('vedaa', 'research', entityId, `c4-${stamp}`);
  const h1 = await inT(A, () => claimRun(args(A, k4)));
  if (!h1.claimed) throw new Error('setup claim failed');
  await inT(A, () => finishRun(A, h1.runId, { status: 'skipped', skipReason: 'cap' }));
  const inv2 = (await db.execute(sql`SELECT 1 FROM ai_invocations WHERE tenant_id = ${A} AND metadata->>'agentRunId' = ${h1.runId}`)) as unknown as unknown[];
  const [skRow] = await inTenant<Array<typeof s.agentRuns.$inferSelect>>(A, (tx) => tx.select().from(s.agentRuns).where(sql`id = ${h1.runId}`));
  check('runs: skipped without usage records no invocation', inv2.length === 0 && skRow?.status === 'skipped' && skRow.skipReason === 'cap', { inv2, skRow });
}

async function main() {
  const { db, client } = await import('../src/db/index');
  const s = await import('../src/db/schema');
  const { runWithSystemContext, tenantTransaction } = await import('../src/lib/db-context');

  const stamp = Date.now();
  const [ta] = (await db.execute(sql`INSERT INTO tenants (name, slug) VALUES ('ZZ AIT A', ${`zz-ait-a-${stamp}`}) RETURNING id`)) as unknown as Array<{ id: string }>;
  const [tb] = (await db.execute(sql`INSERT INTO tenants (name, slug) VALUES ('ZZ AIT B', ${`zz-ait-b-${stamp}`}) RETURNING id`)) as unknown as Array<{ id: string }>;
  const A = ta!.id;
  const B = tb!.id;
  const inTenant: Ctx['inTenant'] = (tenantId, fn) =>
    runWithSystemContext(tenantId, () => tenantTransaction(fn as never)) as never;
  const ctx: Ctx = { A, B, inTenant, s, db };

  try {
    await sectionSchema(ctx);
    await sectionSettings(ctx);
    await sectionCost(ctx);
    await sectionRuns(ctx);
  } catch (err) {
    check('selftest crashed', false, String(err));
  } finally {
    await db.execute(sql`DELETE FROM tenants WHERE id IN (${A}, ${B})`);
    await client.end({ timeout: 5 });
  }
  console.log(`ai-teammates-db: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((err) => {
  console.error('selftest fatal:', err);
  process.exit(1);
});
