'use client';

import { ExternalLink } from 'lucide-react';
import Link from 'next/link';

import { evidenceCitations, type Evidence } from '@/lib/ai/suggestions/view';

import { DialogShell } from './dialog-shell';

/** Everything an agent row rests on: quotes, source links and timeline links. */
export function EvidenceDrawer({ open, onClose, evidence, dealId }: { open: boolean; onClose: () => void; evidence: Evidence[]; dealId: string | null }) {
  const quotes = evidence.filter((e) => typeof e.quote === 'string' && e.quote.trim());
  const links = evidenceCitations(evidence, dealId);
  return (
    <DialogShell open={open} onClose={onClose} title="Evidence" side>
      {quotes.length === 0 && links.length === 0 ? <p className="text-slate-500">No evidence was recorded.</p> : null}
      {quotes.length ? (
        <ul className="space-y-2">
          {quotes.map((e, i) => (
            <li key={i}>
              <blockquote className="border-l-2 border-indigo-200 pl-2 italic text-slate-600 dark:border-indigo-500/40 dark:text-[#A1A1AA]">
                “{e.quote}”
              </blockquote>
            </li>
          ))}
        </ul>
      ) : null}
      {links.length ? (
        <ul className="mt-3 space-y-1">
          {links.map((c) =>
            c.external ? (
              <li key={c.href}>
                <a
                  href={c.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 text-indigo-600 hover:underline dark:text-indigo-300"
                >
                  Source: {c.label} <ExternalLink className="h-2.5 w-2.5" aria-hidden />
                </a>
              </li>
            ) : (
              <li key={c.href}>
                <Link href={c.href} className="text-indigo-600 hover:underline dark:text-indigo-300">
                  {c.label}
                </Link>
              </li>
            ),
          )}
        </ul>
      ) : null}
    </DialogShell>
  );
}
