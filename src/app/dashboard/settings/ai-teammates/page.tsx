import { withTenantSession } from '@/lib/auth-guard';
import { spendTodayUsd } from '@/lib/ai-teammates/core/cost';
import { agentsFullAutoEnabled, getAgentSettings, getWorkspaceCostCapUsd } from '@/lib/ai-teammates/core/settings';
import { getOrgSettings } from '@/lib/org-settings/queries';
import { requirePersonas } from '@/lib/personas/guards';

import { AiTeammatesForm } from './_components/ai-teammates-form';

export const metadata = { title: 'AI Teammates · Settings' };

/** Admin: Vedaa's switches, triggers, autonomy and the workspace daily cost cap. */
export default async function AiTeammatesSettingsPage() {
  await requirePersonas(['admin']);
  return await withTenantSession(async ({ tenant }) => {
    const [vedaa, cap, spent, org] = await Promise.all([
      getAgentSettings(tenant.id, 'vedaa'),
      getWorkspaceCostCapUsd(tenant.id),
      spendTodayUsd(tenant.id),
      getOrgSettings(tenant.id),
    ]);
    return (
      <div className="space-y-4">
        <header>
          <h1 className="text-lg font-semibold text-slate-900 dark:text-[#FAFAFA]">AI Teammates</h1>
          <p className="text-[12px] text-slate-500 dark:text-[#A1A1AA]">
            Everything here is off by default. A teammate only works when its own switch and the workspace AI switch are both on.
          </p>
        </header>
        <AiTeammatesForm
          aiEnabled={org.aiEnabled}
          fullAutoAllowed={agentsFullAutoEnabled()}
          initial={{ enabled: vedaa.enabled, settings: vedaa.settings }}
          costCapUsd={cap}
          spentTodayUsd={spent}
        />
      </div>
    );
  });
}
