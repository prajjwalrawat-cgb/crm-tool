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
    check('settings: rejects digestTime 09:15 (not a half-hour slot)', await rejects({ digestTime: '09:15' }));
    check('settings: rejects warmStaleDays 0', await rejects({ warmStaleDays: 0 }));
    check('settings: rejects warmProbMin >= current warmProbMax', await rejects({ warmProbMin: 85 }));
    check('settings: rejects unknown stage', await rejects({ warmStages: ['won'] }));
    const saved = await inT(A, (tx) => saveFocusSettings(tx, A, { digestTime: '09:30', closingSoonDays: 7 }));
    const reread = await inT(A, (tx) => getFocusSettings(tx, A));
    check(
      'settings: save merges and persists',
      saved.digestTime === '09:30' && reread.digestTime === '09:30' && reread.warmStaleDays === 7 && reread.includeLeads === false,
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

    // ================================================================ service (Task 4)
    const svc = await import('../src/lib/focus/service');
    const { recordQuoteReply } = await import('../src/lib/focus/quotes');
    const { dayStartUtc, addDays, localDay } = await import('../src/lib/reports/manager/time');
    const { FocusError, DISMISS_REASONS } = svc;
    const TZ = 'Asia/Kolkata';
    const F = await mk('svc');
    extraTenants.push(F);
    const FU = { f1: uid('f1'), f2: uid('f2'), f3: uid('f3'), fm: uid('fm'), fm2: uid('fm2'), fa: uid('fa'), fv: uid('fv') };
    await db.insert(s.users).values(
      Object.entries(FU).map(([k, id]) => ({ id, email: `${id}@example.test`, firstName: k.toUpperCase(), lastName: 'Zz' })),
    );
    await db.insert(s.memberships).values([
      { tenantId: F, userId: FU.f1, role: 'member' as const, reportsToUserId: FU.fm },
      { tenantId: F, userId: FU.f2, role: 'member' as const, reportsToUserId: FU.fm },
      { tenantId: F, userId: FU.f3, role: 'member' as const },
      { tenantId: F, userId: FU.fm, role: 'manager' as const },
      { tenantId: F, userId: FU.fm2, role: 'manager' as const },
      { tenantId: F, userId: FU.fa, role: 'admin' as const },
      { tenantId: F, userId: FU.fv, role: 'viewer' as const },
    ]);
    const actor = (k: keyof typeof FU) =>
      ({
        tenantId: F,
        userId: FU[k],
        role: k === 'fm' || k === 'fm2' ? 'manager' : k === 'fa' ? 'admin' : k === 'fv' ? 'viewer' : 'member',
      }) as const;
    const rescored: string[] = [];
    const deps = (t: Date) => ({ now: () => t, rescore: async (_t: string, dealId: string) => void rescored.push(dealId) });
    const errCode = async (p: Promise<unknown>) => {
      try {
        await p;
        return 'ok';
      } catch (e) {
        return e instanceof FocusError ? e.code : `other:${(e as Error).message}`;
      }
    };
    const fco = ((await db.execute(
      sql`INSERT INTO companies (tenant_id, name) VALUES (${F}, 'ZZ Acme') RETURNING id`,
    )) as unknown as Array<{ id: string }>)[0]!.id;
    const fdeal = (name: string, o: Parameters<typeof deal>[2] = {}) => deal(F, name, { owner: FU.f1, ...o });
    const FD = {
      snz: await fdeal('svc-snz', { stage: 'proposal', amount: 900000 }),
      dn: await fdeal('svc-dn'),
      dis: await fdeal('svc-dis', { stage: 'proposal' }),
      q: await fdeal('svc-q', { stage: 'proposal' }),
      ns: await fdeal('svc-ns'),
      ns2: await fdeal('svc-ns2', { close: '2026-12-13' }),
      ns3: await fdeal('svc-ns3', { close: '2026-12-13' }),
      other: await fdeal('svc-other', { owner: FU.f2 }),
      outside: await fdeal('svc-outside', { owner: FU.f3 }),
      viewer: await fdeal('svc-viewer', { owner: FU.fv }),
    };
    await db.execute(sql`UPDATE deals SET company_id = ${fco} WHERE id = ${FD.snz}`);
    await db.execute(sql`UPDATE deals SET next_step = 'Call CFO' WHERE id = ${FD.ns3}`);
    for (const id of [FD.snz, FD.dis, FD.q]) await activity(F, id, 'call_logged', ago(10));
    const ftask = (dealId: string, due: string, title = 'ZZ follow up') =>
      db.execute(sql`INSERT INTO tasks (tenant_id, title, status, due_date, entity_type, entity_id, created_by, assigned_user_id)
        VALUES (${F}, ${title}, 'todo', ${due}, 'deal', ${dealId}, ${FU.f1}, ${FU.f1})`);
    await ftask(FD.ns2, '2026-12-25', 'Later');
    await ftask(FD.ns2, '2026-12-20', 'Send pricing');
    const q1 = await quote(F, FD.q, { status: 'sent', sentAt: ago(6) });
    const qDraftF = await quote(F, FD.ns, { status: 'draft' });
    const qViewer = await quote(F, FD.viewer, { status: 'sent', sentAt: ago(6) });
    await generateForTenant(F, { now: at });

    type FRow = { id: string; user_id: string; deal_id: string; type: string; status: string; snoozed_until: Date | string | null; dismiss_reason: string | null };
    const frem = async (dealId: string) =>
      (await db.execute(sql`SELECT id, user_id, deal_id, type::text, status::text, snoozed_until, dismiss_reason
        FROM user_reminders WHERE tenant_id = ${F} AND deal_id = ${dealId}`)) as unknown as FRow[];
    const fevents = async (event: string, dealId?: string) =>
      (await db.execute(sql`SELECT reminder_id, deal_id, dismiss_reason, user_id FROM focus_events
        WHERE tenant_id = ${F} AND event = ${event}::focus_event ${dealId ? sql`AND deal_id = ${dealId}` : sql``}`)) as unknown as Array<{
        reminder_id: string; deal_id: string; dismiss_reason: string | null; user_id: string;
      }>;
    const MIN = 60_000;
    const T = (ms: number) => new Date(NOW.getTime() + ms);
    const ids = (rows: Array<{ dealId: string }>) => rows.map((r) => r.dealId);

    // ------------------------------------------------------------ listToday mine
    const l0 = await svc.listToday(actor('f1'), 'mine', deps(T(10 * MIN)));
    const r0 = (id: string) => l0.rows.find((r) => r.dealId === id);
    check(
      'list mine: one row per own deal, nobody else\'s',
      [FD.snz, FD.dn, FD.dis, FD.q, FD.ns, FD.ns3].every((d) => ids(l0.rows).includes(d)) &&
        !ids(l0.rows).includes(FD.other) && !ids(l0.rows).includes(FD.outside) && l0.count === l0.rows.length,
      ids(l0.rows),
    );
    check(
      'list mine: deal summary, company, last activity days',
      r0(FD.snz)?.name === 'ZZ svc-snz' && r0(FD.snz)?.companyName === 'ZZ Acme' && r0(FD.snz)?.lastActivityDays === 10 &&
        r0(FD.snz)?.amountMinor === 900000 && r0(FD.snz)?.stage === 'proposal' && r0(FD.snz)?.ownerId === FU.f1,
      r0(FD.snz),
    );
    check('list mine: next step = nearest open future task "title · DD Mon"', r0(FD.ns2)?.nextStep === 'Send pricing · 20 Dec', r0(FD.ns2));
    check('list mine: next step falls back to deals.next_step', r0(FD.ns3)?.nextStep === 'Call CFO', r0(FD.ns3));
    check('list mine: next step null when none', r0(FD.dn)?.nextStep === null, r0(FD.dn));
    check('list mine: refreshedAt set', l0.refreshedAt instanceof Date, l0.refreshedAt);
    const l0b = await svc.listToday(actor('f1'), 'mine', deps(T(11 * MIN)));
    check('list mine: deterministic order', ids(l0b.rows).join() === ids(l0.rows).join());
    check('countOpenDeals = distinct deals with an open reminder', (await svc.countOpenDeals(actor('f1'), deps(T(11 * MIN)))) === l0.rows.length);

    // ------------------------------------------------------------ permissions
    check('rep acting on another rep\'s deal → not_found (reminders not revealed)',
      (await errCode(svc.actOnDeal(actor('f2'), FD.snz, { kind: 'done' }, deps(T(12 * MIN))))) === 'not_found');
    check('another rep\'s attempt left the reminders open', (await frem(FD.snz)).filter((r) => r.status === 'open').length === 2);
    check('act on a deal with no reminders → not_found',
      (await errCode(svc.actOnDeal(actor('f1'), '00000000-0000-4000-8000-000000000000', { kind: 'done' }, deps(T(12 * MIN))))) === 'not_found');
    check('listToday(team) as member → forbidden', (await errCode(svc.listToday(actor('f1'), 'team', deps(T(12 * MIN))))) === 'forbidden');
    check('dismiss with an unknown reason → validation',
      (await errCode(svc.actOnDeal(actor('f1'), FD.dis, { kind: 'dismiss', reason: 'meh' as never }, deps(T(12 * MIN))))) === 'validation');
    check('viewer may act on their own reminders',
      (await errCode(svc.actOnDeal(actor('fv'), FD.viewer, { kind: 'done' }, deps(T(12 * MIN))))) === 'ok');
    check('DISMISS_REASONS', DISMISS_REASONS.join() === 'not_relevant,already_handled,wrong_data,waiting_on_client');

    // ------------------------------------------------------------ snooze / done / dismiss
    await svc.actOnDeal(actor('f1'), FD.snz, { kind: 'snooze', until: '1d' }, deps(T(20 * MIN)));
    const snzRows = (await frem(FD.snz)).filter((r) => r.status === 'snoozed');
    check(
      'snooze: every open reason on the deal snoozed until tenant-local 00:00 tomorrow',
      snzRows.length === 2 && snzRows.every((r) => new Date(r.snoozed_until!).toISOString() === '2026-12-10T18:30:00.000Z'),
      snzRows,
    );
    check('snooze: one focus_event per reminder', (await fevents('snoozed', FD.snz)).length === 2);
    await svc.actOnDeal(actor('f1'), FD.dn, { kind: 'done' }, deps(T(20 * MIN)));
    check('done: one focus_event per reminder', (await fevents('done', FD.dn)).length === (await frem(FD.dn)).length);
    await svc.actOnDeal(actor('f1'), FD.dis, { kind: 'dismiss', reason: 'waiting_on_client' }, deps(T(20 * MIN)));
    const disRows = await frem(FD.dis);
    const disEv = await fevents('dismissed', FD.dis);
    check(
      'dismiss records the reason on every affected reminder and event',
      disRows.length === 2 && disRows.every((r) => r.status === 'dismissed' && r.dismiss_reason === 'waiting_on_client') &&
        disEv.length === 2 && disEv.every((e) => e.dismiss_reason === 'waiting_on_client' && e.user_id === FU.f1) &&
        new Set(disEv.map((e) => e.reminder_id)).size === 2,
      { disRows, disEv },
    );
    const l1 = await svc.listToday(actor('f1'), 'mine', deps(T(30 * MIN)));
    check('snoozed / done / dismissed deals hidden', ![FD.snz, FD.dn, FD.dis].some((d) => ids(l1.rows).includes(d)), ids(l1.rows));
    check('acting again on a hidden deal → not_found', (await errCode(svc.actOnDeal(actor('f1'), FD.dn, { kind: 'done' }, deps(T(31 * MIN))))) === 'not_found');

    await ftask(FD.snz, '2026-12-20'); // no_next_step no longer true
    const T1 = new Date(dayStartUtc('2026-12-11', TZ).getTime() + 10 * MIN);
    const l2 = await svc.listToday(actor('f1'), 'mine', deps(T1));
    const snzBack = l2.rows.find((r) => r.dealId === FD.snz);
    check('snooze per deal returns only still-true reasons', snzBack?.reasons.map((x) => x.type).join() === 'warm_stale', snzBack);
    check('done still hidden inside 3 days', !ids(l2.rows).includes(FD.dn));
    check('dismiss holds while the condition still fires', !ids(l2.rows).includes(FD.dis));
    const T3 = T(3 * DAY + 60 * MIN);
    const l3 = await svc.listToday(actor('f1'), 'mine', deps(T3));
    check('done returns after 3 days if still true', ids(l3.rows).includes(FD.dn), ids(l3.rows));
    check('dismissed still hidden after 3 days while firing', !ids(l3.rows).includes(FD.dis));

    // ------------------------------------------------------------ team view
    const f2StateBefore = (await db.execute(sql`SELECT last_refreshed_at FROM user_focus_state WHERE tenant_id = ${F} AND user_id = ${FU.f2}`)) as unknown as Array<{ last_refreshed_at: Date | string }>;
    const tm = await svc.listToday(actor('fm'), 'team', deps(T3));
    const owners = new Set(tm.rows.map((r) => r.ownerId));
    check(
      'manager team view shows team reps only',
      ids(tm.rows).includes(FD.other) && ids(tm.rows).includes(FD.dn) && !ids(tm.rows).includes(FD.outside) && !owners.has(FU.f3),
      { owners: [...owners] },
    );
    check('team view: ownerName on rows', tm.rows.find((r) => r.dealId === FD.other)?.ownerName === 'F2 Zz', tm.rows.find((r) => r.dealId === FD.other));
    check(
      'team view: perRepRefreshedAt per rep',
      !!tm.perRepRefreshedAt && tm.perRepRefreshedAt[FU.f1] instanceof Date && tm.perRepRefreshedAt[FU.f2] instanceof Date &&
        !(FU.f3 in tm.perRepRefreshedAt),
      tm.perRepRefreshedAt,
    );
    const f2StateAfter = (await db.execute(sql`SELECT last_refreshed_at FROM user_focus_state WHERE tenant_id = ${F} AND user_id = ${FU.f2}`)) as unknown as Array<{ last_refreshed_at: Date | string }>;
    check('team view does not refresh reps', String(f2StateBefore[0]?.last_refreshed_at) === String(f2StateAfter[0]?.last_refreshed_at));
    const tm2 = await svc.listToday(actor('fm2'), 'team', deps(T3));
    check('manager with no reports falls back to whole tenant', ids(tm2.rows).includes(FD.outside) && ids(tm2.rows).includes(FD.other));
    const ta = await svc.listToday(actor('fa'), 'team', deps(T3));
    check('admin team view: whole tenant', ids(ta.rows).includes(FD.outside) && ids(ta.rows).includes(FD.dn));

    // ------------------------------------------------------------ Client replied
    const T4 = T(3 * DAY + 70 * MIN);
    const before = (await frem(FD.q)).filter((r) => r.status === 'open').map((r) => r.type).sort().join();
    check('quote deal starts with quote_unanswered + warm_stale', before === 'no_next_step,quote_unanswered,warm_stale', before);
    check('recordQuoteReply by a viewer on their own deal → forbidden',
      (await errCode(recordQuoteReply(actor('fv'), qViewer, undefined, deps(T4)))) === 'forbidden');
    check('recordQuoteReply note > 500 → validation', (await errCode(recordQuoteReply(actor('f1'), q1, 'x'.repeat(501), deps(T4)))) === 'validation');
    check('recordQuoteReply on a draft quote → validation', (await errCode(recordQuoteReply(actor('f1'), qDraftF, undefined, deps(T4)))) === 'validation');
    check('recordQuoteReply unknown quote → not_found',
      (await errCode(recordQuoteReply(actor('f1'), '00000000-0000-4000-8000-000000000000', undefined, deps(T4)))) === 'not_found');
    rescored.length = 0;
    // A teammate (member, not the owner, no reporting line) may record it: same rule as editing the deal.
    await recordQuoteReply(actor('f2'), q1, '  Client said yes on WhatsApp ', deps(T4));
    const qrow = ((await db.execute(sql`SELECT reply_recorded_at, reply_recorded_by, reply_note FROM quotes WHERE id = ${q1}`)) as unknown as Array<{
      reply_recorded_at: Date | string; reply_recorded_by: string; reply_note: string;
    }>)[0];
    check(
      'recordQuoteReply sets the reply fields',
      new Date(qrow!.reply_recorded_at).getTime() === T4.getTime() && qrow!.reply_recorded_by === FU.f2 && qrow!.reply_note === 'Client said yes on WhatsApp',
      qrow,
    );
    const qlog = (await db.execute(sql`SELECT actor_user_id, metadata FROM activity_logs WHERE tenant_id = ${F} AND entity_type = 'deal'
      AND entity_id = ${FD.q} AND action = 'automation_note'`)) as unknown as Array<{ actor_user_id: string; metadata: Record<string, unknown> }>;
    check(
      'recordQuoteReply records a deal activity',
      qlog.length === 1 && qlog[0]!.metadata.kind === 'quote_reply_recorded' && qlog[0]!.metadata.quoteId === q1 &&
        qlog[0]!.metadata.note === 'Client said yes on WhatsApp' && qlog[0]!.actor_user_id === FU.f2,
      qlog,
    );
    const after = (await frem(FD.q)).filter((r) => r.status === 'open').map((r) => r.type).sort().join();
    check('recordQuoteReply clears quote_unanswered and counts as activity (warm_stale cleared)', after === 'no_next_step', after);
    check('recordQuoteReply queues a rescore', rescored.includes(FD.q), rescored);
    check('recordQuoteReply twice → validation', (await errCode(recordQuoteReply(actor('f1'), q1, undefined, deps(T4)))) === 'validation');

    await db.execute(sql`UPDATE quotes SET status = 'superseded' WHERE id = ${q1}`);
    const q2 = await quote(F, FD.q, { status: 'sent', sentAt: T(3 * DAY + 2 * 60 * MIN), revision: 2 });
    const T5 = T(9 * DAY + 3 * 60 * MIN);
    await refreshForUser(F, FU.f1, { now: () => T5, force: true });
    const qAgain = (await frem(FD.q)).filter((r) => r.status === 'open' && r.type === 'quote_unanswered');
    check('a new sent revision fires again', qAgain.length === 1, await frem(FD.q));
    await recordQuoteReply(actor('f3'), q2, undefined, deps(T5));
    check("a rep outside the owner's team can record a reply; the owner is refreshed",
      (await frem(FD.q)).filter((r) => r.status === 'open' && r.type === 'quote_unanswered').length === 0);

    // ------------------------------------------------------------ Set next step
    const T6 = new Date(T5.getTime() + 10 * MIN);
    const today6 = localDay(T6, TZ);
    check('setNextStep with a past date → validation',
      (await errCode(svc.setNextStep(actor('f1'), FD.ns, { text: 'Call', dueDate: addDays(today6, -1) }, deps(T6)))) === 'validation');
    check('setNextStep empty text → validation',
      (await errCode(svc.setNextStep(actor('f1'), FD.ns, { text: '   ', dueDate: today6 }, deps(T6)))) === 'validation');
    check('setNextStep text > 200 → validation',
      (await errCode(svc.setNextStep(actor('f1'), FD.ns, { text: 'x'.repeat(201), dueDate: today6 }, deps(T6)))) === 'validation');
    check('setNextStep bad date → validation',
      (await errCode(svc.setNextStep(actor('f1'), FD.ns, { text: 'Call', dueDate: '2026-02-30' }, deps(T6)))) === 'validation');
    check('setNextStep by another rep → forbidden',
      (await errCode(svc.setNextStep(actor('f2'), FD.ns, { text: 'Call', dueDate: today6 }, deps(T6)))) === 'forbidden');
    check('setNextStep by a viewer on their own deal → forbidden',
      (await errCode(svc.setNextStep(actor('fv'), FD.viewer, { text: 'Call', dueDate: today6 }, deps(T6)))) === 'forbidden');
    check('setNextStep by a manager on a deal outside their scope → forbidden',
      (await errCode(svc.setNextStep(actor('fm'), FD.outside, { text: 'Call', dueDate: today6 }, deps(T6)))) === 'forbidden');
    check('setNextStep unknown deal → not_found',
      (await errCode(svc.setNextStep(actor('f1'), '00000000-0000-4000-8000-000000000000', { text: 'Call', dueDate: today6 }, deps(T6)))) === 'not_found');
    check('ns has no_next_step before', (await frem(FD.ns)).some((r) => r.status === 'open' && r.type === 'no_next_step'));
    rescored.length = 0;
    const due6 = addDays(today6, 2);
    await svc.setNextStep(actor('f1'), FD.ns, { text: '  Call the CFO  ', dueDate: due6 }, deps(T6));
    const nsTask = (await db.execute(sql`SELECT type::text, status::text, title, due_date::text AS due, assigned_user_id, created_by
      FROM tasks WHERE tenant_id = ${F} AND entity_type = 'deal' AND entity_id = ${FD.ns}`)) as unknown as Array<Record<string, string>>;
    check(
      'setNextStep creates a followup task for the deal owner',
      nsTask.length === 1 && nsTask[0]!.type === 'followup' && nsTask[0]!.status === 'todo' && nsTask[0]!.title === 'Call the CFO' &&
        nsTask[0]!.due === due6 && nsTask[0]!.assigned_user_id === FU.f1 && nsTask[0]!.created_by === FU.f1,
      nsTask,
    );
    const nsDeal = (await db.execute(sql`SELECT next_step FROM deals WHERE id = ${FD.ns}`)) as unknown as Array<{ next_step: string }>;
    check('setNextStep updates deals.next_step', nsDeal[0]?.next_step === 'Call the CFO', nsDeal);
    check('setNextStep resolves no_next_step', !(await frem(FD.ns)).some((r) => r.status === 'open' && r.type === 'no_next_step'), await frem(FD.ns));
    check('setNextStep records an actioned event', (await fevents('actioned', FD.ns)).length >= 1);
    check('setNextStep queues a rescore', rescored.includes(FD.ns), rescored);
    await svc.setNextStep(actor('fm'), FD.ns3, { text: 'Visit plant', dueDate: today6 }, deps(T6));
    const ns3Task = (await db.execute(sql`SELECT assigned_user_id, created_by FROM tasks WHERE tenant_id = ${F} AND entity_id = ${FD.ns3}`)) as unknown as Array<Record<string, string>>;
    check('manager setNextStep on a rep\'s deal: assigned to the owner', ns3Task.length === 1 && ns3Task[0]!.assigned_user_id === FU.f1 && ns3Task[0]!.created_by === FU.fm, ns3Task);

    // ------------------------------------------------------------ first visit of the day
    const T7 = new Date(T6.getTime() + 10 * MIN);
    check('shouldAutoOpen true on the first visit', (await svc.shouldAutoOpen(actor('f1'), deps(T7))) === true);
    check('markPanelShown: first show today → true', (await svc.markPanelShown(actor('f1'), deps(T7))) === true);
    check('shouldAutoOpen false after markPanelShown the same local day', (await svc.shouldAutoOpen(actor('f1'), deps(new Date(T7.getTime() + MIN)))) === false);
    check('markPanelShown again the same day → false', (await svc.markPanelShown(actor('f1'), deps(new Date(T7.getTime() + 2 * MIN)))) === false);
    check('one shown event for the day', (await fevents('shown')).filter((e) => e.user_id === FU.f1).length === 1);
    const nextDay = new Date(dayStartUtc(addDays(localDay(T7, TZ), 1), TZ).getTime() + 60 * MIN);
    check('shouldAutoOpen true again the next local day', (await svc.shouldAutoOpen(actor('f1'), deps(nextDay))) === true);
    check('shouldAutoOpen false with no open deals', (await svc.shouldAutoOpen(actor('fa'), deps(nextDay))) === false);

    // ------------------------------------------------------------ headerState / skipRefresh / refreshAfterActivity
    const hs1 = await svc.headerState(actor('f1'), deps(nextDay));
    const cnt1 = await svc.countOpenDeals(actor('f1'), deps(nextDay));
    check('headerState count = countOpenDeals, autoOpen before shown', hs1.count === cnt1 && hs1.count > 0 && hs1.autoOpen === true, { hs1, cnt1 });
    await svc.markPanelShown(actor('f1'), deps(nextDay));
    check('headerState autoOpen false after shown', (await svc.headerState(actor('f1'), deps(new Date(nextDay.getTime() + MIN)))).autoOpen === false);
    const hsA = await svc.headerState(actor('fa'), deps(nextDay));
    check('headerState with nothing open', hsA.count === 0 && hsA.autoOpen === false, hsA);
    const hsBefore = (await svc.listToday(actor('f1'), 'mine', { ...deps(nextDay), skipRefresh: true })).refreshedAt;
    const hsLater = new Date(nextDay.getTime() + 30 * MIN);
    const skipped = await svc.listToday(actor('f1'), 'mine', { ...deps(hsLater), skipRefresh: true });
    check('listToday skipRefresh does not refresh', String(skipped.refreshedAt) === String(hsBefore), { before: hsBefore, after: skipped.refreshedAt });
    const fresh = await svc.listToday(actor('f1'), 'mine', deps(hsLater));
    check('listToday mine refreshes after the throttle', fresh.refreshedAt?.getTime() === hsLater.getTime(), fresh.refreshedAt);
    check('refreshAfterActivity coalesces within 2 s', (await svc.refreshAfterActivity(actor('f1'), deps(new Date(hsLater.getTime() + 1_000)))) === false);
    check('refreshAfterActivity runs after 2 s', (await svc.refreshAfterActivity(actor('f1'), deps(new Date(hsLater.getTime() + 2_500)))) === true);

    // Open panel (refresh) → log a call 3 s later → the action's refresh clears warm_stale.
    // (Same path as focusLogCallAction: the call_logged activity, then refreshAfterActivity.)
    const actDeal = await fdeal('svc-act', { stage: 'proposal', createdDaysAgo: 400 });
    const R = new Date(hsLater.getTime() + 60_000);
    await activity(F, actDeal, 'call_logged', new Date(R.getTime() - 10 * 86_400_000));
    await refreshForUser(F, FU.f1, { now: () => R, force: true }); // the panel's GET refresh
    check('act flow: warm_stale open after the panel refresh', (await frem(actDeal)).some((r) => r.type === 'warm_stale' && r.status === 'open'), await frem(actDeal));
    const R3 = new Date(R.getTime() + 3_000);
    await activity(F, actDeal, 'call_logged', R3);
    check('act flow: refreshAfterActivity 3 s later runs', (await svc.refreshAfterActivity(actor('f1'), deps(R3))) === true);
    check('act flow: logging a call 3 s after opening the panel resolves warm_stale',
      (await frem(actDeal)).some((r) => r.type === 'warm_stale' && r.status === 'resolved') && !(await frem(actDeal)).some((r) => r.type === 'warm_stale' && r.status === 'open'),
      await frem(actDeal));

    // ------------------------------------------------------------ snooze across a DST change (America/New_York)
    const G = await mk('dst');
    extraTenants.push(G);
    const gU = uid('g1');
    await db.insert(s.users).values({ id: gU, email: `${gU}@example.test`, firstName: 'G1', lastName: 'Zz' });
    await db.insert(s.memberships).values({ tenantId: G, userId: gU, role: 'member' as const });
    await db.execute(sql`INSERT INTO organization_settings (tenant_id, timezone) VALUES (${G}, 'America/New_York')
      ON CONFLICT (tenant_id) DO UPDATE SET timezone = EXCLUDED.timezone`);
    const gA = await deal(G, 'dst-a', { owner: gU, createdDaysAgo: 400 });
    const gB = await deal(G, 'dst-b', { owner: gU, createdDaysAgo: 400 });
    const DST_NOW = new Date('2026-03-07T17:00:00Z'); // 12:00 EST Sat; clocks spring forward Sun 2026-03-08
    await generateForTenant(G, { now: () => DST_NOW });
    const gActor = { tenantId: G, userId: gU, role: 'member' as const };
    await svc.actOnDeal(gActor, gA, { kind: 'snooze', until: '1d' }, { now: () => DST_NOW });
    await svc.actOnDeal(gActor, gB, { kind: 'snooze', until: '3d' }, { now: () => DST_NOW });
    const gUntil = async (dealId: string) =>
      ((await db.execute(sql`SELECT snoozed_until FROM user_reminders WHERE tenant_id = ${G} AND deal_id = ${dealId} AND status = 'snoozed'`)) as unknown as Array<{
        snoozed_until: Date | string;
      }>).map((r) => new Date(r.snoozed_until).toISOString());
    const ua = await gUntil(gA);
    const ub = await gUntil(gB);
    check('DST: snooze 1d → local 00:00 EST on 2026-03-08', ua.length === 1 && ua[0] === '2026-03-08T05:00:00.000Z', ua);
    check('DST: snooze 3d → local 00:00 EDT on 2026-03-10', ub.length === 1 && ub[0] === '2026-03-10T04:00:00.000Z', ub);

    // ------------------------------------------------------------ hot_reply (Diyaa)
    {
      const P = await mk('hot');
      extraTenants.push(P);
      const pu = uid('hot1');
      await db.insert(s.users).values({ id: pu, email: `${pu}@example.test`, firstName: 'Hot', lastName: 'Zz' });
      await db.insert(s.memberships).values({ tenantId: P, userId: pu, role: 'member' as const });
      const hd = async (name: string) => deal(P, name, { owner: pu });
      const inbound = async (dealId: string, sentAt: Date | null) =>
        ((await db.execute(sql`INSERT INTO email_messages (tenant_id, actor_user_id, provider, direction, status, subject, text_body, sender,
            entity_type, entity_id, sent_at, created_at)
          VALUES (${P}, ${pu}, 'gmail', 'inbound', 'delivered', 'Re: hi', 'x', 'client@example.test', 'deal', ${dealId}, ${ts(sentAt)}, ${ts(sentAt ?? ago(1))})
          RETURNING id`)) as unknown as Array<{ id: string }>)[0]!.id;
      const classify = async (dealId: string, emailId: string, label: string, createdAt: Date) =>
        db.execute(sql`INSERT INTO email_classifications (tenant_id, email_id, entity_type, entity_id, label, confidence, body_source, created_at)
          VALUES (${P}, ${emailId}, 'deal', ${dealId}, ${label}, 0.9, 'gmail', ${ts(createdAt)})`);
      const hotRows = async (dealId: string) =>
        ((await db.execute(sql`SELECT status::text, details FROM user_reminders
          WHERE tenant_id = ${P} AND deal_id = ${dealId} AND type = 'hot_reply'`)) as unknown as Array<{ status: string; details: Record<string, unknown> }>);
      const hotOpen = async (dealId: string) => (await hotRows(dealId)).filter((r) => r.status === 'open' || r.status === 'snoozed').length;

      const H1 = await hd('hot-interested');
      const e1 = await inbound(H1, ago(1));
      await classify(H1, e1, 'interested', ago(1));
      const H2 = await hd('hot-outbound');
      const e2 = await inbound(H2, ago(2));
      await classify(H2, e2, 'meeting_request', ago(2));
      const H3 = await hd('hot-rejected');
      const e3 = await inbound(H3, ago(1));
      await classify(H3, e3, 'interested', ago(1));
      const H4 = await hd('hot-old');
      const e4 = await inbound(H4, ago(8));
      await classify(H4, e4, 'interested', ago(8));
      const H5 = await hd('hot-notnow');
      const e5 = await inbound(H5, ago(1));
      await classify(H5, e5, 'not_now', ago(1));

      const H6 = await hd('hot-failed-outbound');
      const e6 = await inbound(H6, ago(1));
      await classify(H6, e6, 'interested', ago(1));
      await db.execute(sql`INSERT INTO email_messages (tenant_id, actor_user_id, provider, direction, status, subject, text_body, sender,
          entity_type, entity_id, created_at)
        VALUES (${P}, ${pu}, 'gmail', 'outbound', 'failed', 'Re: hi', 'never left', 'me@example.test', 'deal', ${H6}, ${ts(new Date(ago(1).getTime() + 3_600_000))})`);
      const H7 = await hd('hot-late-classified');
      const e7 = await inbound(H7, ago(8));
      await classify(H7, e7, 'interested', ago(0.5));

      await generateForTenant(P, { now: at });
      check('an interested classification -> hot_reply row after generateForTenant', (await hotOpen(H1)) === 1, await hotRows(H1));
      const h1d = (await hotRows(H1))[0]?.details ?? {};
      check('hot_reply details carry emailId, label, at', h1d.emailId === e1 && h1d.label === 'interested' && typeof h1d.at === 'string', h1d);
      check('meeting_request also fires', (await hotOpen(H2)) === 1);
      check('not_now does not fire', (await hotRows(H5)).length === 0);
      check('a classification 8 days old -> no row', (await hotRows(H4)).length === 0);
      await generateForTenant(P, { now: at });
      check('a failed outbound email does not count as an answer', (await hotOpen(H6)) === 1, await hotRows(H6));
      check('the 7-day window is the inbound email time, not the classification time', (await hotRows(H7)).length === 0, await hotRows(H7));
      check('the row survives a second generateForTenant', (await hotOpen(H1)) === 1 && (await hotRows(H1)).length === 1, await hotRows(H1));

      await db.execute(sql`INSERT INTO email_messages (tenant_id, actor_user_id, provider, direction, status, subject, text_body, sender,
          entity_type, entity_id, created_at)
        VALUES (${P}, ${pu}, 'gmail', 'outbound', 'sent', 'Re: hi', 'thanks', 'me@example.test', 'deal', ${H2}, ${ts(new Date(ago(2).getTime() + 3_600_000))})`);
      await generateForTenant(P, { now: at });
      check('an outbound email after it -> resolved on the next refresh', (await hotOpen(H2)) === 0 && (await hotRows(H2))[0]?.status === 'resolved', await hotRows(H2));
      check('an outbound email on another deal leaves the first alone', (await hotOpen(H1)) === 1);

      await db.execute(sql`INSERT INTO ai_suggestions (tenant_id, entity_type, entity_id, source_type, source_id, confidence, status, model,
          agent_key, suggestion_type, payload)
        VALUES (${P}, 'deal', ${H3}, 'agent', ${'zz-' + stamp}, 0.9, 'rejected', 'stub', 'diyaa', 'email_draft', ${JSON.stringify({ inReplyToEmailId: e3 })}::jsonb)`);
      await generateForTenant(P, { now: at });
      check('the reply draft rejected -> resolved', (await hotOpen(H3)) === 0 && (await hotRows(H3))[0]?.status === 'resolved', await hotRows(H3));
      check('hot_reply row is first in its deal rows (TYPE_ORDER)', (await hotOpen(H1)) === 1);
    }

    // ------------------------------------------------------------ morning cron + emails (Task 5)
    {
      const daily = await import('../src/lib/focus/daily');
      const { setMute } = await import('../src/lib/reports/manager/digest');
      const H = await mk('daily');
      const J = await mk('catchup');
      const K = await mk('disabled');
      extraTenants.push(H, J, K);
      const hu = { adm: uid('hadm'), h1: uid('hh1'), h2: uid('hh2'), h3: uid('hh3'), j1: uid('hj1'), k1: uid('hk1') };
      await db.insert(s.users).values(Object.values(hu).map((id) => ({ id, email: `${id}@example.test`, firstName: 'X', lastName: 'Zz' })));
      await db.insert(s.memberships).values([
        { tenantId: H, userId: hu.adm, role: 'admin' as const },
        { tenantId: H, userId: hu.h1, role: 'member' as const },
        { tenantId: H, userId: hu.h2, role: 'member' as const },
        { tenantId: H, userId: hu.h3, role: 'member' as const },
        { tenantId: J, userId: hu.j1, role: 'member' as const },
        { tenantId: K, userId: hu.k1, role: 'member' as const },
      ]);
      const deal2 = async (t: string, name: string, owner: string) =>
        db.execute(sql`INSERT INTO deals (tenant_id, name, stage, owner_id, amount_minor, created_at)
          VALUES (${t}, ${'ZZ ' + name}, 'qualified'::deal_stage, ${owner}, 100000, ${ts(ago(30))})`);
      await deal2(H, 'h1a', hu.h1);
      await deal2(H, 'h1b', hu.h1);
      await deal2(H, 'h2a', hu.h2);
      await deal2(H, 'h3a', hu.h3);
      await deal2(J, 'j1a', hu.j1);
      await deal2(K, 'k1a', hu.k1);
      // Kolkata (default tz) digest_time default 08:30
      for (const t of [H, J, K]) {
        await db.execute(sql`INSERT INTO organization_settings (tenant_id, timezone) VALUES (${t}, 'Asia/Kolkata')
          ON CONFLICT (tenant_id) DO UPDATE SET timezone = EXCLUDED.timezone`);
      }
      await inT(K, (tx) => saveFocusSettings(tx, K, { digestEnabled: false }));

      const T = (iso: string) => new Date(iso);
      const has = async (iso: string, t: string) => (await daily.dueTenants(T(iso))).includes(t);
      check('dueTenants: not before local digest_time (07:30 IST)', !(await has('2026-12-10T02:00:00Z', H)));
      check('dueTenants: due at 09:00 IST', await has('2026-12-10T03:30:00Z', H));
      check('dueTenants: catch-up later the same local day (11:00 IST, never run)', await has('2026-12-10T05:30:00Z', J));
      check('dueTenants: not after local midnight (00:01 IST next day, before digest_time)', !(await has('2026-12-10T18:31:00Z', J)));

      const sent: Array<{ to: string; subject: string; html: string | null }> = [];
      const send = async (m: { to: string[]; subject: string; html: string | null }) => {
        sent.push({ to: m.to[0]!, subject: m.subject, html: m.html });
        return { status: 'accepted' as const, providerMessageId: null };
      };
      const NOWH = T('2026-12-10T03:30:00Z');
      const r1 = await daily.runFocusDaily(H, { now: () => NOWH });
      check('runFocusDaily: first run generates', r1.ran === true && (r1.generated?.created ?? 0) >= 4, r1);
      const r2 = await daily.runFocusDaily(H, { now: () => NOWH });
      check('generate claim prevents a second run the same day', r2.ran === false, r2);
      check('dueTenants: claimed tenant not due again that day', !(await has('2026-12-10T10:00:00Z', H)));
      check('dueTenants: next local date is a new period', await has('2026-12-11T03:30:00Z', H));

      await inT(H, () => setMute(H, hu.h3, 'focus', true));
      const e1 = await daily.sendFocusEmails(H, { now: () => NOWH, send });
      const toH = sent.map((x) => x.to).sort();
      check('emails: reps h1,h2 + admin rollup; muted h3 skipped', JSON.stringify(toH) === JSON.stringify([`${hu.adm}@example.test`, `${hu.h1}@example.test`, `${hu.h2}@example.test`].sort()), toH);
      check('emails: counts', e1.reps === 2 && e1.managers === 1, e1);
      const h1mail = sent.find((x) => x.to.startsWith(hu.h1));
      check('rep email subject plural', h1mail?.subject === "Today's Focus: 2 deals need you", h1mail?.subject);
      const h2mail = sent.find((x) => x.to.startsWith(hu.h2));
      check('rep email subject singular', h2mail?.subject === "Today's Focus: 1 deal needs you", h2mail?.subject);
      check('rollup subject counts 3 reps', sent.some((x) => x.subject === 'Team focus: 3 reps with deals needing attention'), sent.map((x) => x.subject));
      const before = sent.length;
      await daily.sendFocusEmails(H, { now: () => NOWH, send });
      check('emails once per recipient per day (retry sends nothing)', sent.length === before, sent.length);
      await daily.sendFocusEmails(H, { now: () => T('2026-12-11T03:30:00Z'), send });
      check('emails again on a new local day', sent.length > before, sent.length);

      await daily.runFocusDaily(K, { now: () => NOWH });
      const kBefore = sent.length;
      const ek = await daily.sendFocusEmails(K, { now: () => NOWH, send });
      check('digestEnabled false skips emails', sent.length === kBefore && ek.reps === 0, ek);

      // ---- fix round 1: channels, manager scope, per-tenant email failure isolation
      const L = await mk('nochan');
      const M = await mk('mgrown');
      const N = await mk('mgscope');
      extraTenants.push(L, M, N);
      const nu = { l1: uid('nl1'), m1: uid('nm1'), mg: uid('nmg'), a: uid('na'), b: uid('nb'), adm: uid('nadm') };
      await db.insert(s.users).values([
        { id: nu.l1, email: `${nu.l1}@example.test`, firstName: 'Lone', lastName: 'Zz' },
        { id: nu.m1, email: `${nu.m1}@example.test`, firstName: 'Solo', lastName: 'Zz' },
        { id: nu.mg, email: `${nu.mg}@example.test`, firstName: 'Boss', lastName: 'Zz' },
        { id: nu.a, email: `${nu.a}@example.test`, firstName: 'Rrone', lastName: 'Zz' },
        { id: nu.b, email: `${nu.b}@example.test`, firstName: 'Rrtwo', lastName: 'Zz' },
        { id: nu.adm, email: `${nu.adm}@example.test`, firstName: 'Chief', lastName: 'Zz' },
      ]);
      await db.insert(s.memberships).values([
        { tenantId: L, userId: nu.l1, role: 'member' as const },
        { tenantId: M, userId: nu.m1, role: 'manager' as const },
        { tenantId: N, userId: nu.mg, role: 'manager' as const },
        { tenantId: N, userId: nu.a, role: 'member' as const, reportsToUserId: nu.mg },
        { tenantId: N, userId: nu.b, role: 'member' as const },
        { tenantId: N, userId: nu.adm, role: 'admin' as const },
      ]);
      await deal2(L, 'l1a', nu.l1);
      await deal2(M, 'm1a', nu.m1);
      await deal2(N, 'na1', nu.a);
      await deal2(N, 'nb1', nu.b);
      await deal2(N, 'nb2', nu.b);
      await inT(L, (tx) => saveFocusSettings(tx, L, { channels: ['in_app'] }));
      for (const t of [L, M, N]) await daily.runFocusDaily(t, { now: () => NOWH });

      sent.length = 0;
      const el = await daily.sendFocusEmails(L, { now: () => NOWH, send });
      check('channels without email skips emails', sent.length === 0 && el.reps === 0, el);

      sent.length = 0;
      const em = await daily.sendFocusEmails(M, { now: () => NOWH, send });
      check('manager with only own rows: own email, no rollup', em.reps === 1 && em.managers === 0 && !sent.some((x) => x.subject.startsWith('Team focus')), sent.map((x) => x.subject));

      sent.length = 0;
      await daily.sendFocusEmails(N, { now: () => NOWH, send });
      const mgMail = sent.find((x) => x.to.startsWith(nu.mg) && x.subject.startsWith('Team focus'));
      check('manager rollup shows only their reports', !!mgMail && mgMail.subject === 'Team focus: 1 rep with deals needing attention' && !!mgMail.html?.includes('Rrone') && !mgMail.html?.includes('Rrtwo'), mgMail?.subject);
      const admMail = sent.find((x) => x.to.startsWith(nu.adm) && x.subject.startsWith('Team focus'));
      check('admin rollup covers the whole tenant', admMail?.subject === 'Team focus: 2 reps with deals needing attention', admMail?.subject);

      // a throwing tenant must not stop the next one
      const calls: string[] = [];
      const res = await daily.emailTenants(
        [L, H, N],
        (_id, fn) => fn(),
        async (id) => {
          calls.push(id);
          if (id === H) throw new Error('boom');
          return { reps: 0, managers: 0, skipped: 0 };
        },
      );
      check('email failure for one tenant does not stop the next', JSON.stringify(calls) === JSON.stringify([L, H, N]) && res.failed.length === 1 && res.failed[0] === H && Object.keys(res.emailed).length === 2, res);
    }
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
