'use client';

import { Sparkles } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { PanelData, PanelEntityType, ResearchCardView } from '@/lib/ai-teammates/vedaa/panel';
import { formatRelativeTime } from '@/lib/dates/format';
import { cn } from '@/lib/utils';

import { loadResearchPanel, requestResearch } from './vedaa-actions';

/**
 * Vedaa's research on a prospect, company or deal (via its company).
 *
 * Cards come from the open web, so every URL is checked before it becomes a
 * link: only http(s) is ever rendered as an anchor. Hidden entirely when the
 * agent is off for the workspace.
 */

const POLL_MS = 10_000;
const POLL_WINDOW_MS = 3 * 60_000;

const TYPE_LABELS: Record<string, string> = {
  expansion: 'Expansion',
  hiring: 'Hiring',
  leadership_change: 'Leadership',
  funding: 'Funding',
  regulatory: 'Regulatory',
  incident: 'Incident',
  tech: 'Tech',
  news: 'News',
};

/** The URL when it is a plain http(s) link, otherwise null. */
function safeHref(u: string): string | null {
  try {
    const url = new URL(u.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

function hostOf(href: string): string {
  try {
    return new URL(href).hostname.replace(/^www\./, '');
  } catch {
    return href;
  }
}

function SourceLink({ url, className }: { url: string; className?: string }) {
  const href = safeHref(url);
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className={cn('text-indigo-600 underline-offset-2 hover:underline dark:text-indigo-400', className)}
    >
      {hostOf(href)}
    </a>
  );
}

function Heading({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="mb-1 mt-4 text-[11px] font-semibold uppercase tracking-wide text-slate-500 dark:text-[#A1A1AA]">
      {children}
    </h3>
  );
}

function CardBody({ view }: { view: ResearchCardView }) {
  const c = view.card;
  return (
    <div className="text-[13px] text-slate-800 dark:text-[#E4E4E7]">
      {c.company.summary ? <p>{c.company.summary}</p> : null}

      <Heading>ICP score</Heading>
      <p className="flex items-baseline gap-2">
        <span className="font-mono text-[22px] font-semibold tabular-nums">{c.icp_score}</span>
        <span className="text-[11px] text-slate-400 dark:text-[#71717A]">/ 100</span>
      </p>
      {c.icp_reasons.length > 0 ? (
        <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[12px] text-slate-600 dark:text-[#A1A1AA]">
          {c.icp_reasons.map((r, i) => (
            <li key={i}>{r}</li>
          ))}
        </ul>
      ) : null}

      {c.offer_fit.length > 0 ? (
        <>
          <Heading>Offer fit</Heading>
          <ul className="space-y-1.5">
            {c.offer_fit.map((o, i) => {
              const pct = Math.min(100, Math.max(0, o.fit_score));
              return (
                <li key={i}>
                  <div className="flex items-center justify-between text-[12px]">
                    <span>{view.offerNames[o.offer_key] ?? 'Offering'}</span>
                    <span className="font-mono tabular-nums text-slate-500">{o.fit_score}</span>
                  </div>
                  <div className="mt-0.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-100 dark:bg-[#1F1F1F]">
                    <div className="h-full rounded-full bg-indigo-500" style={{ width: `${pct}%` }} />
                  </div>
                </li>
              );
            })}
          </ul>
        </>
      ) : null}

      {c.signals.length > 0 ? (
        <>
          <Heading>Signals</Heading>
          <ul className="space-y-1.5">
            {c.signals.map((s, i) => (
              <li key={i} className={cn('text-[12px]', s.stale && 'text-slate-400 dark:text-[#71717A]')}>
                <span className="mr-1.5 inline-flex items-center rounded-full bg-slate-100 px-1.5 py-0.5 text-[10px] font-medium text-slate-600 dark:bg-[#1F1F1F] dark:text-[#A1A1AA]">
                  {TYPE_LABELS[s.type] ?? s.type}
                </span>
                {s.summary}
                {s.date ? <span className="ml-1 text-slate-400">({s.date})</span> : null}
                {s.stale ? <span className="ml-1 italic">older than a year</span> : null}{' '}
                <SourceLink url={s.source_url} />
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {c.personalisation_hooks.length > 0 ? (
        <>
          <Heading>Hooks</Heading>
          <ul className="space-y-1 text-[12px]">
            {c.personalisation_hooks.map((h, i) => (
              <li key={i}>
                {h.hook} <SourceLink url={h.source_url} />
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {c.open_questions.length > 0 ? (
        <>
          <Heading>Open questions</Heading>
          <ul className="list-disc space-y-0.5 pl-4 text-[12px]">
            {c.open_questions.map((q, i) => (
              <li key={i}>{q}</li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}

export function VedaaResearchPanel({ entityType, entityId }: { entityType: PanelEntityType; entityId: string }) {
  const [data, setData] = useState<PanelData | null>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  // Polling deadline (ms epoch) and the card version when polling began.
  const [pollUntil, setPollUntil] = useState(0);
  const baseVersion = useRef<number | null>(null);
  const [now] = useState(() => Date.now());

  const refresh = useCallback(async () => {
    const next = await loadResearchPanel({ entityType, entityId });
    setData(next);
    return next;
  }, [entityType, entityId]);

  useEffect(() => {
    let live = true;
    loadResearchPanel({ entityType, entityId }).then((next) => {
      if (!live) return;
      setData(next);
      if (next.running) {
        baseVersion.current = next.card?.version ?? null;
        setPollUntil(Date.now() + POLL_WINDOW_MS);
      }
    }).catch(() => undefined);
    return () => {
      live = false;
    };
  }, [entityType, entityId]);

  useEffect(() => {
    if (pollUntil <= Date.now()) return;
    const timer = setInterval(() => {
      if (Date.now() >= pollUntil) {
        clearInterval(timer);
        setPollUntil(0);
        return;
      }
      refresh()
        .then((next) => {
          const fresh = (next.card?.version ?? null) !== baseVersion.current;
          if (!next.running && fresh) setPollUntil(0);
        })
        .catch(() => undefined); // transient; the next tick retries
    }, POLL_MS);
    return () => clearInterval(timer);
  }, [pollUntil, refresh]);

  if (!data || !data.enabled) return null;

  const waiting = data.running || pollUntil > 0;
  const view = data.card;

  async function ask() {
    setPending(true);
    setMessage(null);
    let r: Awaited<ReturnType<typeof requestResearch>>;
    try {
      r = await requestResearch({ entityType, entityId });
    } catch {
      r = { ok: false, message: 'Could not reach Vedaa just now. Try again in a moment.' };
    } finally {
      setPending(false);
    }
    if (!r.ok) {
      setMessage(r.message);
      return;
    }
    baseVersion.current = view?.version ?? null;
    setData({ ...data!, running: true });
    setPollUntil(Date.now() + POLL_WINDOW_MS);
  }

  return (
    <section
      aria-label="Vedaa's research"
      className="mt-4 rounded-lg border border-slate-200 bg-white p-4 shadow-[0_1px_0_rgba(15,23,42,0.04)] dark:border-[#1F1F1F] dark:bg-[#0A0A0A]"
    >
      <header className="flex items-start justify-between gap-2">
        <div className="flex items-center gap-2">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/agents/vedaa.svg" alt="" className="h-6 w-6 rounded-full" />
          <div>
            <h2 className="flex items-center gap-1.5 text-[13.5px] font-semibold tracking-tight text-slate-900 dark:text-[#FAFAFA]">
              <Sparkles className="h-3.5 w-3.5 text-slate-400" aria-hidden />
              Vedaa&apos;s research
            </h2>
            {view ? (
              <p className="text-[11px] text-slate-500 dark:text-[#A1A1AA]">
                {formatRelativeTime(view.generatedAt, now)} · version {view.version}
              </p>
            ) : null}
          </div>
        </div>
        <button
          type="button"
          onClick={() => void ask()}
          disabled={pending || waiting}
          className="rounded-md border border-slate-200 px-2.5 py-1 text-[12px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-[#27272A] dark:text-[#E4E4E7] dark:hover:bg-[#18181B]"
        >
          {view ? 'Re-research' : 'Ask Vedaa to research'}
        </button>
      </header>

      {waiting ? (
        <p role="status" className="mt-3 text-[12px] text-slate-500 dark:text-[#A1A1AA]">
          Vedaa is researching…
        </p>
      ) : null}
      {message ? (
        <p role="alert" className="mt-3 text-[12px] text-rose-600">
          {message}
        </p>
      ) : null}
      {view ? (
        <div className="mt-2">
          <CardBody view={view} />
        </div>
      ) : !waiting ? (
        <p className="mt-3 text-[12px] text-slate-500 dark:text-[#A1A1AA]">No research yet.</p>
      ) : null}
    </section>
  );
}
