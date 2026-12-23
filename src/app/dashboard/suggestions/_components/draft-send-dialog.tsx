'use client';

import { Loader2, Save, Send } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import type { DraftView } from '@/lib/ai/suggestions/view';

import { saveDraftEditsAction, sendDiyaaDraftAction } from '../actions';
import { DialogShell } from './dialog-shell';

/** Edit a Diyaa draft and either save the edits or (owner only) send it. The recipient is read-only. */
export function DraftSendDialog({
  d,
  mode,
  open,
  onClose,
  onSent,
}: {
  d: DraftView;
  mode: 'send' | 'save';
  open: boolean;
  onClose: () => void;
  onSent: () => void;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [subject, setSubject] = useState(d.subject);
  const [body, setBody] = useState(d.body);
  const [date, setDate] = useState(d.nextStepDate);
  const [error, setError] = useState<string | null>(null);

  const edits = () => ({
    subject,
    body,
    ...(date ? { nextStepDate: date } : {}),
  });
  const submit = () =>
    start(async () => {
      setError(null);
      if (mode === 'send') {
        const r = await sendDiyaaDraftAction(d.id, edits());
        if (!r.ok) return setError(r.message);
        toast.success('Email sent');
        onSent();
      } else {
        const r = await saveDraftEditsAction(d.id, edits());
        if (!r.ok) return setError(r.message);
        toast.success('Draft saved');
        onClose();
      }
      router.refresh();
    });

  const input = 'mt-1 w-full rounded border border-slate-300 px-1.5 py-1 dark:border-[#262626] dark:bg-black';
  return (
    <DialogShell open={open} onClose={onClose} busy={pending} title={mode === 'send' ? 'Review and send' : 'Edit draft'}>
      <label className="block text-slate-600 dark:text-[#A1A1AA]">
        To
        <input readOnly value={d.toName ? `${d.toName} <${d.toEmail}>` : d.toEmail} className={`${input} bg-slate-50 text-slate-500 dark:bg-[#111]`} />
      </label>
      <label className="mt-2 block text-slate-600 dark:text-[#A1A1AA]">
        Subject
        <input value={subject} maxLength={150} onChange={(e) => setSubject(e.target.value)} className={input} />
      </label>
      <label className="mt-2 block text-slate-600 dark:text-[#A1A1AA]">
        Body
        <textarea value={body} rows={10} maxLength={10000} onChange={(e) => setBody(e.target.value)} className={input} />
      </label>
      <label className="mt-2 block text-slate-600 dark:text-[#A1A1AA]">
        Next-step date
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} className={`${input} w-auto`} />
      </label>
      {error ? (
        <p
          role="alert"
          className="mt-2 rounded border border-rose-300 bg-rose-50 p-2 text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-200"
        >
          {error}
        </p>
      ) : null}
      <div className="mt-3 flex justify-end gap-2">
        <button type="button" disabled={pending} onClick={onClose} className="px-2 py-1 text-slate-500 hover:text-slate-800">
          Cancel
        </button>
        <button
          type="button"
          disabled={pending || !subject.trim() || !body.trim()}
          onClick={submit}
          className="inline-flex items-center gap-1 rounded bg-indigo-600 px-2.5 py-1 font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
        >
          {pending ? (
            <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
          ) : mode === 'send' ? (
            <Send className="h-3 w-3" aria-hidden />
          ) : (
            <Save className="h-3 w-3" aria-hidden />
          )}
          {mode === 'send' ? 'Send' : 'Save'}
        </button>
      </div>
    </DialogShell>
  );
}
