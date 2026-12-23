'use client';

import { ArrowRight, Check, ExternalLink, FileText, Loader2, Mail, Pencil, Send, X } from 'lucide-react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import { toast } from 'sonner';

import type { ReviewReasonCode } from '@/db/schema/ai-suggestions';
import { evidenceCitations, REPLY_LABEL_TEXT, type DraftView } from '@/lib/ai/suggestions/view';

import { rejectSuggestion, sendDiyaaDraftAction } from '../actions';
import { DraftSendDialog } from './draft-send-dialog';
import { EvidenceDrawer } from './evidence-drawer';
import { RejectDialog } from './reject-dialog';

const btn = 'inline-flex items-center gap-1 rounded px-2 py-1 font-medium disabled:opacity-60';
const primary = `${btn} bg-indigo-600 text-white hover:bg-indigo-700`;
const secondary = `${btn} border border-slate-200 text-slate-700 hover:bg-slate-50 dark:border-[#262626] dark:text-[#E4E4E7]`;

/** A Diyaa email draft in the review queue: Approve (owner), Edit, Reject, and the citations it rests on. */
export function DraftItem({ d }: { d: DraftView }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [dialog, setDialog] = useState<null | 'send' | 'save' | 'reject' | 'evidence'>(null);
  const [done, setDone] = useState<null | 'sent' | 'rejected'>(null);
  const close = () => setDialog(null);
  const citations = evidenceCitations(d.evidence, d.dealId);
  const pct = Math.round(d.confidence * 100);

  const sendNow = () => {
    if (!window.confirm(`Send this email to ${d.toEmail} now?`)) return;
    start(async () => {
      const r = await sendDiyaaDraftAction(d.id);
      if (!r.ok) return void toast.error(r.message);
      toast.success('Email sent');
      setDone('sent');
      router.refresh();
    });
  };
  const reject = (reasonCode: ReviewReasonCode | null, note: string | null) =>
    start(async () => {
      const r = await rejectSuggestion(d.id, note, reasonCode);
      if (!r.ok) return void toast.error(r.message);
      toast.success('Draft rejected');
      close();
      setDone('rejected');
      router.refresh();
    });

  if (done) {
    return (
      <li className="rounded-md border border-slate-200 px-3 py-2 text-[12px] text-slate-500 dark:border-[#1F1F1F]">
        Email to {d.toEmail || 'recipient'}: {done === 'sent' ? 'sent' : 'rejected'}.
      </li>
    );
  }

  return (
    <li className="rounded-md border border-slate-200 bg-white px-3 py-2 text-[12px] dark:border-[#1F1F1F] dark:bg-[#0A0A0A]">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <Mail className="h-3.5 w-3.5 text-indigo-500" aria-hidden />
        <span className="font-semibold text-slate-800 dark:text-[#E4E4E7]">Email draft</span>
        <span className="inline-flex items-center gap-1 rounded bg-indigo-50 px-1.5 py-0.5 text-[10px] font-medium text-indigo-700 dark:bg-indigo-500/10 dark:text-indigo-300">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={d.agent.avatar} alt="" className="h-3 w-3 rounded-full" />
          {d.agent.name}
        </span>
        {d.classification ? (
          <span
            className="rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-[#181818] dark:text-[#A1A1AA]"
            title="How Diyaa sorted the reply"
          >
            Reply: {REPLY_LABEL_TEXT[d.classification.label]}
          </span>
        ) : null}
        {d.entityName ? (
          <Link href={d.entityHref ?? '#'} className="text-slate-500 hover:underline">
            · {d.entityName}
          </Link>
        ) : null}
        <span className="ml-auto rounded bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-[#181818] dark:text-[#A1A1AA]">
          {pct}% confident
        </span>
      </div>

      <dl className="mt-1.5 space-y-0.5 text-slate-700 dark:text-[#E4E4E7]">
        <div className="flex gap-1.5">
          <dt className="w-14 shrink-0 text-slate-500">To</dt>
          <dd>{d.toEmail ? (d.toName ? `${d.toName} <${d.toEmail}>` : d.toEmail) : 'No recipient'}</dd>
        </div>
        <div className="flex gap-1.5">
          <dt className="w-14 shrink-0 text-slate-500">Subject</dt>
          <dd className="font-medium">{d.subject || 'No subject'}</dd>
        </div>
      </dl>
      <p className="mt-1.5 whitespace-pre-wrap rounded border border-slate-100 bg-slate-50 p-2 text-slate-700 dark:border-[#1F1F1F] dark:bg-[#111] dark:text-[#E4E4E7]">
        {d.body || 'No body'}
      </p>
      {d.nextStepText || d.nextStepDate ? (
        <p className="mt-1.5 flex flex-wrap items-center gap-1 text-slate-600 dark:text-[#A1A1AA]">
          <ArrowRight className="h-3 w-3" aria-hidden />
          Next step: {d.nextStepText || 'not set'}
          {d.nextStepDate ? ` (${d.nextStepDate})` : ''}
        </p>
      ) : null}
      {d.reasoning ? <p className="mt-1 text-slate-500 dark:text-[#71717A]">Why: {d.reasoning}</p> : null}
      {citations.length ? (
        <p className="mt-1 flex flex-wrap items-center gap-x-2 text-[11px]">
          <span className="text-slate-400">Cited:</span>
          {citations.map((c) =>
            c.external ? (
              <a
                key={c.href}
                href={c.href}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-0.5 text-indigo-600 hover:underline dark:text-indigo-300"
              >
                {c.label} <ExternalLink className="h-2.5 w-2.5" aria-hidden />
              </a>
            ) : (
              <Link key={c.href} href={c.href} className="text-indigo-600 hover:underline dark:text-indigo-300">
                {c.label}
              </Link>
            ),
          )}
        </p>
      ) : null}
      <p className="mt-1 text-[11px] text-slate-400">AI-generated, check before sending</p>

      <div className="mt-2 flex flex-wrap gap-1.5">
        {d.isOwner ? (
          d.autonomy === 'draft_only' ? (
            <button type="button" disabled={pending} onClick={() => setDialog('send')} className={primary}>
              <Check className="h-3 w-3" aria-hidden /> Approve
            </button>
          ) : (
            <button type="button" disabled={pending} onClick={sendNow} className={primary}>
              {pending ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden /> : <Send className="h-3 w-3" aria-hidden />} Approve &amp; send
            </button>
          )
        ) : null}
        <button type="button" disabled={pending} onClick={() => setDialog('save')} className={secondary}>
          <Pencil className="h-3 w-3" aria-hidden /> Edit
        </button>
        <button type="button" disabled={pending} onClick={() => setDialog('reject')} className={secondary}>
          <X className="h-3 w-3" aria-hidden /> Reject
        </button>
        <button type="button" onClick={() => setDialog('evidence')} className={`${secondary} ml-auto`}>
          <FileText className="h-3 w-3" aria-hidden /> Evidence
        </button>
      </div>

      <DraftSendDialog
        key={`${d.id}:${dialog}`}
        d={d}
        mode={dialog === 'save' ? 'save' : 'send'}
        open={dialog === 'send' || dialog === 'save'}
        onClose={close}
        onSent={() => {
          close();
          setDone('sent');
        }}
      />
      <RejectDialog open={dialog === 'reject'} onClose={close} onConfirm={reject} pending={pending} required />
      <EvidenceDrawer open={dialog === 'evidence'} onClose={close} evidence={d.evidence} dealId={d.dealId} />
    </li>
  );
}
