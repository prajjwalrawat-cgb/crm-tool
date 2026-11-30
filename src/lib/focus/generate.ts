import 'server-only';

import { and, eq, gt, inArray, or, sql } from 'drizzle-orm';

import { memberships, organizationSettings, userFocusState, userReminders } from '@/db/schema';
import { runWithSystemContext, tenantTransaction } from '@/lib/db-context';
import { isValidTz, localDay } from '@/lib/reports/manager/time';

import { MIN_REFRESH_INTERVAL_MS, REFRESH_THROTTLE_MS, refreshIntervalMs } from './constants';
import { diffReminders, type ExistingReminder } from './lifecycle';
import { loadDealFacts } from './load';
import { evaluateDeal } from './rules';
import { getFocusSettings } from './settings';
import type { FiredReminder } from './types';

const DAY_MS = 86_400_000;
/** Done reminders older than this cannot block a re-create (lifecycle DONE_COMEBACK_DAYS). */
const DONE_LOOKBACK_MS = 3 * DAY_MS;
/** Per-user refresh throttle. */
export { REFRESH_THROTTLE_MS };
const DEFAULT_TZ = 'Asia/Kolkata';

export type GenerateResult = { users: number; created: number; resolved: number; reopened: number };
export type GenerateDeps = { now?: () => Date };
export type RefreshDeps = GenerateDeps & {
  /** Skip the throttle entirely (internal callers after their own write). */
  force?: boolean;
  /**
   * Use this throttle instead of REFRESH_THROTTLE_MS (floored at
   * MIN_REFRESH_INTERVAL_MS) so rapid user-triggered repeats coalesce.
   */
  minIntervalMs?: number;
};

export { MIN_REFRESH_INTERVAL_MS, refreshIntervalMs };

type Tx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];

type Plan = {
  users: string[];
  create: Array<FiredReminder & { userId: string }>;
  resolve: string[];
  reopen: string[];
  updateDetails: Array<{ id: string; details: Record<string, unknown> }>;
};

/**
 * Read phase for `userIds` (null = the whole tenant): settings, tz, active
 * memberships, deal facts, and existing reminders (including those on deals the
 * user no longer owns, and those of users who are no longer active members).
 * Pure evaluate + diff per user. Returns the write plan.
 */
async function plan(tx: Tx, tenantId: string, userIds: string[] | null, now: Date): Promise<Plan> {
  const [org] = await tx
    .select({ tz: organizationSettings.timezone })
    .from(organizationSettings)
    .where(eq(organizationSettings.tenantId, tenantId))
    .limit(1);
  const tz = org?.tz && isValidTz(org.tz) ? org.tz : DEFAULT_TZ;
  const today = localDay(now, tz);
  const settings = await getFocusSettings(tx, tenantId);

  const active = (
    await tx
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(
        and(
          eq(memberships.tenantId, tenantId),
          eq(memberships.status, 'active'),
          userIds === null ? undefined : inArray(memberships.userId, userIds),
        ),
      )
  ).map((r) => r.userId);
  const activeIds = [...new Set(active)];

  const facts = await loadDealFacts(tx, tenantId, { ownerIds: activeIds, includeLeads: settings.includeLeads }, now, tz);

  const existingRows =
    userIds !== null && userIds.length === 0
      ? []
      : await tx
          .select({
            id: userReminders.id,
            userId: userReminders.userId,
            dealId: userReminders.dealId,
            type: userReminders.type,
            status: userReminders.status,
            snoozedUntil: userReminders.snoozedUntil,
            updatedAt: userReminders.updatedAt,
            resolvedAt: userReminders.resolvedAt,
            createdAt: userReminders.createdAt,
            details: userReminders.details,
          })
          .from(userReminders)
          .where(
            and(
              eq(userReminders.tenantId, tenantId),
              userIds === null ? undefined : inArray(userReminders.userId, userIds),
              or(
                inArray(userReminders.status, ['open', 'snoozed', 'dismissed']),
                and(
                  eq(userReminders.status, 'done'),
                  gt(userReminders.updatedAt, new Date(now.getTime() - DONE_LOOKBACK_MS)),
                ),
              ),
            ),
          );

  const firedByUser = new Map<string, FiredReminder[]>();
  for (const d of facts) {
    const list = firedByUser.get(d.ownerId) ?? [];
    for (const r of evaluateDeal(d, settings, today, now)) list.push({ dealId: d.dealId, ...r });
    firedByUser.set(d.ownerId, list);
  }
  const existingByUser = new Map<string, ExistingReminder[]>();
  for (const e of existingRows) {
    const { userId, ...rest } = e;
    const list = existingByUser.get(userId) ?? [];
    list.push(rest);
    existingByUser.set(userId, list);
  }

  // Active members plus anyone holding reminders (so a departed user's resolve). A
  // requested user who is neither gets nothing written, not even focus state.
  const users = [...new Set([...activeIds, ...existingByUser.keys()])];
  const out: Plan = { users, create: [], resolve: [], reopen: [], updateDetails: [] };
  for (const userId of users) {
    const diff = diffReminders(existingByUser.get(userId) ?? [], firedByUser.get(userId) ?? [], now);
    for (const c of diff.create) out.create.push({ ...c, userId });
    out.resolve.push(...diff.resolve);
    out.reopen.push(...diff.reopen);
    out.updateDetails.push(...diff.updateDetails);
  }
  return out;
}

/** Rows per statement: keeps every statement far below Postgres' 65,535 bind parameters. */
const CHUNK = 500;
function chunks<T>(xs: T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < xs.length; i += CHUNK) out.push(xs.slice(i, i + CHUNK));
  return out;
}

/**
 * Write phase, one transaction (statements chunked inside it). Each statement
 * re-checks the state it expects so a user action, or a concurrent run, that
 * landed between the read and the write is not undone:
 *   - insert skips a (user, deal, type) that is live (partial unique) or that
 *     the user dismissed, or marked done within the last 3 days;
 *   - resolve / reopen / details only touch rows still in the expected status.
 */
async function apply(tx: Tx, tenantId: string, p: Plan, now: Date): Promise<Omit<GenerateResult, 'users'>> {
  let created = 0;
  let resolved = 0;
  let reopened = 0;
  const nowTs = sql`${now.toISOString()}::timestamptz`;
  const doneCutoff = sql`${new Date(now.getTime() - DONE_LOOKBACK_MS).toISOString()}::timestamptz`;

  for (const part of chunks(p.create)) {
    const values = sql.join(
      part.map((c) => sql`(${c.userId}, ${c.dealId}::uuid, ${c.type}::reminder_type, ${JSON.stringify(c.details)}::jsonb)`),
      sql`, `,
    );
    const ins = (await tx.execute(sql`
      INSERT INTO user_reminders (tenant_id, user_id, deal_id, type, status, details, created_at, updated_at)
      SELECT ${tenantId}::uuid, v.user_id, v.deal_id, v.type, 'open', v.details, ${nowTs}, ${nowTs}
      FROM (VALUES ${values}) AS v(user_id, deal_id, type, details)
      WHERE NOT EXISTS (
        SELECT 1 FROM user_reminders x
        WHERE x.tenant_id = ${tenantId}::uuid AND x.user_id = v.user_id AND x.deal_id = v.deal_id AND x.type = v.type
          AND (x.status = 'dismissed' OR (x.status = 'done' AND x.updated_at > ${doneCutoff}))
      )
      ON CONFLICT (tenant_id, user_id, deal_id, type) WHERE status IN ('open', 'snoozed') DO NOTHING
      RETURNING id
    `)) as unknown as Array<{ id: string }>;
    created += ins.length;
  }

  for (const ids of chunks(p.resolve)) {
    const r = await tx
      .update(userReminders)
      .set({ status: 'resolved', resolvedAt: now, updatedAt: now })
      .where(
        and(
          eq(userReminders.tenantId, tenantId),
          inArray(userReminders.id, ids),
          inArray(userReminders.status, ['open', 'snoozed', 'dismissed']),
        ),
      )
      .returning({ id: userReminders.id });
    resolved += r.length;
  }

  for (const ids of chunks(p.reopen)) {
    const r = await tx
      .update(userReminders)
      .set({ status: 'open', snoozedUntil: null, updatedAt: now })
      .where(
        and(
          eq(userReminders.tenantId, tenantId),
          inArray(userReminders.id, ids),
          eq(userReminders.status, 'snoozed'),
          sql`${userReminders.snoozedUntil} <= ${nowTs}`,
        ),
      )
      .returning({ id: userReminders.id });
    reopened += r.length;
  }

  for (const part of chunks(p.updateDetails)) {
    const values = sql.join(
      part.map((u) => sql`(${u.id}::uuid, ${JSON.stringify(u.details)}::jsonb)`),
      sql`, `,
    );
    await tx.execute(sql`
      UPDATE user_reminders r SET details = v.details, updated_at = ${nowTs}
      FROM (VALUES ${values}) AS v(id, details)
      WHERE r.id = v.id AND r.tenant_id = ${tenantId}::uuid AND r.status IN ('open', 'snoozed')
    `);
  }

  for (const users of chunks(p.users)) {
    await tx
      .insert(userFocusState)
      .values(users.map((userId) => ({ tenantId, userId, lastRefreshedAt: now })))
      .onConflictDoUpdate({
        target: [userFocusState.tenantId, userFocusState.userId],
        set: { lastRefreshedAt: now },
      });
  }

  return { created, resolved, reopened };
}

async function run(tenantId: string, userIds: string[] | null, now: Date): Promise<GenerateResult> {
  const p = await tenantTransaction((tx) => plan(tx, tenantId, userIds, now));
  const r = await tenantTransaction((tx) => apply(tx, tenantId, p, now));
  return { users: p.users.length, ...r };
}

/**
 * Generate reminders for every active member of the tenant (the morning job).
 * Also resolves live reminders of users who are no longer active members.
 * Must not be called inside an open tenantTransaction.
 */
export async function generateForTenant(tenantId: string, deps: GenerateDeps = {}): Promise<GenerateResult> {
  const now = (deps.now ?? (() => new Date()))();
  return runWithSystemContext(tenantId, () => run(tenantId, null, now));
}

/**
 * Refresh one user's reminders, throttled: skipped (returns false) when the
 * user was refreshed less than 5 minutes ago (or `minIntervalMs`, floored at
 * 10 s), unless `force`. Must not be
 * called inside an open tenantTransaction.
 */
export async function refreshForUser(tenantId: string, userId: string, deps: RefreshDeps = {}): Promise<boolean> {
  const now = (deps.now ?? (() => new Date()))();
  return runWithSystemContext(tenantId, async () => {
    const interval = refreshIntervalMs(deps);
    if (interval > 0) {
      const [st] = await tenantTransaction((tx) =>
        tx
          .select({ at: userFocusState.lastRefreshedAt })
          .from(userFocusState)
          .where(and(eq(userFocusState.tenantId, tenantId), eq(userFocusState.userId, userId)))
          .limit(1),
      );
      if (st?.at && now.getTime() - st.at.getTime() < interval) return false;
    }
    await run(tenantId, [userId], now);
    return true;
  });
}
