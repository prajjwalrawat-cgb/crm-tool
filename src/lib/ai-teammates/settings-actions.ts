import 'server-only';

import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import type { MembershipRole } from '@/db/schema';
import { offerings } from '@/db/schema';
import { tenantTransaction } from '@/lib/db-context';

import { SKILLS, TRIGGERS, type AgentKey } from './core/constants';
import { AUTONOMY_LEVELS, agentsFullAutoEnabled, updateAgentSettings, type AgentSettingsPatch } from './core/settings';

/**
 * Validation and authorisation behind Settings -> AI Teammates and the offer
 * library editor. Takes an explicit tenant, user and role; the 'use server'
 * files resolve the session and call in here inside a tenant context.
 */

export type SettingsUser = { tenantId: string; userId: string; role: MembershipRole };
export type SettingsResult = { ok: true } | { ok: false; reason: 'forbidden' | 'invalid' | 'not_found'; message: string };

/** Same rule as settings/ai-suggestions/actions.ts. */
export function isWorkspaceAdmin(role: MembershipRole): boolean {
  return role === 'owner' || role === 'admin';
}

export const FORBIDDEN_RESULT: SettingsResult = { ok: false, reason: 'forbidden', message: 'Only owners and admins can change this.' };

/** classify_reply is internal (gated by followup_draft + email_received): never settable from the page. */
const SETTABLE_SKILLS = SKILLS.filter((k) => k !== 'classify_reply');

const skillPatch = z.object({ enabled: z.boolean().optional(), autonomy: z.enum(AUTONOMY_LEVELS).optional() }).strict();

/**
 * A partial of AgentSettingsSchema, written out because `.partial()` on that
 * schema would re-apply its defaults to untouched keys and overwrite stored
 * settings. Ranges mirror the real schema.
 */
export const AiTeammatesPatchSchema = z
  .object({
    enabled: z.boolean().optional(),
    settings: z
      .object({
        skills: z.object(Object.fromEntries(SETTABLE_SKILLS.map((k) => [k, skillPatch.optional()]))).strict().optional(),
        triggers: z.object(Object.fromEntries(TRIGGERS.map((k) => [k, z.boolean().optional()]))).strict().optional(),
        idleDays: z.number().int().min(1).max(60).optional(),
        autofillEmptyFields: z.boolean().optional(),
        firstTouchEnabled: z.boolean().optional(),
        dailyCostCapUsd: z.number().min(0.5, 'Daily cost cap must be between $0.50 and $500').max(500, 'Daily cost cap must be between $0.50 and $500').optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

const SETTINGS_AGENTS: readonly AgentKey[] = ['vedaa', 'diyaa'];

/** Saves one teammate's settings. The workspace cost cap lives on Vedaa's row, so Diyaa's patch may not carry it. */
export async function saveAiTeammatesSettingsCore(user: SettingsUser, input: unknown, agent: AgentKey = 'vedaa'): Promise<SettingsResult> {
  if (!isWorkspaceAdmin(user.role)) return FORBIDDEN_RESULT;
  if (!SETTINGS_AGENTS.includes(agent)) return { ok: false, reason: 'invalid', message: 'Unknown teammate.' };
  const parsed = AiTeammatesPatchSchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: 'invalid', message: parsed.error.issues[0]?.message ?? 'Invalid settings.' };
  const patch = parsed.data as AgentSettingsPatch;
  if (agent !== 'vedaa' && patch.settings?.dailyCostCapUsd !== undefined) {
    return { ok: false, reason: 'invalid', message: 'The daily cost cap is saved with Vedaa.' };
  }
  // updateAgentSettings also refuses this; checked here so the page gets a clean message.
  if (!agentsFullAutoEnabled() && Object.values(patch.settings?.skills ?? {}).some((s) => s?.autonomy === 'full_auto')) {
    return { ok: false, reason: 'invalid', message: 'Full auto is not enabled for this deployment.' };
  }
  await updateAgentSettings(user.tenantId, agent, patch, user.userId);
  return { ok: true };
}

const short = (max: number) => z.string().trim().min(1).max(max, `Keep each entry under ${max} characters`);
const stringList = (maxItems: number, maxLen: number) => z.array(short(maxLen)).max(maxItems);
const optUrl = z
  .string()
  .trim()
  .max(500)
  .refine((u) => u === '' || /^https?:\/\//i.test(u), 'Case study links must start with http:// or https://');

export const OfferingLibrarySchema = z.object({
  oneLiner: z.string().trim().max(300, 'One-liner: keep it under 300 characters').nullable(),
  targetPersonas: stringList(20, 120),
  painPoints: stringList(30, 300),
  approvedClaims: z
    .array(
      z.object({
        claim: short(300),
        proof: z.string().trim().max(300),
        source: z.string().trim().max(300),
      }),
    )
    .max(30, 'At most 30 approved claims per offering'),
  caseStudies: z
    .array(z.object({ title: short(200), summary: z.string().trim().max(600), url: optUrl }))
    .max(20, 'At most 20 case studies per offering'),
  bannedClaims: stringList(50, 300).max(50, 'At most 50 banned claims per offering'),
  toneRules: z.string().trim().max(1000, 'Tone rules: keep them under 1000 characters').nullable(),
});
export type OfferingLibraryInput = z.infer<typeof OfferingLibrarySchema>;

export async function saveOfferingLibraryCore(user: SettingsUser, id: string, input: unknown): Promise<SettingsResult> {
  if (!isWorkspaceAdmin(user.role)) return FORBIDDEN_RESULT;
  if (!z.uuid().safeParse(id).success) return { ok: false, reason: 'not_found', message: 'Offering not found.' };
  const parsed = OfferingLibrarySchema.safeParse(input);
  if (!parsed.success) return { ok: false, reason: 'invalid', message: parsed.error.issues[0]?.message ?? 'Invalid offer library.' };
  const d = parsed.data;
  const rows = await tenantTransaction((tx) =>
    tx
      .update(offerings)
      .set({
        oneLiner: d.oneLiner || null,
        targetPersonas: d.targetPersonas,
        painPoints: d.painPoints,
        approvedClaims: d.approvedClaims,
        caseStudies: d.caseStudies,
        bannedClaims: d.bannedClaims,
        toneRules: d.toneRules || null,
        updatedAt: new Date(),
      })
      .where(and(eq(offerings.id, id), eq(offerings.tenantId, user.tenantId)))
      .returning({ id: offerings.id }),
  );
  if (!rows.length) return { ok: false, reason: 'not_found', message: 'Offering not found.' };
  return { ok: true };
}
