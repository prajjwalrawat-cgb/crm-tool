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

async function sectionDraft(ctx: Ctx) {
  const { A, inTenant, s, db } = ctx;
  const { runWithSystemContext } = await import('../src/lib/db-context');
  const st = await import('../src/lib/ai-teammates/core/settings');
  const { buildContext } = await import('../src/lib/ai-teammates/core/context-builder');
  const { runDiyaaDraft } = await import('../src/lib/ai-teammates/diyaa/draft');
  type Msg = import('@anthropic-ai/sdk').default.Message;
  type Req = Parameters<typeof runDiyaaDraft>[0];

  const stamp = Date.now();
  const prevSecret = process.env.UNSUBSCRIBE_SECRET;
  process.env.UNSUBSCRIBE_SECRET = 'selftest-unsubscribe-secret';
  await db.execute(sql`INSERT INTO organization_settings (tenant_id) VALUES (${A}) ON CONFLICT (tenant_id) DO NOTHING`);
  await db.execute(sql`UPDATE organization_settings SET ai_enabled = true WHERE tenant_id = ${A}`);
  const setCap = (cap: number) => runWithSystemContext(A, () => st.updateAgentSettings(A, 'vedaa', { settings: { dailyCostCapUsd: cap } }, 'selftest'));
  const setDiyaa = (patch: Parameters<typeof st.updateAgentSettings>[2]) => runWithSystemContext(A, () => st.updateAgentSettings(A, 'diyaa', patch, 'selftest'));
  await setCap(5);
  await setDiyaa({
    enabled: true,
    settings: {
      skills: { followup_draft: { enabled: true }, outreach_draft: { enabled: true } },
      triggers: { call_transcribed: true, email_received: true, deal_idle: true, lead_created: true },
      firstTouchEnabled: true,
    },
  });

  const owner = `zz_diy_owner_${stamp}`;
  await db.insert(s.users).values({ id: owner, email: `${owner}@example.test`, firstName: 'Asha', lastName: 'Rao' });
  try {
    const [co] = await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.companies).values({ tenantId: A, name: `Draft Co ${stamp}` } as never).returning());
    await inTenant(A, (tx) => tx.insert(s.offerings).values({ tenantId: A, name: `Draft Pipes ${stamp}`, category: 'product', oneLiner: 'Pipes', bannedClaims: ['guaranteed savings'], approvedClaims: [{ claim: 'ISO certified', proof: '', source: '' }] }));
    const mkContact = async (email: string | null, first = 'Ravi') =>
      (await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.contacts).values({ tenantId: A, companyId: co!.id, firstName: first, lastName: 'K', email }).returning()))[0]!.id;
    const mkDeal = async (opts: { stage?: string; primary?: string | null } = {}) => {
      const [d] = await inTenant<Array<{ id: string }>>(A, (tx) =>
        tx.insert(s.deals).values({ tenantId: A, name: `Draft deal ${Math.random().toString(36).slice(2, 8)}`, stage: (opts.stage ?? 'proposal') as never, companyId: co!.id, ownerId: owner, expectedCloseDate: '2027-03-31', ...(opts.stage === 'lost' && { lostReason: 'Price' }) } as never).returning(),
      );
      if (opts.primary) await inTenant(A, (tx) => tx.insert(s.dealContacts).values({ tenantId: A, dealId: d!.id, contactId: opts.primary!, isPrimary: true }));
      return d!.id;
    };
    const mkCall = async (dealId: string, contactId: string | null) =>
      (await inTenant<Array<{ id: string }>>(A, (tx) =>
        tx
          .insert(s.calls)
          .values({ tenantId: A, provider: 'mock', providerCallId: `diy-${Math.random()}`, direction: 'outbound', userId: owner, leadId: dealId, contactId, fromNumber: '+919800000001', toNumber: '+919811122233', status: 'completed', notes: 'Discussed a pipe order for the new plant.', startedAt: new Date() } as never)
          .returning(),
      ))[0]!.id;
    const mkInbound = async (dealId: string, sender: string, subject: string) =>
      (await inTenant<Array<{ id: string }>>(A, (tx) =>
        tx
          .insert(s.emailMessages)
          .values({ tenantId: A, actorUserId: owner, provider: 'gmail', direction: 'inbound', status: 'received', subject, textBody: 'Can you send the price list?', sender, toRecipients: [`${owner}@example.test`], entityType: 'deal', entityId: dealId })
          .returning(),
      ))[0]!.id;

    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const firstEventId = (p: unknown) => {
      const user = String(((p as { messages: Array<{ content: unknown }> }).messages[0]?.content) ?? '');
      return /\[((?:call|deal|note|email|prospect|stage_change):[0-9a-f-]{36})\]/.exec(user)?.[1] ?? null;
    };
    const draftJson = (p: unknown, mode: 'cited' | 'uncited' | 'banned') =>
      JSON.stringify({
        subject: 'Following up on our call',
        body: mode === 'banned' ? 'Our pipes come with guaranteed savings for your plant.' : 'Thanks for the call today. Happy to share the pipe specs for the new plant.',
        claims: [mode === 'uncited' ? { text: 'You are opening a new plant.' } : { text: 'We discussed a pipe order.', event_id: firstEventId(p) ?? 'none' }],
        about_us: [],
        hook: null,
        cta: 'Can we talk on Friday?',
        next_step: { text: 'Call to confirm specs', date: tomorrow },
        reasoning: 'Follow-up on the call.',
        confidence: 0.8,
      });
    const stub = (modes: Array<'cited' | 'uncited' | 'banned'>) => {
      const calls: unknown[] = [];
      const create = async (p: unknown) => {
        calls.push(p);
        const mode = modes[Math.min(calls.length - 1, modes.length - 1)]!;
        return {
          id: 'm', type: 'message', role: 'assistant', model: 'stub-sonnet', stop_reason: 'end_turn',
          content: [{ type: 'text', text: draftJson(p, mode) }],
          usage: { input_tokens: 1000, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: null },
        } as unknown as Msg;
      };
      return { calls, create };
    };
    const run = (req: Omit<Req, 'tenantId'>) => runDiyaaDraft({ tenantId: A, ...req } as Req);
    type SugRow = { id: string; status: string; agent_key: string; suggestion_type: string; entity_type: string; payload: Record<string, any>; evidence: Array<Record<string, string>> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    const suggestionsFor = async (entityId: string) =>
      (await db.execute(sql`SELECT id, status, agent_key, suggestion_type, entity_type, payload, evidence FROM ai_suggestions WHERE tenant_id = ${A} AND entity_id = ${entityId} ORDER BY created_at`)) as unknown as SugRow[];
    const runsFor = async (entityId: string) =>
      (await db.execute(sql`SELECT id, status, skip_reason, trigger, prompt_version FROM agent_runs WHERE tenant_id = ${A} AND entity_id = ${entityId} AND agent_key = 'diyaa'`)) as unknown as Array<{ id: string; status: string; skip_reason: string | null; trigger: string; prompt_version: string | null }>;

    // ---- post_call happy path
    const alice = await mkContact(' Alice@Acme.test ', 'Alice');
    const d1 = await mkDeal({ primary: alice });
    const call1 = await mkCall(d1, alice);
    const c1 = stub(['cited']);
    const r1 = await run({ kind: 'post_call', entityType: 'deal', entityId: d1, sourceRef: call1, deps: { create: c1.create } });
    const ctxIds = new Set((await runWithSystemContext(A, () => buildContext(A, { type: 'deal', id: d1 }))).events.map((e) => e.eventId));
    const s1 = await suggestionsFor(d1);
    const p1 = s1[0]?.payload;
    const acts1 = (await db.execute(sql`SELECT actor_user_id, metadata FROM activity_logs WHERE tenant_id = ${A} AND entity_id = ${d1} AND action = 'agent_drafted'`)) as unknown as Array<{ actor_user_id: string | null; metadata: Record<string, unknown> }>;
    const runs1 = await runsFor(d1);
    check(
      'draft: post_call creates one email_draft with cited_event_ids within context ids and one dated next_step',
      r1.status === 'succeeded' && !!r1.suggestionId && s1.length === 1 && s1[0]!.agent_key === 'diyaa' && s1[0]!.suggestion_type === 'email_draft' && s1[0]!.status === 'pending' &&
        p1?.kind === 'post_call' && p1.to?.email === 'alice@acme.test' && p1.to?.contactId === alice && p1.dealId === d1 && p1.companyId === co!.id &&
        Array.isArray(p1.cited_event_ids) && p1.cited_event_ids.length > 0 && p1.cited_event_ids.every((id: string) => ctxIds.has(id)) &&
        /^\d{4}-\d{2}-\d{2}$/.test(p1.next_step?.date ?? '') && !!p1.next_step?.text &&
        s1[0]!.evidence.length === 1 && s1[0]!.evidence[0]!.event_id === p1.cited_event_ids[0] && s1[0]!.evidence[0]!.quote === 'We discussed a pipe order.',
      { r1, s1, ctx: [...ctxIds] },
    );
    check(
      'draft: activity agent_drafted (actor null, metadata actor agent:diyaa) and run succeeded with trigger + prompt version',
      acts1.length === 1 && acts1[0]!.actor_user_id === null && acts1[0]!.metadata.actor === 'agent:diyaa' && acts1[0]!.metadata.kind === 'post_call' && acts1[0]!.metadata.suggestionId === r1.suggestionId &&
        runs1.length === 1 && runs1[0]!.status === 'succeeded' && runs1[0]!.trigger === 'call_transcribed' && runs1[0]!.prompt_version === 'diyaa-draft@3',
      { acts1, runs1 },
    );
    const sent1 = JSON.stringify((c1.calls[0] as { messages?: unknown })?.messages ?? '');
    check('draft: user message carries the sender name and no recipient address', sent1.includes('Asha Rao') && !sent1.includes('alice@acme.test'), sent1.slice(0, 400));

    // ---- idempotent
    const r1b = await run({ kind: 'post_call', entityType: 'deal', entityId: d1, sourceRef: call1, deps: { create: c1.create } });
    check('draft: same request twice -> one run, one suggestion', r1b.status === 'skipped' && (await runsFor(d1)).length === 1 && (await suggestionsFor(d1)).length === 1 && c1.calls.length === 1, { r1b });

    // ---- reply supersedes
    const e1 = await mkInbound(d1, 'Alice@Acme.test', 'Pipe specs');
    const rA = await run({ kind: 'reply', entityType: 'deal', entityId: d1, sourceRef: e1, classification: { label: 'interested', confidence: 0.9 }, deps: { create: stub(['cited']).create } });
    const e2 = await mkInbound(d1, 'alice@acme.test', 'Re: Pipe specs');
    const rB = await run({ kind: 'reply', entityType: 'deal', entityId: d1, sourceRef: e2, classification: { label: 'meeting_request', confidence: 0.8 }, deps: { create: stub(['cited']).create } });
    const sR = await suggestionsFor(d1);
    const byId = (id?: string) => sR.find((x) => x.id === id);
    check(
      'draft: a newer reply request supersedes the older pending draft',
      rA.status === 'succeeded' && rB.status === 'succeeded' && byId(rA.suggestionId)?.status === 'superseded' && byId(rB.suggestionId)?.status === 'pending' &&
        byId(r1.suggestionId)?.status === 'superseded' && sR.filter((x) => x.status === 'pending').length === 1,
      { rA, rB, sR: sR.map((x) => [x.id, x.status]) },
    );
    const pB = byId(rB.suggestionId)?.payload;
    check(
      'draft: reply payload carries inReplyToEmailId, classification and a Re: subject',
      pB?.kind === 'reply' && pB.inReplyToEmailId === e2 && pB.classification?.label === 'meeting_request' && pB.subject === 'Re: Pipe specs' && byId(rA.suggestionId)?.payload.subject === 'Re: Pipe specs',
      pB,
    );

    // ---- closed deal
    const bob = await mkContact('bob@acme.test', 'Bob');
    const dWon = await mkDeal({ stage: 'lost', primary: bob });
    const rWon = await run({ kind: 'idle', entityType: 'deal', entityId: dWon, sourceRef: new Date().toISOString(), deps: { create: stub(['cited']).create } });
    check('draft: closed deal -> skipped deal_closed', rWon.status === 'skipped' && rWon.reason === 'deal_closed', rWon);

    // ---- no recipient
    const noMail = await mkContact(null, 'Nomail');
    const dNo = await mkDeal();
    const callNo = await mkCall(dNo, noMail);
    const cNo = stub(['cited']);
    const rNo = await run({ kind: 'post_call', entityType: 'deal', entityId: dNo, sourceRef: callNo, deps: { create: cNo.create } });
    check('draft: contact without email and no primary -> no_recipient', rNo.status === 'skipped' && rNo.reason === 'no_recipient' && cNo.calls.length === 0, rNo);

    // ---- suppressed
    const carol = await mkContact('carol@acme.test', 'Carol');
    const dSup = await mkDeal({ primary: carol });
    await inTenant(A, (tx) => tx.insert(s.emailSuppressions).values({ tenantId: A, email: 'carol@acme.test', reason: 'unsubscribe', source: 'link' }));
    const cSup = stub(['cited']);
    const rSup = await run({ kind: 'idle', entityType: 'deal', entityId: dSup, sourceRef: new Date().toISOString(), deps: { create: cSup.create } });
    check('draft: suppressed recipient -> skipped suppressed, no LLM call', rSup.status === 'skipped' && rSup.reason === 'suppressed' && cSup.calls.length === 0, rSup);

    // ---- cost cap
    const dave = await mkContact('dave@acme.test', 'Dave');
    const dCap = await mkDeal({ primary: dave });
    await setCap(0.5);
    const [spend] = await inTenant<Array<{ id: string }>>(A, (tx) =>
      tx.insert(s.agentRuns).values({ tenantId: A, agentKey: 'vedaa', skill: 'research', trigger: 'manual', idempotencyKey: `diy-spend-${stamp}`, status: 'succeeded', costUsd: '0.5' }).returning(),
    );
    const cCap = stub(['cited']);
    const rCap = await run({ kind: 'idle', entityType: 'deal', entityId: dCap, sourceRef: new Date().toISOString(), deps: { create: cCap.create } });
    await db.execute(sql`DELETE FROM agent_runs WHERE id = ${spend!.id}`);
    await setCap(5);
    check('draft: cap reached -> cost_cap', rCap.status === 'skipped' && rCap.reason === 'cost_cap' && cCap.calls.length === 0, rCap);

    // ---- unsourced twice
    const erin = await mkContact('erin@acme.test', 'Erin');
    const dUn = await mkDeal({ primary: erin });
    const cUn = stub(['uncited', 'uncited']);
    const rUn = await run({ kind: 'idle', entityType: 'deal', entityId: dUn, sourceRef: `idle-${stamp}`, deps: { create: cUn.create } });
    check('draft: uncited claim twice -> skipped unsourced_claims after exactly 2 calls', rUn.status === 'skipped' && rUn.reason === 'unsourced_claims' && cUn.calls.length === 2 && (await suggestionsFor(dUn)).length === 0, { rUn, n: cUn.calls.length });

    // ---- uncited then cited
    const fay = await mkContact('fay@acme.test', 'Fay');
    const dFix = await mkDeal({ primary: fay });
    const cFix = stub(['uncited', 'cited']);
    const rFix = await run({ kind: 'idle', entityType: 'deal', entityId: dFix, sourceRef: `idle-${stamp}`, deps: { create: cFix.create } });
    const retryUser = JSON.stringify((cFix.calls[1] as { messages?: unknown })?.messages ?? '');
    check('draft: uncited then cited -> succeeded after 2 calls, errors fed back', rFix.status === 'succeeded' && cFix.calls.length === 2 && retryUser.includes('claim 1 has no event_id or source_url'), { rFix, n: cFix.calls.length });

    // ---- banned
    const gus = await mkContact('gus@acme.test', 'Gus');
    const dBan = await mkDeal({ primary: gus });
    const cBan = stub(['banned']);
    const rBan = await run({ kind: 'idle', entityType: 'deal', entityId: dBan, sourceRef: `idle-${stamp}`, deps: { create: cBan.create } });
    check('draft: banned claim -> banned_claim after 1 call', rBan.status === 'skipped' && rBan.reason === 'banned_claim' && cBan.calls.length === 1, { rBan, n: cBan.calls.length });

    // ---- first touch
    const mkProspect = async () =>
      (await inTenant<Array<{ id: string }>>(A, (tx) =>
        tx.insert(s.prospects).values({ tenantId: A, companyName: `FT Pros ${Math.random()}`, sourceTag: 'test', contactName: 'Hari P', contactEmail: ' Hari@Pros.test ', createdBy: owner } as never).returning(),
      ))[0]!.id;
    const pFt = await mkProspect();
    await setDiyaa({ settings: { firstTouchEnabled: false } });
    const rOff = await run({ kind: 'first_touch', entityType: 'prospect', entityId: pFt, sourceRef: null, deps: { create: stub(['cited']).create } });
    await setDiyaa({ settings: { firstTouchEnabled: true } });
    check('draft: first_touch with firstTouchEnabled false -> first_touch_off', rOff.status === 'skipped' && rOff.reason === 'first_touch_off', rOff);
    delete process.env.UNSUBSCRIBE_SECRET;
    const rNs = await run({ kind: 'first_touch', entityType: 'prospect', entityId: pFt, sourceRef: null, deps: { create: stub(['cited']).create } });
    process.env.UNSUBSCRIBE_SECRET = 'selftest-unsubscribe-secret';
    check('draft: first_touch without UNSUBSCRIBE_SECRET -> no_unsubscribe_secret', rNs.status === 'skipped' && rNs.reason === 'no_unsubscribe_secret', rNs);
    // Production needs an https app URL for the unsubscribe link.
    const env = process.env as Record<string, string | undefined>;
    const prevEnv = { NODE_ENV: env.NODE_ENV, APP_URL: env.APP_URL, NEXT_PUBLIC_APP_URL: env.NEXT_PUBLIC_APP_URL };
    const restoreEnv = () => { for (const [k, v] of Object.entries(prevEnv)) { if (v === undefined) delete env[k]; else env[k] = v; } };
    env.NODE_ENV = 'production';
    delete env.APP_URL;
    delete env.NEXT_PUBLIC_APP_URL;
    const cHttp = stub(['cited']);
    const rHttp = await run({ kind: 'first_touch', entityType: 'prospect', entityId: pFt, sourceRef: null, deps: { create: cHttp.create } });
    env.APP_URL = 'http://app.example.test';
    const rHttp2 = await run({ kind: 'first_touch', entityType: 'prospect', entityId: pFt, sourceRef: null, deps: { create: cHttp.create } });
    restoreEnv();
    check('draft: production + no/http APP_URL -> no_unsubscribe_base_url, no Claude call', rHttp.reason === 'no_unsubscribe_base_url' && rHttp2.reason === 'no_unsubscribe_base_url' && cHttp.calls.length === 0, { rHttp, rHttp2, n: cHttp.calls.length });
    const rFt = await run({ kind: 'first_touch', entityType: 'prospect', entityId: pFt, sourceRef: null, deps: { create: stub(['cited']).create } });
    const sFt = await suggestionsFor(pFt);
    const pFtp = sFt[0]?.payload;
    const runsFt = await runsFor(pFt);
    check(
      'draft: first_touch on a prospect -> entity prospect, contactId null, prospectId set',
      rFt.status === 'succeeded' && sFt.length === 1 && sFt[0]!.entity_type === 'prospect' && pFtp?.contactId === null && pFtp?.to?.contactId === null && pFtp?.prospectId === pFt &&
        pFtp?.dealId === null && pFtp?.to?.email === 'hari@pros.test' && pFtp?.kind === 'first_touch' && runsFt[0]?.trigger === 'lead_created',
      { rFt, sFt, runsFt },
    );

    // ---- Diyaa disabled
    const hal = await mkContact('hal@acme.test', 'Hal');
    const dOff = await mkDeal({ primary: hal });
    await setDiyaa({ enabled: false });
    const cOff = stub(['cited']);
    const rDis = await run({ kind: 'idle', entityType: 'deal', entityId: dOff, sourceRef: `idle-${stamp}`, deps: { create: cOff.create } });
    await setDiyaa({ enabled: true });
    check('draft: Diyaa disabled -> ai_off and no run row', rDis.status === 'skipped' && rDis.reason === 'ai_off' && (await runsFor(dOff)).length === 0 && cOff.calls.length === 0, rDis);

  } finally {
    if (prevSecret === undefined) delete process.env.UNSUBSCRIBE_SECRET;
    else process.env.UNSUBSCRIBE_SECRET = prevSecret;
    await db.execute(sql`DELETE FROM users WHERE id = ${owner}`);
  }
}

async function sectionSend(ctx: Ctx) {
  const { A, inTenant, s, db } = ctx;
  const { runWithTenantContext } = await import('../src/lib/db-context');
  const { setEmailProviderForTest, getSenderIdentity } = await import('../src/lib/email/providers/factory');
  const { buildFromHeader } = await import('../src/lib/email/from');
  const { suggestionOwnerId } = await import('../src/lib/ai/suggestions/service');
  const { addSuppression } = await import('../src/lib/ai-teammates/diyaa/suppressions');
  const send = await import('../src/lib/ai-teammates/diyaa/send');
  type Sent = import('../src/lib/email/providers/types').EmailMessageToSend;

  const stamp = Date.now();
  const prevSecret = process.env.UNSUBSCRIBE_SECRET;
  process.env.UNSUBSCRIBE_SECRET = 'selftest-unsubscribe-secret';
  const owner = `zz_diy_sown_${stamp}`;
  const manager = `zz_diy_smgr_${stamp}`;
  await db.insert(s.users).values([
    { id: owner, email: `${owner}@example.test`, firstName: 'Asha', lastName: 'Rao' },
    { id: manager, email: `${manager}@example.test`, firstName: 'Mo', lastName: 'Mgr' },
  ]);
  const seen: Sent[] = [];
  let reject = false;
  setEmailProviderForTest({
    name: 'console',
    async send(m) {
      seen.push(m);
      await new Promise((r) => setTimeout(r, 30));
      return reject ? { status: 'rejected', reason: 'stub reject', retryable: true } : { status: 'accepted', providerMessageId: `stub-${seen.length}` };
    },
  });
  // Lib calls run in the caller's tenant context, as the server actions do.
  const as = <T>(userId: string, fn: () => Promise<T>) => runWithTenantContext({ tenantId: A, userId }, fn);
  const sendAs = (userId: string, suggestionId: string, edits?: Parameters<typeof send.sendDiyaaDraftCore>[0]['edits']) =>
    as(userId, () => send.sendDiyaaDraftCore({ tenantId: A, userId, suggestionId, edits }));
  try {
    await inTenant(A, (tx) => tx.insert(s.memberships).values([{ tenantId: A, userId: owner, role: 'member' }, { tenantId: A, userId: manager, role: 'manager' }]));
    const [co] = await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.companies).values({ tenantId: A, name: `Send Co ${stamp}` } as never).returning());
    const [deal] = await inTenant<Array<{ id: string }>>(A, (tx) =>
      tx.insert(s.deals).values({ tenantId: A, name: `Send deal ${stamp}`, stage: 'proposal', companyId: co!.id, ownerId: owner, expectedCloseDate: '2027-03-31' } as never).returning(),
    );
    const [pros] = await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.prospects).values({ tenantId: A, companyName: `Send Pros ${stamp}`, sourceTag: 'test', createdBy: owner } as never).returning());
    const mkDraft = async (opts: { to: string; kind?: string; prospect?: boolean }) => {
      const prospect = opts.prospect ?? false;
      const payload = {
        channel: 'email', kind: opts.kind ?? 'post_call', to: { contactId: null, email: opts.to, name: 'Bob' }, contactId: null, companyId: co!.id,
        prospectId: prospect ? pros!.id : null, dealId: prospect ? null : deal!.id, subject: 'Following up', body: 'Thanks for the call today.',
        reasoning: 'r', cited_event_ids: [], cited_source_urls: [], cta: 'Friday?', next_step: { text: 'Call', date: '2027-01-10' }, confidence: 0.8, hook: null,
      };
      const [row] = await inTenant<Array<{ id: string }>>(A, (tx) =>
        tx
          .insert(s.aiSuggestions)
          .values({
            tenantId: A, entityType: prospect ? 'prospect' : 'deal', entityId: prospect ? pros!.id : deal!.id, sourceType: 'agent', sourceId: `send-${crypto.randomUUID()}`,
            confidence: 0.8, model: 'stub', agentKey: 'diyaa', suggestionType: 'email_draft', payload,
          } as never)
          .returning({ id: s.aiSuggestions.id }),
      );
      return row!.id;
    };
    const sugg = (id: string) =>
      inTenant<Array<{ status: string; decidedBy: string | null; payload: unknown; editedPayload: unknown }>>(A, (tx) =>
        tx.select({ status: s.aiSuggestions.status, decidedBy: s.aiSuggestions.decidedBy, payload: s.aiSuggestions.payload, editedPayload: s.aiSuggestions.editedPayload }).from(s.aiSuggestions).where(sql`${s.aiSuggestions.id} = ${id}`),
      ).then((r) => r[0]!);
    const emailsFor = (id: string) =>
      inTenant<Array<typeof s.emailMessages.$inferSelect>>(A, (tx) => tx.select().from(s.emailMessages).where(sql`${s.emailMessages.idempotencyKey} = ${`diyaa:${id}`}`));
    const workspace = 'ZZ DIY A';

    // ---- owner send
    const d1 = await mkDraft({ to: 'bob@acme.test' });
    check('suggestionOwnerId resolves the deal owner', (await as(owner, () => suggestionOwnerId(A, d1))) === owner);
    const r1 = await sendAs(owner, d1);
    const m1 = seen.at(-1);
    const s1 = await sugg(d1);
    const e1 = (await emailsFor(d1))[0];
    check(
      'send: owner send -> From "<Owner>" <EMAIL_FROM addr>, replyTo owner email, suggestion accepted',
      r1.ok && seen.length === 1 && m1?.from === buildFromHeader('Asha Rao', getSenderIdentity()) && m1?.from.startsWith('"Asha Rao" <') && m1?.replyTo === `${owner}@example.test` && s1.status === 'accepted' && s1.decidedBy === owner,
      { r1, m1, s1 },
    );
    check(
      'send: email row is the owner\'s, on the deal, keyed diyaa:<id>, with outbound meta',
      !!e1 && e1.actorUserId === owner && e1.entityType === 'deal' && e1.entityId === deal!.id && e1.status === 'sent' && (e1.metadata as { diyaaSuggestionId?: string }).diyaaSuggestionId === d1 && JSON.stringify(e1.toRecipients) === '["bob@acme.test"]',
      e1,
    );
    check('send: body ends with owner name + workspace name', m1?.text === `Thanks for the call today.\n\nAsha Rao\n${workspace}`, m1?.text);
    check('send: follow-up -> no List-Unsubscribe headers, no footer', !m1?.headers?.['List-Unsubscribe'] && !m1?.headers?.['List-Unsubscribe-Post'] && !/Unsubscribe/.test(m1?.text ?? ''), m1);
    const acts = (await db.execute(sql`SELECT metadata FROM activity_logs WHERE tenant_id = ${A} AND action = 'agent_email_sent' AND entity_id = ${deal!.id}`)) as unknown as Array<{ metadata: Record<string, unknown> }>;
    check(
      'send: agent_email_sent activity with actor, sentBy, subject, suggestionId, summary',
      acts.length === 1 && acts[0]!.metadata.actor === 'agent:diyaa' && acts[0]!.metadata.sentBy === owner && acts[0]!.metadata.subject === 'Following up' && acts[0]!.metadata.suggestionId === d1 && acts[0]!.metadata.summary === 'Diyaa drafted, Asha Rao sent: Following up',
      acts,
    );
    const again = await sendAs(owner, d1);
    check('send: re-send of an accepted draft -> not_pending, no provider call', !again.ok && again.code === 'not_pending' && seen.length === 1, again);

    // ---- manager
    const d2 = await mkDraft({ to: 'carl@acme.test' });
    const r2 = await sendAs(manager, d2);
    check('send: manager -> not_owner, nothing queued', !r2.ok && r2.code === 'not_owner' && (await emailsFor(d2)).length === 0 && seen.length === 1, r2);
    check('send: unknown suggestion -> not_found', await sendAs(owner, crypto.randomUUID()).then((r) => !r.ok && r.code === 'not_found'));

    // ---- concurrency
    const before = seen.length;
    const [c1, c2] = await Promise.all([sendAs(owner, d2), sendAs(owner, d2)]);
    check('send: two concurrent sends -> one email_messages row, provider called once, both ok', (await emailsFor(d2)).length === 1 && seen.length === before + 1 && c1.ok && c2.ok && (await sugg(d2)).status === 'accepted', { c1, c2, calls: seen.length - before });

    // ---- provider rejects, then a retry
    const d3 = await mkDraft({ to: 'dan@acme.test' });
    reject = true;
    const r3 = await sendAs(owner, d3);
    reject = false;
    const s3 = await sugg(d3);
    check('send: provider rejects -> send_failed, suggestion still pending', !r3.ok && r3.code === 'send_failed' && s3.status === 'pending' && s3.decidedBy === null, { r3, s3 });
    const firstRow = (await emailsFor(d3))[0];
    const r3b = await sendAs(owner, d3);
    const rows3 = await emailsFor(d3);
    check('send: a second send retries the same row', r3b.ok && rows3.length === 1 && rows3[0]!.id === firstRow?.id && rows3[0]!.status === 'sent' && (await sugg(d3)).status === 'accepted', { r3b, rows3: rows3.map((r) => [r.id, r.status]) });
    const d3c = await mkDraft({ to: 'dora@acme.test' });
    reject = true;
    await sendAs(owner, d3c);
    reject = false;
    const n3c = seen.length;
    const [x1, x2] = await Promise.all([sendAs(owner, d3c), sendAs(owner, d3c)]);
    const rows3c = await emailsFor(d3c);
    check('send: two concurrent retries after a failure -> one provider call, one row, both ok', x1.ok && x2.ok && seen.length === n3c + 1 && rows3c.length === 1 && rows3c[0]!.status === 'sent', { x1, x2, calls: seen.length - n3c });

    // ---- suppressed
    await as(owner, () => addSuppression({ tenantId: A, email: 'Bob@X.com', reason: 'manual', source: 'manual' }));
    const d4 = await mkDraft({ to: 'bob@x.com ' });
    const n4 = seen.length;
    const r4 = await sendAs(owner, d4);
    check(
      'send: suppressed (stored "Bob@X.com", recipient "bob@x.com ") -> suppressed',
      !r4.ok && r4.code === 'suppressed' && /^bob@x\.com is on the do-not-email list \(since \d{4}-\d{2}-\d{2}\)\.$/.test(r4.message) && seen.length === n4 && (await emailsFor(d4)).length === 0,
      r4,
    );

    // ---- edits
    const d5 = await mkDraft({ to: 'eve@acme.test' });
    const badEdits = await Promise.all([
      sendAs(owner, d5, { subject: '' }),
      sendAs(owner, d5, { subject: 'x'.repeat(151) }),
      sendAs(owner, d5, { body: 'x'.repeat(10_001) }),
      sendAs(owner, d5, { nextStepDate: '10/01/2027' }),
      sendAs(owner, d5, { subject: 'Hi\r\nBcc: z@z.com' }),
      sendAs(owner, d5, { to: 'attacker@evil.test' } as never),
    ]);
    check('send: invalid edits (empty/long subject, long body, bad date, CRLF subject, recipient) -> invalid', badEdits.every((r) => !r.ok && r.code === 'invalid') && (await emailsFor(d5)).length === 0, badEdits);
    const n5 = seen.length;
    const r5 = await sendAs(owner, d5, { subject: 'New subject', body: 'Edited body.', nextStepDate: '2027-02-01' });
    const m5 = seen[n5];
    const s5 = await sugg(d5);
    const p5 = s5.payload as { subject: string; body: string; to: { email: string } };
    const ep5 = s5.editedPayload as { subject?: string; body?: string; to?: { email: string }; next_step?: { date: string } } | null;
    check(
      'send: edits change subject/body, recipient unchanged, edited_payload stored and payload untouched',
      r5.ok && m5?.subject === 'New subject' && m5?.text.startsWith('Edited body.\n\nAsha Rao\n') && JSON.stringify(m5?.to) === '["eve@acme.test"]' &&
        p5.subject === 'Following up' && p5.body === 'Thanks for the call today.' && ep5?.subject === 'New subject' && ep5?.body === 'Edited body.' && ep5?.to?.email === 'eve@acme.test' && ep5?.next_step?.date === '2027-02-01',
      { r5, m5, s5 },
    );
    check('send: no edits -> edited_payload stays null', s1.editedPayload === null, s1.editedPayload);

    // ---- first touch (prospect)
    const d6 = await mkDraft({ to: 'Fay@Pros.test', kind: 'first_touch', prospect: true });
    const n6 = seen.length;
    const r6 = await sendAs(owner, d6);
    const m6 = seen[n6];
    const e6 = (await emailsFor(d6))[0];
    check(
      'send: first_touch -> List-Unsubscribe + List-Unsubscribe-Post headers + footer link',
      r6.ok && /^<https?:\/\/[^>]+\/api\/public\/unsubscribe\/[^>]+>$/.test(m6?.headers?.['List-Unsubscribe'] ?? '') && m6?.headers?.['List-Unsubscribe-Post'] === 'List-Unsubscribe=One-Click' &&
        /\n\nAsha Rao\nZZ DIY A\n\n—\nDon't want these emails\? Unsubscribe: https?:\/\/\S+\/unsubscribe\/\S+$/.test(m6?.text ?? ''),
      { r6, m6 },
    );
    {
      const envs = process.env as Record<string, string | undefined>;
      const prev = { NODE_ENV: envs.NODE_ENV, APP_URL: envs.APP_URL, NEXT_PUBLIC_APP_URL: envs.NEXT_PUBLIC_APP_URL };
      envs.NODE_ENV = 'production';
      delete envs.APP_URL;
      delete envs.NEXT_PUBLIC_APP_URL;
      const d6b = await mkDraft({ to: 'fay2@pros.test', kind: 'first_touch', prospect: true });
      const n6b = seen.length;
      const r6b = await sendAs(owner, d6b);
      const sentAfterRefusal = seen.length;
      envs.APP_URL = 'https://app.example.test';
      const d6c = await mkDraft({ to: 'fay3@pros.test', kind: 'first_touch', prospect: true });
      const r6c = await sendAs(owner, d6c);
      for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete envs[k]; else envs[k] = v; }
      check('send: production + non-https base URL refuses a first touch (nothing sent); https works', !r6b.ok && r6b.code === 'send_failed' && sentAfterRefusal === n6b && r6c.ok, { r6b, r6c });
    }
    check('send: first touch email row is on the prospect', e6?.entityType === 'prospect' && e6?.entityId === pros!.id, e6);

    // ---- save edits (no send)
    const d7 = await mkDraft({ to: 'gus@acme.test' });
    const n7 = seen.length;
    const sv = await as(owner, () => send.saveDraftEditsCore({ tenantId: A, userId: owner, suggestionId: d7, edits: { subject: 'Saved subject' } }));
    const svM = await as(manager, () => send.saveDraftEditsCore({ tenantId: A, userId: manager, suggestionId: d7, edits: { body: 'Manager body' } }));
    const svBad = await as(owner, () => send.saveDraftEditsCore({ tenantId: A, userId: owner, suggestionId: d7, edits: { subject: '' } }));
    const s7 = await sugg(d7);
    const ep7 = s7.editedPayload as { subject?: string; body?: string } | null;
    check(
      'save edits: owner and in-scope manager save edited_payload, payload kept, nothing sent',
      sv.ok && svM.ok && !svBad.ok && s7.status === 'pending' && ep7?.subject === 'Saved subject' && ep7?.body === 'Manager body' && (s7.payload as { subject: string }).subject === 'Following up' && seen.length === n7 && (await emailsFor(d7)).length === 0,
      { sv, svM, svBad, s7 },
    );
    const r7 = await sendAs(owner, d7);
    check('send: saved edits are what gets sent', r7.ok && seen[n7]?.subject === 'Saved subject' && seen[n7]?.text.startsWith('Manager body\n\n'), seen[n7]);
  } finally {
    setEmailProviderForTest(null);
    if (prevSecret === undefined) delete process.env.UNSUBSCRIBE_SECRET;
    else process.env.UNSUBSCRIBE_SECRET = prevSecret;
    await db.execute(sql`DELETE FROM users WHERE id IN (${owner}, ${manager})`);
  }
}

async function sectionClassify(ctx: Ctx) {
  const { A, inTenant, s, db } = ctx;
  const { runWithSystemContext } = await import('../src/lib/db-context');
  const st = await import('../src/lib/ai-teammates/core/settings');
  const { runClassifyReply } = await import('../src/lib/ai-teammates/diyaa/classify');
  type Msg = import('@anthropic-ai/sdk').default.Message;
  type Input = Parameters<typeof runClassifyReply>[0];

  const stamp = Date.now();
  await db.execute(sql`INSERT INTO organization_settings (tenant_id) VALUES (${A}) ON CONFLICT (tenant_id) DO NOTHING`);
  await db.execute(sql`UPDATE organization_settings SET ai_enabled = true WHERE tenant_id = ${A}`);
  await runWithSystemContext(A, () => st.updateAgentSettings(A, 'vedaa', { settings: { dailyCostCapUsd: 5 } }, 'selftest'));
  await runWithSystemContext(A, () =>
    st.updateAgentSettings(A, 'diyaa', { enabled: true, settings: { skills: { followup_draft: { enabled: true } }, triggers: { email_received: true } } }, 'selftest'),
  );

  const owner = `zz_diy_cown_${stamp}`;
  await db.insert(s.users).values({ id: owner, email: `${owner}@example.test`, firstName: 'Asha', lastName: 'Rao' });
  try {
    await inTenant(A, (tx) => tx.insert(s.memberships).values({ tenantId: A, userId: owner, role: 'member' }));
    const [co] = await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.companies).values({ tenantId: A, name: `Classify Co ${stamp}` } as never).returning());
    const mkContact = async (email: string, first: string) =>
      (await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.contacts).values({ tenantId: A, companyId: co!.id, firstName: first, lastName: 'K', email }).returning()))[0]!.id;
    const mkDeal = async (primary: string, stage = 'proposal') => {
      const [d] = await inTenant<Array<{ id: string }>>(A, (tx) =>
        tx.insert(s.deals).values({ tenantId: A, name: `Cls deal ${Math.random().toString(36).slice(2, 8)}`, stage, companyId: co!.id, ownerId: owner, expectedCloseDate: '2027-03-31', ...(stage === 'lost' && { lostReason: 'Price' }) } as never).returning(),
      );
      await inTenant(A, (tx) => tx.insert(s.dealContacts).values({ tenantId: A, dealId: d!.id, contactId: primary, isPrimary: true }));
      return d!.id;
    };
    const mkInbound = async (o: { entityType: 'deal' | 'contact'; entityId: string; sender: string; needsReview?: boolean; direction?: string }) =>
      (await inTenant<Array<{ id: string }>>(A, (tx) =>
        tx
          .insert(s.emailMessages)
          .values({
            tenantId: A, actorUserId: owner, provider: 'gmail', direction: o.direction ?? 'inbound', status: 'received', subject: 'Pipe quote', textBody: 'Stored snippet: thanks for the quote',
            sender: o.sender, toRecipients: [`${owner}@example.test`], entityType: o.entityType, entityId: o.entityId, providerMessageId: `gm-${Math.random()}`,
            metadata: { needsReview: o.needsReview ?? false },
          } as never)
          .returning(),
      ))[0]!.id;

    const msg = (text: string, model = 'stub-haiku') =>
      ({
        id: 'm', type: 'message', role: 'assistant', model, stop_reason: 'end_turn', content: [{ type: 'text', text }],
        usage: { input_tokens: 400, output_tokens: 60, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: null },
      }) as unknown as Msg;
    const classifier = (label: string, confidence = 0.9, returnDate: string | null = null) => {
      const calls: unknown[] = [];
      const create = async (p: unknown) => {
        calls.push(p);
        return msg(JSON.stringify({ label, confidence, return_date: returnDate, reasoning: 'stub' }));
      };
      return { calls, create };
    };
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const drafter = () => {
      const calls: unknown[] = [];
      const create = async (p: unknown) => {
        calls.push(p);
        const user = String(((p as { messages: Array<{ content: unknown }> }).messages[0]?.content) ?? '');
        const ev = /\[((?:call|deal|note|email|prospect|stage_change):[0-9a-f-]{36})\]/.exec(user)?.[1] ?? 'none';
        return msg(
          JSON.stringify({
            subject: 'Re: Pipe quote', body: 'Thanks, happy to share the quote.', claims: [{ text: 'They asked for a quote.', event_id: ev }], about_us: [], hook: null,
            cta: 'Friday call?', next_step: { text: 'Send quote', date: tomorrow }, reasoning: 'Reply.', confidence: 0.8,
          }),
          'stub-sonnet',
        );
      };
      return { calls, create };
    };
    const sentUser = (calls: unknown[]) => String(((calls[0] as { messages?: Array<{ content: unknown }> })?.messages?.[0]?.content) ?? '');
    const fixedNow = () => new Date('2026-12-23T06:00:00Z');
    const run = (i: Omit<Input, 'tenantId' | 'deps'> & { deps: NonNullable<Input['deps']> }) =>
      runClassifyReply({ tenantId: A, ...i, deps: { now: fixedNow, fetchBody: async () => 'Fetched body text.', ...i.deps } });
    const classificationOf = async (emailId: string) =>
      ((await db.execute(sql`SELECT label, confidence, body_source, run_id FROM email_classifications WHERE tenant_id = ${A} AND email_id = ${emailId}`)) as unknown as Array<{ label: string; confidence: number; body_source: string; run_id: string }>)[0];
    type SugRow = { id: string; status: string; suggestion_type: string; field: string | null; suggested_value: Record<string, string> | null; payload: Record<string, any>; evidence: Array<Record<string, string>> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    const suggestionsFor = async (entityId: string) =>
      (await db.execute(sql`SELECT id, status, suggestion_type, field, suggested_value, payload, evidence FROM ai_suggestions WHERE tenant_id = ${A} AND entity_id = ${entityId} ORDER BY created_at`)) as unknown as SugRow[];
    const actsFor = async (entityId: string, action: string) =>
      (await db.execute(sql`SELECT actor_user_id, metadata FROM activity_logs WHERE tenant_id = ${A} AND entity_id = ${entityId} AND action = ${action}`)) as unknown as Array<{ actor_user_id: string | null; metadata: Record<string, unknown> }>;
    const runsFor = async (emailId: string) =>
      (await db.execute(sql`SELECT id, status, skill, trigger, error, prompt_version FROM agent_runs WHERE tenant_id = ${A} AND skill = 'classify_reply' AND idempotency_key LIKE ${`%:${emailId}:%`}`)) as unknown as Array<{ id: string; status: string; skill: string; trigger: string; error: string | null; prompt_version: string | null }>;
    const scenario = async (first: string, opts: { needsReview?: boolean; stage?: string } = {}) => {
      const email = `${first.toLowerCase()}@acme.test`;
      const contact = await mkContact(email, first);
      const deal = await mkDeal(contact, opts.stage);
      const emailId = await mkInbound({ entityType: 'deal', entityId: deal, sender: email, needsReview: opts.needsReview });
      return { email, contact, deal, emailId };
    };

    // ---- unsubscribe
    const u = await scenario('Una');
    const [pend] = await inTenant<Array<{ id: string }>>(A, (tx) =>
      tx.insert(s.aiSuggestions).values({ tenantId: A, entityType: 'deal', entityId: u.deal, sourceType: 'agent', sourceId: `cls-${stamp}`, confidence: 0.8, model: 'stub', agentKey: 'diyaa', suggestionType: 'email_draft', payload: { to: { email: ' Una@Acme.test', name: 'Una' }, subject: 's', body: 'b' } } as never).returning({ id: s.aiSuggestions.id }),
    );
    const cU = classifier('unsubscribe');
    const rU = await run({ emailId: u.emailId, entityType: 'deal', entityId: u.deal, needsReview: false, deps: { create: cU.create, draft: { create: drafter().create } } });
    const supU = (await db.execute(sql`SELECT reason, source, source_ref, created_by FROM email_suppressions WHERE tenant_id = ${A} AND email = ${u.email}`)) as unknown as Array<Record<string, string>>;
    const sU = await suggestionsFor(u.deal);
    check(
      'classify: unsubscribe -> listed (reply source), pending draft to that address superseded, no new draft',
      rU.status === 'succeeded' && rU.label === 'unsubscribe' && rU.action === 'suppressed' && supU.length === 1 && supU[0]!.reason === 'unsubscribe' && supU[0]!.source === 'reply' &&
        supU[0]!.source_ref === u.emailId && supU[0]!.created_by === 'agent:diyaa' && sU.length === 1 && sU[0]!.id === pend!.id && sU[0]!.status === 'superseded',
      { rU, supU, sU: sU.map((x) => [x.id, x.status]) },
    );
    const actU = await actsFor(u.deal, 'agent_unsubscribed');
    const clsU = await classificationOf(u.emailId);
    const runU = await runsFor(u.emailId);
    check(
      'classify: agent_unsubscribed activity, classification row (gmail body), run succeeded with classify prompt version',
      actU.length === 1 && actU[0]!.metadata.actor === 'agent:diyaa' && clsU?.label === 'unsubscribe' && clsU.body_source === 'gmail' && runU.length === 1 && runU[0]!.status === 'succeeded' &&
        runU[0]!.trigger === 'email_received' && runU[0]!.prompt_version === 'diyaa-classify@1' && clsU.run_id === runU[0]!.id,
      { actU, clsU, runU },
    );
    check('classify: haiku model, body inside <email>', (cU.calls[0] as { model?: string })?.model === 'claude-haiku-5-5' && /<email>\s*Fetched body text\.\s*<\/email>/.test(sentUser(cU.calls)), sentUser(cU.calls));

    // ---- ooo with a date
    const o = await scenario('Olga');
    const rO = await run({ emailId: o.emailId, entityType: 'deal', entityId: o.deal, needsReview: false, deps: { create: classifier('ooo', 0.95, '2026-12-29').create } });
    const sO = await suggestionsFor(o.deal);
    check(
      'classify: ooo with return_date 2026-12-29 -> follow_up_task due 2026-12-30 with email evidence',
      rO.status === 'succeeded' && rO.action === 'ooo_task' && sO.length === 1 && sO[0]!.suggestion_type === 'field_update' && sO[0]!.field === 'follow_up_task' &&
        sO[0]!.suggested_value?.due_date === '2026-12-30' && sO[0]!.suggested_value?.title === 'Follow up with Olga K (back from out-of-office)' &&
        sO[0]!.evidence[0]?.event_id === `email:${o.emailId}` && sO[0]!.evidence[0]?.quote === 'Stored snippet: thanks for the quote',
      { rO, sO },
    );
    // ---- ooo without a date
    const o2 = await scenario('Omar');
    const rO2 = await run({ emailId: o2.emailId, entityType: 'deal', entityId: o2.deal, needsReview: false, deps: { create: classifier('ooo', 0.95, null).create } });
    const sO2 = await suggestionsFor(o2.deal);
    check('classify: ooo without a date -> due today + 7', rO2.action === 'ooo_task' && sO2[0]?.suggested_value?.due_date === '2026-12-30' && sO2.length === 1, { rO2, sO2 });

    // ---- interested
    const i1 = await scenario('Ivan');
    const dI = drafter();
    const rI = await run({ emailId: i1.emailId, entityType: 'deal', entityId: i1.deal, needsReview: false, deps: { create: classifier('interested').create, draft: { create: dI.create } } });
    const sI = await suggestionsFor(i1.deal);
    const hotI = await actsFor(i1.deal, 'agent_hot_reply');
    check(
      'classify: interested -> reply draft with classification interested + agent_hot_reply',
      rI.status === 'succeeded' && rI.action === 'draft' && sI.length === 1 && sI[0]!.suggestion_type === 'email_draft' && sI[0]!.payload.kind === 'reply' &&
        sI[0]!.payload.classification?.label === 'interested' && sI[0]!.payload.inReplyToEmailId === i1.emailId && hotI.length === 1 && hotI[0]!.metadata.actor === 'agent:diyaa',
      { rI, sI, hotI },
    );

    // ---- other, and low confidence
    const x = await scenario('Xena');
    const rX = await run({ emailId: x.emailId, entityType: 'deal', entityId: x.deal, needsReview: false, deps: { create: classifier('other').create, draft: { create: drafter().create } } });
    check('classify: other -> nothing', rX.status === 'succeeded' && rX.action === 'none' && (await suggestionsFor(x.deal)).length === 0 && (await classificationOf(x.emailId))?.label === 'other', rX);
    const l = await scenario('Lara');
    const dL = drafter();
    const rL = await run({ emailId: l.emailId, entityType: 'deal', entityId: l.deal, needsReview: false, deps: { create: classifier('interested', 0.5).create, draft: { create: dL.create } } });
    const clsL = await classificationOf(l.emailId);
    check(
      'classify: confidence 0.5 interested -> other, nothing',
      rL.label === 'other' && rL.action === 'none' && clsL?.label === 'other' && dL.calls.length === 0 && (await suggestionsFor(l.deal)).length === 0 && (await actsFor(l.deal, 'agent_hot_reply')).length === 0,
      { rL, clsL },
    );

    // ---- the body never lands in the DB
    const sec = await scenario('Sam');
    const cS = classifier('interested');
    const dS = drafter();
    const rS = await run({ emailId: sec.emailId, entityType: 'deal', entityId: sec.deal, needsReview: false, deps: { create: cS.create, fetchBody: async () => 'SECRET-BODY-123 please send pricing', draft: { create: dS.create } } });
    const leaks: Record<string, number> = {};
    for (const t of ['email_messages', 'email_classifications', 'agent_runs', 'ai_suggestions', 'activity_logs', 'ai_invocations']) {
      const [r] = (await db.execute(sql`SELECT count(*)::int AS n FROM ${sql.identifier(t)} x WHERE x::text LIKE '%SECRET-BODY-123%'`)) as unknown as Array<{ n: number }>;
      leaks[t] = r!.n;
    }
    check(
      'classify: fetchBody "SECRET-BODY-123" -> sent to the model, found in no table',
      rS.status === 'succeeded' && sentUser(cS.calls).includes('SECRET-BODY-123') && Object.values(leaks).every((n) => n === 0),
      { rS, leaks },
    );
    const sentSec = sentUser(dS.calls);
    check(
      'classify: the reply draft prompt carries the fetched body in an <inbound_email> block (and the body is still in no table)',
      rS.action === 'draft' && dS.calls.length === 1 && /<inbound_email>\s*SECRET-BODY-123 please send pricing\s*<\/inbound_email>/.test(sentSec) && (await suggestionsFor(sec.deal)).length === 1,
      { action: rS.action, n: dS.calls.length, sentSec: sentSec.slice(0, 400) },
    );

    // ---- fetch fails
    const f = await scenario('Fred');
    const cF = classifier('not_now');
    const rF = await run({
      emailId: f.emailId, entityType: 'deal', entityId: f.deal, needsReview: false,
      deps: { create: cF.create, fetchBody: async () => { throw new TypeError('SECRET-ERR-456 network down'); }, draft: { create: drafter().create } },
    });
    const runF = await runsFor(f.emailId);
    const errLeak = (await db.execute(sql`SELECT count(*)::int AS n FROM agent_runs x WHERE x::text LIKE '%SECRET-ERR-456%'`)) as unknown as Array<{ n: number }>;
    check(
      'classify: fetchBody throws -> snippet used, body_source snippet, run error is the class name only',
      rF.status === 'succeeded' && (await classificationOf(f.emailId))?.body_source === 'snippet' && sentUser(cF.calls).includes('Stored snippet: thanks for the quote') &&
        runF[0]?.error === 'fetch_failed: TypeError' && errLeak[0]!.n === 0,
      { rF, runF },
    );

    // ---- needsReview
    const n = await scenario('Nina', { needsReview: true });
    const dN = drafter();
    const rN = await run({ emailId: n.emailId, entityType: 'deal', entityId: n.deal, needsReview: true, deps: { create: classifier('interested').create, draft: { create: dN.create } } });
    check(
      'classify: needsReview interested -> classified, no draft, no hot reply',
      rN.status === 'succeeded' && rN.label === 'interested' && rN.action === 'none' && (await classificationOf(n.emailId))?.label === 'interested' && dN.calls.length === 0 &&
        (await suggestionsFor(n.deal)).length === 0 && (await actsFor(n.deal, 'agent_hot_reply')).length === 0,
      rN,
    );

    // ---- contact-only unsubscribe
    const cc = await mkContact('cora@acme.test', 'Cora');
    const eC = await mkInbound({ entityType: 'contact', entityId: cc, sender: 'Cora@Acme.test' });
    const rC = await run({ emailId: eC, entityType: 'contact', entityId: cc, needsReview: false, deps: { create: classifier('unsubscribe').create } });
    const supC = (await db.execute(sql`SELECT 1 FROM email_suppressions WHERE tenant_id = ${A} AND email = 'cora@acme.test'`)) as unknown as unknown[];
    check('classify: contact-only unsubscribe -> still listed', rC.action === 'suppressed' && supC.length === 1 && (await actsFor(cc, 'agent_unsubscribed')).length === 1, rC);

    const listed = async (email: string) => ((await db.execute(sql`SELECT 1 FROM email_suppressions WHERE tenant_id = ${A} AND email = ${email}`)) as unknown as unknown[]).length === 1;

    // ---- needsReview deal + unsubscribe
    const nu = await scenario('Nell', { needsReview: true });
    const dNu = drafter();
    const rNu = await run({ emailId: nu.emailId, entityType: 'deal', entityId: nu.deal, needsReview: true, deps: { create: classifier('unsubscribe').create, draft: { create: dNu.create } } });
    check(
      'classify: needsReview deal + unsubscribe -> listed, no draft call, no hot reply',
      rNu.action === 'suppressed' && (await listed(nu.email)) && dNu.calls.length === 0 && (await actsFor(nu.deal, 'agent_hot_reply')).length === 0 && (await suggestionsFor(nu.deal)).length === 0,
      rNu,
    );

    // ---- closed deal + interested
    const cl = await scenario('Carl', { stage: 'lost' });
    const dCl = drafter();
    const rCl = await run({ emailId: cl.emailId, entityType: 'deal', entityId: cl.deal, needsReview: false, deps: { create: classifier('interested').create, draft: { create: dCl.create } } });
    check('classify: closed deal + interested -> no draft', rCl.label === 'interested' && rCl.action === 'none' && dCl.calls.length === 0 && (await suggestionsFor(cl.deal)).length === 0, rCl);

    // ---- model unsubscribe at low confidence
    const lu = await scenario('Lily');
    const rLu = await run({ emailId: lu.emailId, entityType: 'deal', entityId: lu.deal, needsReview: false, deps: { create: classifier('unsubscribe', 0.5).create, draft: { create: drafter().create } } });
    check('classify: model unsubscribe at 0.5 -> still listed, label unsubscribe', rLu.label === 'unsubscribe' && rLu.action === 'suppressed' && (await listed(lu.email)) && (await classificationOf(lu.emailId))?.label === 'unsubscribe', rLu);

    // ---- cost cap reached: keyword fallback
    await runWithSystemContext(A, () => st.updateAgentSettings(A, 'vedaa', { settings: { dailyCostCapUsd: 0.5 } }, 'selftest'));
    const [spend] = await inTenant<Array<{ id: string }>>(A, (tx) =>
      tx.insert(s.agentRuns).values({ tenantId: A, agentKey: 'vedaa', skill: 'research', trigger: 'manual', idempotencyKey: `cls-spend-${stamp}`, status: 'succeeded', costUsd: '0.5' }).returning(),
    );
    try {
      const ck = await scenario('Kurt');
      const cK = classifier('other');
      const rK = await run({ emailId: ck.emailId, entityType: 'deal', entityId: ck.deal, needsReview: false, deps: { create: cK.create, fetchBody: async () => 'Hi, please unsubscribe me from these emails.' } });
      const clsK = await classificationOf(ck.emailId);
      const runK = (await db.execute(sql`SELECT status, skip_reason FROM agent_runs WHERE tenant_id = ${A} AND skill = 'classify_reply' AND entity_id = ${ck.deal}`)) as unknown as Array<{ status: string; skip_reason: string }>;
      check(
        'classify: cap reached + "please unsubscribe me" -> listed with 0 LLM calls, keyword classification, run skipped cost_cap',
        rK.status === 'skipped' && rK.reason === 'cost_cap' && rK.action === 'suppressed' && cK.calls.length === 0 && (await listed(ck.email)) && clsK?.label === 'unsubscribe' && clsK.confidence === 1 &&
          clsK.body_source === 'gmail' && runK.length === 1 && runK[0]!.status === 'skipped' && runK[0]!.skip_reason === 'cost_cap' && (await actsFor(ck.deal, 'agent_unsubscribed')).length === 1,
        { rK, clsK, runK },
      );
      const cn = await scenario('Neil');
      const cN = classifier('other');
      const rNn = await run({ emailId: cn.emailId, entityType: 'deal', entityId: cn.deal, needsReview: false, deps: { create: cN.create, fetchBody: async () => 'Sounds good, send the quote.' } });
      check('classify: cap reached + neutral body -> not listed, no classification, 0 LLM calls', rNn.status === 'skipped' && rNn.reason === 'cost_cap' && !rNn.action && cN.calls.length === 0 && !(await listed(cn.email)) && !(await classificationOf(cn.emailId)), rNn);
    } finally {
      await db.execute(sql`DELETE FROM agent_runs WHERE id = ${spend!.id}`);
      await runWithSystemContext(A, () => st.updateAgentSettings(A, 'vedaa', { settings: { dailyCostCapUsd: 5 } }, 'selftest'));
    }

    // ---- I2: first touch on, reply sorting off -> the keyword unsubscribe still lists the sender
    await runWithSystemContext(A, () =>
      st.updateAgentSettings(A, 'diyaa', { settings: { skills: { outreach_draft: { enabled: true } }, triggers: { email_received: false, lead_created: true }, firstTouchEnabled: true } }, 'selftest'),
    );
    try {
      const ko = await scenario('Kay');
      const cKo = classifier('interested');
      const dKo = drafter();
      const rKo = await run({ emailId: ko.emailId, entityType: 'deal', entityId: ko.deal, needsReview: false, deps: { create: cKo.create, fetchBody: async () => 'Please unsubscribe me.', draft: { create: dKo.create } } });
      const clsKo = await classificationOf(ko.emailId);
      check(
        'classify: first touch on + email_received off + "please unsubscribe me" -> listed, no Claude call, no draft',
        rKo.status === 'succeeded' && rKo.label === 'unsubscribe' && rKo.action === 'suppressed' && cKo.calls.length === 0 && dKo.calls.length === 0 && (await listed(ko.email)) &&
          clsKo?.label === 'unsubscribe' && (await actsFor(ko.deal, 'agent_unsubscribed')).length === 1 && (await suggestionsFor(ko.deal)).length === 0,
        { rKo, clsKo },
      );
      const kn = await scenario('Kent');
      const cKn = classifier('interested');
      const rKn = await run({ emailId: kn.emailId, entityType: 'deal', entityId: kn.deal, needsReview: false, deps: { create: cKn.create, fetchBody: async () => 'Sounds good, send the quote.', draft: { create: drafter().create } } });
      const runKn = (await db.execute(sql`SELECT status, skip_reason FROM agent_runs WHERE tenant_id = ${A} AND skill = 'classify_reply' AND entity_id = ${kn.deal}`)) as unknown as Array<{ status: string; skip_reason: string }>;
      check(
        'classify: first touch on + email_received off + neutral reply -> skipped ai_off, no call, not listed, no classification, no hot reply',
        rKn.status === 'skipped' && rKn.reason === 'ai_off' && cKn.calls.length === 0 && !(await listed(kn.email)) && !(await classificationOf(kn.emailId)) && runKn[0]?.skip_reason === 'ai_off' &&
          (await actsFor(kn.deal, 'agent_hot_reply')).length === 0,
        { rKn, runKn },
      );
      await runWithSystemContext(A, () => st.updateAgentSettings(A, 'diyaa', { settings: { firstTouchEnabled: false } }, 'selftest'));
      const kz = await scenario('Kurtis');
      const rKz = await run({ emailId: kz.emailId, entityType: 'deal', entityId: kz.deal, needsReview: false, deps: { create: classifier('unsubscribe').create, fetchBody: async () => 'Please unsubscribe me.' } });
      check('classify: first touch off too -> skipped ai_off, not listed', rKz.status === 'skipped' && rKz.reason === 'ai_off' && !(await listed(kz.email)), rKz);
    } finally {
      await runWithSystemContext(A, () =>
        st.updateAgentSettings(A, 'diyaa', { settings: { skills: { outreach_draft: { enabled: false } }, triggers: { email_received: true, lead_created: false }, firstTouchEnabled: false } }, 'selftest'),
      );
    }

    // ---- I3: retryable failures throw in the workflow step and are retried; non-retryable ones do not
    const wf = await import('../src/lib/inngest/workflows/diyaa');
    const step = { run: <T>(_id: string, fn: () => Promise<T>) => fn(), sleep: async () => {} };
    const handle = (r: { emailId: string; entityId: string }, deps: NonNullable<Input['deps']>) => {
      wf.setDiyaaDepsForTest({ classify: { now: fixedNow, fetchBody: async () => 'Fetched body text.', ...deps } });
      return wf.diyaaOnInboundReceivedHandler({ event: { data: { tenantId: A, emailId: r.emailId, entityType: 'deal', entityId: r.entityId, needsReview: false } }, step }).then(
        (res) => ({ threw: false as const, res }),
        (err: unknown) => ({ threw: true as const, err }),
      );
    };
    const runStatus = async (emailId: string) => (await runsFor(emailId))[0]?.status;
    try {
      const rt = await scenario('Tara');
      const boom = async () => { throw new Error('network down'); };
      const rRt = await run({ emailId: rt.emailId, entityType: 'deal', entityId: rt.deal, needsReview: false, deps: { create: boom as never } });
      check('classify: transient Claude failure -> failed, retryable true, run failed', rRt.status === 'failed' && rRt.retryable === true && (await runStatus(rt.emailId)) === 'failed', rRt);
      const hRt = await handle({ emailId: rt.emailId, entityId: rt.deal }, { create: boom as never });
      check('classify: workflow step throws on a retryable failure', hRt.threw === true, hRt);
      const retried = await run({ emailId: rt.emailId, entityType: 'deal', entityId: rt.deal, needsReview: false, deps: { create: classifier('other').create } });
      check('classify: the retry re-claims the failed run and succeeds (one run row)', retried.status === 'succeeded' && (await runsFor(rt.emailId)).length === 1 && (await runStatus(rt.emailId)) === 'succeeded', retried);

      const nr = await scenario('Nora');
      const refusal = async () => ({ ...msg(JSON.stringify({})), stop_reason: 'refusal' }) as never;
      const hNr = await handle({ emailId: nr.emailId, entityId: nr.deal }, { create: refusal });
      check('classify: non-retryable failure (refusal) -> step does not throw, result failed retryable false', hNr.threw === false && hNr.res.status === 'failed' && hNr.res.retryable === false, hNr);

      // A retryable failure of the reply draft inside act(): classification kept, run failed, retry finishes the job.
      const ad = await scenario('Adam');
      const rAd = await run({ emailId: ad.emailId, entityType: 'deal', entityId: ad.deal, needsReview: false, deps: { create: classifier('interested').create, draft: { create: boom as never } } });
      check(
        'classify: retryable draft failure inside act -> failed + retryable, classification stored, no suggestion, run failed',
        rAd.status === 'failed' && rAd.retryable === true && (await classificationOf(ad.emailId))?.label === 'interested' && (await suggestionsFor(ad.deal)).length === 0 && (await runStatus(ad.emailId)) === 'failed',
        rAd,
      );
      const rAd2 = await run({ emailId: ad.emailId, entityType: 'deal', entityId: ad.deal, needsReview: false, deps: { create: classifier('interested').create, draft: { create: drafter().create } } });
      check(
        'classify: the retry drafts once and records one hot reply',
        rAd2.status === 'succeeded' && rAd2.action === 'draft' && (await suggestionsFor(ad.deal)).length === 1 && (await actsFor(ad.deal, 'agent_hot_reply')).length === 1 && (await runStatus(ad.emailId)) === 'succeeded',
        rAd2,
      );
    } finally {
      wf.setDiyaaDepsForTest(null);
    }

    // ---- twice
    const cT = classifier('other');
    const again = await run({ emailId: x.emailId, entityType: 'deal', entityId: x.deal, needsReview: false, deps: { create: cT.create } });
    check('classify: the same email twice -> one run, no second call', again.status === 'skipped' && (await runsFor(x.emailId)).length === 1 && cT.calls.length === 0, again);

    // ---- outbound
    const ob = await mkInbound({ entityType: 'contact', entityId: cc, sender: `${owner}@example.test`, direction: 'outbound' });
    const cOb = classifier('other');
    const rOb = await run({ emailId: ob, entityType: 'contact', entityId: cc, needsReview: false, deps: { create: cOb.create } });
    check('classify: outbound email -> skipped not_inbound, no run', rOb.status === 'skipped' && rOb.reason === 'not_inbound' && cOb.calls.length === 0 && (await runsFor(ob)).length === 0, rOb);
  } finally {
    await db.execute(sql`DELETE FROM users WHERE id = ${owner}`);
  }
}

async function sectionTriggers(ctx: Ctx) {
  const { A, inTenant, s, db } = ctx;
  const { runWithSystemContext } = await import('../src/lib/db-context');
  const st = await import('../src/lib/ai-teammates/core/settings');
  const { ingestSyncedMessage, setIngestSendForTest } = await import('../src/lib/email/gmail/ingest');
  const wf = await import('../src/lib/inngest/workflows/diyaa');
  type Msg = import('@anthropic-ai/sdk').default.Message;

  const stamp = Date.now();
  const step = { run: <T>(_id: string, fn: () => Promise<T>) => fn(), sleep: async () => {} };
  await db.execute(sql`INSERT INTO organization_settings (tenant_id) VALUES (${A}) ON CONFLICT (tenant_id) DO NOTHING`);
  await db.execute(sql`UPDATE organization_settings SET ai_enabled = true WHERE tenant_id = ${A}`);
  await runWithSystemContext(A, () => st.updateAgentSettings(A, 'vedaa', { settings: { dailyCostCapUsd: 5 } }, 'selftest'));
  const setDiyaa = (triggers: Record<string, boolean>, extra: Record<string, unknown> = {}) =>
    runWithSystemContext(A, () =>
      st.updateAgentSettings(
        A,
        'diyaa',
        { enabled: true, settings: { skills: { followup_draft: { enabled: true }, outreach_draft: { enabled: true } }, triggers, idleDays: 7, firstTouchEnabled: true, ...extra } } as never,
        'selftest',
      ),
    );
  await setDiyaa({ call_transcribed: true, deal_idle: true, lead_created: true, email_received: true });

  type Sent = { name: string; data: Record<string, unknown> };
  let sent: Sent[] = [];
  const send = async (name: string, data: unknown) => {
    sent.push({ name, data: data as Record<string, unknown> });
  };
  wf.setDiyaaDepsForTest({ send });
  setIngestSendForTest(send);

  const owner = `zz_diy_town_${stamp}`;
  await db.insert(s.users).values({ id: owner, email: `${owner}@example.test`, firstName: 'Asha', lastName: 'Rao' });
  try {
    await inTenant(A, (tx) => tx.insert(s.memberships).values({ tenantId: A, userId: owner, role: 'member' }));
    const [co] = await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.companies).values({ tenantId: A, name: `Trigger Co ${stamp}` } as never).returning());
    const mkContact = async (email: string) =>
      (await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.contacts).values({ tenantId: A, companyId: co!.id, firstName: 'Tara', lastName: 'K', email }).returning()))[0]!.id;
    const mkDeal = async (contactId: string | null, createdAt?: Date) => {
      const [d] = await inTenant<Array<{ id: string }>>(A, (tx) =>
        tx
          .insert(s.deals)
          .values({ tenantId: A, name: `Trg deal ${Math.random().toString(36).slice(2, 8)}`, stage: 'proposal', companyId: co!.id, contactId, ownerId: owner, expectedCloseDate: '2027-03-31', ...(createdAt && { createdAt }) } as never)
          .returning(),
      );
      if (contactId) await inTenant(A, (tx) => tx.insert(s.dealContacts).values({ tenantId: A, dealId: d!.id, contactId, isPrimary: true }));
      return d!.id;
    };
    const mkCall = async (dealId: string | null) =>
      (await inTenant<Array<{ id: string }>>(A, (tx) =>
        tx
          .insert(s.calls)
          .values({ tenantId: A, provider: 'mock', providerCallId: `trg-${Math.random()}`, direction: 'outbound', userId: owner, leadId: dealId, fromNumber: '+919800000001', toNumber: '+919811122233', status: 'completed', notes: 'Discussed a pipe order.', startedAt: new Date() } as never)
          .returning(),
      ))[0]!.id;

    // ---- ingest -> crm/email.inbound_received
    const tEmail = `tara.${stamp}@trig.test`;
    const tContact = await mkContact(tEmail);
    const tDeal = await mkDeal(tContact);
    const mailbox = `${owner}@example.test`;
    const base = { tenantId: A, actorUserId: owner, mailboxEmail: mailbox, excludedDomains: [] as string[], excludedAddresses: [] as string[] };
    const gmsg = (from: string, to: string, ext: string) => ({
      externalId: ext, threadId: `th-${stamp}`, subject: 'Re: Pipe quote', snippet: 'Thanks, send it over.', timestamp: Date.now(),
      from: [{ email: from, name: 'X' }], to: [{ email: to, name: 'Y' }], cc: [],
    });
    const ext1 = `trg-in-${stamp}`;
    sent = [];
    const i1 = await runWithSystemContext(A, () => ingestSyncedMessage({ ...base, message: gmsg(tEmail, mailbox, ext1), direction: 'inbound' }));
    const inb = sent.filter((x) => x.name === 'crm/email.inbound_received');
    check(
      'trigger: ingest of a new inbound message sends inbound_received once with the email, entity and needsReview',
      i1.status === 'created' && inb.length === 1 && inb[0]!.data.tenantId === A && inb[0]!.data.emailId === i1.emailId && inb[0]!.data.entityType === 'deal' && inb[0]!.data.entityId === tDeal && inb[0]!.data.needsReview === false,
      { i1, sent },
    );
    sent = [];
    const i2 = await runWithSystemContext(A, () => ingestSyncedMessage({ ...base, message: gmsg(tEmail, mailbox, ext1), direction: 'inbound' }));
    check('trigger: re-ingest of the same message sends nothing', i2.status === 'duplicate' && sent.length === 0, { i2, sent });
    sent = [];
    const i3 = await runWithSystemContext(A, () => ingestSyncedMessage({ ...base, message: gmsg(mailbox, tEmail, `trg-out-${stamp}`), direction: 'outbound' }));
    check('trigger: outbound ingest sends nothing', i3.status === 'created' && sent.length === 0, { i3, sent });
    setIngestSendForTest(async () => {
      throw new Error('send down');
    });
    const i4 = await runWithSystemContext(A, () => ingestSyncedMessage({ ...base, message: gmsg(tEmail, mailbox, `trg-in2-${stamp}`), direction: 'inbound' }));
    check('trigger: a failing event send never fails ingest', i4.status === 'created', i4);
    setIngestSendForTest(send);

    // ---- inbound_received -> classification
    const clsMsg = (text: string) =>
      ({
        id: 'm', type: 'message', role: 'assistant', model: 'stub-haiku', stop_reason: 'end_turn', content: [{ type: 'text', text }],
        usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: null },
      }) as unknown as Msg;
    wf.setDiyaaDepsForTest({ send, classify: { create: async () => clsMsg(JSON.stringify({ label: 'other', confidence: 0.9, return_date: null, reasoning: 'stub' })), fetchBody: async () => 'Thanks.' } });
    const rIn = await wf.diyaaOnInboundReceivedHandler({ event: { data: { tenantId: A, emailId: i1.status === 'created' ? i1.emailId : '', entityType: 'deal', entityId: tDeal, needsReview: false } }, step });
    const clsRows = (await db.execute(sql`SELECT label FROM email_classifications WHERE tenant_id = ${A} AND email_id = ${i1.status === 'created' ? i1.emailId : null}`)) as unknown as Array<{ label: string }>;
    check('trigger: inbound_received handler classifies the reply', rIn.status === 'succeeded' && clsRows.length === 1 && clsRows[0]!.label === 'other', { rIn, clsRows });
    wf.setDiyaaDepsForTest({ send });

    // ---- call.summarized -> post_call request
    const pcDeal = await mkDeal(tContact);
    const callWithDeal = await mkCall(pcDeal);
    const callNoDeal = await mkCall(null);
    sent = [];
    const rc1 = await wf.diyaaOnCallSummarizedHandler({ event: { data: { tenantId: A, callId: callWithDeal } }, step });
    check(
      'trigger: call.summarized for a call with a deal -> one draft_requested post_call',
      rc1.status === 'sent' && sent.length === 1 && sent[0]!.name === 'ai/diyaa.draft_requested' &&
        JSON.stringify(sent[0]!.data) === JSON.stringify({ tenantId: A, kind: 'post_call', entityType: 'deal', entityId: pcDeal, sourceRef: callWithDeal }),
      { rc1, sent },
    );
    sent = [];
    const rc2 = await wf.diyaaOnCallSummarizedHandler({ event: { data: { tenantId: A, callId: callNoDeal } }, step });
    check('trigger: call.summarized for a call with no deal -> noop', rc2.status === 'noop' && sent.length === 0, { rc2, sent });

    // ---- card_ready -> first_touch request
    const cardId = '00000000-0000-4000-8000-00000000c0de';
    const prospectId = '00000000-0000-4000-8000-0000000000aa';
    sent = [];
    const rk1 = await wf.diyaaOnCardReadyHandler({ event: { data: { tenantId: A, cardId, entityType: 'company', entityId: co!.id } }, step });
    check('trigger: card_ready for a company -> noop', rk1.status === 'noop' && sent.length === 0, { rk1, sent });
    const rk2 = await wf.diyaaOnCardReadyHandler({ event: { data: { tenantId: A, cardId, entityType: 'prospect', entityId: prospectId } }, step });
    check(
      'trigger: card_ready for a prospect -> first_touch request',
      rk2.status === 'sent' && sent.length === 1 && sent[0]!.name === 'ai/diyaa.draft_requested' &&
        JSON.stringify(sent[0]!.data) === JSON.stringify({ tenantId: A, kind: 'first_touch', entityType: 'prospect', entityId: prospectId, sourceRef: cardId }),
      { rk2, sent },
    );

    // ---- diyaaDraft handler
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const okCreate = async (p: unknown) => {
      const user = String(((p as { messages: Array<{ content: unknown }> }).messages[0]?.content) ?? '');
      const ev = /\[((?:call|deal|note|email|prospect|stage_change):[0-9a-f-]{36})\]/.exec(user)?.[1] ?? 'none';
      return {
        ...clsMsg(
          JSON.stringify({
            subject: 'Following up on our call', body: 'Thanks for the call today.', claims: [{ text: 'We spoke today.', event_id: ev }], about_us: [], hook: null,
            cta: 'Friday call?', next_step: { text: 'Send quote', date: tomorrow }, reasoning: 'Follow-up.', confidence: 0.8,
          }),
        ),
        model: 'stub-sonnet',
      } as Msg;
    };
    const dDeal = await mkDeal(tContact);
    const dCall = await mkCall(dDeal);
    wf.setDiyaaDepsForTest({ send, draft: { create: okCreate } });
    const rd1 = await wf.diyaaDraftHandler({ event: { data: { tenantId: A, kind: 'post_call', entityType: 'deal', entityId: dDeal, sourceRef: dCall } }, step });
    check('trigger: diyaaDraft handler runs runDiyaaDraft (succeeded, suggestion created)', rd1.status === 'succeeded' && !!rd1.suggestionId, rd1);
    const dCall2 = await mkCall(dDeal);
    wf.setDiyaaDepsForTest({ send, draft: { create: async () => { throw new Error('network down'); } } });
    const threw = await throws(() => wf.diyaaDraftHandler({ event: { data: { tenantId: A, kind: 'post_call', entityType: 'deal', entityId: dDeal, sourceRef: dCall2 } }, step }));
    check('trigger: diyaaDraft handler throws inside the step on a retryable failure', threw);
    wf.setDiyaaDepsForTest({ send });

    // ---- idle cron
    const DAY = 86_400_000;
    const idleIds: string[] = [];
    for (let i = 0; i < 60; i++) idleIds.push(await mkDeal(tContact, new Date(Date.now() - (30 + i) * DAY)));
    // Oldest of all, but a call logged yesterday.
    const busy = await mkDeal(tContact, new Date(Date.now() - 200 * DAY));
    await db.execute(sql`INSERT INTO activity_logs (tenant_id, actor_user_id, entity_type, entity_id, action, metadata) VALUES (${A}, ${owner}, 'deal', ${busy}, 'call_logged', ${JSON.stringify({ occurredAt: new Date(Date.now() - DAY).toISOString() })}::jsonb)`);
    // Second oldest, already drafted for this idle period: a succeeded idle run after its last activity.
    const drafted = await mkDeal(tContact, new Date(Date.now() - 190 * DAY));
    await db.execute(sql`INSERT INTO agent_runs (tenant_id, agent_key, skill, trigger, entity_type, entity_id, idempotency_key, status) VALUES (${A}, 'diyaa', 'followup_draft', 'deal_idle', 'deal', ${drafted}, ${`trg-idle-${stamp}`}, 'succeeded')`);
    // Closed and ownerless deals never count.
    const [lost] = await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.deals).values({ tenantId: A, name: 'Trg lost', stage: 'lost', lostReason: 'Price', companyId: co!.id, ownerId: owner, createdAt: new Date(Date.now() - 300 * DAY) } as never).returning());
    const [noOwner] = await inTenant<Array<{ id: string }>>(A, (tx) => tx.insert(s.deals).values({ tenantId: A, name: 'Trg no owner', stage: 'proposal', companyId: co!.id, expectedCloseDate: '2027-03-31', createdAt: new Date(Date.now() - 300 * DAY) } as never).returning());

    sent = [];
    await wf.diyaaIdleDailyHandler({ step });
    const idleA = sent.filter((x) => x.name === 'ai/diyaa.draft_requested' && x.data.tenantId === A);
    const idleTargets = idleA.map((x) => x.data.entityId as string);
    check('idle cron: 60 idle deals -> 50 requests, all kind idle on deals', idleA.length === 50 && idleA.every((x) => x.data.kind === 'idle' && x.data.entityType === 'deal'), { n: idleA.length });
    check('idle cron: oldest first (the 50 oldest idle deals)', JSON.stringify(idleTargets) === JSON.stringify(idleIds.slice(10).reverse()), { first: idleTargets.slice(0, 3) });
    const firstRef = idleA[0]?.data.sourceRef as string | undefined;
    check('idle cron: sourceRef is the last activity ISO (created_at when no activity)', !!firstRef && Math.abs(Date.parse(firstRef) - (Date.now() - 89 * DAY)) < 60_000, firstRef);
    check('idle cron: a deal with activity yesterday -> none', !idleTargets.includes(busy));
    check('idle cron: a deal already drafted for this idle period -> none', !idleTargets.includes(drafted));
    check('idle cron: lost and ownerless deals -> none', !idleTargets.includes(lost!.id) && !idleTargets.includes(noOwner!.id));

    // A 'running' idle run hides its deal only while fresh; a stale claim (a crashed run) lets the deal back in.
    const staleRun = await mkDeal(tContact, new Date(Date.now() - 400 * DAY));
    const freshRun = await mkDeal(tContact, new Date(Date.now() - 401 * DAY));
    await db.execute(sql`INSERT INTO agent_runs (tenant_id, agent_key, skill, trigger, entity_type, entity_id, idempotency_key, status, claimed_at) VALUES (${A}, 'diyaa', 'followup_draft', 'deal_idle', 'deal', ${staleRun}, ${`trg-idle-stale-${stamp}`}, 'running', now() - interval '2 hours')`);
    await db.execute(sql`INSERT INTO agent_runs (tenant_id, agent_key, skill, trigger, entity_type, entity_id, idempotency_key, status, claimed_at) VALUES (${A}, 'diyaa', 'followup_draft', 'deal_idle', 'deal', ${freshRun}, ${`trg-idle-fresh-${stamp}`}, 'running', now())`);
    const idleNow = (await runWithSystemContext(A, () => wf.idleDeals(A, 7, new Date()))).map((d) => d.id);
    check('idle cron: a stale running idle run no longer hides its deal; a fresh one still does', idleNow.includes(staleRun) && !idleNow.includes(freshRun), { stale: idleNow.includes(staleRun), fresh: idleNow.includes(freshRun) });

    await setDiyaa({ call_transcribed: true, deal_idle: false, lead_created: true, email_received: true });
    sent = [];
    await wf.diyaaIdleDailyHandler({ step });
    check('idle cron: Diyaa idle trigger off -> none', sent.filter((x) => x.data.tenantId === A).length === 0, sent.length);
  } finally {
    wf.setDiyaaDepsForTest(null);
    setIngestSendForTest(null);
    await db.execute(sql`DELETE FROM users WHERE id = ${owner}`);
  }
}

async function sectionQueue(ctx: Ctx) {
  const { A, inTenant, s } = ctx;
  const { runWithTenantContext } = await import('../src/lib/db-context');
  const svc = await import('../src/lib/ai/suggestions/service');
  type Appliers = import('../src/lib/ai/suggestions/service').Appliers;

  const stamp = Date.now();
  const owner = `zz_diy_qown_${stamp}`;
  const viewer = { userId: owner, role: 'member' as const };
  const as = <T>(fn: () => Promise<T>) => runWithTenantContext({ tenantId: A, userId: owner }, fn);
  const applied: string[] = [];
  const appliers: Appliers = {
    next_step: async ({ suggestion }) => (applied.push(suggestion.id), { ok: true }),
  };

  await inTenant(A, (tx) => tx.insert(s.memberships).values({ tenantId: A, userId: owner, role: 'member' }));
  const [deal] = await inTenant<Array<{ id: string }>>(A, (tx) =>
    tx.insert(s.deals).values({ tenantId: A, name: `Queue deal ${stamp}`, stage: 'proposal', ownerId: owner, expectedCloseDate: '2027-03-31' } as never).returning(),
  );
  const dealId = deal!.id;
  const payload = {
    channel: 'email', kind: 'post_call', to: { contactId: null, email: 'bob@acme.test', name: 'Bob' }, contactId: null, companyId: null,
    prospectId: null, dealId, subject: 'Queue follow-up', body: 'Thanks for the call.', reasoning: 'r', cited_event_ids: [], cited_source_urls: [],
    cta: 'Friday?', next_step: { text: 'Call', date: '2027-01-10' }, confidence: 0.8, hook: null,
  };
  const mk = async (v: Record<string, unknown>) => {
    const [row] = await inTenant<Array<{ id: string }>>(A, (tx) =>
      tx
        .insert(s.aiSuggestions)
        .values({ tenantId: A, entityType: 'deal', entityId: dealId, sourceType: 'agent', sourceId: `q-${crypto.randomUUID()}`, model: 'stub', ...v } as never)
        .returning({ id: s.aiSuggestions.id }),
    );
    return row!.id;
  };
  const draft = await mk({ confidence: 0.8, agentKey: 'diyaa', suggestionType: 'email_draft', payload, evidence: [{ event_id: 'call:1', quote: 'call me' }] });
  const draft2 = await mk({ confidence: 0.8, agentKey: 'diyaa', suggestionType: 'email_draft', payload });
  const hi = await mk({ confidence: 0.9, agentKey: 'vedaa', field: 'next_step', suggestedValue: 'Send proposal', evidenceQuote: 'q', evidence: [{ quote: 'q' }] });
  const lo = await mk({ confidence: 0.7, field: 'next_step', suggestedValue: 'Call back', evidenceQuote: 'q', sourceType: 'email' });
  const row = (id: string) =>
    inTenant<Array<{ status: string; reviewReasonCode: string | null }>>(A, (tx) =>
      tx.select({ status: s.aiSuggestions.status, reviewReasonCode: s.aiSuggestions.reviewReasonCode }).from(s.aiSuggestions).where(sql`${s.aiSuggestions.id} = ${id}`),
    ).then((r) => r[0]!);

  const scope = { tenantId: A, userIds: [owner] };
  const list = (extra: Partial<Parameters<typeof svc.listSuggestions>[0]> = {}) =>
    as(() => svc.listSuggestions({ scope, entity: { type: 'deal', ids: [dealId] }, ...extra }));

  const all = await list();
  const d = all.find((r) => r.id === draft);
  check(
    'queue: list returns email_draft rows with payload',
    all.length === 4 && d?.suggestionType === 'email_draft' && d.field === null && d.payload.subject === 'Queue follow-up' && d.evidence.length === 1 && d.ownerId === owner && d.dealId === dealId && d.entityName === `Queue deal ${stamp}`,
    all.map((r) => [r.suggestionType, r.field]),
  );
  const drafts = await list({ types: ['email_draft'] });
  check('queue: type filter email_draft only', drafts.length === 2 && drafts.every((r) => r.suggestionType === 'email_draft'), drafts.map((r) => r.suggestionType));
  const fields = await list({ types: ['field_update'] });
  check('queue: type filter field_update only', fields.length === 2 && fields.every((r) => svc.isFieldRow(r)));
  const conf = await list({ minConfidence: 0.8 });
  check('queue: minConfidence 0.8 hides 0.7', conf.length === 3 && !conf.some((r) => r.id === lo), conf.map((r) => r.confidence));
  const diy = await list({ agentKey: 'diyaa' });
  check('queue: agent diyaa filter', diy.length === 2 && diy.every((r) => r.agentKey === 'diyaa'));
  const ents = await list({ entityTypes: ['prospect'] });
  check('queue: entityTypes filter', ents.length === 0 && (await list({ entityTypes: ['deal'] })).length === 4);
  check('queue: countMyPending counts a draft', (await as(() => svc.countMyPending(A, owner))) === 4);

  const acc = await as(() => svc.decideSuggestion({ tenantId: A, viewer, id: draft, action: 'accept' }, appliers));
  const edt = await as(() => svc.decideSuggestion({ tenantId: A, viewer, id: draft, action: 'edit', value: 'x' }, appliers));
  check(
    'queue: accept on a draft refused',
    !acc.ok && acc.message === 'Send drafts with Approve & send.' && !edt.ok && edt.message === 'Send drafts with Approve & send.' && (await row(draft)).status === 'pending',
    { acc, edt },
  );

  const noCode = await as(() => svc.decideSuggestion({ tenantId: A, viewer, id: draft, action: 'reject' }, appliers));
  const badCode = await as(() => svc.decideSuggestion({ tenantId: A, viewer, id: draft, action: 'reject', reasonCode: 'bogus' as never }, appliers));
  const pendingStill = (await row(draft)).status === 'pending';
  const rej = await as(() => svc.decideSuggestion({ tenantId: A, viewer, id: draft, action: 'reject', reasonCode: 'wrong_tone' }, appliers));
  const rejRow = await row(draft);
  check(
    'queue: reject with reasonCode stores it; agent row without code refused',
    !noCode.ok && noCode.message === 'Pick a reason.' && !badCode.ok && pendingStill && rej.ok && rejRow.status === 'rejected' && rejRow.reviewReasonCode === 'wrong_tone',
    { noCode, badCode, rej, rejRow },
  );

  const bulk = await as(() => svc.bulkDecideSuggestionsCore({ tenantId: A, viewer, ids: [hi, lo, draft2], action: 'accept' }, appliers));
  check(
    'queue: bulk accept: a 0.9 field_update accepted, a 0.7 one skipped, a draft skipped',
    bulk.accepted === 1 && bulk.rejected === 0 && bulk.failed.length === 2 &&
      bulk.failed.every((f) => f.message === 'Not eligible for bulk approve') && bulk.failed.some((f) => f.id === lo) && bulk.failed.some((f) => f.id === draft2) &&
      applied.length === 1 && applied[0] === hi && (await row(hi)).status === 'accepted' && (await row(lo)).status === 'pending' && (await row(draft2)).status === 'pending',
    bulk,
  );

  const many = Array.from({ length: 51 }, () => crypto.randomUUID());
  many[0] = lo;
  const big = await as(() => svc.bulkDecideSuggestionsCore({ tenantId: A, viewer, ids: many, action: 'reject', reasonCode: 'other' }, appliers));
  check(
    'queue: 51 ids refused',
    big.accepted === 0 && big.rejected === 0 && big.failed.length === 1 && big.failed[0]!.id === '*' && big.failed[0]!.message === 'At most 50 at a time.' && (await row(lo)).status === 'pending',
    big,
  );

  const bulkRejNo = await as(() => svc.bulkDecideSuggestionsCore({ tenantId: A, viewer, ids: [draft2], action: 'reject' }, appliers));
  const bulkRej = await as(() => svc.bulkDecideSuggestionsCore({ tenantId: A, viewer, ids: [draft2], action: 'reject', reasonCode: 'duplicate' }, appliers));
  check(
    'queue: bulk reject needs a reason for agent rows',
    bulkRejNo.rejected === 0 && bulkRejNo.failed[0]?.message === 'Pick a reason.' && bulkRej.rejected === 1 && (await row(draft2)).reviewReasonCode === 'duplicate',
    { bulkRejNo, bulkRej },
  );
}

async function sectionSuppressionActions(ctx: Ctx) {
  const { A, B } = ctx;
  const { runWithSystemContext } = await import('../src/lib/db-context');
  const act = await import('../src/lib/ai-teammates/diyaa/suppression-actions');
  const raw = await import('../src/lib/ai-teammates/diyaa/suppressions');
  const ADMIN = { tenantId: A, userId: 'admin-1', role: 'admin' as const };
  const REP = { tenantId: A, userId: 'rep-1', role: 'member' as const };
  const inA = <T,>(fn: () => Promise<T>) => runWithSystemContext(A, fn);

  const denied = await inA(() => act.addSuppressionCore(REP, 'blocked@z.com'));
  const none = await inA(() => raw.suppressedAmong(A, ['blocked@z.com']));
  check('addSuppressionAction non-admin -> forbidden', denied.ok === false && denied.reason === 'forbidden' && none.size === 0, { denied });

  const bad = await inA(() => act.addSuppressionCore(ADMIN, 'not an email'));
  check('addSuppressionAction invalid email -> invalid', bad.ok === false && bad.reason === 'invalid', bad);

  const added = await inA(() => act.addSuppressionCore(ADMIN, '  Listed@Z.com '));
  const again = await inA(() => act.addSuppressionCore(ADMIN, 'listed@z.com'));
  const rows = await inA(() => raw.listSuppressions(A));
  const mine = rows.find((r) => r.email === 'listed@z.com');
  check(
    'addSuppressionAction admin adds manual entry once; duplicate is friendly',
    added.ok === true && again.ok === false && again.reason === 'invalid' && /already/i.test(again.message) && mine?.reason === 'manual' && mine.source === 'manual' && mine.createdBy === 'admin-1',
    { added, again, mine },
  );

  const warnings = await inA(() => act.suppressionWarningsCore(REP, ['LISTED@z.com', 'other@z.com', 'bad address']));
  check(
    'suppressionWarningsAction returns the listed address with its date',
    warnings.length === 1 && warnings[0]!.email === 'listed@z.com' && !Number.isNaN(Date.parse(warnings[0]!.since)),
    warnings,
  );
  const many = await inA(() => act.suppressionWarningsCore(REP, Array.from({ length: 80 }, (_, i) => `p${i}@z.com`)));
  check('suppressionWarningsAction caps its input and never throws', Array.isArray(many) && many.length === 0, many);
  const other = await runWithSystemContext(B, () => act.suppressionWarningsCore({ tenantId: B }, ['listed@z.com']));
  check('suppressionWarningsAction does not leak another tenant', other.length === 0, other);

  const rmDenied = await inA(() => act.removeSuppressionCore(REP, mine!.id));
  const stillThere = await inA(() => raw.suppressedAmong(A, ['listed@z.com']));
  check('removeSuppressionAction non-admin -> forbidden', rmDenied.ok === false && rmDenied.reason === 'forbidden' && stillThere.size === 1, rmDenied);
  const rmOtherTenant = await runWithSystemContext(B, () => act.removeSuppressionCore({ tenantId: B, userId: 'x', role: 'admin' }, mine!.id));
  const stillThere2 = await inA(() => raw.suppressedAmong(A, ['listed@z.com']));
  check('removeSuppressionAction cannot remove another tenant row', rmOtherTenant.ok === false && stillThere2.size === 1, rmOtherTenant);
  const rm = await inA(() => act.removeSuppressionCore(ADMIN, mine!.id));
  const gone = await inA(() => raw.suppressedAmong(A, ['listed@z.com']));
  const rmBadId = await inA(() => act.removeSuppressionCore(ADMIN, 'nope'));
  check('removeSuppressionAction admin removes; bad id not_found', rm.ok === true && gone.size === 0 && rmBadId.ok === false && rmBadId.reason === 'not_found', { rm, rmBadId });
}

async function sectionUnsubscribe(ctx: Ctx) {
  const { A, B, inTenant, s } = ctx;
  const prevSecret = process.env.UNSUBSCRIBE_SECRET;
  process.env.UNSUBSCRIBE_SECRET = 'selftest-unsubscribe-secret';
  try {
    const tok = await import('../src/lib/ai-teammates/diyaa/unsubscribe-token');
    const un = await import('../src/lib/ai-teammates/diyaa/unsubscribe');
    const route = await import('../src/app/api/public/unsubscribe/[token]/route');
    const stamp = Date.now();
    // A unique client IP per run so reruns never share a rate-limit window.
    const ipBase = `selftest-unsub-${stamp}-${Math.random().toString(36).slice(2)}`;
    let ipN = 0;
    const post = (token: string, body: string, ip = `${ipBase}-${ipN++}`) =>
      route.POST(
        new Request(`http://localhost/api/public/unsubscribe/${token}`, {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-forwarded-for': ip },
          body,
        }),
        { params: Promise.resolve({ token }) },
      );
    const rowsFor = (tenantId: string, email: string) =>
      inTenant<Array<{ source: string; reason: string }>>(tenantId, (tx) =>
        tx.select({ source: s.emailSuppressions.source, reason: s.emailSuppressions.reason }).from(s.emailSuppressions).where(sql`${s.emailSuppressions.email} = ${email}`),
      );
    const countAll = async () =>
      (await inTenant<unknown[]>(A, (tx) => tx.select().from(s.emailSuppressions))).length + (await inTenant<unknown[]>(B, (tx) => tx.select().from(s.emailSuppressions))).length;

    // ---- link confirm
    const eLink = `unsub-link-${stamp}@acme.test`;
    const tLink = tok.signUnsubscribeToken({ tenantId: A, email: eLink })!;
    const rLink = await post(tLink, 'confirm=1');
    const supLink = await rowsFor(A, eLink);
    check(
      'unsubscribe: valid token POST confirm=1 -> listed with source link, 303 /unsubscribe/done, no-store',
      rLink.status === 303 && rLink.headers.get('location') === '/unsubscribe/done' && /no-store/.test(rLink.headers.get('cache-control') ?? '') &&
        supLink.length === 1 && supLink[0]!.source === 'link' && supLink[0]!.reason === 'unsubscribe',
      { status: rLink.status, loc: rLink.headers.get('location'), supLink },
    );
    const rAgain = await post(tLink, 'confirm=1');
    check('unsubscribe: repeat POST is idempotent (303, still one row)', rAgain.status === 303 && (await rowsFor(A, eLink)).length === 1);

    // ---- RFC 8058 one-click
    const eOne = `Unsub-One-${stamp}@Acme.test`;
    const tOne = tok.signUnsubscribeToken({ tenantId: A, email: eOne })!;
    const rOne = await post(tOne, 'List-Unsubscribe=One-Click');
    const supOne = await rowsFor(A, eOne.toLowerCase());
    check(
      'unsubscribe: POST List-Unsubscribe=One-Click -> listed with source one_click, 200 OK, no-store',
      rOne.status === 200 && (await rOne.text()) === 'OK' && /no-store/.test(rOne.headers.get('cache-control') ?? '') && supOne.length === 1 && supOne[0]!.source === 'one_click',
      { status: rOne.status, supOne },
    );

    // ---- bad bodies
    const eBody = `unsub-body-${stamp}@acme.test`;
    const tBody = tok.signUnsubscribeToken({ tenantId: A, email: eBody })!;
    const rEmpty = await post(tBody, '');
    const rWrong = await post(tBody, 'confirm=0&List-Unsubscribe=Maybe');
    check('unsubscribe: body without confirm=1 or One-Click -> 400, nothing listed', rEmpty.status === 400 && rWrong.status === 400 && (await rowsFor(A, eBody)).length === 0, { e: rEmpty.status, w: rWrong.status });

    // ---- preview
    const ePrev = `jane.preview-${stamp}@acme.test`;
    const tPrev = tok.signUnsubscribeToken({ tenantId: A, email: ePrev })!;
    const before = await countAll();
    const prev = await un.unsubscribePreview(tPrev);
    const after = await countAll();
    check('unsubscribe: unsubscribePreview never writes', before === after && (await rowsFor(A, ePrev)).length === 0, { before, after });
    check(
      'unsubscribe: preview returns only the masked email and workspace name',
      !!prev && JSON.stringify(Object.keys(prev).sort()) === '["maskedEmail","workspaceName"]' && prev.maskedEmail === tok.maskEmail(ePrev) && prev.workspaceName === 'ZZ DIY A' && !prev.maskedEmail.includes('preview'),
      prev,
    );

    // ---- tampered / truncated / garbage tokens
    const eTam = `unsub-tamper-${stamp}@acme.test`;
    const tTam = tok.signUnsubscribeToken({ tenantId: A, email: eTam })!;
    const [payload, sig] = tTam.split('.') as [string, string];
    const flipped = sig[0] === 'A' ? `B${sig.slice(1)}` : `A${sig.slice(1)}`;
    const otherPayload = Buffer.from(JSON.stringify({ t: B, e: eTam }), 'utf8').toString('base64url');
    const bad = [`${payload}.${flipped}`, tTam.slice(0, -3), `${otherPayload}.${sig}`, 'garbage', 'a'.repeat(5000), ''];
    const badBefore = await countAll();
    const badRes: Array<[number, number, string | null]> = [];
    for (const t of bad) {
      const l = await post(t, 'confirm=1');
      const o = await post(t, 'List-Unsubscribe=One-Click');
      badRes.push([l.status, o.status, l.headers.get('location')]);
    }
    const badPreviews = await Promise.all(bad.map((t) => un.unsubscribePreview(t)));
    const badCores = await Promise.all(bad.map((t) => un.unsubscribeCore(t, 'link')));
    check(
      'unsubscribe: tampered token -> nothing listed, same status as success',
      badRes.every(([l, o, loc]) => l === 303 && o === 200 && loc === '/unsubscribe/done') && (await countAll()) === badBefore &&
        badPreviews.every((p) => p === null) && badCores.every((c) => c.ok === false),
      { badRes, badPreviews, badCores },
    );

    // ---- token signed with another deployment's secret; token for a tenant that doesn't exist; non-uuid tenant
    process.env.UNSUBSCRIBE_SECRET = 'some-other-deployment-secret';
    const tForeign = tok.signUnsubscribeToken({ tenantId: B, email: `unsub-foreign-${stamp}@acme.test` })!;
    process.env.UNSUBSCRIBE_SECRET = 'selftest-unsubscribe-secret';
    const tGhost = tok.signUnsubscribeToken({ tenantId: '00000000-0000-4000-8000-000000000999', email: `ghost-${stamp}@acme.test` })!;
    const tNotUuid = tok.signUnsubscribeToken({ tenantId: "x' or 1=1 --", email: `nouuid-${stamp}@acme.test` })!;
    const foreignBefore = await countAll();
    const pForeign = await un.unsubscribePreview(tForeign);
    const cForeign = await un.unsubscribeCore(tForeign, 'one_click');
    const rForeign = await post(tForeign, 'List-Unsubscribe=One-Click');
    check(
      "unsubscribe: other tenant's secret-signed token -> null, nothing listed, same status",
      pForeign === null && cForeign.ok === false && rForeign.status === 200 && (await countAll()) === foreignBefore,
      { pForeign, cForeign, status: rForeign.status },
    );
    const { recentErrors } = await import('../src/lib/observability/events');
    const unsubErrors = () => recentErrors.recent().filter((e) => e.category === 'diyaa.unsubscribe');
    const errsBefore = unsubErrors().length;
    const pGhost = await un.unsubscribePreview(tGhost);
    const cGhost = await un.unsubscribeCore(tGhost, 'link');
    const rGhost = await post(tGhost, 'List-Unsubscribe=One-Click');
    const pNo = await un.unsubscribePreview(tNotUuid);
    const cNo = await un.unsubscribeCore(tNotUuid, 'link');
    check(
      'unsubscribe: unknown or non-uuid tenant in a validly signed token -> null / not ok (no error flag), success-shaped 200, nothing logged',
      pGhost === null && cGhost.ok === false && cGhost.error === undefined && rGhost.status === 200 && pNo === null && cNo.ok === false && cNo.error === undefined &&
        unsubErrors().length === errsBefore,
      { pGhost, cGhost, ghostStatus: rGhost.status, pNo, cNo, errs: unsubErrors().length - errsBefore },
    );

    // ---- good token, failing write: Postgres text rejects NUL, so this insert really fails
    const eNul = `nul\u0000-${stamp}@failing-write.test`;
    const tNul = tok.signUnsubscribeToken({ tenantId: A, email: eNul })!;
    const logged: string[] = [];
    const orig = { error: console.error, warn: console.warn, log: console.log };
    const spy = (...a: unknown[]) => void logged.push(a.map(String).join(' '));
    console.error = spy;
    console.warn = spy;
    console.log = spy;
    let cNul: Awaited<ReturnType<typeof un.unsubscribeCore>>;
    let rNul1: Response;
    let rNul2: Response;
    try {
      cNul = await un.unsubscribeCore(tNul, 'one_click');
      rNul1 = await post(tNul, 'List-Unsubscribe=One-Click');
      rNul2 = await post(tNul, 'confirm=1');
    } finally {
      Object.assign(console, orig);
    }
    const newErrs = unsubErrors().slice(0, unsubErrors().length - errsBefore);
    check(
      'unsubscribe: verified token whose write fails -> core {ok:false,error:true}, one-click 503 + Retry-After, form 303 /unsubscribe/done?error=1',
      cNul.ok === false && cNul.error === true && rNul1.status === 503 && rNul1.headers.get('retry-after') === '60' && /no-store/.test(rNul1.headers.get('cache-control') ?? '') &&
        rNul2.status === 303 && rNul2.headers.get('location') === '/unsubscribe/done?error=1',
      { cNul, s1: rNul1.status, s2: rNul2.status, loc: rNul2.headers.get('location') },
    );
    check(
      'unsubscribe: write failure is logged sanitised (no @, no address, no token in message, fields or log output)',
      newErrs.length === 3 && newErrs.every((e) => !e.message.includes('@') && !JSON.stringify(e.fields ?? {}).includes('@')) &&
        logged.length > 0 && logged.every((l) => !l.includes('failing-write') && !l.includes(tNul) && !l.includes(tNul.split('.')[1]!)),
      { newErrs: newErrs.map((e) => ({ m: e.message, f: e.fields })), logged },
    );

    // ---- missing secret
    delete process.env.UNSUBSCRIBE_SECRET;
    const pNoSecret = await un.unsubscribePreview(tPrev);
    process.env.UNSUBSCRIBE_SECRET = 'selftest-unsubscribe-secret';
    check('unsubscribe: no UNSUBSCRIBE_SECRET -> preview null', pNoSecret === null);

    // ---- rate limit: 30 per minute per IP, then 429
    const ip = `${ipBase}-rl`;
    const statuses: number[] = [];
    for (let i = 0; i < 31; i++) statuses.push((await post('garbage', 'confirm=1', ip)).status);
    check('unsubscribe: 31st request in a minute from one IP -> 429', statuses.slice(0, 30).every((x) => x === 303) && statuses[30] === 429, statuses);

    // ---- one-click has its own wide bucket (mailbox providers share IPs); the form keeps 30/min
    const ip1c = `${ipBase}-1c`;
    const oc1: number[] = [];
    for (let i = 0; i < 40; i++) oc1.push((await post('garbage', 'List-Unsubscribe=One-Click', ip1c)).status);
    const formAfter = (await post('garbage', 'confirm=1', ip1c)).status;
    const oc2: number[] = [];
    for (let i = 0; i < 260; i++) oc2.push((await post('garbage', 'List-Unsubscribe=One-Click', ip1c)).status);
    check(
      'unsubscribe: 40 one-click POSTs from one IP all 200 and the form bucket is untouched; 301st POST -> 429',
      oc1.every((x) => x === 200) && formAfter === 303 && oc2.slice(0, 259).every((x) => x === 200) && oc2[259] === 429,
      { oc1: [...new Set(oc1)], formAfter, oc2tail: oc2.slice(255) },
    );

    // ---- GET only redirects to the confirm page; it never lists anyone
    const eGet = `unsub-get-${stamp}@acme.test`;
    const tGet = tok.signUnsubscribeToken({ tenantId: A, email: eGet })!;
    const getRes = await route.GET(new Request(`http://localhost/api/public/unsubscribe/${tGet}`), { params: Promise.resolve({ token: tGet }) });
    check(
      'unsubscribe: GET -> 303 to the confirm page, nothing listed',
      getRes.status === 303 && getRes.headers.get('location') === `/unsubscribe/${tGet}` && (await rowsFor(A, eGet)).length === 0,
      { status: getRes.status, loc: getRes.headers.get('location') },
    );
    const mod = route as Record<string, unknown>;
    check('unsubscribe: route exports GET and POST, force-dynamic', typeof mod.GET === 'function' && typeof mod.POST === 'function' && mod.dynamic === 'force-dynamic', Object.keys(mod));
  } finally {
    if (prevSecret === undefined) delete process.env.UNSUBSCRIBE_SECRET;
    else process.env.UNSUBSCRIBE_SECRET = prevSecret;
  }
}

/**
 * End to end, everything stubbed (Claude, Gmail body, email provider): call summarised ->
 * draft -> owner sends -> reply ingested -> classified `interested` -> reply draft + Focus
 * hot_reply -> owner sends the reply -> hot_reply resolves. Its own tenant.
 */
async function sectionIntegration(ctx: Ctx) {
  const { inTenant: _unused, s, db } = ctx;
  void _unused;
  const { runWithSystemContext, runWithTenantContext, tenantTransaction } = await import('../src/lib/db-context');
  const st = await import('../src/lib/ai-teammates/core/settings');
  const wf = await import('../src/lib/inngest/workflows/diyaa');
  const { ingestSyncedMessage, setIngestSendForTest } = await import('../src/lib/email/gmail/ingest');
  const { setEmailProviderForTest, getSenderIdentity } = await import('../src/lib/email/providers/factory');
  const { buildFromHeader } = await import('../src/lib/email/from');
  const { sendDiyaaDraftCore } = await import('../src/lib/ai-teammates/diyaa/send');
  const { generateForTenant } = await import('../src/lib/focus/generate');
  type Msg = import('@anthropic-ai/sdk').default.Message;
  type Sent = import('../src/lib/email/providers/types').EmailMessageToSend;

  const stamp = Date.now();
  const [tc] = (await db.execute(sql`INSERT INTO tenants (name, slug) VALUES ('ZZ DIY E2E', ${`zz-diy-e2e-${stamp}`}) RETURNING id`)) as unknown as Array<{ id: string }>;
  const T = tc!.id;
  const inT: Ctx['inTenant'] = (tenantId, fn) => runWithSystemContext(tenantId, () => tenantTransaction(fn as never)) as never;
  const step = { run: <X>(_id: string, fn: () => Promise<X>) => fn(), sleep: async () => {} };
  const prevSecret = process.env.UNSUBSCRIBE_SECRET;
  process.env.UNSUBSCRIBE_SECRET = 'selftest-unsubscribe-secret';
  const owner = `zz_diy_e2e_${stamp}`;
  const ownerEmail = `${owner}@example.test`;
  try {
    await db.execute(sql`INSERT INTO organization_settings (tenant_id) VALUES (${T}) ON CONFLICT (tenant_id) DO NOTHING`);
    await db.execute(sql`UPDATE organization_settings SET ai_enabled = true WHERE tenant_id = ${T}`);
    await db.insert(s.users).values({ id: owner, email: ownerEmail, firstName: 'Asha', lastName: 'Rao' });
    await inT(T, (tx) => tx.insert(s.memberships).values({ tenantId: T, userId: owner, role: 'member' }));

    // 1. AI, Diyaa, followup_draft and every trigger on.
    await runWithSystemContext(T, () => st.updateAgentSettings(T, 'vedaa', { settings: { dailyCostCapUsd: 5 } }, 'selftest'));
    await runWithSystemContext(T, () =>
      st.updateAgentSettings(T, 'diyaa', { enabled: true, settings: { skills: { followup_draft: { enabled: true }, outreach_draft: { enabled: true } }, triggers: { call_transcribed: true, email_received: true, deal_idle: true, lead_created: true } } } as never, 'selftest'),
    );

    const [co] = await inT<Array<{ id: string }>>(T, (tx) => tx.insert(s.companies).values({ tenantId: T, name: `E2E Co ${stamp}` } as never).returning());
    const clientEmail = `ravi.${stamp}@e2e-client.test`;
    const [contact] = await inT<Array<{ id: string }>>(T, (tx) => tx.insert(s.contacts).values({ tenantId: T, companyId: co!.id, firstName: 'Ravi', lastName: 'K', email: clientEmail }).returning());
    const [deal] = await inT<Array<{ id: string }>>(T, (tx) =>
      tx.insert(s.deals).values({ tenantId: T, name: `E2E deal ${stamp}`, stage: 'proposal', companyId: co!.id, contactId: contact!.id, ownerId: owner, expectedCloseDate: '2027-03-31' } as never).returning(),
    );
    await inT(T, (tx) => tx.insert(s.dealContacts).values({ tenantId: T, dealId: deal!.id, contactId: contact!.id, isPrimary: true }));
    const [call] = await inT<Array<{ id: string }>>(T, (tx) =>
      tx
        .insert(s.calls)
        .values({ tenantId: T, provider: 'mock', providerCallId: `e2e-${stamp}`, direction: 'outbound', userId: owner, leadId: deal!.id, contactId: contact!.id, fromNumber: '+919800000001', toNumber: '+919811122233', status: 'completed', notes: 'Discussed a pipe order for the new plant.', startedAt: new Date() } as never)
        .returning(),
    );

    // Stubs: events captured, Claude stubbed, provider = console-style recorder.
    type Ev = { name: string; data: Record<string, unknown> };
    let events: Ev[] = [];
    const sendEv = async (name: string, data: unknown) => {
      events.push({ name, data: data as Record<string, unknown> });
    };
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const reply = (text: string, model: string) =>
      ({
        id: 'm', type: 'message', role: 'assistant', model, stop_reason: 'end_turn', content: [{ type: 'text', text }],
        usage: { input_tokens: 500, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, server_tool_use: null },
      }) as unknown as Msg;
    const draftCreate = async (p: unknown) => {
      const user = String(((p as { messages: Array<{ content: unknown }> }).messages[0]?.content) ?? '');
      const ev = /\[((?:call|deal|note|email|prospect|stage_change):[0-9a-f-]{36})\]/.exec(user)?.[1] ?? 'none';
      return reply(
        JSON.stringify({
          subject: 'Following up on our call', body: 'Thanks for the call today. Happy to share the pipe specs.', claims: [{ text: 'We discussed a pipe order.', event_id: ev }], about_us: [], hook: null,
          cta: 'Can we talk on Friday?', next_step: { text: 'Call to confirm specs', date: tomorrow }, reasoning: 'Follow-up.', confidence: 0.8,
        }),
        'stub-sonnet',
      );
    };
    const outbox: Sent[] = [];
    setEmailProviderForTest({
      name: 'console',
      async send(m) {
        outbox.push(m);
        return { status: 'accepted', providerMessageId: `e2e-out-${outbox.length}` };
      },
    });
    wf.setDiyaaDepsForTest({
      send: sendEv,
      draft: { create: draftCreate },
      classify: { create: async () => reply(JSON.stringify({ label: 'interested', confidence: 0.92, return_date: null, reasoning: 'stub' }), 'stub-haiku'), fetchBody: async () => 'Sounds good, please send the price list and let us book a call.', draft: { create: draftCreate } },
    });
    setIngestSendForTest(sendEv);
    const sendAsOwner = (suggestionId: string) => runWithTenantContext({ tenantId: T, userId: owner }, () => sendDiyaaDraftCore({ tenantId: T, userId: owner, suggestionId }));
    const pendingDrafts = () =>
      db.execute(sql`SELECT id, status, payload FROM ai_suggestions WHERE tenant_id = ${T} AND agent_key = 'diyaa' AND suggestion_type = 'email_draft' ORDER BY created_at`) as unknown as Promise<Array<{ id: string; status: string; payload: Record<string, any> }>>; // eslint-disable-line @typescript-eslint/no-explicit-any
    const hotRows = () =>
      db.execute(sql`SELECT status::text, user_id, details FROM user_reminders WHERE tenant_id = ${T} AND deal_id = ${deal!.id} AND type = 'hot_reply'`) as unknown as Promise<Array<{ status: string; user_id: string; details: Record<string, unknown> }>>;

    // 2. Call summarised -> draft request -> draft.
    const rc = await wf.diyaaOnCallSummarizedHandler({ event: { data: { tenantId: T, callId: call!.id } }, step });
    const req = events.find((e) => e.name === 'ai/diyaa.draft_requested');
    check('e2e: call summarised -> one draft_requested for the deal', rc.status === 'sent' && events.length === 1 && req?.data.kind === 'post_call' && req.data.entityId === deal!.id, { rc, events });
    const rd = await wf.diyaaDraftHandler({ event: { data: req!.data as never }, step });
    const d1 = (await pendingDrafts())[0];
    check('e2e: draft handler creates a pending post_call draft to the contact', rd.status === 'succeeded' && !!d1 && d1.status === 'pending' && d1.payload.kind === 'post_call' && d1.payload.to?.email === clientEmail, { rd, d1 });

    // 3. Owner sends it: From and Reply-To are the owner's.
    const r1 = await sendAsOwner(d1!.id);
    const m1 = outbox[0];
    check(
      'e2e: owner send -> From "<Owner>" <system address>, Reply-To the owner, to the contact',
      r1.ok && outbox.length === 1 && m1?.from === buildFromHeader('Asha Rao', getSenderIdentity()) && m1?.replyTo === ownerEmail && JSON.stringify(m1?.to) === JSON.stringify([clientEmail]),
      { r1, m1 },
    );
    check('e2e: the draft is accepted after the send', (await pendingDrafts())[0]?.status === 'accepted');

    // 4. The client replies: simulated ingest -> classification.
    events = [];
    const message = {
      externalId: `e2e-in-${stamp}`, threadId: `th-e2e-${stamp}`, subject: 'Re: Following up on our call', snippet: 'Sounds good, please send the price list.', timestamp: Date.now(),
      from: [{ email: clientEmail, name: 'Ravi K' }], to: [{ email: ownerEmail, name: 'Asha' }], cc: [],
    };
    const ing = await runWithSystemContext(T, () => ingestSyncedMessage({ tenantId: T, actorUserId: owner, mailboxEmail: ownerEmail, excludedDomains: [], excludedAddresses: [], message, direction: 'inbound' }));
    const inb = events.find((e) => e.name === 'crm/email.inbound_received');
    check('e2e: ingest attaches the reply to the deal and announces it', ing.status === 'created' && inb?.data.entityType === 'deal' && inb.data.entityId === deal!.id && inb.data.needsReview === false, { ing, events });
    const rcl = await wf.diyaaOnInboundReceivedHandler({ event: { data: inb!.data as never }, step });
    check('e2e: inbound handler classifies the reply interested and drafts', rcl.status === 'succeeded' && rcl.label === 'interested' && rcl.action === 'draft', rcl);

    // 5. A reply draft exists and the owner has a hot_reply row.
    const all = await pendingDrafts();
    const replyDraft = all.find((d) => d.payload.kind === 'reply');
    check('e2e: a pending reply draft exists, linked to the inbound email and its classification', all.length === 2 && replyDraft?.status === 'pending' && replyDraft.payload.inReplyToEmailId === (ing.status === 'created' ? ing.emailId : null) && replyDraft.payload.classification?.label === 'interested', all);
    await generateForTenant(T);
    const hot = await hotRows();
    check('e2e: generateForTenant gives the owner one open hot_reply row for the deal', hot.length === 1 && hot[0]!.status === 'open' && hot[0]!.user_id === owner && hot[0]!.details.label === 'interested', hot);

    // 6. The owner sends the reply; the row resolves on the next refresh.
    await new Promise((r) => setTimeout(r, 50));
    const r2 = await sendAsOwner(replyDraft!.id);
    check('e2e: owner sends the reply draft', r2.ok && outbox.length === 2 && outbox[1]!.replyTo === ownerEmail, { r2 });
    await generateForTenant(T);
    const hot2 = await hotRows();
    check('e2e: after the reply is sent the hot_reply row resolves', hot2.length === 1 && hot2[0]!.status === 'resolved', hot2);
  } finally {
    wf.setDiyaaDepsForTest(null);
    setIngestSendForTest(null);
    setEmailProviderForTest(null);
    if (prevSecret === undefined) delete process.env.UNSUBSCRIBE_SECRET;
    else process.env.UNSUBSCRIBE_SECRET = prevSecret;
    await db.execute(sql`DELETE FROM users WHERE id = ${owner}`);
    await db.execute(sql`DELETE FROM tenants WHERE id = ${T}`);
  }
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
    await sectionDraft(ctx);
    await sectionSend(ctx);
    await sectionClassify(ctx);
    await sectionTriggers(ctx);
    await sectionQueue(ctx);
    await sectionSuppressionActions(ctx);
    await sectionUnsubscribe(ctx);
    await sectionIntegration(ctx);
  } catch (err) {
    check('selftest crashed', false, `${String(err)} | cause: ${String((err as { cause?: unknown }).cause ?? '')}`);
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
