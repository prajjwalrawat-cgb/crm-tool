'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import type { AgentSettings, Autonomy } from '@/lib/ai-teammates/core/settings';

import { saveAiTeammatesSettings } from '../actions';
import { DoNotEmailList, type SuppressionRow } from './do-not-email-list';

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
const DIYAA_TRIGGERS = ['call_transcribed', 'email_received', 'deal_idle'] as const;
type DiyaaTrigger = (typeof DIYAA_TRIGGERS)[number];
const DIYAA_TRIGGER_LABELS: Record<DiyaaTrigger, string> = { call_transcribed: 'After a call', email_received: 'Inbound reply', deal_idle: 'Idle deal' };
const DIYAA_SKILLS = ['followup_draft', 'outreach_draft'] as const;
type DiyaaSkill = (typeof DIYAA_SKILLS)[number];
const DIYAA_SKILL_LABELS: Record<DiyaaSkill, string> = { followup_draft: 'Follow-up emails', outreach_draft: 'First-touch emails' };
const DIYAA_AUTONOMY: readonly Autonomy[] = ['draft_only', 'approve_then_send'];

const AUTONOMY_LABELS: Record<Autonomy, string> = { draft_only: 'Draft only', approve_then_send: 'Approve, then send', full_auto: 'Full auto' };

function pickDiyaaTriggers(t: AgentSettings['triggers']): Record<DiyaaTrigger, boolean> {
  return Object.fromEntries(DIYAA_TRIGGERS.map((k) => [k, t[k] === true])) as Record<DiyaaTrigger, boolean>;
}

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
  initialDiyaa,
  suppressions,
  costCapUsd,
  spentTodayUsd,
}: {
  aiEnabled: boolean;
  fullAutoAllowed: boolean;
  initial: { enabled: boolean; settings: AgentSettings };
  initialDiyaa: { enabled: boolean; settings: AgentSettings };
  /** null for non-admins: the list is hidden. */
  suppressions: SuppressionRow[] | null;
  costCapUsd: number;
  spentTodayUsd: number;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [enabled, setEnabled] = useState(initial.enabled);
  const [research, setResearch] = useState(initial.settings.skills.research);
  const [triggers, setTriggers] = useState(pickTriggers(initial.settings.triggers));
  const [autofill, setAutofill] = useState(initial.settings.autofillEmptyFields);
  const [diyaaOn, setDiyaaOn] = useState(initialDiyaa.enabled);
  const [diyaaSkills, setDiyaaSkills] = useState(() => ({
    followup_draft: initialDiyaa.settings.skills.followup_draft,
    outreach_draft: initialDiyaa.settings.skills.outreach_draft,
  }));
  const [diyaaTriggers, setDiyaaTriggers] = useState(pickDiyaaTriggers(initialDiyaa.settings.triggers));
  const [idleDays, setIdleDays] = useState(String(initialDiyaa.settings.idleDays));
  const [firstTouch, setFirstTouch] = useState(initialDiyaa.settings.firstTouchEnabled);
  const [cap, setCap] = useState(String(costCapUsd));

  const capNum = Number(cap);
  const capOk = cap.trim() !== '' && Number.isFinite(capNum) && capNum >= 0.5 && capNum <= 500;

  const idleNum = Number(idleDays);
  const idleOk = idleDays.trim() !== '' && Number.isInteger(idleNum) && idleNum >= 1 && idleNum <= 60;

  function save() {
    if (!capOk) return void toast.error('Daily cost cap must be between $0.50 and $500');
    if (!idleOk) return void toast.error('Idle days must be a whole number from 1 to 60');
    start(async () => {
      const keep = (s: { enabled: boolean; autonomy: Autonomy }) => (fullAutoAllowed || s.autonomy !== 'full_auto' ? s : { enabled: s.enabled });
      const d = await saveAiTeammatesSettings(
        {
          enabled: diyaaOn,
          settings: {
            skills: { followup_draft: keep(diyaaSkills.followup_draft), outreach_draft: keep(diyaaSkills.outreach_draft) },
            triggers: pickDiyaaTriggers(diyaaTriggers),
            idleDays: idleNum,
            firstTouchEnabled: firstTouch,
          },
        },
        'diyaa',
      );
      const r = await saveAiTeammatesSettings({
        enabled,
        settings: { skills: { research: fullAutoAllowed || research.autonomy !== 'full_auto' ? research : { enabled: research.enabled } }, triggers: pickTriggers(triggers), autofillEmptyFields: autofill, dailyCostCapUsd: capNum },
      });
      if (d.ok && r.ok) toast.success('AI Teammates settings saved');
      else if (d.ok) toast.error(`Diyaa saved; Vedaa: ${r.ok ? '' : r.message}`);
      else if (r.ok) toast.error(`Vedaa saved; Diyaa: ${d.message}`);
      else toast.error(`Nothing saved. Diyaa: ${d.message} Vedaa: ${r.message}`);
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

      <section className={card}>
        <h2 className={heading}>Diyaa · Sales assistant</h2>
        <label className={`${label} mt-2`}>
          <input
            type="checkbox"
            checked={diyaaOn}
            disabled={pending}
            onChange={(e) => {
              const on = e.target.checked;
              setDiyaaOn(on);
              // Diyaa does nothing without a skill, so switching it on ticks follow-ups too.
              if (on && !diyaaSkills.followup_draft.enabled && !diyaaSkills.outreach_draft.enabled) {
                setDiyaaSkills({ ...diyaaSkills, followup_draft: { ...diyaaSkills.followup_draft, enabled: true } });
              }
            }}
          />
          Enable Diyaa
        </label>
        <p className={help}>Drafts follow-ups, replies and first emails into the review queue. A person approves every email before it is sent.</p>
        {diyaaOn && !diyaaSkills.followup_draft.enabled && !diyaaSkills.outreach_draft.enabled ? (
          <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">
            No Diyaa skill is on, so Diyaa won&apos;t draft anything. Tick a skill below to use Diyaa.
          </p>
        ) : null}

        <h3 className="mt-3 text-[12px] font-medium text-slate-600 dark:text-[#A1A1AA]">Skills</h3>
        <div className="mt-1 space-y-1">
          {DIYAA_SKILLS.map((k) => (
            <div key={k} className="flex items-center gap-3">
              <label className={`${label} w-56`}>
                <input
                  type="checkbox"
                  checked={diyaaSkills[k].enabled}
                  disabled={pending}
                  onChange={(e) => setDiyaaSkills({ ...diyaaSkills, [k]: { ...diyaaSkills[k], enabled: e.target.checked } })}
                />
                {DIYAA_SKILL_LABELS[k]}
              </label>
              <select
                aria-label={`${DIYAA_SKILL_LABELS[k]} autonomy`}
                value={diyaaSkills[k].autonomy}
                disabled={pending}
                onChange={(e) => setDiyaaSkills({ ...diyaaSkills, [k]: { ...diyaaSkills[k], autonomy: e.target.value as Autonomy } })}
                className="rounded border border-slate-200 bg-white px-2 py-1 text-[12px] dark:border-[#2A2A2A] dark:bg-[#111111]"
              >
                {DIYAA_AUTONOMY.concat(diyaaSkills[k].autonomy === 'full_auto' ? ['full_auto'] : []).map((a) => (
                  <option key={a} value={a}>
                    {AUTONOMY_LABELS[a]}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>

        <h3 className="mt-3 text-[12px] font-medium text-slate-600 dark:text-[#A1A1AA]">Triggers</h3>
        <div className="mt-1 space-y-1">
          {DIYAA_TRIGGERS.map((t) => (
            <label key={t} className={label}>
              <input type="checkbox" checked={diyaaTriggers[t]} disabled={pending} onChange={(e) => setDiyaaTriggers({ ...diyaaTriggers, [t]: e.target.checked })} />
              {DIYAA_TRIGGER_LABELS[t]}
            </label>
          ))}
        </div>
        <p className={help}>Replies are read only for reps with Gmail connected.</p>

        <div className="mt-3 flex items-center gap-2">
          <label htmlFor="ait-idle" className="text-[13px] text-slate-800 dark:text-[#E4E4E7]">
            Idle after (days)
          </label>
          <input
            id="ait-idle"
            inputMode="numeric"
            value={idleDays}
            disabled={pending}
            onChange={(e) => setIdleDays(e.target.value)}
            aria-invalid={!idleOk}
            className="w-20 rounded border border-slate-200 bg-white px-2 py-1 text-[13px] dark:border-[#2A2A2A] dark:bg-[#111111]"
          />
        </div>
        <p className={help}>A deal counts as idle after this many days (1 to 60) without contact.</p>

        <label className={`${label} mt-3`}>
          <input type="checkbox" checked={firstTouch} disabled={pending} onChange={(e) => setFirstTouch(e.target.checked)} />
          First-touch emails to new leads
        </label>
        <p className="mt-1 text-[12px] text-amber-700 dark:text-amber-400">
          First emails go from the shared Saleinx address. Cold email can hurt delivery for every workspace; keep this off unless you need it.
        </p>

        {suppressions ? <DoNotEmailList rows={suppressions} /> : null}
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
        disabled={pending || !capOk || !idleOk}
        className="rounded-lg bg-indigo-600 px-3 py-2 text-[13px] font-medium text-white transition hover:bg-indigo-500 disabled:cursor-not-allowed disabled:opacity-60"
      >
        {pending ? 'Saving…' : 'Save'}
      </button>
    </div>
  );
}
