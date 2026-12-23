import { withTenantSession } from '@/lib/auth-guard';
import { spendTodayUsd } from '@/lib/ai-teammates/core/cost';
import { listSuppressions } from '@/lib/ai-teammates/diyaa/suppressions';
import { agentsFullAutoEnabled, getAgentSettings, getWorkspaceCostCapUsd } from '@/lib/ai-teammates/core/settings';
import { isWorkspaceAdmin } from '@/lib/ai-teammates/settings-actions';
import { requireMembership } from '@/lib/membership';
import { getOrgSettings } from '@/lib/org-settings/queries';
import { requirePersonas } from '@/lib/personas/guards';

import { AiTeammatesForm } from './_components/ai-teammates-form';

export const metadata = { title: 'AI Teammates · Settings' };

/** Admin: Vedaa's and Diyaa's switches, triggers, autonomy, the do-not-email list and the workspace daily cost cap. */
export default async function AiTeammatesSettingsPage() {
  await requirePersonas(['admin']);
  return await withTenantSession(async ({ tenant }) => {
    const m = await requireMembership();
    const showList = isWorkspaceAdmin(m.role);
    const [vedaa, diyaa, cap, spent, org, suppressions] = await Promise.all([
      getAgentSettings(tenant.id, 'vedaa'),
      getAgentSettings(tenant.id, 'diyaa'),
      getWorkspaceCostCapUsd(tenant.id),
      spendTodayUsd(tenant.id),
      getOrgSettings(tenant.id),
      showList ? listSuppressions(tenant.id) : Promise.resolve([]),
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
          initialDiyaa={{ enabled: diyaa.enabled, settings: diyaa.settings }}
          suppressions={
            showList
              ? suppressions.map((r) => ({ id: r.id, email: r.email, source: r.source, createdAt: r.createdAt.toISOString() }))
              : null
          }
          costCapUsd={cap}
          spentTodayUsd={spent}
        />
      </div>
    );
  });
}
