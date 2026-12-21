'use client';

import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import { saveOfferingLibrary } from '../actions';

export type ApprovedClaim = { claim: string; proof: string; source: string };
export type CaseStudy = { title: string; summary: string; url: string };

/** The AI offer-library columns of an offering (0085). jsonb columns arrive as unknown[]. */
export type OfferingLibraryFields = {
  oneLiner: string | null;
  targetPersonas: string[];
  painPoints: string[];
  approvedClaims: unknown[];
  caseStudies: unknown[];
  bannedClaims: string[];
  toneRules: string | null;
};

const MAX_APPROVED = 30;
const MAX_BANNED = 50;

const inputCls =
  'w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-[13px] text-slate-900 outline-none focus:border-indigo-500 dark:border-[#2A2A2A] dark:bg-[#111111] dark:text-[#FAFAFA]';
const labelCls = 'mb-1 block text-[11px] font-medium text-slate-600 dark:text-[#A1A1AA]';

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const toClaims = (v: unknown[]): ApprovedClaim[] =>
  v.map((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    return { claim: str(o.claim), proof: str(o.proof), source: str(o.source) };
  });
const toStudies = (v: unknown[]): CaseStudy[] =>
  v.map((x) => {
    const o = (x ?? {}) as Record<string, unknown>;
    return { title: str(o.title), summary: str(o.summary), url: str(o.url) };
  });
const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);

export function OfferingLibraryEditor({ id, initial, onDone }: { id: string; initial: OfferingLibraryFields; onDone: () => void }) {
  const [pending, start] = useTransition();
  const [oneLiner, setOneLiner] = useState(initial.oneLiner ?? '');
  const [personas, setPersonas] = useState(initial.targetPersonas.join('\n'));
  const [pains, setPains] = useState(initial.painPoints.join('\n'));
  const [claims, setClaims] = useState<ApprovedClaim[]>(toClaims(initial.approvedClaims));
  const [studies, setStudies] = useState<CaseStudy[]>(toStudies(initial.caseStudies));
  const [banned, setBanned] = useState(initial.bannedClaims.join('\n'));
  const [tone, setTone] = useState(initial.toneRules ?? '');

  function save() {
    start(async () => {
      const r = await saveOfferingLibrary(id, {
        oneLiner: oneLiner.trim() || null,
        targetPersonas: lines(personas),
        painPoints: lines(pains),
        approvedClaims: claims.filter((c) => c.claim.trim()),
        caseStudies: studies.filter((c) => c.title.trim()),
        bannedClaims: lines(banned),
        toneRules: tone.trim() || null,
      });
      if (!r.ok) return void toast.error(r.message);
      toast.success('Offer library saved');
      onDone();
    });
  }

  return (
    <div className="mt-2 space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3 dark:border-[#2A2A2A] dark:bg-[#111111]">
      <p className="text-[12px] text-slate-500 dark:text-[#A1A1AA]">
        What AI Teammates may say about this offering. They only use approved claims and never use banned ones.
      </p>
      <div>
        <label className={labelCls}>One-liner (max 300 characters)</label>
        <input className={inputCls} value={oneLiner} maxLength={300} onChange={(e) => setOneLiner(e.target.value)} />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className={labelCls}>Target personas (one per line)</label>
          <textarea className={inputCls} rows={3} value={personas} onChange={(e) => setPersonas(e.target.value)} />
        </div>
        <div>
          <label className={labelCls}>Pain points (one per line)</label>
          <textarea className={inputCls} rows={3} value={pains} onChange={(e) => setPains(e.target.value)} />
        </div>
      </div>

      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className={labelCls}>Approved claims ({claims.length}/{MAX_APPROVED}, each under 300 characters)</span>
          <button
            type="button"
            disabled={claims.length >= MAX_APPROVED}
            onClick={() => setClaims([...claims, { claim: '', proof: '', source: '' }])}
            className="text-[12px] text-indigo-600 disabled:opacity-40"
          >
            Add claim
          </button>
        </div>
        {claims.map((c, i) => (
          <div key={i} className="mb-1 grid gap-1 sm:grid-cols-[2fr_1.5fr_1.5fr_auto]">
            <input aria-label="Claim" placeholder="Claim" className={inputCls} maxLength={300} value={c.claim} onChange={(e) => setClaims(claims.map((x, j) => (j === i ? { ...x, claim: e.target.value } : x)))} />
            <input aria-label="Proof" placeholder="Proof" className={inputCls} maxLength={300} value={c.proof} onChange={(e) => setClaims(claims.map((x, j) => (j === i ? { ...x, proof: e.target.value } : x)))} />
            <input aria-label="Source" placeholder="Source" className={inputCls} maxLength={300} value={c.source} onChange={(e) => setClaims(claims.map((x, j) => (j === i ? { ...x, source: e.target.value } : x)))} />
            <button type="button" aria-label="Remove claim" className="px-2 text-slate-400 hover:text-slate-700" onClick={() => setClaims(claims.filter((_, j) => j !== i))}>
              ×
            </button>
          </div>
        ))}
      </div>

      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className={labelCls}>Case studies ({studies.length}/20)</span>
          <button
            type="button"
            disabled={studies.length >= 20}
            onClick={() => setStudies([...studies, { title: '', summary: '', url: '' }])}
            className="text-[12px] text-indigo-600 disabled:opacity-40"
          >
            Add case study
          </button>
        </div>
        {studies.map((c, i) => (
          <div key={i} className="mb-1 grid gap-1 sm:grid-cols-[1.5fr_2.5fr_1.5fr_auto]">
            <input aria-label="Case study title" placeholder="Title" className={inputCls} maxLength={200} value={c.title} onChange={(e) => setStudies(studies.map((x, j) => (j === i ? { ...x, title: e.target.value } : x)))} />
            <input aria-label="Case study summary" placeholder="Summary" className={inputCls} maxLength={600} value={c.summary} onChange={(e) => setStudies(studies.map((x, j) => (j === i ? { ...x, summary: e.target.value } : x)))} />
            <input aria-label="Case study link" placeholder="https://" className={inputCls} maxLength={500} value={c.url} onChange={(e) => setStudies(studies.map((x, j) => (j === i ? { ...x, url: e.target.value } : x)))} />
            <button type="button" aria-label="Remove case study" className="px-2 text-slate-400 hover:text-slate-700" onClick={() => setStudies(studies.filter((_, j) => j !== i))}>
              ×
            </button>
          </div>
        ))}
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <div>
          <label className={labelCls}>Banned claims (one per line, max {MAX_BANNED})</label>
          <textarea className={inputCls} rows={3} value={banned} onChange={(e) => setBanned(e.target.value)} />
        </div>
        <div>
          <label className={labelCls}>Tone rules</label>
          <textarea className={inputCls} rows={3} maxLength={1000} value={tone} onChange={(e) => setTone(e.target.value)} />
        </div>
      </div>

      <div className="flex gap-2">
        <button type="button" onClick={save} disabled={pending} className="rounded-lg bg-indigo-600 px-3 py-1.5 text-[13px] font-medium text-white hover:bg-indigo-500 disabled:opacity-60">
          {pending ? 'Saving…' : 'Save library'}
        </button>
        <button type="button" onClick={onDone} disabled={pending} className="rounded-lg px-3 py-1.5 text-[13px] text-slate-600 hover:bg-slate-100 dark:text-[#A1A1AA] dark:hover:bg-[#181818]">
          Cancel
        </button>
      </div>
    </div>
  );
}
