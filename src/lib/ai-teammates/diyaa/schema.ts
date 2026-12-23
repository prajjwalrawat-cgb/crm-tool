import { z } from 'zod';

import { REPLY_LABELS, type ReplyLabel } from '@/db/schema/diyaa';

/**
 * Diyaa's structured outputs: the email draft and the reply classification. Dates are regex
 * strings (YYYY-MM-DD), never z.date, so the schemas stay structured-output friendly.
 */

export const DRAFT_KINDS = ['post_call', 'reply', 'idle', 'first_touch'] as const;
export type DraftKind = (typeof DRAFT_KINDS)[number];

/** A calendar date that exists (rejects 2026-02-31). */
export function realDate(s: string): boolean {
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}

const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(realDate, 'Not a real date.');

export const DraftOutputSchema = z.object({
  subject: z.string().min(1).max(150),
  body: z.string(),
  claims: z.array(z.object({ text: z.string(), event_id: z.string().optional(), source_url: z.string().optional() })),
  about_us: z.array(z.string()),
  hook: z.string().nullable(),
  cta: z.string(),
  next_step: z.object({ text: z.string(), date: DATE }),
  reasoning: z.string().max(300),
  confidence: z.number().min(0).max(1),
});
export type DraftOutput = z.infer<typeof DraftOutputSchema>;

export const ClassifyOutputSchema = z.object({
  label: z.enum(REPLY_LABELS),
  confidence: z.number().min(0).max(1),
  return_date: DATE.nullable(),
  reasoning: z.string().max(200),
});
export type ClassifyOutput = z.infer<typeof ClassifyOutputSchema>;

/** The email_draft suggestion payload. */
export type DraftPayload = {
  channel: 'email';
  kind: DraftKind;
  to: { contactId: string | null; email: string; name: string | null };
  contactId: string | null;
  companyId: string | null;
  prospectId: string | null;
  dealId: string | null;
  subject: string;
  body: string;
  reasoning: string;
  cited_event_ids: string[];
  cited_source_urls: string[];
  cta: string;
  next_step: { text: string; date: string };
  confidence: number;
  hook: string | null;
  classification?: { label: ReplyLabel; confidence: number };
  inReplyToEmailId?: string;
};
