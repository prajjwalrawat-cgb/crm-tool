import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';

import { getAIMode } from '@/lib/ai/config';
import { auth } from '@/lib/auth/server';
import { displayNameForUser, getUserById } from '@/lib/auth/users';
import { listUserWorkspaces } from '@/lib/auth/workspaces';
import { countMyPending } from '@/lib/ai/suggestions/service';
import { captureError } from '@/lib/observability';
import { runWithTenantContext } from '@/lib/db-context';
import { canSeeTeam, headerState } from '@/lib/focus/service';
import { ensureMembership } from '@/lib/membership';
import { listNotificationsForUser } from '@/lib/notifications/queries';
import { getOrgSettings } from '@/lib/org-settings/queries';
import { personaOf } from '@/lib/personas';
import { can } from '@/lib/rbac';
import { isValidTz } from '@/lib/reports/manager/time';
import { ensureTenant } from '@/lib/tenant';

import { DashboardShell } from './_components/dashboard-shell';
import type { FocusConfig } from './_components/focus/focus-button';

export default async function DashboardLayout({
  children,
}: {
  children: ReactNode;
}) {
  // auth() is a cheap cookie/JWT read (no DB); resolve it + the tenant
  // first since the redirect gate and every fetch below depends on them.
  const { userId } = await auth();
  const tenant = await ensureTenant();

  if (!tenant) {
    // The middleware should have caught this, but if a race left us
    // tenant-less, take the user to the selector instead of crashing.
    redirect('/select-org');
  }

  // Everything else is independent — fan out in parallel instead of a
  // serial await chain. With the larger pool (see src/db/index.ts) these
  // genuinely run concurrently; the per-request cache() de-dupes the
  // membership/tenant/user lookups the pages below repeat.
  const membershipP = ensureMembership();
  const [membership, initialNotifications, userRow, workspacesRaw, pendingSuggestions, focus] =
    await Promise.all([
      membershipP,
      userId
        ? runWithTenantContext({ tenantId: tenant.id, userId }, () =>
            listNotificationsForUser(tenant.id, userId, { limit: 30 }),
          )
        : Promise.resolve([]),
      userId ? getUserById(userId) : Promise.resolve(null),
      userId ? listUserWorkspaces(userId) : Promise.resolve([]),
      // Badge only; never blocks the layout if the table isn't there yet.
      userId
        ? runWithTenantContext({ tenantId: tenant.id, userId }, () => countMyPending(tenant.id, userId)).catch(() => 0)
        : Promise.resolve(0),
      // Today's Focus header button (headerState + org settings in parallel).
      // Never blocks the layout: on any failure the button is simply hidden.
      membershipP
        .then((m) => (userId && m && m.status === 'active' ? loadFocusConfig(tenant.id, userId, m.role) : null))
        .catch((err) => {
          captureError(err, { category: 'focus.layout_config', severity: 'low' });
          return null;
        }),
    ]);

  const persona = personaOf(membership?.role ?? null);
  const account = {
    displayName: userRow ? displayNameForUser(userRow) : 'Account',
    email: userRow?.email ?? null,
    imageUrl: userRow?.imageUrl ?? null,
  };
  const workspaces = workspacesRaw.map((w) => ({
    tenantId: w.tenantId,
    name: w.name,
  }));
  // Only the OWNER of the *active* workspace may create new workspaces and
  // see the owner-only Organizations tab.
  const isOwner = membership?.role === 'owner';
  const canCreate = isOwner;

  return (
    <DashboardShell
      tenantId={tenant.id}
      currentUserId={userId ?? ''}
      initialNotifications={initialNotifications}
      aiMode={getAIMode()}
      persona={persona}
      account={account}
      currentTenantName={tenant.name}
      workspaces={workspaces}
      canCreateWorkspace={canCreate}
      isOwner={isOwner}
      navBadges={{ suggestions: pendingSuggestions }}
      focus={focus}
    >
      {children}
    </DashboardShell>
  );
}

async function loadFocusConfig(
  tenantId: string,
  userId: string,
  role: Parameters<typeof canSeeTeam>[0],
): Promise<FocusConfig> {
  const actor = { tenantId, userId, role };
  // One throttled refresh check + one query (count, panel state, tz), in
  // parallel with the settings read for currency / timezone.
  const [{ count: initialCount, autoOpen }, settings] = await Promise.all([
    headerState(actor),
    runWithTenantContext({ tenantId, userId }, () => getOrgSettings(tenantId)),
  ]);
  return {
    initialCount,
    autoOpen,
    tz: isValidTz(settings.timezone) ? settings.timezone : 'Asia/Kolkata',
    currency: {
      defaultCurrency: settings.defaultCurrency,
      currencyLocale: settings.currencyLocale,
      compactNumbers: settings.compactNumbers,
    },
    perms: { canManageDeals: can(role, 'manageDeals'), canManageQuotes: can(role, 'manageQuotes') },
    canSeeTeam: canSeeTeam(role),
  };
}
