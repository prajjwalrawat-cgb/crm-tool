import 'server-only';

import { and, eq } from 'drizzle-orm';
import { z } from 'zod';

import { agentSettings } from '@/db/schema/ai-teammates';
import { tenantTransaction } from '@/lib/db-context';
import { getOrgSettings } from '@/lib/org-settings/queries';

import { SKILLS, TRIGGERS, type AgentKey, type Skill, type Trigger } from './constants';

export const AUTONOMY_LEVELS = ['draft_only', 'approve_then_send', 'full_auto'] as const;
export type Autonomy = (typeof AUTONOMY_LEVELS)[number];

const SkillSettingSchema = z.object({
  enabled: z.boolean().default(false),
  autonomy: z.enum(AUTONOMY_LEVELS).default('draft_only'),
});

const DEFAULT_TRIGGERS: Partial<Record<Trigger, boolean>> = {
  lead_created: true,
  csv_import: true,
  manual: true,
  scheduled_refresh: true,
};

const skillsShape = Object.fromEntries(SKILLS.map((k) => [k, SkillSettingSchema.default({ enabled: false, autonomy: 'draft_only' })])) as Record<
  Skill,
  z.ZodDefault<typeof SkillSettingSchema>
>;
const triggersShape = Object.fromEntries(TRIGGERS.map((k) => [k, z.boolean().optional()])) as Record<Trigger, z.ZodOptional<z.ZodBoolean>>;

export const AgentSettingsSchema = z.object({
  skills: z.object(skillsShape).default(() => z.object(skillsShape).parse({})),
  triggers: z
    .object(triggersShape)
    .default({})
    .transform((t) => {
      const out: Partial<Record<Trigger, boolean>> = { ...DEFAULT_TRIGGERS };
      for (const k of TRIGGERS) if (t[k] !== undefined) out[k] = t[k];
      return out;
    }),
  idleDays: z.number().int().min(1).max(60).default(7),
  autofillEmptyFields: z.boolean().default(false),
  firstTouchEnabled: z.boolean().default(false),
  dailyCostCapUsd: z.number().min(0.5).max(500).optional(),
});
export type AgentSettings = z.infer<typeof AgentSettingsSchema>;

export const agentsFullAutoEnabled = () => ['1', 'true', 'yes'].includes((process.env.AGENTS_FULL_AUTO ?? '').trim().toLowerCase());

export type AgentSettingsPatch = {
  enabled?: boolean;
  settings?: {
    skills?: Partial<Record<Skill, Partial<{ enabled: boolean; autonomy: Autonomy }>>>;
    triggers?: Partial<Record<Trigger, boolean>>;
    idleDays?: number;
    autofillEmptyFields?: boolean;
    firstTouchEnabled?: boolean;
    dailyCostCapUsd?: number;
  };
};

async function readRow(tenantId: string, agent: AgentKey) {
  const rows = await tenantTransaction((tx) =>
    tx
      .select()
      .from(agentSettings)
      .where(and(eq(agentSettings.tenantId, tenantId), eq(agentSettings.agentKey, agent)))
      .limit(1),
  );
  return rows[0];
}

/** Defaults when no row (or an unparsable stored blob) exists. */
export async function getAgentSettings(tenantId: string, agent: AgentKey): Promise<{ enabled: boolean; settings: AgentSettings }> {
  const row = await readRow(tenantId, agent);
  if (!row) return { enabled: false, settings: AgentSettingsSchema.parse({}) };
  const parsed = AgentSettingsSchema.safeParse(row.settings ?? {});
  return { enabled: row.enabled, settings: parsed.success ? parsed.data : AgentSettingsSchema.parse({}) };
}

export async function updateAgentSettings(tenantId: string, agent: AgentKey, patch: AgentSettingsPatch, userId: string): Promise<void> {
  const p = patch.settings ?? {};
  if (!agentsFullAutoEnabled()) {
    for (const s of Object.values(p.skills ?? {})) {
      if (s?.autonomy === 'full_auto') throw new Error('full_auto autonomy is not enabled for this deployment');
    }
  }
  const cur = await getAgentSettings(tenantId, agent);
  const merged = { ...cur.settings, ...p } as Record<string, unknown>;
  const skills: Record<string, unknown> = {};
  for (const k of SKILLS) skills[k] = { ...cur.settings.skills[k], ...(p.skills?.[k] ?? {}) };
  merged.skills = skills;
  merged.triggers = { ...cur.settings.triggers, ...(p.triggers ?? {}) };
  const settings = AgentSettingsSchema.parse(merged); // throws on invalid ranges
  const enabled = patch.enabled ?? cur.enabled;

  await tenantTransaction((tx) =>
    tx
      .insert(agentSettings)
      .values({ tenantId, agentKey: agent, enabled, settings, updatedBy: userId })
      .onConflictDoUpdate({
        target: [agentSettings.tenantId, agentSettings.agentKey],
        set: { enabled, settings, updatedAt: new Date(), updatedBy: userId },
      }),
  );
}

/** One workspace-wide cap, stored on the vedaa row; falls back to env, then 5. */
export async function getWorkspaceCostCapUsd(tenantId: string): Promise<number> {
  const { settings } = await getAgentSettings(tenantId, 'vedaa');
  if (settings.dailyCostCapUsd !== undefined) return settings.dailyCostCapUsd;
  const env = Number(process.env.AGENT_DAILY_COST_CAP_USD);
  return Number.isFinite(env) && env > 0 ? env : 5;
}

export async function agentActive(
  tenantId: string,
  agent: AgentKey,
  skill: Skill,
  trigger?: Trigger,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const org = await getOrgSettings(tenantId);
  if (!org.aiEnabled) return { ok: false, reason: 'AI is turned off for this workspace' };
  const { enabled, settings } = await getAgentSettings(tenantId, agent);
  if (!enabled) return { ok: false, reason: `${agent} is turned off` };
  if (!settings.skills[skill].enabled) return { ok: false, reason: `${agent} skill ${skill} is turned off` };
  if (trigger && settings.triggers[trigger] !== true) return { ok: false, reason: `${agent} trigger ${trigger} is turned off` };
  return { ok: true };
}
