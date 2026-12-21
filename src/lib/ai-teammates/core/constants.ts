import { AGENT_KEYS, AGENT_SKILLS, AGENT_TRIGGERS } from '@/db/schema/ai-teammates';
import type { AgentKey, AgentSkill, AgentTrigger } from '@/db/schema/ai-teammates';

/** Single source of truth for the value lists is the schema file (mirrors the 0085 CHECKs). */
export { AGENT_KEYS };
export type { AgentKey };

export const SKILLS = AGENT_SKILLS;
export type Skill = AgentSkill;

export const TRIGGERS = AGENT_TRIGGERS;
export type Trigger = AgentTrigger;

/**
 * A `running` agent_run whose claim is older than this is treated as dead (a
 * crash, deploy or timeout never closed it): claimRun may re-claim it and the
 * panel stops showing "researching". Well above the longest possible step
 * (Inngest maxDuration 300s).
 */
export const STALE_RUN_MINUTES = 10;

export const VEDAA_ACTOR = 'agent:vedaa';
export const DIYAA_ACTOR = 'agent:diyaa';

export const AGENT_DISPLAY: Record<AgentKey, { name: string; role: string; avatar: string }> = {
  vedaa: { name: 'Vedaa', role: 'Research agent', avatar: '/agents/vedaa.svg' },
  diyaa: { name: 'Diyaa', role: 'Sales assistant', avatar: '/agents/diyaa.svg' },
};

/** USD per million tokens. */
export const MODEL_PRICES: Record<string, { in: number; out: number; cacheRead: number }> = {
  'claude-sonnet-5-5': { in: 2, out: 10, cacheRead: 0.1 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5, cacheRead: 0.01 },
};

/** Web search is billed at $10 per 1,000 searches. */
export const WEB_SEARCH_USD_PER_USE = 0.01;

export const reasoningModel = () => process.env.AGENT_MODEL_REASONING?.trim() || 'claude-sonnet-5-5';
export const fastModel = () => process.env.AGENT_MODEL_FAST?.trim() || 'claude-haiku-5-5';
