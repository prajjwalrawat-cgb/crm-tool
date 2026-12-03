'use client';

import { Target } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import type { TenantCurrencyContext } from '@/lib/currency/format';
import { badgeText } from '@/lib/focus/ui';

import { FOCUS_OPEN_EVENT, focusApi, openFocusPanel } from './focus-api';
import { FocusPanel } from './focus-panel';
import type { FocusRowPerms } from './focus-row';

/** Built per request by the dashboard layout (serializable). */
export type FocusConfig = {
  /** Distinct deals with ≥1 open reminder (countOpenDeals). */
  initialCount: number;
  /** First visit of the tenant-local day with something open (shouldAutoOpen). */
  autoOpen: boolean;
  tz: string;
  currency: TenantCurrencyContext;
  perms: FocusRowPerms;
  canSeeTeam: boolean;
};

/**
 * Header "Focus" button with the open-deal count (hidden at 0). Opens the
 * Today's Focus panel; also opened by the `crm:focus-open` window event
 * (Sales-home card). Auto-opens once on first render when the layout says so;
 * the first open of a mount records the panel as shown for the day.
 */
export function FocusButton({ config }: { config: FocusConfig }) {
  const [count, setCount] = useState(config.initialCount);
  const [seenInitial, setSeenInitial] = useState(config.initialCount);
  if (config.initialCount !== seenInitial) {
    // A layout re-render (router refresh) brought a fresh server count.
    setSeenInitial(config.initialCount);
    setCount(config.initialCount);
  }
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const markedRef = useRef(false);
  const autoRef = useRef(false);

  const openPanel = useCallback(() => {
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
    setOpen(true);
  }, []);

  const closePanel = useCallback(() => {
    setOpen(false);
    const back = openerRef.current && document.contains(openerRef.current) ? openerRef.current : btnRef.current;
    openerRef.current = null;
    // After the panel unmounts.
    requestAnimationFrame(() => back?.focus());
  }, []);

  useEffect(() => {
    window.addEventListener(FOCUS_OPEN_EVENT, openPanel);
    return () => window.removeEventListener(FOCUS_OPEN_EVENT, openPanel);
  }, [openPanel]);

  // Auto-open after mount (the panel is portalled to <body>: the sticky,
  // backdrop-blurred header would otherwise contain its fixed layout).
  useEffect(() => {
    if (!config.autoOpen || autoRef.current) return;
    autoRef.current = true;
    setOpen(true);
  }, [config.autoOpen]);

  // Email deep link: /dashboard?focus=1 opens the panel (even if already shown
  // today), then drops the param so a reload does not reopen it.
  useEffect(() => {
    try {
      const url = new URL(window.location.href);
      if (url.searchParams.get('focus') !== '1') return;
      url.searchParams.delete('focus');
      window.history.replaceState(window.history.state, '', url.pathname + url.search + url.hash);
      openFocusPanel();
    } catch {
      // Ignore: the button still works.
    }
  }, []);

  useEffect(() => {
    if (!open || markedRef.current) return;
    markedRef.current = true;
    void focusApi('/shown');
  }, [open]);

  const badge = badgeText(count);

  return (
    <>
      <button
        ref={btnRef}
        type="button"
        onClick={openPanel}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={count > 0 ? `Today's Focus: ${count} ${count === 1 ? 'deal needs' : 'deals need'} attention` : "Today's Focus"}
        className="inline-flex h-7 items-center gap-1.5 rounded-md border border-slate-200 bg-white px-2 text-[12px] font-medium text-slate-700 transition hover:border-slate-300 hover:bg-slate-50 dark:border-[#1F1F1F] dark:bg-[#0A0A0A] dark:text-[#D4D4D8] dark:hover:border-slate-700 dark:hover:bg-slate-800/60"
      >
        <Target className="h-3.5 w-3.5 text-indigo-600 dark:text-indigo-300" aria-hidden />
        <span>Focus</span>
        {badge ? (
          <span className="min-w-[1.1rem] rounded-full bg-indigo-600 px-1 text-center text-[10.5px] font-semibold leading-[1.1rem] text-white" aria-hidden>
            {badge}
          </span>
        ) : null}
      </button>
      {open
        ? createPortal(
        <FocusPanel
          tz={config.tz}
          currency={config.currency}
          perms={config.perms}
          canSeeTeam={config.canSeeTeam}
          onClose={closePanel}
          onCount={setCount}
        />,
            document.body,
          )
        : null}
    </>
  );
}
