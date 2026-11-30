'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import type { FocusSettings } from '@/lib/focus/types';

import { saveFocusSettingsAction } from '../actions';

const box = 'rounded-lg border border-slate-200 p-4 dark:border-[#1F1F1F]';
const label = 'flex items-center gap-2 text-[13px] font-medium text-slate-800 dark:text-[#E4E4E7]';
const help = 'mt-1 text-[12px] text-slate-500 dark:text-[#A1A1AA]';
const num = 'w-24 rounded-md border border-slate-300 px-2 py-1 text-[13px] dark:border-[#2A2A2A] dark:bg-transparent';
const errCls = 'mt-1 text-[12px] text-red-600';

type Stage = 'lead' | 'qualified' | 'proposal' | 'negotiation';
const STAGES: Array<{ key: Stage; label: string }> = [
  { key: 'lead', label: 'Lead' },
  { key: 'qualified', label: 'Qualified' },
  { key: 'proposal', label: 'Proposal' },
  { key: 'negotiation', label: 'Negotiation' },
];

/** A blank field is NaN, which the server rejects like any out-of-range value. */
const toNum = (v: string) => (v.trim() === '' ? Number.NaN : Number(v));

export function FocusSettingsForm({ initial }: { initial: FocusSettings }) {
  const [includeLeads, setIncludeLeads] = useState(initial.includeLeads);
  const [stages, setStages] = useState<string[]>(initial.warmStages);
  const [probMin, setProbMin] = useState(String(initial.warmProbMin));
  const [probMax, setProbMax] = useState(String(initial.warmProbMax));
  const [staleDays, setStaleDays] = useState(String(initial.warmStaleDays));
  const [closingDays, setClosingDays] = useState(String(initial.closingSoonDays));
  const [quoteDays, setQuoteDays] = useState(String(initial.quoteUnansweredDays));
  const [graceDays, setGraceDays] = useState(String(initial.noNextStepGraceDays));
  const [time, setTime] = useState(initial.digestTime);
  const [emailOn, setEmailOn] = useState(initial.digestEnabled);
  const [rollupOn, setRollupOn] = useState(initial.managerRollupEnabled);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  const toggleStage = (k: string) => setStages((cur) => (cur.includes(k) ? cur.filter((x) => x !== k) : [...cur, k]));

  function save() {
    setErrors({});
    setFormError(null);
    startTransition(async () => {
      const r = await saveFocusSettingsAction({
        includeLeads,
        warmStages: stages as Stage[],
        warmProbMin: toNum(probMin),
        warmProbMax: toNum(probMax),
        warmStaleDays: toNum(staleDays),
        closingSoonDays: toNum(closingDays),
        quoteUnansweredDays: toNum(quoteDays),
        noNextStepGraceDays: toNum(graceDays),
        digestTime: time,
        digestEnabled: emailOn,
        managerRollupEnabled: rollupOn,
      });
      if (!r.ok) {
        setErrors(r.fieldErrors ?? {});
        setFormError(r.message);
        toast.error(r.message);
        return;
      }
      toast.success("Today's Focus settings saved. Changes apply at the next refresh.");
      router.refresh();
    });
  }

  const fieldErr = (k: string) => (errors[k] ? <p className={errCls}>{errors[k]}</p> : null);
  const numField = (k: string, text: string, value: string, set: (v: string) => void, min: number, max: number, hint: string) => (
    <div className={box}>
      <label className={label}>
        {text}
        <input type="number" min={min} max={max} className={num} value={value} disabled={pending} onChange={(e) => set(e.target.value)} />
      </label>
      <p className={help}>{hint}</p>
      {fieldErr(k)}
    </div>
  );

  return (
    <div className="space-y-3">
      <div className={box}>
        <label className={label}>
          <input type="checkbox" checked={includeLeads} disabled={pending} onChange={(e) => setIncludeLeads(e.target.checked)} />
          Include deals still at the Lead stage
        </label>
        <p className={help}>Off by default: leads are usually worked from the leads queue. Hold, Won and Lost deals never appear.</p>
        {fieldErr('includeLeads')}
      </div>

      <div className={box}>
        <div className="text-[13px] font-medium text-slate-800 dark:text-[#E4E4E7]">Warm stages</div>
        <div className="mt-2 flex flex-wrap gap-4">
          {STAGES.map((s) => (
            <label key={s.key} className="flex items-center gap-1.5 text-[13px] text-slate-700 dark:text-[#E4E4E7]">
              <input type="checkbox" checked={stages.includes(s.key)} disabled={pending} onChange={() => toggleStage(s.key)} />
              {s.label}
            </label>
          ))}
        </div>
        <p className={help}>A deal in one of these stages counts as warm, and is flagged when it goes quiet.</p>
        {fieldErr('warmStages')}
      </div>

      <div className={box}>
        <div className={label}>
          Warm probability from
          <input type="number" min={0} max={100} aria-label="Warm probability minimum" className={num} value={probMin} disabled={pending} onChange={(e) => setProbMin(e.target.value)} />
          <span aria-hidden>to below</span>
          <input type="number" min={0} max={100} aria-label="Warm probability maximum" className={num} value={probMax} disabled={pending} onChange={(e) => setProbMax(e.target.value)} />
          <span aria-hidden>%</span>
        </div>
        <p className={help}>A deal outside the warm stages is also warm when its win probability is in this range. The minimum must be below the maximum.</p>
        {fieldErr('warmProbMin')}
        {fieldErr('warmProbMax')}
      </div>

      {numField('warmStaleDays', 'Warm deal quiet for (days)', staleDays, setStaleDays, 1, 90, 'Flag a warm deal with no real activity (call, meeting, email, completed task, note) for this many days, 1 to 90.')}
      {numField('closingSoonDays', 'Closing soon within (days)', closingDays, setClosingDays, 1, 90, 'Flag a deal whose expected close date is this close, or already past, 1 to 90.')}
      {numField('quoteUnansweredDays', 'Quote unanswered after (days)', quoteDays, setQuoteDays, 1, 90, 'Flag a sent quote with no reply recorded and no inbound email, call or meeting since, 1 to 90.')}
      {numField('noNextStepGraceDays', 'No-next-step grace (days)', graceDays, setGraceDays, 0, 30, 'A new deal is not flagged for a missing next step until it is this old, 0 to 30.')}

      <div className={box}>
        <label className={label}>
          Morning time
          <input type="time" step={1800} className={num} value={time} disabled={pending} onChange={(e) => setTime(e.target.value)} />
        </label>
        <p className={help}>When the daily list is built and emailed, in the workspace time zone. Pick a time on the hour or half hour. Sent within a few minutes of this time.</p>
        {fieldErr('digestTime')}
        <label className={`${label} mt-3`}>
          <input type="checkbox" checked={emailOn} disabled={pending} onChange={(e) => setEmailOn(e.target.checked)} />
          Send the morning email
        </label>
        <label className={`${label} mt-2`}>
          <input type="checkbox" checked={rollupOn} disabled={pending} onChange={(e) => setRollupOn(e.target.checked)} />
          Send managers a team roll-up
        </label>
        <p className={help}>Each person can also mute the email under Settings, Digests.</p>
      </div>

      <div className={box}>
        <div className={label}>
          Quiet hours
          <input type="time" disabled aria-label="Quiet hours start" className={`${num} opacity-60`} value={initial.quietStart ?? ''} onChange={() => {}} />
          <span aria-hidden>to</span>
          <input type="time" disabled aria-label="Quiet hours end" className={`${num} opacity-60`} value={initial.quietEnd ?? ''} onChange={() => {}} />
        </div>
        <p className={help}>Used in a later phase. Delivery channels are in-app and email for now.</p>
      </div>

      {formError ? (
        <p role="alert" className="rounded-md bg-red-50 px-3 py-2 text-[12px] text-red-700">
          {formError}
        </p>
      ) : null}
      <button
        type="button"
        onClick={save}
        disabled={pending}
        className="rounded-md bg-indigo-600 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-indigo-700 disabled:opacity-60"
      >
        {pending ? 'Saving…' : 'Save'}
      </button>
    </div>
  );
}
