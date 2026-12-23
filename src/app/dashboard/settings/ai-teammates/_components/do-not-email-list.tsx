'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import { addSuppressionAction, removeSuppressionAction } from '../actions';

export type SuppressionRow = { id: string; email: string; source: string; createdAt: string };

const SOURCE_LABELS: Record<string, string> = {
  link: 'Unsubscribe link',
  one_click: 'One-click unsubscribe',
  reply: 'Email reply',
  manual: 'Added by hand',
};

/** Admin-only: addresses Diyaa (and the compose box warning) must not email. */
export function DoNotEmailList({ rows }: { rows: SuppressionRow[] }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [email, setEmail] = useState('');

  function add() {
    const value = email.trim();
    if (!value) return;
    start(async () => {
      const r = await addSuppressionAction(value);
      if (!r.ok) return void toast.error(r.message);
      toast.success('Added to the do-not-email list');
      setEmail('');
      router.refresh();
    });
  }

  function remove(id: string) {
    start(async () => {
      const r = await removeSuppressionAction(id);
      if (!r.ok) return void toast.error(r.message);
      toast.success('Removed from the list');
      router.refresh();
    });
  }

  return (
    <div className="mt-4">
      <h3 className="text-[12px] font-medium text-slate-600 dark:text-[#A1A1AA]">Do-not-email list</h3>
      <p className="mt-1 text-[12px] text-slate-500 dark:text-[#A1A1AA]">
        Diyaa never drafts or sends to these addresses. People land here when they unsubscribe or reply asking to stop.
      </p>
      <div className="mt-2 flex items-center gap-2">
        <input
          type="email"
          aria-label="Email address to add"
          placeholder="name@example.com"
          value={email}
          disabled={pending}
          onChange={(e) => setEmail(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              add();
            }
          }}
          className="w-64 rounded border border-slate-200 bg-white px-2 py-1 text-[13px] dark:border-[#2A2A2A] dark:bg-[#111111]"
        />
        <button
          type="button"
          onClick={add}
          disabled={pending || !email.trim()}
          className="rounded border border-slate-200 px-2 py-1 text-[12px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-60 dark:border-[#2A2A2A] dark:text-[#E4E4E7] dark:hover:bg-[#1A1A1A]"
        >
          Add
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="mt-2 text-[12px] text-slate-500 dark:text-[#A1A1AA]">No addresses listed.</p>
      ) : (
        <ul className="mt-2 divide-y divide-slate-100 rounded border border-slate-200 dark:divide-[#1F1F1F] dark:border-[#1F1F1F]">
          {rows.map((r) => (
            <li key={r.id} className="flex items-center gap-3 px-2 py-1.5 text-[12px] text-slate-700 dark:text-[#E4E4E7]">
              <span className="min-w-0 flex-1 truncate font-medium">{r.email}</span>
              <span className="w-28 shrink-0 text-slate-500 dark:text-[#A1A1AA]">{new Date(r.createdAt).toLocaleDateString()}</span>
              <span className="w-40 shrink-0 text-slate-500 dark:text-[#A1A1AA]">{SOURCE_LABELS[r.source] ?? r.source}</span>
              <button type="button" onClick={() => remove(r.id)} disabled={pending} className="text-rose-600 hover:underline disabled:opacity-60">
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
