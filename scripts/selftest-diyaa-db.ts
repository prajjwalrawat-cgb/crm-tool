import { config } from 'dotenv';
import { sql } from 'drizzle-orm';
import { spawnSync } from 'node:child_process';

config({ path: '.env.local' });
config();
// .env.local may hold a real key: no test path here may reach Claude.
process.env.ANTHROPIC_API_KEY = '';

/**
 * DB-backed self-test for Diyaa (0086+). Two throwaway tenants, deleted at the end.
 * Later tasks append named sections (async function sectionX(ctx)) and call them from main().
 *
 *   npx tsx --require ./scripts/_shim-server-only.cjs scripts/selftest-diyaa-db.ts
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

type Ctx = {
  A: string;
  B: string;
  inTenant: <T>(tenantId: string, fn: (tx: any) => Promise<T>) => Promise<T>; // eslint-disable-line @typescript-eslint/no-explicit-any
  s: typeof import('../src/db/schema');
  db: typeof import('../src/db/index').db;
};

function applyOnce(): { status: number | null; out: string } {
  const r = spawnSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/apply-0086.ts'], {
    env: process.env,
    encoding: 'utf8',
  });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

async function sectionMigration(ctx: Ctx) {
  const { A, inTenant, s, db } = ctx;
  const first = applyOnce();
  const second = applyOnce();
  check('0086 replays twice cleanly', first.status === 0 && second.status === 0, { first: first.out.slice(-400), second: second.out.slice(-400) });

  const run = (idem: string) =>
    inTenant(A, (tx) =>
      tx.insert(s.agentRuns).values({ tenantId: A, agentKey: 'diyaa', skill: 'classify_reply', trigger: 'email_received', idempotencyKey: idem }).returning(),
    );
  const ok = (await throws(() => run(`diyaa-cr-${Date.now()}`))) === false;
  check('agent_runs accepts skill classify_reply', ok);
  check(
    'agent_runs still rejects an unknown skill',
    await throws(() => inTenant(A, (tx) => tx.insert(s.agentRuns).values({ tenantId: A, agentKey: 'diyaa', skill: 'bogus' as never, trigger: 'manual', idempotencyKey: `x-${Date.now()}` }))),
  );

  const rows = (await db.execute(sql`SELECT 1 AS x FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'reminder_type' AND e.enumlabel = 'hot_reply'`)) as unknown as unknown[];
  check('reminder_type has hot_reply', rows.length === 1, rows);
}

async function sectionTables(ctx: Ctx) {
  const { A, B, inTenant, s } = ctx;
  const sup = (tenantId: string, email: string) =>
    inTenant(tenantId, (tx) => tx.insert(s.emailSuppressions).values({ tenantId, email, reason: 'unsubscribe', source: 'link' }).returning());
  await sup(A, 'bob@x.com');
  check('email_suppressions unique per tenant: same tenant+email conflicts', await throws(() => sup(A, 'bob@x.com')));
  check('email_suppressions unique per tenant: other tenant succeeds', !(await throws(() => sup(B, 'bob@x.com'))));
  check(
    'email_suppressions CHECKs reject bad reason and source',
    (await throws(() => inTenant(A, (tx) => tx.insert(s.emailSuppressions).values({ tenantId: A, email: 'c@x.com', reason: 'bogus' as never, source: 'link' })))) &&
      (await throws(() => inTenant(A, (tx) => tx.insert(s.emailSuppressions).values({ tenantId: A, email: 'd@x.com', reason: 'manual', source: 'bogus' as never })))),
  );

  const cls = (label: string, emailId: string) =>
    inTenant(A, (tx) =>
      tx.insert(s.emailClassifications).values({ tenantId: A, emailId, entityType: 'deal', entityId: emailId, label: label as never, confidence: 0.9, bodySource: 'snippet' }).returning(),
    );
  const e1 = '00000000-0000-0000-0000-0000000000e1';
  await cls('interested', e1);
  check('email_classifications unique per email', await throws(() => cls('other', e1)));
  check('email_classifications label CHECK', await throws(() => cls('bogus', '00000000-0000-0000-0000-0000000000e2')));

  const supA = await inTenant<unknown[]>(A, (tx) => tx.select().from(s.emailSuppressions));
  const supB = await inTenant<Array<{ tenantId: string }>>(B, (tx) => tx.select().from(s.emailSuppressions));
  const clsA = await inTenant<unknown[]>(A, (tx) => tx.select().from(s.emailClassifications));
  const clsB = await inTenant<unknown[]>(B, (tx) => tx.select().from(s.emailClassifications));
  check(
    'RLS isolates email_suppressions and email_classifications',
    supA.length === 1 && supB.length === 1 && supB[0]!.tenantId === B && clsA.length === 1 && clsB.length === 0,
    { supA: supA.length, supB: supB.length, clsA: clsA.length, clsB: clsB.length },
  );
}

async function main() {
  const { db, client } = await import('../src/db/index');
  const s = await import('../src/db/schema');
  const { runWithSystemContext, tenantTransaction } = await import('../src/lib/db-context');

  const stamp = Date.now();
  const [ta] = (await db.execute(sql`INSERT INTO tenants (name, slug) VALUES ('ZZ DIY A', ${`zz-diy-a-${stamp}`}) RETURNING id`)) as unknown as Array<{ id: string }>;
  const [tb] = (await db.execute(sql`INSERT INTO tenants (name, slug) VALUES ('ZZ DIY B', ${`zz-diy-b-${stamp}`}) RETURNING id`)) as unknown as Array<{ id: string }>;
  const A = ta!.id;
  const B = tb!.id;
  const inTenant: Ctx['inTenant'] = (tenantId, fn) => runWithSystemContext(tenantId, () => tenantTransaction(fn as never)) as never;
  const ctx: Ctx = { A, B, inTenant, s, db };

  try {
    await sectionMigration(ctx);
    await sectionTables(ctx);
  } catch (err) {
    check('selftest crashed', false, String(err));
  } finally {
    await db.execute(sql`DELETE FROM tenants WHERE id IN (${A}, ${B})`);
    await client.end({ timeout: 5 });
  }
  console.log(`diyaa-db: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}
main().catch((err) => {
  console.error('selftest fatal:', err);
  process.exit(1);
});
