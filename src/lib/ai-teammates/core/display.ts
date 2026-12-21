import type { AgentKey } from '@/db/schema/ai-teammates';

/**
 * Client-safe agent display data. No value imports: client components (via
 * src/lib/ai/suggestions/view.ts) import this, and pulling in the schema
 * graph would put drizzle tables in their bundles.
 */
export const AGENT_DISPLAY: Record<AgentKey, { name: string; role: string; avatar: string }> = {
  vedaa: { name: 'Vedaa', role: 'Research agent', avatar: '/agents/vedaa.svg' },
  diyaa: { name: 'Diyaa', role: 'Sales assistant', avatar: '/agents/diyaa.svg' },
};

/** True when `key` names an agent with display data (own keys only). */
export function isDisplayAgentKey(key: string): key is AgentKey {
  return Object.hasOwn(AGENT_DISPLAY, key);
}
