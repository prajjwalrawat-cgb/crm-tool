import { config } from 'dotenv';
import { sql } from 'drizzle-orm';

config({ path: '.env.local' });
config();
// Nothing here may reach Claude or Google (a real key in .env.local must not be used by a seed).
process.env.ANTHROPIC_API_KEY = '';
process.env.MAPS_API_KEY = '';

/**
 * Seeds a "Today's Focus" demo tenant into a LOCAL/test DB, then runs the
 * reminder generator once and prints each rep's rows.
 *
 *   pnpm seed:focus [--reset]
 *
 * Tenant `focus-demo`: one manager (mgr) and two reps (rep1, rep2) who report
 * to the manager, 20 deals covering every reminder type, one deal with four
 * reasons at once, and the cases that must NOT fire (hold, lost, won, lead,
 * a future task with recent activity, a quote answered by hand, a quote that
 * is still young). Activity and task dates are relative to the moment the
 * script runs, so re-run with --reset on another day to refresh them.
 *
 * Refuses unless DATABASE_URL contains ":15434" or SEED_ALLOW_REMOTE=1.
 * --reset removes only the focus-demo tenant and its three seed users.
 * Without --reset an existing tenant is left as is (idempotent): the generator
 * is simply run again and the rows printed.
 */

const SLUG = 'focus-demo';
const PASSWORD = 'Test@12345';
const TZ = 'Asia/Kolkata';
const UID = { mgr: 'usr_focus_demo_mgr', rep1: 'usr_focus_demo_rep1', rep2: 'usr_focus_demo_rep2' } as const;
type Key = keyof typeof UID;
const EMAIL = (k: Key) => `${k}@focus-demo.test`;

type Spec = {
  name: string;
  owner: 'rep1' | 'rep2';
  stage: 'lead' | 'qualified' | 'proposal' | 'negotiation' | 'hold' | 'won' | 'lost';
  currency?: string;
  amount: number; // major units
  closeInDays?: number;
  /** Days ago of real activity (call_logged); omit = no activity at all. */
  callDaysAgo?: number;
  /** Open task due this many days from today (negative = overdue). */
  tasks?: number[];
  quote?: { sentDaysAgo: number; replyDaysAgo?: number };
  /** What this deal demonstrates. */
  note: string;
};

const SPECS: Spec[] = [
  // ---- rep1 ----
  { name: 'Acme Panels refit', owner: 'rep1', stage: 'qualified', amount: 450000, callDaysAgo: 1, tasks: [-3, 10], note: 'overdue_followup' },
  { name: 'Borealis retrofit', owner: 'rep1', stage: 'qualified', amount: 820000, closeInDays: 3, callDaysAgo: 1, tasks: [2], note: 'closing_soon' },
  { name: 'Cedar HVAC upgrade', owner: 'rep1', stage: 'proposal', amount: 1250000, closeInDays: 60, callDaysAgo: 12, tasks: [4], note: 'warm_stale' },
  { name: 'Delta Pumps supply', owner: 'rep1', stage: 'proposal', amount: 640000, closeInDays: 45, callDaysAgo: 1, tasks: [5], quote: { sentDaysAgo: 6 }, note: 'quote_unanswered' },
  { name: 'Echo Sensors rollout', owner: 'rep1', stage: 'qualified', amount: 300000, closeInDays: 40, callDaysAgo: 1, note: 'no_next_step' },
  { name: 'Foxtrot Grid contract', owner: 'rep1', stage: 'negotiation', amount: 2400000, closeInDays: 2, callDaysAgo: 14, tasks: [-2], note: '4 reasons: overdue + closing soon + warm stale + no next step' },
  { name: 'Golf Cabling (on hold)', owner: 'rep1', stage: 'hold', amount: 500000, callDaysAgo: 30, note: 'control: hold never fires' },
  { name: 'Hotel Linen (lost)', owner: 'rep1', stage: 'lost', amount: 200000, closeInDays: -20, callDaysAgo: 30, note: 'control: lost never fires' },
  { name: 'India Gate lead', owner: 'rep1', stage: 'lead', amount: 150000, note: 'control: lead is off by default' },
  { name: 'Juliet Lighting (healthy)', owner: 'rep1', stage: 'negotiation', amount: 900000, closeInDays: 30, callDaysAgo: 1, tasks: [6], note: 'control: future task + recent activity' },
  { name: 'Kilo Valves (replied)', owner: 'rep1', stage: 'proposal', amount: 700000, closeInDays: 50, callDaysAgo: 1, tasks: [7], quote: { sentDaysAgo: 6, replyDaysAgo: 2 }, note: 'control: quote answered by hand' },
  // ---- rep2 ----
  { name: 'Harbor Freight forwarding', owner: 'rep2', stage: 'qualified', currency: 'USD', amount: 85000, callDaysAgo: 2, tasks: [-5, 8], note: 'overdue_followup (USD)' },
  { name: 'Ibis Europe distribution', owner: 'rep2', stage: 'qualified', currency: 'EUR', amount: 60000, closeInDays: -2, callDaysAgo: 2, tasks: [3], note: 'closing_soon, date already passed (EUR)' },
  { name: 'Lima Textiles', owner: 'rep2', stage: 'negotiation', amount: 1800000, closeInDays: 70, tasks: [5], note: 'warm_stale: no activity yet' },
  { name: 'Mike Foods quote', owner: 'rep2', stage: 'qualified', amount: 560000, closeInDays: 35, callDaysAgo: 1, tasks: [4], quote: { sentDaysAgo: 8 }, note: 'quote_unanswered' },
  { name: 'November Packaging', owner: 'rep2', stage: 'proposal', amount: 950000, closeInDays: 40, callDaysAgo: 2, note: 'no_next_step' },
  { name: 'Oscar Steel quote (young)', owner: 'rep2', stage: 'proposal', amount: 770000, closeInDays: 55, callDaysAgo: 1, tasks: [6], quote: { sentDaysAgo: 2 }, note: 'control: quote sent 2 days ago' },
  { name: 'Papa Plastics (won)', owner: 'rep2', stage: 'won', amount: 1100000, closeInDays: -20, callDaysAgo: 40, note: 'control: won never fires' },
  { name: 'Quebec Imports', owner: 'rep2', stage: 'proposal', currency: 'USD', amount: 120000, closeInDays: 5, callDaysAgo: 10, tasks: [-1], quote: { sentDaysAgo: 7 }, note: '5 reasons: overdue + closing + stale + quote + no next step' },
  { name: 'Romeo Logistics (healthy)', owner: 'rep2', stage: 'qualified', amount: 430000, closeInDays: 90, callDaysAgo: 3, tasks: [9], note: 'control: future task + recent activity' },
];

function ymdAdd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d! + days)).toISOString().slice(0, 10);
}

async function main() {
  const reset = process.argv.includes('--reset');
  const url = process.env.DATABASE_URL ?? '';
  if (!url.includes(':15434') && process.env.SEED_ALLOW_REMOTE !== '1') {
    console.error('Refusing to seed: DATABASE_URL is not the local test DB (:15434). Set SEED_ALLOW_REMOTE=1 to override.');
    process.exit(1);
  }
  let host = '(unparseable)';
  try {
    host = new URL(url).host;
  } catch {
    /* keep placeholder */
  }
  console.log(`Using DB host: ${host}`);

  const { db, client } = await import('../src/db/index');
  const s = await import('../src/db/schema');
  const { runWithSystemContext, tenantTransaction } = await import('../src/lib/db-context');
  const { hashPassword } = await import('../src/lib/auth/password');
  const { generateForTenant } = await import('../src/lib/focus/generate');
  const { localDay } = await import('../src/lib/reports/manager/time');

  try {
    if (reset) {
      const ids = Object.values(UID);
      // Tenant delete cascades memberships, deals, tasks, quotes, activity and reminders.
      await db.execute(sql`DELETE FROM tenants WHERE slug = ${SLUG}`);
      await db.execute(sql`DELETE FROM users WHERE id IN (${sql.join(ids.map((x) => sql`${x}`), sql`, `)})`);
      console.log('Reset: removed the focus-demo tenant and its users.');
    }

    const now = new Date();
    const today = localDay(now, TZ);
    const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);

    const existing = (await db.execute(sql`SELECT id FROM tenants WHERE slug = ${SLUG}`)) as unknown as Array<{ id: string }>;
    let tenantId = existing[0]?.id;

    if (tenantId) {
      console.log('focus-demo: already seeded (dates are stale). Re-run with --reset to refresh. Regenerating reminders.');
    } else {
      const passwordHash = await hashPassword(PASSWORD);
      const [tenant] = await db.insert(s.tenants).values({ name: 'Focus Demo', slug: SLUG }).returning({ id: s.tenants.id });
      tenantId = tenant!.id;
      const tid = tenantId;

      await db.insert(s.organizationSettings).values({ tenantId: tid, timezone: TZ });
      const people: Array<{ key: Key; first: string; role: 'manager' | 'member' }> = [
        { key: 'mgr', first: 'Manager', role: 'manager' },
        { key: 'rep1', first: 'Rep One', role: 'member' },
        { key: 'rep2', first: 'Rep Two', role: 'member' },
      ];
      await db.insert(s.users).values(
        people.map((p) => ({
          id: UID[p.key],
          email: EMAIL(p.key),
          passwordHash,
          emailVerified: true,
          firstName: p.first,
          lastName: 'Focus',
        })),
      );
      await db.insert(s.memberships).values(
        people.map((p) => ({
          tenantId: tid,
          userId: UID[p.key],
          role: p.role,
          reportsToUserId: p.key === 'mgr' ? null : UID.mgr,
        })),
      );

      let quoteNo = 0;
      for (const d of SPECS) {
        const owner = UID[d.owner];
        const [deal] = await db
          .insert(s.deals)
          .values({
            tenantId: tid,
            name: d.name,
            stage: d.stage,
            amountMinor: d.amount * 100,
            currency: d.currency ?? 'INR',
            ownerId: owner,
            expectedCloseDate: d.closeInDays === undefined ? null : ymdAdd(today, d.closeInDays),
            createdAt: daysAgo(30),
            ...(d.stage === 'hold' ? { holdReason: 'timing', holdRevisitOn: ymdAdd(today, 30) } : {}),
            ...(d.stage === 'lost' ? { lostReason: 'Went with a competitor' } : {}),
            ...(d.stage === 'won' ? { approvalStatus: 'approved' as const, approvedBy: UID.mgr, approvedAt: daysAgo(40) } : {}),
          })
          .returning({ id: s.deals.id });
        const dealId = deal!.id;

        if (d.callDaysAgo !== undefined) {
          await db.insert(s.activityLogs).values({
            tenantId: tid,
            actorUserId: owner,
            entityType: 'deal',
            entityId: dealId,
            action: 'call_logged',
            metadata: { notes: 'Seeded call' },
            createdAt: daysAgo(d.callDaysAgo),
          });
        }
        for (const [i, due] of (d.tasks ?? []).entries()) {
          await db.insert(s.tasks).values({
            tenantId: tid,
            title: due < 0 ? 'Send revised proposal' : `Follow-up ${i + 1}`,
            status: 'todo',
            dueDate: ymdAdd(today, due),
            assignedUserId: owner,
            createdBy: owner,
            entityType: 'deal',
            entityId: dealId,
          });
        }
        if (d.quote) {
          quoteNo++;
          const sentAt = daysAgo(d.quote.sentDaysAgo);
          await db.insert(s.quotes).values({
            tenantId: tid,
            dealId,
            quoteNumber: `FD-${String(quoteNo).padStart(3, '0')}`,
            revision: 1,
            status: 'sent',
            templateSnapshot: {},
            seller: { name: 'Focus Demo Pvt Ltd' } as never,
            buyer: { name: d.name } as never,
            quoteDate: ymdAdd(today, -d.quote.sentDaysAgo),
            validUntil: ymdAdd(today, 30 - d.quote.sentDaysAgo),
            currency: d.currency ?? 'INR',
            totalMinor: d.amount * 100,
            subtotalMinor: d.amount * 100,
            sentAt,
            sentBy: owner,
            createdBy: owner,
            createdAt: sentAt,
            ...(d.quote.replyDaysAgo !== undefined
              ? { replyRecordedAt: daysAgo(d.quote.replyDaysAgo), replyRecordedBy: owner, replyNote: 'Asked for a delivery date' }
              : {}),
          });
          if (d.quote.replyDaysAgo !== undefined) {
            await db.insert(s.activityLogs).values({
              tenantId: tid,
              actorUserId: owner,
              entityType: 'deal',
              entityId: dealId,
              action: 'automation_note',
              metadata: { kind: 'quote_reply_recorded', note: 'Asked for a delivery date' },
              createdAt: daysAgo(d.quote.replyDaysAgo),
            });
          }
        }
      }
      console.log(`focus-demo: seeded ${SPECS.length} deals (today is ${today} in ${TZ}).`);
    }

    const gen = await generateForTenant(tenantId, { now: () => new Date() });
    console.log(`Generated: ${JSON.stringify(gen)}`);

    const rows = await runWithSystemContext(tenantId, () =>
      tenantTransaction(
        (tx) =>
          tx.execute(sql`
            SELECT r.user_id, d.name, string_agg(r.type::text, ', ' ORDER BY r.type::text) AS reasons
            FROM user_reminders r JOIN deals d ON d.id = r.deal_id
            WHERE r.tenant_id = ${tenantId}::uuid AND r.status = 'open'
            GROUP BY r.user_id, d.name
            ORDER BY r.user_id, d.name`) as unknown as Promise<Array<{ user_id: string; name: string; reasons: string }>>,
      ),
    );
    for (const k of ['rep1', 'rep2'] as const) {
      const mine = rows.filter((r) => r.user_id === UID[k]);
      console.log(`\n${k} (${mine.length} deals in Today's Focus):`);
      for (const r of mine) console.log(`  ${r.name.padEnd(30)} ${r.reasons}`);
    }

    console.log('\nLogins (password for all: ' + PASSWORD + '):');
    for (const k of ['mgr', 'rep1', 'rep2'] as const) console.log(`  ${EMAIL(k)} / ${PASSWORD} (${k === 'mgr' ? 'manager' : 'member'})`);
  } finally {
    await client.end({ timeout: 5 });
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
