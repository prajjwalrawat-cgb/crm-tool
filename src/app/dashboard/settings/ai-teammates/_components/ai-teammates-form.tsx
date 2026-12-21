'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import type { AgentSettings, Autonomy } from '@/lib/ai-teammates/core/settings';

import { saveAiTeammatesSettings } from '../actions';

// Plain values here: core/settings is server-only and must not be bundled into the client.
const AUTONOMY_LEVELS: readonly Autonomy[] = ['draft_only', 'approve_then_send', 'full_auto'];
const FORM_TRIGGERS = ['lead_created', 'csv_import', 'manual', 'scheduled_refresh'] as const;
type FormTrigger = (typeof FORM_TRIGGERS)[number];

const TRIGGER_LABELS: Record<FormTrigger, string> = {
  lead_created: 'When a lead is created',
  csv_import: 'After a CSV import',
  manual: 'When someone clicks Research',
  scheduled_refresh: 'Scheduled refresh of old research',
};
const AUTONOMY_LABELS: Record<Autonomy, string> = { draft_only: 'Draft only', approve_then_send: 'Approve, then send', full_auto: 'Full auto' };

function pickTriggers(t: AgentSettings['triggers']): Record<FormTrigger, boolean> {
  return Object.fromEntries(FORM_TRIGGERS.map((k) => [k, t[k] === true])) as Record<FormTrigger, boolean>;
}

const card = 'rounded-lg border border-slate-200 p-4 dark:border-[#1F1F1F]';
const heading = 'text-[13px] font-semibold text-slate-900 dark:text-[#FAFAFA]';
const label = 'flex items-center gap-2 text-[13px] text-slate-800 dark:text-[#E4E4E7]';
const help = 'mt-1 text-[12px] text-slate-500 dark:text-[#A1A1AA]';

export function AiTeammatesForm({
  aiEnabled,
  fullAutoAllowed,
  initial,
  costCapUsd,
  spentTodayUsd,
}: {
  aiEnabled: boolean;
  fullAutoAllowed: boolean;
  initial: { enabled: boolean; settings: AgentSettings };
  costCapUsd: number;
  spentTodayUsd: number;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [research, setResearch] = useState(initial.settings.skills.research);
  const [triggers, setTriggers] = useState(pickTriggers(initial.settings.triggers));
  const [autofill, setAutofill] = useState(initial.settings.autofillEmptyFields);
  const [cap, setCap] = useState(String(costCapUsd));

  const capNum = Number(cap);
  const capOk = cap.trim() !== '' && Number.isFinite(capNum) && capNum >= 0.5 && capNum <= 500;

  function save() {
    if (!capOk) return void toast.error('Daily cost cap must be between $0.50 and $500');
    start(async () => {
      const r = await saveAiTeammatesSettings({
        enabled,
        settings: { skills: { research: fullAutoAllowed || research.autonomy !== 'full_auto' ? research : { enabled: research.enabled } }, triggers: pickTriggers(triggers), autofillEmptyFields: autofill, dailyCostCapUsd: capNum },
      });
      if (!r.ok) return void toast.error(r.message);
      toast.success('AI Teammates settings saved');
      router.refresh();
    });
  }

  return (
    <div className="space-y-4">
      {!aiEnabled ? (
        <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-[12px] text-amber-800 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-300">
          AI is turned off for this workspace, so no teammate will run even when switched on below.
        </p>
      ) : null}

      <section className={card}>
        <h2 className={heading}>Vedaa · Research agent</h2>
        <label className={`${label} mt-2`}>
          <input
            type="checkbox"
            checked={enabled}
            disabled={pending}
            onChange={(e) => {
              const on = e.target.checked;
              setEnabled(on);
              // Vedaa does nothing without its research skill, so switching Vedaa on ticks Research too.
              if (on && !research.enabled) setResearch({ ...research, enabled: true });
            }}
          />
          Enable Vedaa
        </label>
        <p className={help}>Researches prospects, companies and leads from public sources and proposes field updates. A person approves each one.</p>
        {enabled && !research.enabled ? (
          <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">
            Research is off, so Vedaa won&apos;t do anything and the research panel stays hidden. Tick Research below to use Vedaa.
          </p>
        ) : null}

        <h3 className="mt-3 text-[12px] font-medium text-slate-600 dark:text-[#A1A1AA]">Skills</h3>
        <div className="mt-1 flex items-center gap-3">
          <label className={`${label} w-56`}>
            <input type="checkbox" checked={research.enabled} disabled={pending} onChange={(e) => setResearch({ ...research, enabled: e.target.checked })} />
            Research
          </label>
          <select
            aria-label="Research autonomy"
            value={research.autonomy}
            disabled={pending}
            onChange={(e) => setResearch({ ...research, autonomy: e.target.value as Autonomy })}
            className="rounded border border-slate-200 bg-white px-2 py-1 text-[12px] dark:border-[#2A2A2A] dark:bg-[#111111]"
          >
            {AUTONOMY_LEVELS.filter((a) => a !== 'full_auto' || fullAutoAllowed || research.autonomy === 'full_auto').map((a) => (
              <option key={a} value={a}>
                {AUTONOMY_LABELS[a]}
              </option>
            ))}
          </select>
        </div>

        <h3 className="mt-3 text-[12px] font-medium text-slate-600 dark:text-[#A1A1AA]">Triggers</h3>
        <div className="mt-1 space-y-1">
          {FORM_TRIGGERS.map((t) => (
            <label key={t} className={label}>
              <input type="checkbox" checked={triggers[t]} disabled={pending} onChange={(e) => setTriggers({ ...triggers, [t]: e.target.checked })} />
              {TRIGGER_LABELS[t]}
            </label>
          ))}
        </div>

        <label className={`${label} mt-3`}>
          <input type="checkbox" checked={autofill} disabled={pending} onChange={(e) => setAutofill(e.target.checked)} />
          Auto-fill empty fields
        </label>
        <p className={help}>Only fills empty fields, only at 80%+ confidence, always logged.</p>
      </section>

      <section className={`${card} opacity-60`}>
        <h2 className={heading}>Diyaa · Sales assistant</h2>
        <label className={`${label} mt-2`}>
          <input type="checkbox" disabled checked={false} readOnly />
          Enable Diyaa
        </label>
        <p className={help}>Coming in the next update.</p>
      </section>

      <section className={card}>
        <h2 className={heading}>Workspace</h2>
        <div className="mt-2 flex items-center gap-2">
          <label htmlFor="ait-cap" className="text-[13px] text-slate-800 dark:text-[#E4E4E7]">
            Daily cost cap (USD)
          </label>
          <input
            id="ait-cap"
            inputMode="decimal"
            value={cap}
            disabled={pending}
            onChange={(e) => setCap(e.target.value)}
            aria-invalid={!capOk}
            className="w-24 rounded border border-slate-200 bg-white px-2 py-1 text-[13px] dark:border-[#2A2A2A] dark:bg-[#111111]"
          />
        </div>
        <p className={help}>
          Spent today: ${spentTodayUsd.toFixed(2)} of ${costCapUsd.toFixed(2)}. Allowed range $0.50 to $500. Agents stop for the day when the cap is reached.
        </p>
      </section>

      <button
        type="button"
        onClick={save}
        disabled={pending || !capOk}
        className="rounded-lg bg-indigo-600 px-3 py-2 text-[13px] font-medium text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {pending ? 'Saving…' : 'Save'}
      </button>
    </div>
  );
}
