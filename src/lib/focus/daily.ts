import 'server-only';

import { sql } from 'drizzle-orm';

import { db } from '@/db';
import type { MembershipRole } from '@/db/schema';
import { runWithSystemContext, tenantTransaction } from '@/lib/db-context';
import { getEmailProvider, getSenderIdentity } from '@/lib/email/providers/factory';
import type { EmailMessageToSend, SendResult } from '@/lib/email/providers/types';
import { captureError, logger } from '@/lib/observability';
import { getOrgSettings } from '@/lib/org-settings/queries';
import { appUrl, claimDigest, finishDigest } from '@/lib/reports/manager/digest';
import { getTenantTz } from '@/lib/reports/manager/rollup';
import { localDay } from '@/lib/reports/manager/time';

import { buildRollup, renderFocusEmail, renderFocusRollup, type EmailCtx, type Rendered } from './email-render';
import { generateForTenant, type GenerateResult } from './generate';
import type { DealRow } from './rows';
import { actorScope, readRows } from './service';
import { getFocusSettings } from './settings';

/**
 * The morning job. `dueTenants` says who is due (tenant-local time >=
 * digest_time and no 'focus_generate' claim for the local date: later runs the
 * same local day catch up; a new local date is a new period). `runFocusDaily`
 * generates (idempotent), then takes the claim, so a failed generation is
 * retried. `sendFocusEmails` claims per recipient per local date immediately
 * before sending, so a retry never double-sends.
 */

const GENERATE_KEY = 'focus_generate';
const REP_KEY = 'focus_rep';
const MANAGER_KEY = 'focus_manager';
const SYSTEM = 'system';

export type FocusDailyDeps = {
  now?: () => Date;
  /** Delivery override (tests). Default: the configured email provider (console = log only). */
  send?: (msg: EmailMessageToSend) => Promise<SendResult>;
};

const clock = (deps: FocusDailyDeps) => (deps.now ?? (() => new Date()))();

function localHm(at: Date, tz: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' }).formatToParts(at);
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return `${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
}

async function generateClaimExists(tenantId: string, day: string): Promise<boolean> {
  const rows = (await tenantTransaction((tx) =>
    tx.execute(sql`
      SELECT 1 FROM report_digest_runs
      WHERE tenant_id = ${tenantId}::uuid AND digest_key = ${GENERATE_KEY} AND recipient_user_id = ${SYSTEM} AND period = ${day}::date`),
  )) as unknown as unknown[];
  return rows.length > 0;
}

/** Tenants whose local time is at or past digest_time today and that have not generated yet today. */
export async function dueTenants(now: Date): Promise<string[]> {
  const all = (await db.execute(sql`SELECT id FROM tenants`)) as unknown as Array<{ id: string }>;
  const due: string[] = [];
  for (const t of all) {
    try {
      const isDue = await runWithSystemContext(t.id, async () => {
        const tz = await getTenantTz(t.id);
        const settings = await tenantTransaction((tx) => getFocusSettings(tx, t.id));
        if (localHm(now, tz) < settings.digestTime) return false;
        return !(await generateClaimExists(t.id, localDay(now, tz)));
      });
      if (isDue) due.push(t.id);
    } catch (err) {
      captureError(err, { category: 'focus.due', severity: 'medium', fields: { tenantId: t.id } });
    }
  }
  return due;
}

export type FocusDailyResult = { ran: boolean; generated?: GenerateResult };

/** Generate for the tenant, then claim today's 'focus_generate'. ran=false: already claimed. */
export async function runFocusDaily(tenantId: string, deps: FocusDailyDeps = {}): Promise<FocusDailyResult> {
  const now = clock(deps);
  return runWithSystemContext(tenantId, async () => {
    const day = localDay(now, await getTenantTz(tenantId));
    if (await generateClaimExists(tenantId, day)) return { ran: false };
    const generated = await generateForTenant(tenantId, { now: () => now });
    if (!(await claimDigest(tenantId, GENERATE_KEY, SYSTEM, day))) return { ran: false };
    await finishDigest(tenantId, GENERATE_KEY, SYSTEM, day, 'sent');
    return { ran: true, generated };
  });
}

export type EmailRunResult = { reps: number; managers: number; skipped: number };

async function deliver(deps: FocusDailyDeps, to: string, r: Rendered, idempotencyKey: string): Promise<string> {
  let send = deps.send;
  if (!send) {
    const provider = getEmailProvider();
    if (provider.name === 'console') {
      logger.info('focus.email.console', { subject: r.subject });
      return 'skipped';
    }
    send = (m) => provider.send(m);
  }
  const res = await send({ from: getSenderIdentity(), to: [to], cc: [], bcc: [], subject: r.subject, text: r.text, html: r.html, idempotencyKey });
  return res.status === 'accepted' ? 'sent' : res.reason;
}

/** Send the rep emails and manager rollups for one tenant (call only for tenants that generated this run). */
export async function sendFocusEmails(tenantId: string, deps: FocusDailyDeps = {}): Promise<EmailRunResult> {
  const now = clock(deps);
  const out: EmailRunResult = { reps: 0, managers: 0, skipped: 0 };
  return runWithSystemContext(tenantId, async () => {
    const tz = await getTenantTz(tenantId);
    const day = localDay(now, tz);
    const settings = await tenantTransaction((tx) => getFocusSettings(tx, tenantId));
    if (!settings.digestEnabled || !settings.channels.includes('email')) return out;

    const org = await getOrgSettings(tenantId);
    const ctx: EmailCtx = { appUrl: appUrl(''), tenantCurrency: org.defaultCurrency };

    const { rows, members, muted } = await tenantTransaction(async (tx) => {
      const rows = await readRows(tx, tenantId, null, now, tz);
      const members = (await tx.execute(sql`
        SELECT m.user_id, m.role::text AS role, u.email
        FROM memberships m JOIN users u ON u.id = m.user_id
        WHERE m.tenant_id = ${tenantId}::uuid AND m.status = 'active'`)) as unknown as Array<{
        user_id: string;
        role: MembershipRole;
        email: string | null;
      }>;
      const mutes = (await tx.execute(sql`
        SELECT user_id FROM report_digest_mutes WHERE tenant_id = ${tenantId}::uuid AND digest IN ('focus', 'all')`)) as unknown as Array<{ user_id: string }>;
      return { rows, members, muted: new Set(mutes.map((m) => m.user_id)) };
    });
    const memberById = new Map(members.map((m) => [m.user_id, m]));
    const byOwner = new Map<string, DealRow[]>();
    for (const r of rows) {
      if (!memberById.has(r.ownerId)) continue;
      const list = byOwner.get(r.ownerId);
      if (list) list.push(r);
      else byOwner.set(r.ownerId, [r]);
    }

    const sendOne = async (key: string, userId: string, email: string | null, render: () => Rendered): Promise<boolean> => {
      if (!(await claimDigest(tenantId, key, userId, day))) {
        out.skipped++;
        return false;
      }
      try {
        if (!email) {
          await finishDigest(tenantId, key, userId, day, 'skipped', 'no email');
          return false;
        }
        const result = await deliver(deps, email, render(), `${tenantId}:${key}:${userId}:${day}`);
        const ok = result === 'sent' || result === 'skipped';
        await finishDigest(tenantId, key, userId, day, result === 'sent' ? 'sent' : result === 'skipped' ? 'skipped' : 'failed', ok ? undefined : result);
        return result === 'sent';
      } catch (err) {
        captureError(err, { category: 'focus.email.failed', severity: 'medium', fields: { key } });
        await finishDigest(tenantId, key, userId, day, 'failed', err instanceof Error ? err.message : String(err));
        return false;
      }
    };

    for (const [userId, list] of byOwner) {
      if (muted.has(userId)) continue;
      if (await sendOne(REP_KEY, userId, memberById.get(userId)!.email, () => renderFocusEmail(list, ctx))) out.reps++;
    }

    if (settings.managerRollupEnabled) {
      for (const m of members) {
        if (!['owner', 'admin', 'manager'].includes(m.role) || muted.has(m.user_id)) continue;
        const scope = await actorScope({ tenantId, userId: m.user_id, role: m.role });
        const team = rows.filter(
          (r) => r.ownerId !== m.user_id && memberById.has(r.ownerId) && (scope?.userIds == null || scope.userIds.includes(r.ownerId)),
        );
        if (team.length === 0) continue;
        if (await sendOne(MANAGER_KEY, m.user_id, m.email, () => renderFocusRollup(buildRollup(team, ctx.tenantCurrency), ctx))) out.managers++;
      }
    }
    return out;
  });
}

export type EmailTenantsResult = { emailed: Record<string, EmailRunResult>; failed: string[] };

/**
 * Email each tenant in its own step. One tenant's failure is reported and does not stop the
 * rest: they already hold today's focus_generate claim, so skipping them would lose their day.
 */
export async function emailTenants(
  tenantIds: readonly string[],
  runStep: (tenantId: string, fn: () => Promise<EmailRunResult>) => Promise<EmailRunResult>,
  sender: (tenantId: string) => Promise<EmailRunResult> = (id) => sendFocusEmails(id),
): Promise<EmailTenantsResult> {
  const emailed: Record<string, EmailRunResult> = {};
  const failed: string[] = [];
  for (const tenantId of tenantIds) {
    try {
      emailed[tenantId] = await runStep(tenantId, () => sender(tenantId));
    } catch (err) {
      failed.push(tenantId);
      captureError(err, { category: 'focus.email.tenant', severity: 'medium', fields: { tenantId } });
    }
  }
  return { emailed, failed };
}
