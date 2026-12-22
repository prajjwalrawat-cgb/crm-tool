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

async function sectionSuppressions(ctx: Ctx) {
  const { A, B, inTenant, s } = ctx;
  const raw = await import('../src/lib/ai-teammates/diyaa/suppressions');
  const { runWithSystemContext } = await import('../src/lib/db-context');
  // Each lib call runs inside its tenant's context, as production callers do.
  const sup = {
    addSuppression: (i: Parameters<typeof raw.addSuppression>[0]) => runWithSystemContext(i.tenantId, () => raw.addSuppression(i)),
    isSuppressed: (t: string, e: string) => runWithSystemContext(t, () => raw.isSuppressed(t, e)),
    suppressedAmong: (t: string, e: string[]) => runWithSystemContext(t, () => raw.suppressedAmong(t, e)),
    listSuppressions: (t: string) => runWithSystemContext(t, () => raw.listSuppressions(t)),
    removeSuppression: (t: string, id: string) => runWithSystemContext(t, () => raw.removeSuppression(t, id)),
  };
  const draft = (to: string, status = 'pending') =>
    inTenant<Array<{ id: string }>>(A, (tx) =>
      tx
        .insert(s.aiSuggestions)
        .values({
          tenantId: A, entityType: 'deal', entityId: crypto.randomUUID(), sourceType: 'agent', sourceId: `sup-${crypto.randomUUID()}`,
          confidence: 0.9, model: 'test', agentKey: 'diyaa', suggestionType: 'email_draft', status: status as never,
          payload: { to: { email: to, name: 'X' }, subject: 's', body: 'b' },
        })
        .returning({ id: s.aiSuggestions.id }),
    );
  const d1 = (await draft('Carol@Y.com'))[0]!.id;
  const d2 = (await draft('dave@y.com'))[0]!.id;
  const statusOf = (id: string) => inTenant<Array<{ st: string }>>(A, (tx) => tx.select({ st: s.aiSuggestions.status }).from(s.aiSuggestions).where(sql`${s.aiSuggestions.id} = ${id}`)).then((r) => r[0]?.st);

  const r1 = await sup.addSuppression({ tenantId: A, email: ' Carol@Y.com ', reason: 'unsubscribe', source: 'link' });
  const r2 = await sup.addSuppression({ tenantId: A, email: 'carol@y.com', reason: 'unsubscribe', source: 'link' });
  check('addSuppression twice -> added true then false', r1.added === true && r2.added === false, { r1, r2 });
  const is1 = await sup.isSuppressed(A, 'CAROL@y.com ');
  check('isSuppressed matches case-insensitively', is1.suppressed && is1.since instanceof Date, is1);
  check('isSuppressed false for unlisted', (await sup.isSuppressed(A, 'nobody@y.com')).suppressed === false);
  check('adding supersedes pending email_draft to that address, others stay pending', (await statusOf(d1)) === 'superseded' && (await statusOf(d2)) === 'pending', { a: await statusOf(d1), b: await statusOf(d2) });
  check("tenant B never sees tenant A's entry", (await sup.isSuppressed(B, 'carol@y.com')).suppressed === false && (await sup.listSuppressions(B)).every((r) => r.tenantId === B));
  const among = await sup.suppressedAmong(A, ['Carol@Y.com', 'dave@y.com']);
  check('suppressedAmong keyed by normalised email', among.size === 1 && among.has('carol@y.com'), [...among.keys()]);
  const list = await sup.listSuppressions(A);
  const row = list.find((r) => r.email === 'carol@y.com');
  check('listSuppressions returns normalised row', !!row);
  check('removeSuppression removes (and false when absent)', (await sup.removeSuppression(A, row!.id)) === true && (await sup.removeSuppression(A, row!.id)) === false && (await sup.isSuppressed(A, 'carol@y.com')).suppressed === false);
  check('removeSuppression cannot cross tenants', (await sup.addSuppression({ tenantId: A, email: 'e@y.com', reason: 'manual', source: 'manual', createdBy: 'u1' })).added && (await sup.removeSuppression(B, (await sup.listSuppressions(A)).find((r) => r.email === 'e@y.com')!.id)) === false);
}

async function sectionEmailTransport(ctx: Ctx) {
  const { A, inTenant, s } = ctx;
  const { deliverEmail } = await import('../src/lib/email/sender');
  const { setEmailProviderForTest } = await import('../src/lib/email/providers/factory');
  const { runWithSystemContext } = await import('../src/lib/db-context');
  type Sent = import('../src/lib/email/providers/types').EmailMessageToSend;
  const seen: Sent[] = [];
  setEmailProviderForTest({
    name: 'console',
    async send(m) {
      seen.push(m);
      return { status: 'accepted', providerMessageId: 'stub-1' };
    },
  });
  try {
    const insert = (metadata: unknown, key: string) =>
      inTenant<Array<{ id: string }>>(A, (tx) =>
        tx
          .insert(s.emailMessages)
          .values({
            tenantId: A, actorUserId: 'agent:diyaa', provider: 'console', status: 'queued', subject: 'Hi', textBody: 'Body',
            sender: 'placeholder', toRecipients: ['to@x.com'], idempotencyKey: key, metadata: metadata as never,
          })
          .returning({ id: s.emailMessages.id }),
      );
    const senderOf = (id: string) =>
      inTenant<Array<{ sender: string }>>(A, (tx) => tx.select({ sender: s.emailMessages.sender }).from(s.emailMessages).where(sql`${s.emailMessages.id} = ${id}`)).then((r) => r[0]?.sender);

    const from = '"Asha Rao" <noreply@saleinx.com>';
    const [r1] = await insert({ outbound: { from, replyTo: 'asha@acme.com', headers: { 'List-Unsubscribe': '<https://x>' } } }, `diyaa-tx-${Date.now()}-1`);
    const out = await runWithSystemContext(A, () => deliverEmail(A, r1!.id));
    const m = seen[0];
    check(
      'deliverEmail passes metadata.outbound through',
      out.status === 'sent' && m?.from === from && m?.replyTo === 'asha@acme.com' && m?.headers?.['List-Unsubscribe'] === '<https://x>' && (await senderOf(r1!.id)) === from,
      { out, m, sender: await senderOf(r1!.id) },
    );

    const [r2] = await insert({}, `diyaa-tx-${Date.now()}-2`);
    await runWithSystemContext(A, () => deliverEmail(A, r2!.id));
    const m2 = seen[1];
    check('deliverEmail without outbound keeps default sender, no replyTo/headers', !!m2 && m2.replyTo === undefined && m2.headers === undefined && m2.from === (await senderOf(r2!.id)) && m2.from !== from, m2);

    const [r3] = await insert({ outbound: { from: 'a@b.com\r\nBcc: z@z.com', replyTo: 7, headers: { Ok: 'v', Bad: 3 } } }, `diyaa-tx-${Date.now()}-3`);
    await runWithSystemContext(A, () => deliverEmail(A, r3!.id));
    const m3 = seen[2];
    check('deliverEmail ignores malformed outbound (control chars, non-strings)', !!m3 && !/[\r\n]/.test(m3.from) && m3.replyTo === undefined && JSON.stringify(m3.headers) === '{"Ok":"v"}', m3);
  } finally {
    setEmailProviderForTest(null);
  }
}

async function sectionHookReuse(ctx: Ctx) {
  const { A, inTenant, s } = ctx;
  const { runWithSystemContext } = await import('../src/lib/db-context');
  const { hookReusedRecently } = await import('../src/lib/ai-teammates/core/guardrails');
  const [co] = await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.companies).values({ tenantId: A, name: 'Hook Null Co' } as never).returning());
  const [pr] = await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.prospects).values({ tenantId: A, companyName: 'Hook Pros', sourceTag: 'test' } as never).returning());
  const seed = (scope: Record<string, string>, email: string, hook: string) =>
    inTenant(A, (tx) =>
      tx.insert(s.aiSuggestions).values({
        tenantId: A,
        entityType: 'contact',
        entityId: co!.id,
        targetEntityType: 'contact',
        targetEntityId: co!.id,
        suggestionType: 'email_draft',
        sourceType: 'agent',
        sourceId: `hk-${Math.random()}`,
        confidence: 0.5,
        model: 'stub',
        agentKey: 'diyaa',
        payload: { ...scope, contactId: null, to: { contactId: null, email, name: null }, hook },
      } as never),
    );
  await seed({ companyId: co!.id }, 'Alice@Acme.com', 'new Pune plant');
  await seed({ prospectId: pr!.id }, 'carol@pros.com', 'pros hook');
  const call = (companyId: string | null, hook: string, email: string | null, prospectId: string | null = null) =>
    runWithSystemContext(A, () => hookReusedRecently(A, companyId, null, hook, 30, { recipientEmail: email, prospectId }));
  check('hook reuse (null contact): other email, same company -> true', (await call(co!.id, ' New Pune plant ', 'bob@acme.com')) === true);
  check('hook reuse (null contact): same email (case/space) -> false', (await call(co!.id, 'new Pune plant', ' ALICE@acme.com ')) === false);
  check('hook reuse (null contact): no recipient email -> false', (await call(co!.id, 'new Pune plant', null)) === false);
  check('hook reuse (null contact): other company -> false', (await call(A, 'new Pune plant', 'bob@acme.com')) === false);
  check('hook reuse (null company): other email, same prospect -> true', (await call(null, 'pros hook', 'dave@pros.com', pr!.id)) === true);
  check('hook reuse (null company): same email -> false', (await call(null, 'pros hook', 'carol@pros.com', pr!.id)) === false);
  check('hook reuse (null company, no prospect) -> false', (await call(null, 'pros hook', 'dave@pros.com')) === false);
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
    await sectionSuppressions(ctx);
    await sectionEmailTransport(ctx);
    await sectionHookReuse(ctx);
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
