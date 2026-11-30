import { z } from 'zod';

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/, 'Use HH:MM');
/** Whole number in [min, max]; a blank form field (NaN) gets the same friendly message. */
const whole = (min: number, max: number) => {
  const msg = `Enter a whole number between ${min} and ${max}`;
  return z.number({ error: msg }).int(msg).min(min, msg).max(max, msg);
};
const days = whole;
const pct = whole(0, 100);
/** The cron runs every 30 minutes, so only :00 and :30 are honoured exactly. */
export const DIGEST_TIME_RE = /^([01]\d|2[0-3]):(00|30)$/;
const digestSlot = z.string({ error: 'Pick a time' }).regex(DIGEST_TIME_RE, 'Use a time on the hour or half hour, like 08:00 or 08:30');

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
    digestTime: digestSlot,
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
