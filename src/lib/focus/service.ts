import 'server-only';

import { and, eq, isNull, sql } from 'drizzle-orm';

import {
  deals,
  focusEvents,
  tasks,
  userFocusState,
  userReminders,
  type MembershipRole,
} from '@/db/schema';
import type { FocusEvent } from '@/db/schema/enums';
import { recordActivity } from '@/lib/activity/recorder';
import { runWithTenantContext, tenantTransaction, type DbExecutor } from '@/lib/db-context';
import { queueDealScoreRecompute } from '@/lib/deals/scoring/queue';
import { can } from '@/lib/rbac';
import { getTenantTz } from '@/lib/reports/manager/rollup';
import { scopeIncludes, scopeUsers, textArray, type ReportScope } from '@/lib/reports/manager/scope';
import { addDays, dayStartUtc, isValidTz, localDay } from '@/lib/reports/manager/time';

import { loadActivity, uuidArrayParam } from './activity';
import {
  DISMISS_REASONS,
  FocusError,
  MIN_REFRESH_INTERVAL_MS,
  NEXT_STEP_MAX,
  SNOOZE_DAYS,
  type DismissReason,
  type SnoozeUntil,
} from './constants';
import { refreshForUser } from './generate';
import { toDealRows, type DealRow, type DealSummary } from './rows';
import type { ReminderType } from './types';

/**
 * Today's Focus service (Phase 1): the panel list (mine / team), the header
 * count, per-deal actions, Set next step and first-visit-of-the-day state.
 * "Client replied" lives in ./quotes.ts.
 *
 * Every entry point enters the actor's tenant context itself and must NOT be
 * called inside an open tenantTransaction: refreshes and scope lookups open
 * their own transactions, and refreshes always run after a write commits.
 */

export type FocusActor = { tenantId: string; userId: string; role: MembershipRole };

export type FocusDeps = {
  now?: () => Date;
  /** Deal health rescore hook; defaults to queueDealScoreRecompute. */
  rescore?: (tenantId: string, dealId: string, reason: string) => Promise<void>;
};

export {
  DISMISS_REASON_LABELS,
  DISMISS_REASONS,
  FocusError,
  NEXT_STEP_MAX,
  SNOOZE_DAYS,
  type DismissReason,
  type FocusErrorCode,
  type SnoozeUntil,
} from './constants';

export type DealAction =
  | { kind: 'snooze'; until: SnoozeUntil }
  | { kind: 'done' }
  | { kind: 'dismiss'; reason: DismissReason };

export type FocusList = {
  rows: DealRow[];
  count: number;
  /** The actor's own last refresh. */
  refreshedAt: Date | null;
  /** Team view only: each rep in scope → their last refresh (morning job or own visit). */
  perRepRefreshedAt?: Record<string, Date | null>;
};

const DAY_MS = 86_400_000;
const DEFAULT_TZ = 'Asia/Kolkata';
const TEAM_ROLES: MembershipRole[] = ['owner', 'admin', 'manager'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

type Tx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];

const clock = (deps: FocusDeps) => (deps.now ?? (() => new Date()))();

/** Activity row timestamp: the injected clock if any, else the DB's now(). */
export const activityAt = (deps: FocusDeps, now: Date): Date | undefined => (deps.now ? now : undefined);

export function inActorContext<T>(actor: FocusActor, fn: () => Promise<T>): Promise<T> {
  return runWithTenantContext({ tenantId: actor.tenantId, userId: actor.userId }, fn);
}

export function canSeeTeam(role: MembershipRole): boolean {
  return TEAM_ROLES.includes(role);
}

/**
 * Who the actor may act for: always themselves; owner/admin/manager also
 * everyone in their report scope. Call before any transaction.
 */
export async function actorScope(actor: FocusActor): Promise<ReportScope | null> {
  return canSeeTeam(actor.role) ? scopeUsers(actor) : null;
}

export function canActFor(actor: FocusActor, scope: ReportScope | null, ownerId: string | null): boolean {
  if (ownerId !== null && ownerId === actor.userId) return true;
  return scope !== null && scopeIncludes(scope, ownerId);
}

export async function rescoreSafe(deps: FocusDeps, tenantId: string, dealId: string, reason: string): Promise<void> {
  try {
    await (deps.rescore ?? queueDealScoreRecompute)(tenantId, dealId, reason);
  } catch {
    // best-effort, the write has committed
  }
}

export const isUuid = (v: string) => UUID_RE.test(v);

/** 'YYYY-MM-DD' → '20 Dec'. */
function shortDate(ymd: string): string {
  const [, m, d] = ymd.split('-');
  return `${d} ${MONTHS[Number(m) - 1]}`;
}

/** Open reminders for `userIds` (null = whole tenant) as per-deal rows. */
export async function readRows(
  tx: Tx,
  tenantId: string,
  userIds: string[] | null,
  now: Date,
  tz: string,
): Promise<DealRow[]> {
  if (userIds !== null && userIds.length === 0) return [];
  const today = localDay(now, tz);

  // Only reminders whose deal is still owned by the reminder's user (a stale
  // row between an owner change and the next refresh is not shown).
  const rows = (await tx.execute(sql`
    SELECT r.deal_id::text AS deal_id, r.type::text AS type, r.details, r.status::text AS status,
           d.name, d.amount_minor, d.currency, d.stage::text AS stage, d.owner_id, d.next_step,
           c.name AS company_name, u.first_name, u.last_name, u.email
    FROM user_reminders r
    JOIN deals d ON d.id = r.deal_id AND d.tenant_id = r.tenant_id AND d.deleted_at IS NULL AND d.owner_id = r.user_id
    LEFT JOIN companies c ON c.id = d.company_id
    LEFT JOIN users u ON u.id = d.owner_id
    WHERE r.tenant_id = ${tenantId}::uuid AND r.status = 'open'
      ${userIds === null ? sql`` : sql`AND r.user_id = ANY(${textArray(userIds)})`}
  `)) as unknown as Array<{
    deal_id: string;
    type: ReminderType;
    details: Record<string, unknown>;
    status: string;
    name: string;
    amount_minor: number | string | null;
    currency: string | null;
    stage: string;
    owner_id: string;
    next_step: string | null;
    company_name: string | null;
    first_name: string | null;
    last_name: string | null;
    email: string | null;
  }>;
  if (rows.length === 0) return [];

  const dealIds = [...new Set(rows.map((r) => r.deal_id))];
  const activity = await loadActivity(tx, tenantId, dealIds, tz);
  const nextTasks = (await tx.execute(sql`
    SELECT DISTINCT ON (t.entity_id) t.entity_id::text AS deal_id, t.title, t.due_date::text AS due_date
    FROM tasks t
    WHERE t.tenant_id = ${tenantId}::uuid AND t.entity_type = 'deal'
      AND t.entity_id = ANY(${uuidArrayParam(dealIds)})
      AND t.status IN ('todo', 'in_progress') AND t.deleted_at IS NULL
      AND t.due_date IS NOT NULL AND t.due_date >= ${today}::date
    ORDER BY t.entity_id, t.due_date, t.created_at, t.id
  `)) as unknown as Array<{ deal_id: string; title: string; due_date: string }>;
  const nextByDeal = new Map(nextTasks.map((t) => [t.deal_id, `${t.title} · ${shortDate(t.due_date)}`]));

  const summaries = new Map<string, DealSummary>();
  for (const r of rows) {
    if (summaries.has(r.deal_id)) continue;
    const at = activity.get(r.deal_id)?.lastActivityAt ?? null;
    const step = r.next_step?.trim() ? r.next_step.trim() : null;
    summaries.set(r.deal_id, {
      dealId: r.deal_id,
      name: r.name,
      companyName: r.company_name,
      amountMinor: r.amount_minor === null ? null : Number(r.amount_minor),
      currency: r.currency,
      stage: r.stage,
      ownerId: r.owner_id,
      ownerName: [r.first_name, r.last_name].filter(Boolean).join(' ') || r.email || r.owner_id,
      lastActivityDays: at === null ? null : Math.max(0, Math.floor((now.getTime() - at.getTime()) / DAY_MS)),
      nextStep: nextByDeal.get(r.deal_id) ?? step,
    });
  }
  return toDealRows(rows.map((r) => ({ dealId: r.deal_id, type: r.type, details: r.details ?? {}, status: r.status })), summaries);
}

async function refreshedAtOf(tx: Tx, tenantId: string, userId: string): Promise<Date | null> {
  const [st] = await tx
    .select({ at: userFocusState.lastRefreshedAt })
    .from(userFocusState)
    .where(and(eq(userFocusState.tenantId, tenantId), eq(userFocusState.userId, userId)))
    .limit(1);
  return st?.at ?? null;
}

/**
 * The panel list. 'mine' refreshes the actor first (throttled); 'team'
 * (owner/admin/manager only) is read-only over the actor's report scope and
 * never refreshes reps. `skipRefresh` reads 'mine' as stored (the Sales-home
 * card: the layout's headerState already ran the refresh check).
 */
export async function listToday(
  actor: FocusActor,
  view: 'mine' | 'team',
  deps: FocusDeps & { skipRefresh?: boolean } = {},
): Promise<FocusList> {
  const now = clock(deps);
  return inActorContext(actor, async () => {
    let scope: ReportScope | null = null;
    if (view === 'team') {
      if (!canSeeTeam(actor.role)) throw new FocusError('forbidden', 'Only managers can see the team view.');
      scope = await scopeUsers(actor);
    } else if (!deps.skipRefresh) {
      await refreshForUser(actor.tenantId, actor.userId, { now: () => now });
    }
    const tz = await getTenantTz(actor.tenantId);

    return tenantTransaction(async (tx) => {
      const userIds = view === 'mine' ? [actor.userId] : scope!.userIds;
      const rows = await readRows(tx, actor.tenantId, userIds, now, tz);
      const refreshedAt = await refreshedAtOf(tx, actor.tenantId, actor.userId);
      if (view === 'mine') return { rows, count: rows.length, refreshedAt };

      const reps = (await tx.execute(sql`
        SELECT m.user_id, s.last_refreshed_at
        FROM memberships m
        LEFT JOIN user_focus_state s ON s.tenant_id = m.tenant_id AND s.user_id = m.user_id
        WHERE m.tenant_id = ${actor.tenantId}::uuid AND m.status = 'active'
          ${userIds === null ? sql`` : sql`AND m.user_id = ANY(${textArray(userIds)})`}
      `)) as unknown as Array<{ user_id: string; last_refreshed_at: Date | string | null }>;
      const perRepRefreshedAt: Record<string, Date | null> = {};
      for (const r of reps) {
        perRepRefreshedAt[r.user_id] = r.last_refreshed_at === null ? null : new Date(r.last_refreshed_at);
      }
      return { rows, count: rows.length, refreshedAt, perRepRefreshedAt };
    });
  });
}

async function countOpen(tx: DbExecutor, tenantId: string, userId: string): Promise<number> {
  const [r] = (await tx.execute(sql`
    SELECT count(DISTINCT r.deal_id)::int AS n
    FROM user_reminders r
    JOIN deals d ON d.id = r.deal_id AND d.tenant_id = r.tenant_id AND d.deleted_at IS NULL AND d.owner_id = r.user_id
    WHERE r.tenant_id = ${tenantId}::uuid AND r.user_id = ${userId} AND r.status = 'open'
  `)) as unknown as Array<{ n: number }>;
  return Number(r?.n ?? 0);
}

/** Header count: distinct deals with ≥1 open reminder (refreshes throttled first). */
export async function countOpenDeals(actor: FocusActor, deps: FocusDeps = {}): Promise<number> {
  const now = clock(deps);
  return inActorContext(actor, async () => {
    await refreshForUser(actor.tenantId, actor.userId, { now: () => now });
    return tenantTransaction((tx) => countOpen(tx, actor.tenantId, actor.userId));
  });
}

export type HeaderState = { count: number; autoOpen: boolean };

/**
 * Everything the dashboard header needs, per request: one throttled refresh
 * check, then ONE query for the open-deal count, panel_last_shown_on and the
 * tenant timezone. autoOpen = ≥1 open deal and not shown on tenant-local today.
 */
export async function headerState(actor: FocusActor, deps: FocusDeps = {}): Promise<HeaderState> {
  const now = clock(deps);
  return inActorContext(actor, async () => {
    await refreshForUser(actor.tenantId, actor.userId, { now: () => now });
    return tenantTransaction(async (tx) => {
      const [r] = (await tx.execute(sql`
        SELECT
          (SELECT count(DISTINCT r.deal_id)::int
             FROM user_reminders r
             JOIN deals d ON d.id = r.deal_id AND d.tenant_id = r.tenant_id AND d.deleted_at IS NULL AND d.owner_id = r.user_id
            WHERE r.tenant_id = ${actor.tenantId}::uuid AND r.user_id = ${actor.userId} AND r.status = 'open') AS n,
          (SELECT s.panel_last_shown_on::text FROM user_focus_state s
            WHERE s.tenant_id = ${actor.tenantId}::uuid AND s.user_id = ${actor.userId}) AS shown_on,
          (SELECT o.timezone FROM organization_settings o WHERE o.tenant_id = ${actor.tenantId}::uuid) AS tz
      `)) as unknown as Array<{ n: number | null; shown_on: string | null; tz: string | null }>;
      const count = Number(r?.n ?? 0);
      const tz = r?.tz && isValidTz(r.tz) ? r.tz : DEFAULT_TZ;
      return { count, autoOpen: count > 0 && r?.shown_on !== localDay(now, tz) };
    });
  });
}

/**
 * After the user logs a call / adds a note from the panel: refresh their own
 * reminders, throttled at the 10 s floor so rapid repeats coalesce.
 */
export async function refreshAfterActivity(actor: Pick<FocusActor, 'tenantId' | 'userId'>, deps: FocusDeps = {}): Promise<boolean> {
  const now = clock(deps);
  return refreshForUser(actor.tenantId, actor.userId, { now: () => now, minIntervalMs: MIN_REFRESH_INTERVAL_MS });
}

function validateAction(action: DealAction): void {
  if (action.kind === 'snooze') {
    if (!Object.hasOwn(SNOOZE_DAYS, action.until)) throw new FocusError('validation', 'Snooze for 1 day, 3 days or 1 week.');
  } else if (action.kind === 'dismiss') {
    if (!(DISMISS_REASONS as readonly string[]).includes(action.reason)) {
      throw new FocusError('validation', 'Pick a reason to dismiss.');
    }
  } else if (action.kind !== 'done') {
    throw new FocusError('validation', 'Unknown action.');
  }
}

/**
 * Snooze / Done / Dismiss a deal: applies to every one of the actor's OWN open
 * reminders on it, one focus_event per reminder. None of the actor's own open
 * → not_found (other users' reminders are never revealed). Allowed for every
 * role, viewers included: it only touches the actor's own reminders.
 */
export async function actOnDeal(actor: FocusActor, dealId: string, action: DealAction, deps: FocusDeps = {}): Promise<void> {
  validateAction(action);
  if (!isUuid(dealId)) throw new FocusError('not_found', 'Nothing to act on for this deal.');
  const now = clock(deps);
  await inActorContext(actor, async () => {
    const tz = action.kind === 'snooze' ? await getTenantTz(actor.tenantId) : null;
    await tenantTransaction(async (tx) => {
      // Only the actor's own reminders: someone else's are never revealed.
      const mine = (
        await tx
          .select({ id: userReminders.id })
          .from(userReminders)
          .where(
            and(
              eq(userReminders.tenantId, actor.tenantId),
              eq(userReminders.dealId, dealId),
              eq(userReminders.userId, actor.userId),
              eq(userReminders.status, 'open'),
            ),
          )
      ).map((r) => r.id);
      if (mine.length === 0) throw new FocusError('not_found', 'Nothing to act on for this deal.');

      const set =
        action.kind === 'snooze'
          ? {
              status: 'snoozed' as const,
              snoozedUntil: dayStartUtc(addDays(localDay(now, tz!), SNOOZE_DAYS[action.until]), tz!),
              updatedAt: now,
            }
          : action.kind === 'done'
            ? { status: 'done' as const, updatedAt: now }
            : { status: 'dismissed' as const, dismissReason: action.reason, updatedAt: now };
      const changed = await tx
        .update(userReminders)
        .set(set)
        .where(
          and(
            eq(userReminders.tenantId, actor.tenantId),
            sql`${userReminders.id} = ANY(${uuidArrayParam(mine)})`,
            eq(userReminders.status, 'open'),
          ),
        )
        .returning({ id: userReminders.id });
      if (changed.length === 0) throw new FocusError('not_found', 'Nothing to act on for this deal.');

      const event: FocusEvent = action.kind === 'snooze' ? 'snoozed' : action.kind === 'done' ? 'done' : 'dismissed';
      await tx.insert(focusEvents).values(
        changed.map((c) => ({
          tenantId: actor.tenantId,
          userId: actor.userId,
          reminderId: c.id,
          dealId,
          event,
          dismissReason: action.kind === 'dismiss' ? action.reason : null,
          createdAt: now,
        })),
      );
    });
  });
}

/** What Set next step created: the caller notifies the owner when they are not the actor. */
export type NextStepResult = { taskId: string; ownerId: string | null; title: string; dueDate: string };

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;
const isRealYmd = (d: string) => YMD_RE.test(d) && addDays(d, 0) === d;

/**
 * Set next step: a `followup` task on the deal assigned to the deal owner and
 * deals.next_step = text, in one transaction; then the owner is refreshed.
 * The actor must own the deal or have its owner in their report scope.
 */
export async function setNextStep(
  actor: FocusActor,
  dealId: string,
  input: { text: string; dueDate: string },
  deps: FocusDeps = {},
): Promise<NextStepResult> {
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (text.length < 1 || text.length > NEXT_STEP_MAX) {
    throw new FocusError('validation', `Describe the next step in 1–${NEXT_STEP_MAX} characters.`);
  }
  if (typeof input.dueDate !== 'string' || !isRealYmd(input.dueDate)) {
    throw new FocusError('validation', 'Pick a valid date.');
  }
  if (!can(actor.role, 'manageDeals')) throw new FocusError('forbidden', 'Your role cannot plan steps on deals.');
  if (!isUuid(dealId)) throw new FocusError('not_found', 'Deal not found.');
  const now = clock(deps);

  return inActorContext(actor, async () => {
    const tz = await getTenantTz(actor.tenantId);
    if (input.dueDate < localDay(now, tz)) throw new FocusError('validation', 'The date must be today or later.');
    const scope = await actorScope(actor);

    const { ownerId, taskId } = await tenantTransaction(async (tx) => {
      const [deal] = await tx
        .select({ id: deals.id, ownerId: deals.ownerId })
        .from(deals)
        .where(and(eq(deals.tenantId, actor.tenantId), eq(deals.id, dealId), isNull(deals.deletedAt)))
        .limit(1);
      if (!deal) throw new FocusError('not_found', 'Deal not found.');
      if (!canActFor(actor, scope, deal.ownerId)) throw new FocusError('forbidden', 'You cannot plan steps on this deal.');

      const [task] = await tx
        .insert(tasks)
        .values({
          tenantId: actor.tenantId,
          title: text,
          status: 'todo',
          type: 'followup',
          dueDate: input.dueDate,
          assignedUserId: deal.ownerId,
          createdBy: actor.userId,
          entityType: 'deal',
          entityId: dealId,
        })
        .returning();
      if (!task) throw new Error('Failed to insert task');
      await recordActivity(tx, {
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        entityType: 'task',
        entityId: task.id,
        action: 'created',
        metadata: {
          taskTitle: task.title,
          taskPriority: task.priority,
          dueDate: task.dueDate,
          linkedEntityType: task.entityType,
          linkedEntityId: task.entityId,
          source: 'focus_next_step',
        },
        createdAt: activityAt(deps, now),
      });
      await tx
        .update(deals)
        .set({ nextStep: text })
        .where(and(eq(deals.tenantId, actor.tenantId), eq(deals.id, dealId)));

      const [nns] = deal.ownerId
        ? await tx
            .select({ id: userReminders.id })
            .from(userReminders)
            .where(
              and(
                eq(userReminders.tenantId, actor.tenantId),
                eq(userReminders.userId, deal.ownerId),
                eq(userReminders.dealId, dealId),
                eq(userReminders.type, 'no_next_step'),
                sql`${userReminders.status} IN ('open', 'snoozed')`,
              ),
            )
            .limit(1)
        : [];
      await tx.insert(focusEvents).values({
        tenantId: actor.tenantId,
        userId: actor.userId,
        reminderId: nns?.id ?? null,
        dealId,
        event: 'actioned',
        createdAt: now,
      });
      return { ownerId: deal.ownerId, taskId: task.id };
    });

    if (ownerId) await refreshForUser(actor.tenantId, ownerId, { now: () => now, force: true });
    await rescoreSafe(deps, actor.tenantId, dealId, 'task_created');
    return { taskId, ownerId, title: text, dueDate: input.dueDate };
  });
}

/** True when the actor has ≥1 open deal row and the panel has not auto-opened today (tenant-local). */
export async function shouldAutoOpen(actor: FocusActor, deps: FocusDeps = {}): Promise<boolean> {
  const now = clock(deps);
  return inActorContext(actor, async () => {
    await refreshForUser(actor.tenantId, actor.userId, { now: () => now });
    const tz = await getTenantTz(actor.tenantId);
    const today = localDay(now, tz);
    return tenantTransaction(async (tx) => {
      if ((await countOpen(tx, actor.tenantId, actor.userId)) === 0) return false;
      const [st] = await tx
        .select({ on: userFocusState.panelLastShownOn })
        .from(userFocusState)
        .where(and(eq(userFocusState.tenantId, actor.tenantId), eq(userFocusState.userId, actor.userId)))
        .limit(1);
      return st?.on !== today;
    });
  });
}

/** Record the panel as shown today. True (and one `shown` event) only on the first show of the local day. */
export async function markPanelShown(actor: FocusActor, deps: FocusDeps = {}): Promise<boolean> {
  const now = clock(deps);
  return inActorContext(actor, async () => {
    const tz = await getTenantTz(actor.tenantId);
    const today = localDay(now, tz);
    return tenantTransaction(async (tx) => {
      const first = (await tx.execute(sql`
        INSERT INTO user_focus_state (tenant_id, user_id, panel_last_shown_on)
        VALUES (${actor.tenantId}::uuid, ${actor.userId}, ${today}::date)
        ON CONFLICT (tenant_id, user_id) DO UPDATE SET panel_last_shown_on = EXCLUDED.panel_last_shown_on
        WHERE user_focus_state.panel_last_shown_on IS DISTINCT FROM EXCLUDED.panel_last_shown_on
        RETURNING 1 AS ok
      `)) as unknown as unknown[];
      if (first.length === 0) return false;
      await tx.insert(focusEvents).values({
        tenantId: actor.tenantId,
        userId: actor.userId,
        event: 'shown',
        createdAt: now,
      });
      return true;
    });
  });
}
