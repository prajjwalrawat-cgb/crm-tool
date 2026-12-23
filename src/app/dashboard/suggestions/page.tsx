import Link from 'next/link';

import { withTenantSession } from '@/lib/auth-guard';
import { isFieldRow, listSuggestions, suggestionScope, threadIdsForEmails } from '@/lib/ai/suggestions/service';
import type { SuggestionEntityType } from '@/db/schema/ai-suggestions';
import { getAgentSettings } from '@/lib/ai-teammates/core/settings';
import { citedEmailIds, toDraftView, toSuggestionView } from '@/lib/ai/suggestions/view';
import { requireMembership } from '@/lib/membership';

import { SuggestionQueue, type QueueItem } from './_components/suggestion-queue';

export const metadata = { title: 'AI suggestions' };

type Props = {
  searchParams: Promise<{
    view?: string;
    agent?: string;
    type?: string;
    minConf?: string;
    entity?: string;
  }>;
};

const ENTITY_TYPES: Record<string, SuggestionEntityType[]> = {
  deal: ['deal', 'lead'],
  contact: ['contact'],
  prospect: ['prospect'],
  company: ['company'],
};

/**
 * Review queue. Default: suggestions on records the viewer owns. Managers
 * (and admins) can switch to "My team", which uses the reporting-line scope
 * (reports_to subtree; admins see the workspace).
 */
export default async function SuggestionsPage({ searchParams }: Props) {
  const sp = await searchParams;
  return await withTenantSession(async ({ tenant, userId }) => {
    const m = await requireMembership();
    const canTeam = m.role === 'manager' || m.role === 'admin' || m.role === 'owner';
    const team = canTeam && sp.view === 'team';
    const scope = await suggestionScope(tenant.id, { userId, role: m.role }, { mineOnly: !team });
    const agentFilter = sp.agent === 'vedaa' || sp.agent === 'diyaa' || sp.agent === 'none' ? sp.agent : undefined;
    const typeFilter = sp.type === 'field_update' || sp.type === 'email_draft' ? sp.type : undefined;
    const minConf = sp.minConf === '0.6' || sp.minConf === '0.8' ? sp.minConf : undefined;
    const entityFilter = sp.entity && Object.hasOwn(ENTITY_TYPES, sp.entity) ? sp.entity : undefined;
    const [rows, diyaa] = await Promise.all([
      listSuggestions({
        scope,
        limit: 200,
        agentKey: agentFilter,
        types: typeFilter ? [typeFilter] : undefined,
        minConfidence: minConf ? Number(minConf) : undefined,
        entityTypes: entityFilter ? ENTITY_TYPES[entityFilter] : undefined,
      }),
      getAgentSettings(tenant.id, 'diyaa'),
    ]);
    const threads = await threadIdsForEmails(
      tenant.id,
      rows.flatMap((r) => citedEmailIds(r.evidence)),
    );
    const items: QueueItem[] = rows.map((r) =>
      isFieldRow(r)
        ? { kind: 'field', view: toSuggestionView(r, threads) }
        : {
            kind: 'draft',
            view: toDraftView(r, {
              viewerId: userId,
              threads,
              autonomy: diyaa.settings.skills[(r.payload as { kind?: string } | null)?.kind === 'first_touch' ? 'outreach_draft' : 'followup_draft'].autonomy,
            }),
          },
    );
    const current = {
      agent: agentFilter,
      type: typeFilter,
      minConf,
      entity: entityFilter,
    };
    const href = (patch: Partial<typeof current>) => {
      const next = { ...current, ...patch };
      const q = new URLSearchParams();
      if (team) q.set('view', 'team');
      for (const [k, v] of Object.entries(next)) if (v) q.set(k, v);
      const qs = q.toString();
      return qs ? `/dashboard/suggestions?${qs}` : '/dashboard/suggestions';
    };
    const tab = (active: boolean) =>
      `rounded-md px-2.5 py-1 text-[12px] font-medium ${active ? 'bg-slate-900 text-white dark:bg-white dark:text-black' : 'text-slate-600 hover:bg-slate-100 dark:text-[#A1A1AA] dark:hover:bg-[#181818]'}`;
    return (
      <main className="mx-auto w-full max-w-[60rem] space-y-4 px-4 py-6 sm:px-5 lg:px-6">
        <header className="flex flex-wrap items-end gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-slate-900 dark:text-[#FAFAFA]">AI suggestions</h1>
            <p className="mt-1 max-w-2xl text-[13px] text-slate-500 dark:text-[#A1A1AA]">
              Changes the AI proposed from calls, emails and prospect research. Nothing is applied until someone accepts it, and accepted changes follow the same rules as editing the record yourself.
            </p>
          </div>
          {canTeam ? (
            <nav className="ml-auto flex gap-1" aria-label="Queue">
              <Link href="/dashboard/suggestions" className={tab(!team)}>
                Mine
              </Link>
              <Link href="/dashboard/suggestions?view=team" className={tab(team)}>
                My team
              </Link>
            </nav>
          ) : null}
        </header>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <FilterRow
            label="Agent"
            tab={tab}
            options={[
              {
                text: 'All',
                href: href({ agent: undefined }),
                active: !agentFilter,
              },
              {
                text: 'Vedaa',
                href: href({ agent: 'vedaa' }),
                active: agentFilter === 'vedaa',
              },
              {
                text: 'Diyaa',
                href: href({ agent: 'diyaa' }),
                active: agentFilter === 'diyaa',
              },
              {
                text: 'Not agents',
                href: href({ agent: 'none' }),
                active: agentFilter === 'none',
              },
            ]}
          />
          <FilterRow
            label="Type"
            tab={tab}
            options={[
              {
                text: 'All',
                href: href({ type: undefined }),
                active: !typeFilter,
              },
              {
                text: 'Field changes',
                href: href({ type: 'field_update' }),
                active: typeFilter === 'field_update',
              },
              {
                text: 'Email drafts',
                href: href({ type: 'email_draft' }),
                active: typeFilter === 'email_draft',
              },
            ]}
          />
          <FilterRow
            label="Confidence"
            tab={tab}
            options={[
              {
                text: 'Any',
                href: href({ minConf: undefined }),
                active: !minConf,
              },
              {
                text: '60%+',
                href: href({ minConf: '0.6' }),
                active: minConf === '0.6',
              },
              {
                text: '80%+',
                href: href({ minConf: '0.8' }),
                active: minConf === '0.8',
              },
            ]}
          />
          <FilterRow
            label="Record"
            tab={tab}
            options={[
              {
                text: 'All',
                href: href({ entity: undefined }),
                active: !entityFilter,
              },
              {
                text: 'Deals',
                href: href({ entity: 'deal' }),
                active: entityFilter === 'deal',
              },
              {
                text: 'Contacts',
                href: href({ entity: 'contact' }),
                active: entityFilter === 'contact',
              },
              {
                text: 'Prospects',
                href: href({ entity: 'prospect' }),
                active: entityFilter === 'prospect',
              },
              {
                text: 'Companies',
                href: href({ entity: 'company' }),
                active: entityFilter === 'company',
              },
            ]}
          />
        </div>
        <SuggestionQueue items={items} />
      </main>
    );
  });
}

function FilterRow({ label, tab, options }: { label: string; tab: (active: boolean) => string; options: Array<{ text: string; href: string; active: boolean }> }) {
  return (
    <nav className="flex items-center gap-1" aria-label={`${label} filter`}>
      <span className="mr-1 text-[12px] text-slate-500">{label}</span>
      {options.map((o) => (
        <Link key={o.text} href={o.href} className={tab(o.active)}>
          {o.text}
        </Link>
      ))}
    </nav>
  );
}
