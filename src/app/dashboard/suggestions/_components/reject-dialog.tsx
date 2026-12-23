'use client';

import { Loader2 } from 'lucide-react';
import { useState } from 'react';

import type { ReviewReasonCode } from '@/db/schema/ai-suggestions';
import { REASON_OPTIONS } from '@/lib/ai/suggestions/view';

import { DialogShell } from './dialog-shell';

/**
 * Reject with a reason. Agent rows require one (the server validates it);
 * legacy rows may reject without, so `required` only gates the button.
 */
export function RejectDialog({
  open,
  onClose,
  onConfirm,
  pending,
  required,
  count = 1,
}: {
  open: boolean;
  onClose: () => void;
  onConfirm: (reasonCode: ReviewReasonCode | null, note: string | null) => void;
  pending: boolean;
  required: boolean;
  count?: number;
}) {
  const [reason, setReason] = useState<ReviewReasonCode | null>(null);
  const [note, setNote] = useState('');
  const close = () => {
    setReason(null);
    setNote('');
    onClose();
  };
  return (
    <DialogShell open={open} onClose={close} busy={pending} title={count > 1 ? `Reject ${count} suggestions` : 'Reject suggestion'}>
      <fieldset className="space-y-1.5">
        <legend className="mb-1 font-medium text-slate-700 dark:text-[#E4E4E7]">Why?{required ? '' : ' (optional)'}</legend>
        {REASON_OPTIONS.map((o) => (
          <label key={o.code} className="flex items-center gap-2 text-slate-700 dark:text-[#E4E4E7]">
            <input type="radio" name="reject-reason" value={o.code} checked={reason === o.code} onChange={() => setReason(o.code)} />
            {o.label}
          </label>
        ))}
      </fieldset>
      <label className="mt-3 block text-slate-600 dark:text-[#A1A1AA]">
        Note (optional)
        <textarea
          value={note}
          maxLength={500}
          rows={2}
          onChange={(e) => setNote(e.target.value)}
          className="mt-1 w-full rounded border border-slate-300 px-1.5 py-1 dark:border-[#262626] dark:bg-black"
        />
      </label>
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" disabled={pending} onClick={close} className="px-2 py-1 text-slate-500 hover:text-slate-800">
          Cancel
        </button>
        <button
          type="button"
          disabled={pending || (required && !reason)}
          onClick={() => onConfirm(reason, note.trim() || null)}
          className="inline-flex items-center gap-1 rounded bg-rose-600 px-2.5 py-1 font-medium text-white hover:bg-rose-700 disabled:opacity-50"
        >
          {pending ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : null} Reject
        </button>
      </div>
    </DialogShell>
  );
}
