import { z } from 'zod';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'Use HH:MM');
const days = (min: number, max: number) => z.number().int().min(min).max(max);
const pct = z.number().int().min(0).max(100);

/** Patch for reminder_settings; mirrors the DB CHECK constraints. */
export const focusSettingsPatch = z
  .object({
    includeLeads: z.boolean(),
    warmStages: z.array(z.enum(['lead', 'qualified', 'proposal', 'negotiation'])),
    warmProbMin: pct,
    warmProbMax: pct,
    warmStaleDays: days(1, 90),
    closingSoonDays: days(1, 90),
    quoteUnansweredDays: days(1, 90),
    noNextStepGraceDays: days(0, 30),
    digestTime: hhmm,
    digestEnabled: z.boolean(),
    managerRollupEnabled: z.boolean(),
    quietStart: hhmm.nullable(),
    quietEnd: hhmm.nullable(),
    channels: z.array(z.enum(['in_app', 'email'])),
  })
  .partial()
  .refine(
    (v) =>
      v.warmProbMin === undefined || v.warmProbMax === undefined || v.warmProbMin < v.warmProbMax,
    { message: 'warmProbMin must be below warmProbMax', path: ['warmProbMin'] },
  );

export type FocusSettingsPatch = z.infer<typeof focusSettingsPatch>;
