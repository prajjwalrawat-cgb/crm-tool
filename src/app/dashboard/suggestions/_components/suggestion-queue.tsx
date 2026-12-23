'use client';

import { Check, Loader2, X } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import type { ReviewReasonCode } from '@/db/schema/ai-suggestions';
import { LOW_CONFIDENCE, type DraftView, type SuggestionView } from '@/lib/ai/suggestions/view';

import { bulkDecideSuggestions } from '../actions';
import { DraftItem } from './draft-item';
import { RejectDialog } from './reject-dialog';
import { SuggestionItem } from './suggestion-item';

/** Bulk accept takes only field updates at or above this confidence (the server enforces it too). */
const BULK_MIN_CONFIDENCE = 0.8;

export type QueueItem = { kind: 'field'; view: SuggestionView } | { kind: 'draft'; view: DraftView };

/** Review queue with select-all and bulk approve / reject. Low-confidence items start collapsed. Drafts are reviewed one at a time. */
export function SuggestionQueue({ items }: { items: QueueItem[] }) {
  const router = useRouter();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [rejecting, setRejecting] = useState(false);
  const [pending, start] = useTransition();
  const strong = items.filter((i) => i.view.confidence >= LOW_CONFIDENCE);
  const weak = items.filter((i) => i.view.confidence < LOW_CONFIDENCE);
  const selectable = strong.filter((i) => i.kind === 'field');
  const fields = new Map(items.flatMap((i) => (i.kind === 'field' ? [[i.view.id, i.view] as const] : [])));
  const eligible = [...selected].filter((id) => (fields.get(id)?.confidence ?? 0) >= BULK_MIN_CONFIDENCE);
  const rejectNeedsReason = [...selected].some((id) => fields.get(id)?.agent);

  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(id);
      else next.delete(id);
      return next;
    });

  const bulk = (action: 'accept' | 'reject', ids: string[], reasonCode?: ReviewReasonCode | null) =>
    start(async () => {
      const r = await bulkDecideSuggestions(ids, action, reasonCode);
      const done = action === 'accept' ? r.accepted : r.rejected;
      if (done) toast.success(`${done} suggestion${done === 1 ? '' : 's'} ${action === 'accept' ? 'accepted' : 'rejected'}`);
      if (r.failed.length) toast.error(`${r.failed.length} could not be ${action}ed: ${r.failed[0]!.message}`);
      setSelected(new Set());
      setRejecting(false);
      router.refresh();
    });

  if (items.length === 0) {
    return <p className="rounded-lg border border-dashed border-slate-300 p-6 text-center text-[13px] text-slate-500 dark:border-[#262626]">Nothing to review.</p>;
  }

  const list = (xs: QueueItem[]) => (
    <ul className="space-y-2">
      {xs.map((i) =>
        i.kind === 'draft' ? (
          <DraftItem key={i.view.id} d={i.view} />
        ) : (
          <SuggestionItem
            key={i.view.id}
            s={i.view}
            showEntity
            selectable={{
              checked: selected.has(i.view.id),
              onChange: (v) => toggle(i.view.id, v),
            }}
          />
        ),
      )}
    </ul>
  );

  return (
    <div className="space-y-3">
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-md border border-slate-200 bg-white/95 px-3 py-2 text-[12px] backdrop-blur dark:border-[#1F1F1F] dark:bg-black/90">
        <label className="flex items-center gap-1.5">
          <input
            type="checkbox"
            checked={selected.size > 0 && selected.size === selectable.length}
            onChange={(e) => setSelected(e.target.checked ? new Set(selectable.map((i) => i.view.id)) : new Set())}
          />
          Select all{weak.length ? ' (except low-confidence)' : ''}
        </label>
        <span className="text-slate-400">{selected.size} selected</span>
        <span className="ml-auto" />
        {eligible.length > 0 ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => bulk('accept', eligible)}
            className="inline-flex items-center gap-1 rounded bg-indigo-600 px-2 py-1 font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            {pending ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Check className="h-3 w-3" aria-hidden />} Approve high-confidence ({eligible.length})
          </button>
        ) : null}
        <button
          type="button"
          disabled={pending || selected.size === 0}
          onClick={() => setRejecting(true)}
          className="inline-flex items-center gap-1 rounded border border-slate-200 px-2 py-1 font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-[#262626] dark:text-[#E4E4E7]"
        >
          <X className="h-3 w-3" aria-hidden /> Reject selected
        </button>
      </div>
      <RejectDialog
        open={rejecting}
        onClose={() => setRejecting(false)}
        pending={pending}
        required={rejectNeedsReason}
        count={selected.size}
        onConfirm={(reasonCode) => bulk('reject', [...selected], reasonCode)}
      />
      {list(strong)}
      {weak.length ? (
        <details className="rounded-md border border-slate-200 p-3 dark:border-[#1F1F1F]">
          <summary className="cursor-pointer text-[12px] font-medium text-slate-600 dark:text-[#A1A1AA]">
            {weak.length} low-confidence suggestion
            {weak.length === 1 ? '' : 's'} (under {Math.round(LOW_CONFIDENCE * 100)}%)
          </summary>
          <div className="mt-2">{list(weak)}</div>
        </details>
      ) : null}
    </div>
  );
}
