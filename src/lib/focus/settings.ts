import 'server-only';

import { eq } from 'drizzle-orm';

import { reminderSettings } from '@/db/schema';
import type { DbExecutor } from '@/lib/db-context';

import { focusSettingsPatch, type FocusSettingsPatch } from './settings-schema';
import { FOCUS_DEFAULTS, type FocusSettings } from './types';

/** A settings patch failed validation; `message` lists the issues. */
export class FocusSettingsError extends Error {
  readonly code = 'validation' as const;
}

const hm = (t: string | null) => (t === null ? null : t.slice(0, 5));

/** The tenant's Today's Focus settings; defaults when no row exists. */
export async function getFocusSettings(tx: DbExecutor, tenantId: string): Promise<FocusSettings> {
  const [r] = await tx
    .select()
    .from(reminderSettings)
    .where(eq(reminderSettings.tenantId, tenantId))
    .limit(1);
  if (!r) return { ...FOCUS_DEFAULTS, warmStages: [...FOCUS_DEFAULTS.warmStages], channels: [...FOCUS_DEFAULTS.channels] };
  return {
    includeLeads: r.includeLeads,
    warmStages: r.warmStages,
    warmProbMin: r.warmProbMin,
    warmProbMax: r.warmProbMax,
    warmStaleDays: r.warmStaleDays,
    closingSoonDays: r.closingSoonDays,
    quoteUnansweredDays: r.quoteUnansweredDays,
    noNextStepGraceDays: r.noNextStepGraceDays,
    digestTime: hm(r.digestTime)!,
    digestEnabled: r.digestEnabled,
    managerRollupEnabled: r.managerRollupEnabled,
    quietStart: hm(r.quietStart),
    quietEnd: hm(r.quietEnd),
    channels: r.channels,
  };
}

/**
 * Validate `patch`, merge it over the current settings and upsert the row.
 * Throws {@link FocusSettingsError} on invalid input (nothing saved).
 */
export async function saveFocusSettings(
  tx: DbExecutor,
  tenantId: string,
  patch: FocusSettingsPatch,
): Promise<FocusSettings> {
  const parsed = focusSettingsPatch.safeParse(patch);
  if (!parsed.success) {
    throw new FocusSettingsError(
      parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
    );
  }
  const current = await getFocusSettings(tx, tenantId);
  const next: FocusSettings = { ...current, ...parsed.data };
  if (!(next.warmProbMin < next.warmProbMax)) {
    throw new FocusSettingsError('warmProbMin: must be below warmProbMax');
  }
  // FocusSettings keys are the reminder_settings column names.
  const values = { ...next };
  await tx
    .insert(reminderSettings)
    .values({ tenantId, ...values })
    .onConflictDoUpdate({ target: reminderSettings.tenantId, set: { ...values, updatedAt: new Date() } });
  return { ...next, digestTime: hm(next.digestTime)!, quietStart: hm(next.quietStart), quietEnd: hm(next.quietEnd) };
}
