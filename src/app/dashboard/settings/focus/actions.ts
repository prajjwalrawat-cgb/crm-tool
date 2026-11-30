'use server';

import { revalidatePath } from 'next/cache';

import { checkPermission, withTenantSession } from '@/lib/auth-guard';
import { tenantTransaction } from '@/lib/db-context';
import { FocusSettingsError, saveFocusSettings } from '@/lib/focus/settings';
import { focusSettingsPatch, type FocusSettingsPatch } from '@/lib/focus/settings-schema';

export type FocusSettingsResult =
  | { ok: true }
  | { ok: false; message: string; fieldErrors?: Record<string, string> };

/**
 * Save the workspace's Today's Focus settings (owner/admin). Validation
 * problems come back per field; nothing is saved when any field is invalid.
 * Quiet hours and channels are not editable yet and are never sent.
 */
export async function saveFocusSettingsAction(input: FocusSettingsPatch): Promise<FocusSettingsResult> {
  return await withTenantSession(async ({ tenant }) => {
    const gate = await checkPermission('manageFocusSettings');
    if (!gate.ok) return { ok: false, message: 'Only owners and admins can change this.' };

    const parsed = focusSettingsPatch.safeParse(input);
    if (!parsed.success) {
      const fieldErrors: Record<string, string> = {};
      for (const i of parsed.error.issues) fieldErrors[String(i.path[0] ?? 'form')] ??= i.message;
      return { ok: false, message: 'Fix the highlighted fields.', fieldErrors };
    }
    try {
      await tenantTransaction((tx) => saveFocusSettings(tx, tenant.id, parsed.data));
    } catch (e) {
      if (e instanceof FocusSettingsError) {
        const field = e.message.split(':')[0]?.trim();
        return {
          ok: false,
          message: e.message,
          fieldErrors: field ? { [field]: e.message.replace(/^[^:]*:\s*/, '') } : undefined,
        };
      }
      throw e;
    }
    revalidatePath('/dashboard/settings/focus');
    return { ok: true };
  });
}
