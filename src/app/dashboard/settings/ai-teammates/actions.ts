'use server';

import { revalidatePath } from 'next/cache';

import { withTenantSession } from '@/lib/auth-guard';
import { runWithTenantContext } from '@/lib/db-context';
import { requireMembership } from '@/lib/membership';
import { captureError } from '@/lib/observability';
import { addSuppressionCore, removeSuppressionCore } from '@/lib/ai-teammates/diyaa/suppression-actions';
import { saveAiTeammatesSettingsCore, type SettingsResult } from '@/lib/ai-teammates/settings-actions';

/** Owner/admin: save one teammate's switches, triggers and autonomy (Vedaa's patch also carries the workspace cost cap). */
export async function saveAiTeammatesSettings(input: unknown, agent: 'vedaa' | 'diyaa' = 'vedaa'): Promise<SettingsResult> {
  return await withTenantSession(async ({ tenant }) => {
    const m = await requireMembership();
    try {
      const res = await runWithTenantContext({ tenantId: tenant.id, userId: m.userId }, () =>
        saveAiTeammatesSettingsCore({ tenantId: tenant.id, userId: m.userId, role: m.role }, input, agent),
      );
      if (res.ok) revalidatePath('/dashboard/settings/ai-teammates');
      return res;
    } catch (err) {
      captureError(err, { category: 'ai-teammates.settings.save' });
      return { ok: false, reason: 'invalid', message: 'Could not save settings.' };
    }
  });
}

/** Owner/admin: add an address to the do-not-email list. */
export async function addSuppressionAction(email: string): Promise<SettingsResult> {
  return await withTenantSession(async ({ tenant }) => {
    const m = await requireMembership();
    try {
      const res = await runWithTenantContext({ tenantId: tenant.id, userId: m.userId }, () =>
        addSuppressionCore({ tenantId: tenant.id, userId: m.userId, role: m.role }, email),
      );
      if (res.ok) revalidatePath('/dashboard/settings/ai-teammates');
      return res;
    } catch (err) {
      captureError(err, { category: 'ai-teammates.suppression.add' });
      return { ok: false, reason: 'invalid', message: 'Could not add that address.' };
    }
  });
}

/** Owner/admin: take an address off the do-not-email list. */
export async function removeSuppressionAction(id: string): Promise<SettingsResult> {
  return await withTenantSession(async ({ tenant }) => {
    const m = await requireMembership();
    try {
      const res = await runWithTenantContext({ tenantId: tenant.id, userId: m.userId }, () =>
        removeSuppressionCore({ tenantId: tenant.id, userId: m.userId, role: m.role }, id),
      );
      if (res.ok) revalidatePath('/dashboard/settings/ai-teammates');
      return res;
    } catch (err) {
      captureError(err, { category: 'ai-teammates.suppression.remove' });
      return { ok: false, reason: 'invalid', message: 'Could not remove that address.' };
    }
  });
}
