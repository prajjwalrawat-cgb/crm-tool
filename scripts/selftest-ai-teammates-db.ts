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
