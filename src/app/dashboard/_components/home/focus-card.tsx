'use client';

import { ArrowRight, Target } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { ReminderType } from '@/lib/focus/types';
import { countByTopType, REASON_TYPE_LABELS } from '@/lib/focus/ui';

import { FOCUS_UPDATED_EVENT, focusApi, openFocusPanel, type FocusListDto, type FocusUpdatedDetail } from '../focus/focus-api';

type ByType = Array<{ type: ReminderType; count: number }>;

/**
 * Sales home "Today's Focus" card: deals needing attention and a count per
 * top reason; "Open" opens the header's panel. Counts follow the panel's
 * updates (window event) so actions there show here without a reload.
 */
export function FocusCard({ initialCount, initialByType }: { initialCount: number; initialByType: ByType }) {
  const [count, setCount] = useState(initialCount);
  const [byType, setByType] = useState<ByType>(initialByType);

  // The server-rendered count can lag the header badge (layout and page render
  // in parallel); read it once on mount so the two agree.
  useEffect(() => {
    let cancelled = false;
    void focusApi<FocusListDto>('/today?view=mine', { method: 'GET' }).then((r) => {
      if (cancelled || !r.ok) return;
      setCount(r.data.count);
      setByType(countByTopType(r.data.rows));
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const onUpdate = (e: Event) => {
      const d = (e as CustomEvent<FocusUpdatedDetail>).detail;
      if (!d) return;
      setCount(d.count);
      setByType(countByTopType(d.rows));
    };
    window.addEventListener(FOCUS_UPDATED_EVENT, onUpdate);
    return () => window.removeEventListener(FOCUS_UPDATED_EVENT, onUpdate);
  }, []);

  return (
    <section
      aria-labelledby="focus-card-title"
      className="mb-4 rounded-xl border border-slate-200 bg-white p-4 shadow-[0_1px_0_rgba(15,23,42,0.04)] dark:border-[#1F1F1F] dark:bg-[#0A0A0A]"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <Target className="mt-0.5 h-4 w-4 flex-shrink-0 text-indigo-600 dark:text-indigo-300" aria-hidden />
          <div className="min-w-0">
            <h2 id="focus-card-title" className="text-[13px] font-semibold text-slate-900 dark:text-[#FAFAFA]">
              Today&apos;s Focus
            </h2>
            <p className="mt-0.5 text-[12px] text-slate-600 dark:text-[#A1A1AA]">
              {count === 0
                ? "You're clear for today."
                : `${count} ${count === 1 ? 'deal needs' : 'deals need'} your attention today.`}
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={openFocusPanel}
          className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-3 py-1.5 text-[12px] font-medium text-white hover:bg-indigo-500"
        >
          Open <ArrowRight className="h-3 w-3" aria-hidden />
        </button>
      </div>
      {byType.length > 0 ? (
        <ul className="mt-3 flex flex-wrap gap-2" aria-label="By most urgent reason">
          {byType.map((t) => (
            <li
              key={t.type}
              className="rounded-md border border-slate-200 px-2 py-1 text-[11.5px] text-slate-700 dark:border-[#262626] dark:text-[#D4D4D8]"
            >
              <span className="font-semibold">{t.count}</span> {REASON_TYPE_LABELS[t.type]}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
