'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import { QUOTE_REPLY_NOTE_MAX } from '@/lib/focus/constants';

import { recordQuoteReplyAction } from '../quote-reply-actions';

/** "Client replied" for the deal's latest sent quote, or the recorded reply. */
export function QuoteReplyControl({
  quoteId,
  dealId,
  quoteLabel,
  recordedOn,
  recordedNote,
  canRecord,
}: {
  quoteId: string;
  dealId: string;
  quoteLabel: string;
  /** Formatted date when a reply is already recorded, else null. */
  recordedOn: string | null;
  recordedNote: string | null;
  canRecord: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  if (recordedOn) {
    return (
      <p className="mt-2 text-[12px] text-slate-500">
        Reply recorded {recordedOn}
        {recordedNote ? ` · ${recordedNote}` : ''}
      </p>
    );
  }
  if (!canRecord) return null;

  function submit() {
    setError(null);
    startTransition(async () => {
      const r = await recordQuoteReplyAction({ quoteId, dealId, note: note.trim() === '' ? undefined : note });
      if (!r.ok) {
        setError(r.message);
        toast.error(r.message);
        return;
      }
      toast.success('Reply recorded');
      setOpen(false);
      setNote('');
      router.refresh();
    });
  }

  if (!open) {
    return (
      <div className="mt-2">
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="rounded-md border border-slate-300 px-2.5 py-1 text-[12px] font-medium text-slate-700 hover:bg-slate-50"
        >
          Client replied
        </button>
      </div>
    );
  }
  return (
    <div className="mt-2 space-y-2">
      <label className="block text-[12px] text-slate-600">
        Note for {quoteLabel} (optional)
        <textarea
          value={note}
          maxLength={QUOTE_REPLY_NOTE_MAX}
          rows={2}
          disabled={pending}
          onChange={(e) => setNote(e.target.value)}
          className="mt-1 w-full rounded-md border border-slate-300 px-2 py-1 text-[12.5px]"
          placeholder="e.g. Asked for a revised delivery date"
        />
      </label>
      {error ? (
        <p role="alert" className="text-[12px] text-red-600">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <button
          type="button"
          onClick={submit}
          disabled={pending}
          className="rounded-md bg-indigo-600 px-2.5 py-1 text-[12px] font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
        >
          {pending ? 'Saving…' : 'Record reply'}
        </button>
        <button
          type="button"
          onClick={() => {
            setOpen(false);
            setError(null);
          }}
          disabled={pending}
          className="rounded-md px-2.5 py-1 text-[12px] text-slate-600 hover:bg-slate-50"
        >
          Cancel
        </button>
      </div>
    </div>
  );
}
