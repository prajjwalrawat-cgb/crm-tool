import { config } from 'dotenv';
import { sql } from 'drizzle-orm';

config({ path: '.env.local' });
config();
// .env.local may hold real keys: nothing here may reach Google or Claude.
process.env.MAPS_API_KEY = '';
process.env.ANTHROPIC_API_KEY = '';

/**
 * DB-backed self-test for Today's Focus generation (Task 3). Throwaway tenants,
 * fixed `now`.
 *   tsx --require ./scripts/_shim-server-only.cjs scripts/selftest-focus-db.ts
 */

let exitCode = 0;
const results: Array<{ name: string; ok: boolean; detail?: string }> = [];
function check(name: string, ok: boolean, detail?: unknown) {
  results.push({ name, ok, detail: detail === undefined ? undefined : JSON.stringify(detail) });
  if (!ok) exitCode = 1;
}

const DAY = 86_400_000;
const NOW = new Date('2026-12-10T06:00:00Z'); // 11:30 IST, tenant-local today 2026-12-10
const ago = (days: number) => new Date(NOW.getTime() - days * DAY);
/** Raw SQL params must be strings (postgres.js does not bind Date in db.execute). */
const ts = (d: Date | null) => (d === null ? null : d.toISOString());
const at = () => NOW;

async function main() {
  const url = process.env.DATABASE_URL ?? '';
  if (!url.includes('127.0.0.1:15434')) throw new Error('refusing to run: DATABASE_URL is not the test DB');

  const { db, client } = await import('../src/db/index');
  const s = await import('../src/db/schema');
  const { runWithSystemContext, tenantTransaction } = await import('../src/lib/db-context');
  const { getFocusSettings, saveFocusSettings } = await import('../src/lib/focus/settings');
  const { loadActivity } = await import('../src/lib/focus/activity');
  const { generateForTenant, refreshForUser } = await import('../src/lib/focus/generate');
  const { FOCUS_DEFAULTS } = await import('../src/lib/focus/types');

  const stamp = Date.now();
  const mk = async (n: string) =>
    ((await db.execute(
      sql`INSERT INTO tenants (name, slug) VALUES (${'ZZ FOCUS ' + n}, ${`zz-focus-${n}-${stamp}`}) RETURNING id`,
    )) as unknown as Array<{ id: string }>)[0]!.id;
  const A = await mk('a');
  const B = await mk('b');
  const inT = <T,>(t: string, fn: (tx: Parameters<Parameters<typeof tenantTransaction>[0]>[0]) => Promise<T>) =>
    runWithSystemContext(t, () => tenantTransaction(fn as never)) as Promise<T>;

  const uid = (n: string) => `zz_focus_${n}_${stamp}`;
  const U = { r1: uid('r1'), r2: uid('r2'), susp: uid('susp'), ghost: uid('ghost'), b1: uid('b1') };

  const extraTenants: string[] = [];
  try {
    await db.insert(s.users).values(
      Object.entries(U).map(([k, id]) => ({ id, email: `${id}@example.test`, firstName: k.toUpperCase(), lastName: 'Zz' })),
    );
    await db.insert(s.memberships).values([
      { tenantId: A, userId: U.r1, role: 'member' as const },
      { tenantId: A, userId: U.r2, role: 'member' as const },
      { tenantId: A, userId: U.susp, role: 'member' as const, status: 'suspended' as const },
      { tenantId: B, userId: U.b1, role: 'member' as const },
    ]);

    // ------------------------------------------------------------ fixtures
    const FAR = '2027-03-01';
    const deal = async (
      tenantId: string,
      name: string,
      o: { owner?: string | null; stage?: string; prob?: number | null; close?: string | null; createdDaysAgo?: number; amount?: number } = {},
    ) => {
      const stage = o.stage ?? 'qualified';
      const close = o.close !== undefined ? o.close : ['proposal', 'negotiation', 'won'].includes(stage) ? FAR : null;
      const rows = (await db.execute(sql`
        INSERT INTO deals (tenant_id, name, stage, owner_id, probability, expected_close_date, amount_minor, created_at, lost_reason)
        VALUES (${tenantId}, ${'ZZ ' + name}, ${stage}::deal_stage, ${o.owner === undefined ? U.r1 : o.owner},
                ${o.prob ?? null}, ${close}, ${o.amount ?? 100000}, ${ts(ago(o.createdDaysAgo ?? 30))},
                ${stage === 'lost' ? 'price' : null})
        RETURNING id`)) as unknown as Array<{ id: string }>;
      return rows[0]!.id;
    };
    const task = async (tenantId: string, dealId: string, due: string | null, status = 'todo', completedAt: Date | null = null) =>
      ((await db.execute(sql`
        INSERT INTO tasks (tenant_id, title, status, due_date, entity_type, entity_id, created_by, assigned_user_id, completed_at)
        VALUES (${tenantId}, 'ZZ follow up', ${status}::task_status, ${due}, 'deal', ${dealId}, ${U.r1}, ${U.r1}, ${ts(completedAt)})
        RETURNING id`)) as unknown as Array<{ id: string }>)[0]!.id;
    const activity = async (tenantId: string, dealId: string, action: string, createdAt: Date, metadata: Record<string, unknown> = {}) =>
      db.execute(sql`
        INSERT INTO activity_logs (tenant_id, actor_user_id, entity_type, entity_id, action, metadata, created_at)
        VALUES (${tenantId}, ${U.r1}, 'deal', ${dealId}, ${action}, ${JSON.stringify(metadata)}::jsonb, ${ts(createdAt)})`);
    let qn = 0;
    const quote = async (
      tenantId: string,
      dealId: string,
      o: { status: string; sentAt?: Date | null; revision?: number; replyAt?: Date | null },
    ) =>
      ((await db.execute(sql`
        INSERT INTO quotes (tenant_id, deal_id, quote_number, revision, status, template_snapshot, seller, buyer,
                            quote_date, valid_until, sent_at, reply_recorded_at)
        VALUES (${tenantId}, ${dealId}, ${`ZZF-${stamp}-${++qn}`}, ${o.revision ?? 1}, ${o.status}::quote_status,
                '{}'::jsonb, '{}'::jsonb, '{}'::jsonb, '2026-12-01', '2026-12-31', ${ts(o.sentAt ?? null)}, ${ts(o.replyAt ?? null)})
        RETURNING id`)) as unknown as Array<{ id: string }>)[0]!.id;

    const D = {
      overdue: await deal(A, 'overdue'),
      closing: await deal(A, 'closing', { close: '2026-12-13' }),
      warm: await deal(A, 'warm', { stage: 'proposal' }),
      quote: await deal(A, 'quote'),
      noNext: await deal(A, 'nonext'),
      quiet: await deal(A, 'quiet'),
      hold: await deal(A, 'hold', { stage: 'hold', close: '2026-12-11' }),
      lost: await deal(A, 'lost', { stage: 'lost' }),
      lead: await deal(A, 'lead', { stage: 'lead' }),
      ghost: await deal(A, 'ghost', { owner: U.ghost }),
      susp: await deal(A, 'susp', { owner: U.susp }),
      unowned: await deal(A, 'unowned', { owner: null }),
      fresh: await deal(A, 'fresh', { createdDaysAgo: 1 }),
      meeting: await deal(A, 'meeting'),
      prob: await deal(A, 'prob', { prob: 50 }),
      occurred: await deal(A, 'occurred', { stage: 'proposal' }),
      badOcc: await deal(A, 'badocc', { stage: 'proposal' }),
      warm4: await deal(A, 'warm4', { stage: 'negotiation' }),
      qEmail: await deal(A, 'qemail'),
      qCall: await deal(A, 'qcall'),
      qReply: await deal(A, 'qreply'),
      qDraft: await deal(A, 'qdraft'),
      qOld: await deal(A, 'qold'),
      deleted: await deal(A, 'deleted'),
      // one warm deal per real-activity source, each source the only (and newest) row on its deal
      srcTask: await deal(A, 'src-task', { stage: 'proposal' }),
      srcNote: await deal(A, 'src-note', { stage: 'proposal' }),
      srcCall: await deal(A, 'src-call', { stage: 'proposal' }),
      srcSent: await deal(A, 'src-sent', { stage: 'proposal' }),
      srcSynced: await deal(A, 'src-synced', { stage: 'proposal' }),
      srcReply: await deal(A, 'src-reply', { stage: 'proposal' }),
      srcOther: await deal(A, 'src-other', { stage: 'proposal' }),
      srcMeetLog: await deal(A, 'src-meetlog', { stage: 'proposal' }),
      srcCheckout: await deal(A, 'src-checkout', { stage: 'proposal' }),
      qMeetLog: await deal(A, 'q-meetlog'),
      qCheckout: await deal(A, 'q-checkout'),
      qLocal: await deal(A, 'q-local'),
    };
    await db.execute(sql`UPDATE deals SET deleted_at = ${ts(ago(1))} WHERE id = ${D.deleted}`);
    const bDeal = await deal(B, 'b-nonext', { owner: U.b1 });

    const overdueTask = await task(A, D.overdue, '2026-12-08');
    await task(A, D.quiet, '2026-12-12');
    await db.execute(sql`INSERT INTO notes (tenant_id, body, author_user_id, entity_type, entity_id, created_at)
      VALUES (${A}, 'ZZ note', ${U.r1}, 'deal', ${D.quiet}, ${ts(ago(1))})`);
    // an old completed task is activity but not an open task
    await task(A, D.quiet, '2026-11-01', 'completed', ago(2));
    await activity(A, D.warm, 'call_logged', ago(10));
    await activity(A, D.warm, 'stage_changed', ago(1)); // field edits are not activity
    await activity(A, D.occurred, 'call_logged', ago(1), { occurredAt: '2026-11-30' });
    await activity(A, D.badOcc, 'call_logged', ago(1), { occurredAt: '2026-02-30' });
    await activity(A, D.badOcc, 'meeting_logged', ago(1), { occurredAt: 'yesterday-ish' });
    await activity(A, D.warm4, 'email_sent', ago(4));
    await db.execute(sql`INSERT INTO meetings (tenant_id, deal_id, owner_id, title, start_at, end_at)
      VALUES (${A}, ${D.meeting}, ${U.r1}, 'ZZ visit', ${ts(new Date(NOW.getTime() + DAY))}, ${ts(new Date(NOW.getTime() + DAY + 3_600_000))})`);
    // a cancelled upcoming meeting does not count as a next step
    await db.execute(sql`INSERT INTO meetings (tenant_id, deal_id, owner_id, title, start_at, end_at, status)
      VALUES (${A}, ${D.noNext}, ${U.r1}, 'ZZ cancelled', ${ts(new Date(NOW.getTime() + DAY))}, ${ts(new Date(NOW.getTime() + DAY + 3_600_000))}, 'cancelled')`);

    const checkedOut = (dealId: string, at: Date) =>
      db.execute(sql`INSERT INTO meetings (tenant_id, deal_id, owner_id, title, start_at, end_at, status, checked_in_at, checked_out_at)
        VALUES (${A}, ${dealId}, ${U.r1}, 'ZZ done visit', ${ts(new Date(at.getTime() - 3_600_000))}, ${ts(at)}, 'checked_out',
                ${ts(new Date(at.getTime() - 3_600_000))}, ${ts(at)})`);
    await task(A, D.srcTask, '2026-11-01', 'completed', ago(2));
    await db.execute(sql`INSERT INTO notes (tenant_id, body, author_user_id, entity_type, entity_id, created_at)
      VALUES (${A}, 'ZZ note', ${U.r1}, 'deal', ${D.srcNote}, ${ts(ago(2))})`);
    await activity(A, D.srcCall, 'call_logged', ago(2));
    await activity(A, D.srcSent, 'email_sent', ago(2));
    await activity(A, D.srcSynced, 'email_synced', ago(2), { direction: 'outbound' });
    await activity(A, D.srcReply, 'automation_note', ago(2), { kind: 'quote_reply_recorded' });
    await activity(A, D.srcOther, 'automation_note', ago(2), { kind: 'something_else' }); // not activity
    await activity(A, D.srcMeetLog, 'meeting_logged', ago(2));
    await checkedOut(D.srcCheckout, ago(2));

    await quote(A, D.quote, { status: 'sent', sentAt: ago(6) });
    await quote(A, D.qMeetLog, { status: 'sent', sentAt: ago(6) });
    await activity(A, D.qMeetLog, 'meeting_logged', ago(3));
    await quote(A, D.qCheckout, { status: 'sent', sentAt: ago(6) });
    await checkedOut(D.qCheckout, ago(3));
    // sent 2026-12-04 11:30 IST; a meeting logged for that (tenant-local) date = local noon, after the send
    await quote(A, D.qLocal, { status: 'sent', sentAt: ago(6) });
    await activity(A, D.qLocal, 'meeting_logged', ago(1), { occurredAt: '2026-12-04' });
    await quote(A, D.qEmail, { status: 'sent', sentAt: ago(6) });
    await db.execute(sql`INSERT INTO email_messages (tenant_id, actor_user_id, provider, direction, status, subject, text_body, sender,
        entity_type, entity_id, sent_at)
      VALUES (${A}, ${U.r1}, 'gmail', 'inbound', 'delivered', 'Re: quote', 'ok', 'client@example.test', 'deal', ${D.qEmail}, ${ts(ago(2))})`);
    await quote(A, D.qCall, { status: 'sent', sentAt: ago(6) });
    await db.execute(sql`INSERT INTO calls (tenant_id, provider, provider_call_id, direction, lead_id, from_number, to_number, status, started_at)
      VALUES (${A}, 'fake', ${`zzf-${stamp}`}, 'inbound', ${D.qCall}, '+910000000000', '+910000000001', 'completed', ${ts(ago(3))})`);
    await quote(A, D.qReply, { status: 'sent', sentAt: ago(6), replyAt: ago(2) });
    await quote(A, D.qDraft, { status: 'sent', sentAt: ago(6), revision: 1 });
    await quote(A, D.qDraft, { status: 'draft', revision: 2 });
    // inbound email BEFORE the latest sent revision does not answer it
    await quote(A, D.qOld, { status: 'superseded', sentAt: ago(20), revision: 1 });
    await quote(A, D.qOld, { status: 'sent', sentAt: ago(6), revision: 2 });
    await db.execute(sql`INSERT INTO email_messages (tenant_id, actor_user_id, provider, direction, status, subject, text_body, sender,
        entity_type, entity_id, sent_at)
      VALUES (${A}, ${U.r1}, 'gmail', 'inbound', 'delivered', 'Re: old', 'ok', 'client@example.test', 'deal', ${D.qOld}, ${ts(ago(15))})`);

    // ------------------------------------------------------------ helpers
    type Row = { user_id: string; deal_id: string; type: string; status: string; details: Record<string, unknown> };
    const reminders = async (t: string) =>
      (await db.execute(sql`SELECT user_id, deal_id, type::text, status::text, details FROM user_reminders WHERE tenant_id = ${t}`)) as unknown as Row[];
    const liveTypes = async (t: string, dealId: string, userId = U.r1) =>
      (await reminders(t))
        .filter((r) => r.deal_id === dealId && r.user_id === userId && (r.status === 'open' || r.status === 'snoozed'))
        .map((r) => r.type)
        .sort()
        .join(',');
    const expectTypes = async (name: string, dealId: string, want: string[], userId = U.r1) => {
      const got = await liveTypes(A, dealId, userId);
      check(name, got === [...want].sort().join(','), { got, want });
    };

    // ------------------------------------------------------------ settings
    const def = await inT(A, (tx) => getFocusSettings(tx, A));
    check('settings: defaults when no row', JSON.stringify(def) === JSON.stringify(FOCUS_DEFAULTS), def);
    const rejects = async (patch: Record<string, unknown>) => {
      try {
        await inT(A, (tx) => saveFocusSettings(tx, A, patch as never));
        return false;
      } catch {
        return true;
      }
    };
    check('settings: rejects warmStaleDays 0', await rejects({ warmStaleDays: 0 }));
    check('settings: rejects warmProbMin >= current warmProbMax', await rejects({ warmProbMin: 85 }));
    check('settings: rejects unknown stage', await rejects({ warmStages: ['won'] }));
    const saved = await inT(A, (tx) => saveFocusSettings(tx, A, { digestTime: '09:15', closingSoonDays: 7 }));
    const reread = await inT(A, (tx) => getFocusSettings(tx, A));
    check(
      'settings: save merges and persists',
      saved.digestTime === '09:15' && reread.digestTime === '09:15' && reread.warmStaleDays === 7 && reread.includeLeads === false,
      reread,
    );

    // ------------------------------------------------------------ activity helper
    const SRC = [D.srcTask, D.srcNote, D.srcCall, D.srcSent, D.srcSynced, D.srcReply, D.srcMeetLog, D.srcCheckout];
    const act = await inT(A, (tx) =>
      loadActivity(tx, A, [D.warm, D.quiet, D.occurred, D.badOcc, D.qEmail, D.qCall, D.noNext, D.srcOther, D.qMeetLog, D.qCheckout, D.qLocal, ...SRC], 'Asia/Kolkata'),
    );
    const near = (d: Date | null | undefined, want: Date) => !!d && Math.abs(d.getTime() - want.getTime()) < 1000;
    check('activity: call_logged counts; stage_changed does not', near(act.get(D.warm)?.lastActivityAt, ago(10)), act.get(D.warm));
    check('activity: notes/completed tasks count', near(act.get(D.quiet)?.lastActivityAt, ago(1)), act.get(D.quiet));
    check(
      'activity: metadata.occurredAt used',
      act.get(D.occurred)?.lastActivityAt?.toISOString() === '2026-11-30T06:30:00.000Z', // tenant-local noon
      act.get(D.occurred),
    );
    check('activity: invalid occurredAt falls back to created_at', near(act.get(D.badOcc)?.lastActivityAt, ago(1)), act.get(D.badOcc));
    check('activity: inbound email', near(act.get(D.qEmail)?.lastInboundAt, ago(2)), act.get(D.qEmail));
    check('activity: inbound call', near(act.get(D.qCall)?.lastInboundAt, ago(3)), act.get(D.qCall));
    const srcNames = ['completed task', 'note', 'call_logged', 'email_sent', 'email_synced', 'quote reply recorded', 'meeting_logged', 'checked-out Field Meeting'];
    SRC.forEach((id, i) => check(`activity source counts: ${srcNames[i]}`, near(act.get(id)?.lastActivityAt, ago(2)), act.get(id)));
    check('activity: other automation_note is not activity', !act.get(D.srcOther)?.lastActivityAt, act.get(D.srcOther));
    check('inbound: meeting_logged', near(act.get(D.qMeetLog)?.lastInboundAt, ago(3)), act.get(D.qMeetLog));
    check('inbound: checked-out Field Meeting', near(act.get(D.qCheckout)?.lastInboundAt, ago(3)), act.get(D.qCheckout));
    check(
      'inbound: date-only occurredAt is tenant-local noon',
      act.get(D.qLocal)?.lastInboundAt?.toISOString() === '2026-12-04T06:30:00.000Z',
      act.get(D.qLocal),
    );
    const none = act.get(D.noNext);
    check('activity: deal with nothing', !none || (none.lastActivityAt === null && none.lastInboundAt === null), none);
    const empty = await inT(A, (tx) => loadActivity(tx, A, [], 'Asia/Kolkata'));
    let badId = false;
    try {
      await inT(A, (tx) => loadActivity(tx, A, ["x'}"], 'Asia/Kolkata'));
    } catch {
      badId = true;
    }
    check('activity: non-uuid ids are rejected', badId);
    check('activity: empty input', empty.size === 0);

    // ------------------------------------------------------------ first generation
    const g1 = await generateForTenant(A, { now: at });
    check('generate: reports users and created', g1.users >= 2 && g1.created > 0 && g1.resolved === 0, g1);
    await expectTypes('overdue_followup fires (plus no_next_step)', D.overdue, ['overdue_followup', 'no_next_step']);
    await expectTypes('closing_soon fires', D.closing, ['closing_soon', 'no_next_step']);
    await expectTypes('warm_stale fires (stage_changed ignored)', D.warm, ['warm_stale', 'no_next_step']);
    await expectTypes('quote_unanswered fires', D.quote, ['quote_unanswered', 'no_next_step']);
    await expectTypes('no_next_step fires (cancelled meeting ignored)', D.noNext, ['no_next_step']);
    for (const [i, id] of SRC.entries()) await expectTypes(`${srcNames[i]} keeps a warm deal fresh`, id, ['no_next_step']);
    await expectTypes('other automation_note: warm deal still stale', D.srcOther, ['warm_stale', 'no_next_step']);
    await expectTypes('meeting_logged after send answers quote', D.qMeetLog, ['no_next_step']);
    await expectTypes('checked-out Field Meeting after send answers quote', D.qCheckout, ['no_next_step']);
    await expectTypes('meeting logged for the send date (local noon) answers quote', D.qLocal, ['no_next_step']);
    await expectTypes('future task + recent activity: nothing', D.quiet, []);
    await expectTypes('hold deal: nothing', D.hold, []);
    await expectTypes('lost deal: nothing', D.lost, []);
    await expectTypes('lead excluded by default', D.lead, []);
    await expectTypes('deleted deal: nothing', D.deleted, []);
    await expectTypes('new deal inside grace: nothing', D.fresh, []);
    await expectTypes('upcoming field meeting is a next step', D.meeting, []);
    await expectTypes('warm by probability fires warm_stale', D.prob, ['warm_stale', 'no_next_step']);
    await expectTypes('occurredAt (10 days ago) makes deal stale', D.occurred, ['warm_stale', 'no_next_step']);
    await expectTypes('bad occurredAt does not crash; created_at used', D.badOcc, ['no_next_step']);
    await expectTypes('warm 4 days stale: not yet at 7', D.warm4, ['no_next_step']);
    await expectTypes('inbound email answers quote', D.qEmail, ['no_next_step']);
    await expectTypes('inbound call answers quote', D.qCall, ['no_next_step']);
    await expectTypes('recorded reply answers quote', D.qReply, ['no_next_step']);
    await expectTypes('later draft: latest sent quote still unanswered', D.qDraft, ['quote_unanswered', 'no_next_step']);
    await expectTypes('inbound before the latest revision was sent does not answer it', D.qOld, ['quote_unanswered', 'no_next_step']);
    const all1 = await reminders(A);
    check(
      'no reminders for ghost / suspended owner / unowned deals',
      !all1.some((r) => [D.ghost, D.susp, D.unowned].includes(r.deal_id) || r.user_id === U.ghost || r.user_id === U.susp),
      all1.filter((r) => [D.ghost, D.susp, D.unowned].includes(r.deal_id)),
    );
    const od = all1.find((r) => r.deal_id === D.overdue && r.type === 'overdue_followup');
    check('overdue details carry the task', od?.details.id === overdueTask && od?.details.daysOverdue === 2, od?.details);
    const state1 = (await db.execute(
      sql`SELECT user_id, last_refreshed_at FROM user_focus_state WHERE tenant_id = ${A}`,
    )) as unknown as Array<{ user_id: string; last_refreshed_at: Date | string }>;
    check(
      'last_refreshed_at set for processed users',
      [U.r1, U.r2].every((u) => state1.some((r) => r.user_id === u && new Date(r.last_refreshed_at).getTime() === NOW.getTime())),
      state1,
    );

    // ------------------------------------------------------------ idempotent rerun
    const updatedBefore = (await db.execute(
      sql`SELECT max(updated_at) AS m FROM user_reminders WHERE tenant_id = ${A}`,
    )) as unknown as Array<{ m: string }>;
    // a second later: any needless write would bump updated_at past NOW
    const g2 = await generateForTenant(A, { now: () => new Date(NOW.getTime() + 1000) });
    const all2 = await reminders(A);
    const updatedAfter = (await db.execute(
      sql`SELECT max(updated_at) AS m FROM user_reminders WHERE tenant_id = ${A}`,
    )) as unknown as Array<{ m: string }>;
    check(
      'rerun creates no duplicates and touches nothing',
      g2.created === 0 && g2.resolved === 0 && g2.reopened === 0 && all2.length === all1.length &&
        String(updatedAfter[0]!.m) === String(updatedBefore[0]!.m),
      { g2, before: all1.length, after: all2.length },
    );

    // ------------------------------------------------------------ activity clears warm_stale
    const later = new Date(NOW.getTime() + 60_000);
    await activity(A, D.warm, 'call_logged', later);
    const ran = await refreshForUser(A, U.r1, { now: () => later, force: true });
    check('refreshForUser(force) runs', ran === true);
    await expectTypes('logging a call resolves warm_stale', D.warm, ['no_next_step']);
    const resolvedWarm = (await reminders(A)).find((r) => r.deal_id === D.warm && r.type === 'warm_stale');
    check('warm_stale row is resolved (not deleted)', resolvedWarm?.status === 'resolved', resolvedWarm);

    // ------------------------------------------------------------ completing the task clears overdue
    await db.execute(sql`UPDATE tasks SET status = 'completed', completed_at = ${ts(later)} WHERE id = ${overdueTask}`);
    await refreshForUser(A, U.r1, { now: () => later, force: true });
    await expectTypes('completing the task resolves overdue_followup', D.overdue, ['no_next_step']);

    // ------------------------------------------------------------ throttle
    check('refresh within 5 minutes is skipped', (await refreshForUser(A, U.r1, { now: () => new Date(later.getTime() + 4 * 60_000) })) === false);
    check('refresh after 5 minutes runs', (await refreshForUser(A, U.r1, { now: () => new Date(later.getTime() + 6 * 60_000) })) === true);
    check('force bypasses the throttle', (await refreshForUser(A, U.r1, { now: () => new Date(later.getTime() + 6 * 60_000), force: true })) === true);

    // ------------------------------------------------------------ dismissed holds until the episode ends
    await db.execute(sql`UPDATE user_reminders SET status = 'dismissed', dismiss_reason = 'Not relevant'
      WHERE tenant_id = ${A} AND deal_id = ${D.noNext} AND type = 'no_next_step' AND status = 'open'`);
    await generateForTenant(A, { now: at });
    await expectTypes('dismissed reminder is not re-created', D.noNext, []);
    await task(A, D.noNext, '2026-12-15');
    await generateForTenant(A, { now: at });
    const dism = (await reminders(A)).filter((r) => r.deal_id === D.noNext && r.type === 'no_next_step');
    check('condition cleared ends the dismissed episode (resolved)', dism.length === 1 && dism[0]!.status === 'resolved', dism);

    // ------------------------------------------------------------ owner change
    await db.execute(sql`UPDATE deals SET owner_id = ${U.r2} WHERE id = ${D.closing}`);
    const g3 = await generateForTenant(A, { now: at });
    await expectTypes('owner change: old owner reminders resolved', D.closing, [], U.r1);
    await expectTypes('owner change: new owner gets them', D.closing, ['closing_soon', 'no_next_step'], U.r2);
    check('owner change counted', g3.resolved >= 2 && g3.created >= 2, g3);
    await db.execute(sql`UPDATE deals SET owner_id = ${U.r1} WHERE id = ${D.closing}`);
    await refreshForUser(A, U.r2, { now: at, force: true });
    await expectTypes('refreshForUser resolves reminders on deals no longer owned', D.closing, [], U.r2);

    // ------------------------------------------------------------ include_leads + thresholds
    await inT(A, (tx) => saveFocusSettings(tx, A, { includeLeads: true, warmStaleDays: 3 }));
    await generateForTenant(A, { now: at });
    await expectTypes('include_leads: lead gets reminders', D.lead, ['no_next_step']);
    await expectTypes('warm_stale_days 3: 4-day-old activity now stale', D.warm4, ['warm_stale', 'no_next_step']);
    await inT(A, (tx) => saveFocusSettings(tx, A, { includeLeads: false, warmStaleDays: 7 }));
    await generateForTenant(A, { now: at });
    await expectTypes('include_leads off again: lead reminder resolved', D.lead, []);
    await expectTypes('warm_stale_days back to 7: resolved', D.warm4, ['no_next_step']);

    // ------------------------------------------------------------ cross-tenant isolation
    const bBefore = await reminders(B);
    check('generating A never writes B', bBefore.length === 0, bBefore.length);
    const aCount = (await reminders(A)).length;
    const gb = await generateForTenant(B, { now: at });
    const bAfter = await reminders(B);
    check(
      'generating B writes only B',
      gb.created === 1 && bAfter.length === 1 && bAfter[0]!.deal_id === bDeal && (await reminders(A)).length === aCount,
      { gb, bAfter },
    );
    const bRan = await refreshForUser(A, U.b1, { now: at, force: true });
    const b1InA = (await reminders(A)).filter((r) => r.user_id === U.b1);
    const b1StateInA = (await db.execute(
      sql`SELECT 1 FROM user_focus_state WHERE tenant_id = ${A} AND user_id = ${U.b1}`,
    )) as unknown as unknown[];
    check(
      'refreshForUser(A, user of B) writes nothing in A and leaves B alone',
      bRan === true && b1InA.length === 0 && b1StateInA.length === 0 && (await reminders(B)).length === 1,
      { bRan, b1InA, b1StateInA: b1StateInA.length },
    );

    // ------------------------------------------------------------ bulk: past the 65,535 bind-param limit
    const C = await mk('c');
    extraTenants.push(C);
    await db.insert(s.memberships).values({ tenantId: C, userId: U.b1, role: 'member' as const });
    const BULK = 9000;
    await db.execute(sql`INSERT INTO deals (tenant_id, name, stage, owner_id, created_at)
      SELECT ${C}, 'ZZ bulk ' || g, 'qualified', ${U.b1}, ${ts(ago(30))} FROM generate_series(1, ${BULK}) g`);
    const gc = await generateForTenant(C, { now: at });
    check(`bulk: ${BULK} reminders created in one run (chunked)`, gc.created === BULK, gc);
    await db.execute(sql`UPDATE deals SET stage = 'hold' WHERE tenant_id = ${C}`);
    const gc2 = await generateForTenant(C, { now: at });
    check(`bulk: ${BULK} reminders resolved in one run`, gc2.resolved === BULK && gc2.created === 0, gc2);
  } finally {
    await db.execute(sql`DELETE FROM tenants WHERE id IN (${A}, ${B})`);
    for (const x of extraTenants) await db.execute(sql`DELETE FROM tenants WHERE id = ${x}`);
    await db.execute(sql`DELETE FROM users WHERE id LIKE ${`zz_focus_%_${stamp}`}`);
  }

  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${!r.ok && r.detail ? `  ${r.detail}` : ''}`);
  const passed = results.filter((r) => r.ok).length;
  console.log(`\nfocus db selftest: ${passed} passed, ${results.length - passed} failed`);
  await client.end({ timeout: 5 });
  process.exit(exitCode);
}

main().catch((err) => {
  console.error('selftest fatal:', err);
  process.exit(1);
});
