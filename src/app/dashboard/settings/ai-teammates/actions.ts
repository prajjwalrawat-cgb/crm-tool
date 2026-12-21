'use server';

import { revalidatePath } from 'next/cache';

import { withTenantSession } from '@/lib/auth-guard';
import { runWithTenantContext } from '@/lib/db-context';
import { requireMembership } from '@/lib/membership';
import { captureError } from '@/lib/observability';
import { saveAiTeammatesSettingsCore, type SettingsResult } from '@/lib/ai-teammates/settings-actions';

/** Owner/admin: save Vedaa's switches, triggers, autonomy and the workspace cost cap. */
export async function saveAiTeammatesSettings(input: unknown): Promise<SettingsResult> {
  return await withTenantSession(async ({ tenant }) => {
    const m = await requireMembership();
    try {
      const res = await runWithTenantContext({ tenantId: tenant.id, userId: m.userId }, () =>
        saveAiTeammatesSettingsCore({ tenantId: tenant.id, userId: m.userId, role: m.role }, input),
      );
      if (res.ok) revalidatePath('/dashboard/settings/ai-teammates');
      return res;
    } catch (err) {
      captureError(err, { category: 'ai-teammates.settings.save' });
      return { ok: false, reason: 'invalid', message: 'Could not save settings.' };
    }
  });
}
