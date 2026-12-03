import { requirePermission, withTenantSession } from '@/lib/auth-guard';
import { tenantTransaction } from '@/lib/db-context';
import { getFocusSettings } from '@/lib/focus/settings';

import { FocusSettingsForm } from './_components/focus-settings-form';

export const metadata = { title: "Today's Focus · Settings" };

/** Today's Focus rules and morning delivery. Owner/admin only (checked here and in the action). */
export default async function FocusSettingsPage() {
  return await withTenantSession(async ({ tenant }) => {
    await requirePermission('manageFocusSettings');
    const settings = await tenantTransaction((tx) => getFocusSettings(tx, tenant.id));
    return (
      <div className="space-y-4">
        <header>
          <h1 className="text-lg font-semibold text-slate-900 dark:text-[#FAFAFA]">Today&apos;s Focus</h1>
          <p className="text-[12px] text-slate-500 dark:text-[#A1A1AA]">
            Which deals appear in each rep&apos;s daily list, and when the morning email goes out. Changes apply at the next refresh.
          </p>
        </header>
        <FocusSettingsForm initial={settings} />
      </div>
    );
  });
}
