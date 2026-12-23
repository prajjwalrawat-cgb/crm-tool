'use client';

import {
  AlarmClock,
  CalendarClock,
  CalendarPlus,
  Check,
  ExternalLink,
  Flame,
  FileText,
  Hourglass,
  ListTodo,
  MessageSquareReply,
  Phone,
  StickyNote,
  type LucideIcon,
} from 'lucide-react';
import Link from 'next/link';
import { useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';

import { formatCompactTenantCurrency, type TenantCurrencyContext } from '@/lib/currency/format';
import {
  DISMISS_REASON_LABELS,
  DISMISS_REASONS,
  QUOTE_REPLY_NOTE_MAX,
  type DismissReason,
  type SnoozeUntil,
} from '@/lib/focus/constants';
import type { DealRow } from '@/lib/focus/rows';
import type { ReminderType } from '@/lib/focus/types';
import { lastActivityLabel, nextStepLabel, quoteIdOf, SNOOZE_OPTIONS, tenantToday } from '@/lib/focus/ui';

import { focusAddNoteAction, focusLogCallAction } from './actions';
import { focusApi } from './focus-api';
import { FocusMenu } from './focus-menu';
import { NextStepDialog } from './next-step-dialog';

const REASON_ICON: Record<ReminderType, LucideIcon> = {
  hot_reply: Flame,
  overdue_followup: AlarmClock,
  closing_soon: CalendarClock,
  warm_stale: Hourglass,
  quote_unanswered: FileText,
  no_next_step: ListTodo,
};

const DISMISS_ITEMS = DISMISS_REASONS.map((r) => ({ value: r, label: DISMISS_REASON_LABELS[r] }));
const SNOOZE_ITEMS = SNOOZE_OPTIONS.map((o) => ({ value: o.until, label: o.label }));

const prettyStage = (s: string) => s.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

const BTN =
  'inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-1 text-[11.5px] font-medium text-slate-700 hover:bg-slate-50 disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#262626] dark:bg-[#0A0A0A] dark:text-[#D4D4D8] dark:hover:bg-[#181818]';
const INPUT =
  'w-full rounded-md border border-slate-300 bg-white px-2 py-1.5 text-[12.5px] text-slate-900 focus:border-indigo-500 focus:outline-none dark:border-[#333] dark:bg-[#0A0A0A] dark:text-[#FAFAFA]';

export type FocusRowPerms = { canManageDeals: boolean; canManageQuotes: boolean };

type InlineMode = 'call' | 'note' | 'reply' | null;

/**
 * One deal: header (name → deal page, company, value, stage, rep in team
 * view), its open reasons (icon + text), last activity and next step. In the
 * mine view, the actions; the team view is read-only.
 */
export function FocusRow({
  row,
  view,
  tz,
  currency,
  perms,
  updatedAt,
  onActed,
}: {
  row: DealRow;
  view: 'mine' | 'team';
  tz: string;
  currency: TenantCurrencyContext;
  perms: FocusRowPerms;
  /** Team view: the rep's last refresh, already formatted 'HH:MM' (null = not yet). */
  updatedAt?: string | null;
  /** After a successful action (server already refreshed). `removed`: hide the row now. */
  onActed: (opts: { removed?: boolean }) => Promise<void> | void;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<InlineMode>(null);
  const [nextOpen, setNextOpen] = useState(false);
  const pendingRef = useRef(false);
  const nextBtnRef = useRef<HTMLButtonElement>(null);
  const headingId = useId();
  const quoteId = quoteIdOf(row);
  const busy = pending !== null;

  async function run(label: string, fn: () => Promise<{ ok: boolean; error?: string }>, after: { removed?: boolean }) {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setPending(label);
    setError(null);
    try {
      const res = await fn();
      if (!res.ok) {
        setError(res.error ?? 'Something went wrong. Try again.');
        return;
      }
      setMode(null);
      await onActed(after);
    } catch {
      setError('Something went wrong. Try again.');
    } finally {
      pendingRef.current = false;
      setPending(null);
    }
  }

  const act = (label: string, body: unknown) =>
    run(label, async () => {
      const r = await focusApi(`/deals/${row.dealId}`, { body });
      return r.ok ? { ok: true } : { ok: false, error: r.error };
    }, { removed: true });

  const value =
    row.amountMinor === null ? null : formatCompactTenantCurrency(row.amountMinor, currency, { currency: row.currency ?? undefined });

  return (
    <li aria-labelledby={headingId} className="border-b border-slate-100 px-4 py-3 last:border-b-0 dark:border-[#1F1F1F]">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={headingId} className="truncate text-[13.5px] font-semibold text-slate-900 dark:text-[#FAFAFA]">
            <Link href={`/dashboard/deals/${row.dealId}`} className="hover:underline">
              {row.name}
            </Link>
          </h3>
          <p className="mt-0.5 truncate text-[11.5px] text-slate-500 dark:text-[#A1A1AA]">
            {[row.companyName, value, prettyStage(row.stage)].filter(Boolean).join(' · ')}
          </p>
          {view === 'team' ? (
            <p className="mt-0.5 text-[11.5px] text-slate-600 dark:text-[#D4D4D8]">
              {row.ownerName ?? 'Unknown rep'}
              <span className="text-slate-400"> · {updatedAt ? `updated ${updatedAt}` : 'not refreshed yet'}</span>
            </p>
          ) : null}
        </div>
      </div>

      <ul className="mt-2 space-y-1" aria-label="Reasons">
        {row.reasons.map((r) => {
          const Icon = REASON_ICON[r.type];
          return (
            <li key={r.type} className="flex items-start gap-1.5 text-[12px] text-slate-700 dark:text-[#E4E4E7]">
              <Icon className="mt-[2px] h-3.5 w-3.5 flex-shrink-0 text-amber-600 dark:text-amber-400" aria-hidden />
              <span>{r.text}</span>
            </li>
          );
        })}
      </ul>

      <p className="mt-2 text-[11.5px] text-slate-500 dark:text-[#A1A1AA]">
        {lastActivityLabel(row.lastActivityDays)} · {nextStepLabel(row.nextStep)}
      </p>

      {view === 'mine' ? (
        <>
          <div className="mt-2 flex flex-wrap items-center gap-1.5" aria-label={`Actions for ${row.name}`} role="group">
            {perms.canManageDeals ? (
              <>
                <button
                  type="button"
                  className={BTN}
                  disabled={busy}
                  aria-expanded={mode === 'call'}
                  onClick={() => setMode((m) => (m === 'call' ? null : 'call'))}
                >
                  <Phone className="h-3 w-3" aria-hidden /> Log call
                </button>
                <button
                  type="button"
                  className={BTN}
                  disabled={busy}
                  aria-expanded={mode === 'note'}
                  onClick={() => setMode((m) => (m === 'note' ? null : 'note'))}
                >
                  <StickyNote className="h-3 w-3" aria-hidden /> Add note
                </button>
                <button ref={nextBtnRef} type="button" className={BTN} disabled={busy} onClick={() => setNextOpen(true)}>
                  <CalendarPlus className="h-3 w-3" aria-hidden /> Set next step
                </button>
              </>
            ) : null}
            {quoteId && perms.canManageDeals && perms.canManageQuotes ? (
              <button
                type="button"
                className={BTN}
                disabled={busy}
                aria-expanded={mode === 'reply'}
                onClick={() => setMode((m) => (m === 'reply' ? null : 'reply'))}
              >
                <MessageSquareReply className="h-3 w-3" aria-hidden /> Client replied
              </button>
            ) : null}
            <FocusMenu<SnoozeUntil>
              label={pending === 'snooze' ? 'Snoozing…' : 'Snooze'}
              ariaLabel={`Snooze ${row.name}`}
              items={SNOOZE_ITEMS}
              disabled={busy}
              className={BTN}
              onPick={(until) => act('snooze', { kind: 'snooze', until })}
            />
            <button type="button" className={BTN} disabled={busy} onClick={() => act('done', { kind: 'done' })}>
              <Check className="h-3 w-3" aria-hidden /> {pending === 'done' ? 'Saving…' : 'Done'}
            </button>
            <FocusMenu<DismissReason>
              label={pending === 'dismiss' ? 'Dismissing…' : 'Dismiss'}
              ariaLabel={`Dismiss ${row.name}: pick a reason`}
              items={DISMISS_ITEMS}
              disabled={busy}
              className={BTN}
              onPick={(reason) => act('dismiss', { kind: 'dismiss', reason })}
            />
            <Link href={`/dashboard/deals/${row.dealId}`} className={BTN}>
              <ExternalLink className="h-3 w-3" aria-hidden /> Open deal
            </Link>
          </div>

          {mode === 'call' ? (
            <LogCallForm
              tz={tz}
              busy={busy}
              onCancel={() => setMode(null)}
              onSubmit={(occurredAt, notes) =>
                run('call', async () => {
                  const r = await focusLogCallAction({ dealId: row.dealId, occurredAt, notes: notes || null });
                  return r.ok ? { ok: true } : { ok: false, error: r.message };
                }, {})
              }
            />
          ) : null}
          {mode === 'note' ? (
            <TextForm
              label="Note"
              submitLabel="Add note"
              max={8000}
              required
              busy={busy}
              onCancel={() => setMode(null)}
              onSubmit={(body) =>
                run('note', async () => {
                  const r = await focusAddNoteAction({ dealId: row.dealId, body });
                  return r.ok ? { ok: true } : { ok: false, error: r.message };
                }, {})
              }
            />
          ) : null}
          {mode === 'reply' && quoteId ? (
            <TextForm
              label="What did they say? (optional)"
              submitLabel="Record reply"
              max={QUOTE_REPLY_NOTE_MAX}
              busy={busy}
              onCancel={() => setMode(null)}
              onSubmit={(note) =>
                run('reply', async () => {
                  const r = await focusApi(`/quotes/${quoteId}/reply`, { body: note ? { note } : {} });
                  return r.ok ? { ok: true } : { ok: false, error: r.error };
                }, {})
              }
            />
          ) : null}

          {error ? (
            <p role="alert" className="mt-2 text-[12px] text-rose-600 dark:text-rose-400">
              {error}
            </p>
          ) : null}

          {nextOpen ? (
            <NextStepDialog
              dealId={row.dealId}
              dealName={row.name}
              tz={tz}
              onClose={() => {
                setNextOpen(false);
                nextBtnRef.current?.focus();
              }}
              onSaved={() => {
                setNextOpen(false);
                nextBtnRef.current?.focus();
                void onActed({});
              }}
            />
          ) : null}
        </>
      ) : null}
    </li>
  );
}

function LogCallForm({
  tz,
  busy,
  onCancel,
  onSubmit,
}: {
  tz: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (occurredAt: string, notes: string) => void;
}) {
  const [today] = useState(() => tenantToday(new Date(), tz));
  const [date, setDate] = useState(today);
  const [notes, setNotes] = useState('');
  const dateId = useId();
  const notesId = useId();
  return (
    <form
      className="mt-2 space-y-2 rounded-md border border-slate-200 bg-slate-50/60 p-2.5 dark:border-[#262626] dark:bg-[#111111]"
      onKeyDown={(e) => escapeCancels(e, busy, onCancel)}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!busy) onSubmit(date, notes.trim());
      }}
    >
      <div>
        <label htmlFor={dateId} className="block text-[11.5px] font-medium text-slate-700 dark:text-[#D4D4D8]">
          When
        </label>
        <input id={dateId} type="date" value={date} max={today} required onChange={(e) => setDate(e.target.value)} className={`${INPUT} mt-1 w-auto`} />
      </div>
      <div>
        <label htmlFor={notesId} className="block text-[11.5px] font-medium text-slate-700 dark:text-[#D4D4D8]">
          Notes (optional)
        </label>
        <textarea id={notesId} autoFocus rows={2} maxLength={4000} value={notes} onChange={(e) => setNotes(e.target.value)} className={`${INPUT} mt-1`} />
      </div>
      <FormButtons busy={busy} submitLabel="Log call" onCancel={onCancel} />
    </form>
  );
}

function TextForm({
  label,
  submitLabel,
  max,
  required,
  busy,
  onCancel,
  onSubmit,
}: {
  label: string;
  submitLabel: string;
  max: number;
  required?: boolean;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (text: string) => void;
}) {
  const [text, setText] = useState('');
  const id = useId();
  return (
    <form
      className="mt-2 space-y-2 rounded-md border border-slate-200 bg-slate-50/60 p-2.5 dark:border-[#262626] dark:bg-[#111111]"
      onKeyDown={(e) => escapeCancels(e, busy, onCancel)}
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        const t = text.trim();
        if (busy || (required && !t)) return;
        onSubmit(t);
      }}
    >
      <label htmlFor={id} className="block text-[11.5px] font-medium text-slate-700 dark:text-[#D4D4D8]">
        {label}
      </label>
      <textarea id={id} autoFocus rows={2} maxLength={max} required={required} value={text} onChange={(e) => setText(e.target.value)} className={INPUT} />
      <FormButtons busy={busy} submitLabel={submitLabel} onCancel={onCancel} />
    </form>
  );
}

/** Escape inside an inline form cancels that form only; the panel stays open. */
function escapeCancels(e: KeyboardEvent<HTMLFormElement>, busy: boolean, onCancel: () => void) {
  if (e.key !== 'Escape') return;
  e.preventDefault();
  e.stopPropagation();
  if (!busy) onCancel();
}

function FormButtons({ busy, submitLabel, onCancel }: { busy: boolean; submitLabel: string; onCancel: () => void }) {
  return (
    <div className="flex justify-end gap-1.5">
      <button type="button" onClick={onCancel} disabled={busy} className={BTN}>
        Cancel
      </button>
      <button
        type="submit"
        disabled={busy}
        className="rounded-md bg-indigo-600 px-2.5 py-1 text-[11.5px] font-medium text-white hover:bg-indigo-500 disabled:opacity-60"
      >
        {busy ? 'Saving…' : submitLabel}
      </button>
    </div>
  );
}
