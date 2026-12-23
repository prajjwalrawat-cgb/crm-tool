'use client';

import { X } from 'lucide-react';
import { useEffect, type ReactNode } from 'react';
import { createPortal } from 'react-dom';

/** Modal frame shared by the queue dialogs: portal, backdrop, Escape to close. `side` makes it a right-hand drawer. */
export function DialogShell({
  open,
  onClose,
  title,
  busy = false,
  side = false,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  busy?: boolean;
  side?: boolean;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose, busy]);

  if (!open || typeof document === 'undefined') return null;
  return createPortal(
    <div role="dialog" aria-modal="true" aria-label={title} className={`fixed inset-0 z-50 flex p-4 ${side ? 'justify-end' : 'items-center justify-center'}`}>
      <button
        type="button"
        aria-label="Close dialog"
        tabIndex={-1}
        onClick={() => !busy && onClose()}
        className="absolute inset-0 bg-black/55 backdrop-blur-sm"
      />
      <div
        className={`relative flex max-h-full w-full flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl dark:border-[#1F1F1F] dark:bg-[#0A0A0A] ${side ? 'max-w-md' : 'max-w-xl'}`}
      >
        <header className="flex items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 dark:border-[#1F1F1F]">
          <h2 className="text-[14px] font-semibold text-slate-900 dark:text-[#FAFAFA]">{title}</h2>
          <button
            type="button"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
            className="rounded p-1 text-slate-500 hover:bg-slate-100 dark:hover:bg-[#181818]"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </header>
        <div className="overflow-y-auto px-4 py-3 text-[12px]">{children}</div>
      </div>
    </div>,
    document.body,
  );
}
