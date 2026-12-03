'use client';

import { RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';

import type { TenantCurrencyContext } from '@/lib/currency/format';
import { formatHm } from '@/lib/focus/ui';

import { announceFocusUpdate, focusApi, type FocusApiResult, type FocusListDto } from './focus-api';
import { FocusRow, type FocusRowPerms } from './focus-row';

type View = 'mine' | 'team';

function fetchList(v: View): Promise<FocusApiResult<FocusListDto>> {
  return focusApi<FocusListDto>(`/today?view=${v}`, { method: 'GET' });
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * Today's Focus side panel: one row per deal, in the service's order. Mine
 * view has the actions; "My team" (owner/admin/manager) is read-only with the
 * rep's name and their "updated HH:MM". Escape closes (menus and the next-step
 * dialog keep their own Escape); focus is kept inside while open.
 */
export function FocusPanel({
  tz,
  currency,
  perms,
  canSeeTeam,
  onClose,
  onCount,
}: {
  tz: string;
  currency: TenantCurrencyContext;
  perms: FocusRowPerms;
  canSeeTeam: boolean;
  onClose: () => void;
  /** The caller's own open-deal count after every mine-view load. */
  onCount: (count: number) => void;
}) {
  const [view, setView] = useState<View>('mine');
  const [data, setData] = useState<FocusListDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const reqRef = useRef(0);
  const panelRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titleId = useId();

  // Applies a finished fetch; a newer request (view switch) wins.
  const apply = useCallback(
    (v: View, req: number, res: FocusApiResult<FocusListDto>) => {
      if (req !== reqRef.current) return;
      setLoading(false);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setError(null);
      setData(res.data);
      if (v === 'mine') {
        onCount(res.data.count);
        announceFocusUpdate({ rows: res.data.rows, count: res.data.count });
      }
    },
    [onCount],
  );

  // State is only set once the fetch resolves; callers that want the spinner
  // set `loading` themselves (event handlers).
  const load = useCallback(
    async (v: View) => {
      const req = ++reqRef.current;
      apply(v, req, await fetchList(v));
    },
    [apply],
  );

  useEffect(() => {
    const req = ++reqRef.current;
    void fetchList(view).then((res) => apply(view, req, res));
  }, [view, apply]);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: globalThis.KeyboardEvent) => {
      // Menus, the next-step dialog and inline forms claim their own Escape.
      if (e.key === 'Escape' && !e.defaultPrevented) onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose]);

  function reload() {
    setError(null);
    setLoading(true);
    void load(view);
  }

  function trapTab(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key !== 'Tab' || !panelRef.current) return;
    // A nested dialog (Set next step) owns the Tab cycle while it is open.
    const scope = panelRef.current.querySelector<HTMLElement>('[role="dialog"]') ?? panelRef.current;
    const nodes = Array.from(scope.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((n) => n.offsetParent !== null);
    if (nodes.length === 0) return;
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  }

  async function onActed(opts: { removed?: boolean }, dealId: string) {
    if (opts.removed) {
      setData((d) => (d ? { ...d, rows: d.rows.filter((r) => r.dealId !== dealId), count: Math.max(0, d.count - 1) } : d));
    }
    await load('mine');
  }

  const rows = data?.rows ?? [];
  const mineUpdated = view === 'mine' ? formatHm(data?.refreshedAt ?? null, tz) : null;

  return (
    <div className="fixed inset-0 z-[60] flex justify-end bg-slate-900/30" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={trapTab}
        className="flex h-full w-full max-w-md flex-col border-l border-slate-200 bg-white shadow-2xl dark:border-[#262626] dark:bg-[#0A0A0A]"
      >
        <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-4 py-3 dark:border-[#1F1F1F]">
          <div className="min-w-0">
            <h2 id={titleId} className="text-[15px] font-semibold text-slate-900 dark:text-[#FAFAFA]">
              Today&apos;s Focus
            </h2>
            <p className="mt-0.5 text-[12px] text-slate-500 dark:text-[#A1A1AA]" aria-live="polite">
              {loading && !data
                ? 'Loading…'
                : `${rows.length} ${rows.length === 1 ? 'deal needs' : 'deals need'} attention${mineUpdated ? ` · updated ${mineUpdated}` : ''}`}
            </p>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={reload}
              disabled={loading}
              aria-label="Reload list"
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50 dark:hover:bg-[#181818]"
            >
              <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
            </button>
            <button
              ref={closeRef}
              type="button"
              onClick={onClose}
              aria-label="Close Today's Focus"
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-[#181818]"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
        </div>

        {canSeeTeam ? (
          <div className="flex gap-1 border-b border-slate-100 px-4 py-2 dark:border-[#1F1F1F]" role="group" aria-label="Whose deals">
            {(['mine', 'team'] as const).map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => {
                  if (v !== view) {
                    setData(null);
                    setError(null);
                    setLoading(true);
                    setView(v);
                  }
                }}
                className={`rounded-md px-2.5 py-1 text-[12px] font-medium ${
                  view === v
                    ? 'bg-indigo-600 text-white'
                    : 'text-slate-600 hover:bg-slate-100 dark:text-[#A1A1AA] dark:hover:bg-[#181818]'
                }`}
              >
                {v === 'mine' ? 'Mine' : 'My team'}
              </button>
            ))}
          </div>
        ) : null}

        <div className="flex-1 overflow-y-auto" aria-busy={loading}>
          {error && data ? (
            // A failed background refetch keeps the rows we have.
            <div role="alert" className="flex items-center justify-between gap-2 border-b border-rose-100 bg-rose-50 px-4 py-2 text-[12px] text-rose-700 dark:border-rose-500/20 dark:bg-rose-500/10 dark:text-rose-300">
              <span>{error}</span>
              <button type="button" onClick={reload} className="font-medium underline">
                Try again
              </button>
            </div>
          ) : null}
          {error && !data ? (
            <div className="px-4 py-6 text-center">
              <p role="alert" className="text-[13px] text-rose-600 dark:text-rose-400">
                {error}
              </p>
              <button
                type="button"
                onClick={reload}
                className="mt-3 rounded-md border border-slate-300 px-3 py-1.5 text-[12.5px] text-slate-700 hover:bg-slate-50 dark:border-[#333] dark:text-[#D4D4D8] dark:hover:bg-[#181818]"
              >
                Try again
              </button>
            </div>
          ) : loading && !data ? (
            <p className="px-4 py-6 text-center text-[13px] text-slate-500 dark:text-[#A1A1AA]">Loading…</p>
          ) : rows.length === 0 ? (
            <p className="px-4 py-10 text-center text-[13.5px] font-medium text-slate-700 dark:text-[#D4D4D8]">
              {view === 'mine' ? "You're clear for today." : 'Your team is clear for today.'}
            </p>
          ) : (
            <ul aria-label={view === 'mine' ? 'My deals needing attention' : "My team's deals needing attention"}>
              {rows.map((row) => (
                <FocusRow
                  key={row.dealId}
                  row={row}
                  view={view}
                  tz={tz}
                  currency={currency}
                  perms={perms}
                  updatedAt={view === 'team' ? formatHm(data?.perRepRefreshedAt?.[row.ownerId] ?? null, tz) : undefined}
                  onActed={(opts) => onActed(opts, row.dealId)}
                />
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
