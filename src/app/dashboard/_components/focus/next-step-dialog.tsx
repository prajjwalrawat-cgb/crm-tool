'use client';

import { X } from 'lucide-react';
import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

import { NEXT_STEP_MAX } from '@/lib/focus/constants';
import { nextStepDateBounds } from '@/lib/focus/ui';

import { focusApi } from './focus-api';

/**
 * Set next step: what + when (default tomorrow, min today, tenant-local).
 * Saving creates a follow-up task for the deal owner and sets the deal's
 * next-step text. Escape / Cancel close it unless saving.
 */
export function NextStepDialog({
  dealId,
  dealName,
  tz,
  onClose,
  onSaved,
}: {
  dealId: string;
  dealName: string;
  tz: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [{ min, defaultDate }] = useState(() => nextStepDateBounds(new Date(), tz));
  const [text, setText] = useState('');
  const [date, setDate] = useState(defaultDate);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const titleId = useId();
  const textId = useId();
  const dateId = useId();
  const errId = useId();
  const busyRef = useRef(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busyRef.current) return;
    const t = text.trim();
    if (!t) return setError('Describe the next step.');
    if (!date || date < min) return setError('The date must be today or later.');
    busyRef.current = true;
    setBusy(true);
    setError(null);
    const res = await focusApi(`/deals/${dealId}/next-step`, { body: { text: t, dueDate: date } });
    busyRef.current = false;
    setBusy(false);
    if (!res.ok) return setError(res.error);
    onSaved();
  }

  function onKey(e: KeyboardEvent<HTMLDivElement>) {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      if (!busy) onClose();
    }
  }

  return (
    <div
      className="fixed inset-0 z-[70] flex items-start justify-center bg-slate-900/40 px-4 py-[12vh]"
      onMouseDown={(e) => e.target === e.currentTarget && !busy && onClose()}
      onKeyDown={onKey}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="w-full max-w-md rounded-xl border border-slate-200 bg-white shadow-2xl dark:border-[#262626] dark:bg-[#0F0F0F]"
      >
        <form onSubmit={submit}>
          <div className="flex items-start justify-between gap-3 border-b border-slate-100 px-4 py-3 dark:border-[#1F1F1F]">
            <div className="min-w-0">
              <h2 id={titleId} className="text-[14px] font-semibold text-slate-900 dark:text-[#FAFAFA]">
                Set next step
              </h2>
              <p className="mt-0.5 truncate text-[12px] text-slate-500 dark:text-[#A1A1AA]">{dealName}</p>
            </div>
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              aria-label="Close"
              className="-mr-1 rounded-md p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700 disabled:opacity-50 dark:hover:bg-[#181818]"
            >
              <X className="h-4 w-4" aria-hidden />
            </button>
          </div>
          <div className="space-y-3 px-4 py-4">
            <div>
              <label htmlFor={textId} className="block text-[12px] font-medium text-slate-700 dark:text-[#D4D4D8]">
                What
              </label>
              <input
                id={textId}
                autoFocus
                value={text}
                maxLength={NEXT_STEP_MAX}
                onChange={(e) => setText(e.target.value)}
                placeholder="e.g. Send revised quote"
                aria-describedby={error ? errId : undefined}
                className="mt-1 w-full rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-[13px] text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-[#333] dark:bg-[#0A0A0A] dark:text-[#FAFAFA]"
              />
              <p className="mt-1 text-right text-[11px] text-slate-400">
                {text.length}/{NEXT_STEP_MAX}
              </p>
            </div>
            <div>
              <label htmlFor={dateId} className="block text-[12px] font-medium text-slate-700 dark:text-[#D4D4D8]">
                When
              </label>
              <input
                id={dateId}
                type="date"
                value={date}
                min={min}
                required
                onChange={(e) => setDate(e.target.value)}
                className="mt-1 rounded-md border border-slate-300 bg-white px-2.5 py-1.5 text-[13px] text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-[#333] dark:bg-[#0A0A0A] dark:text-[#FAFAFA]"
              />
            </div>
            <p className="text-[11.5px] text-slate-500 dark:text-[#A1A1AA]">
              Creates a follow-up task for the deal owner and updates the deal&apos;s next step.
            </p>
            {error ? (
              <p id={errId} role="alert" className="text-[12px] text-rose-600 dark:text-rose-400">
                {error}
              </p>
            ) : null}
          </div>
          <div className="flex justify-end gap-2 border-t border-slate-100 bg-slate-50/60 px-4 py-3 dark:border-[#1F1F1F] dark:bg-[#111111]">
            <button
              type="button"
              onClick={onClose}
              disabled={busy}
              className="rounded-md border border-slate-300 px-3 py-1.5 text-[12.5px] text-slate-700 hover:bg-white disabled:opacity-50 dark:border-[#333] dark:text-[#D4D4D8] dark:hover:bg-[#181818]"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={busy}
              className="rounded-md bg-indigo-600 px-3 py-1.5 text-[12.5px] font-medium text-white hover:bg-indigo-500 disabled:opacity-60"
            >
              {busy ? 'Saving…' : 'Save next step'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
