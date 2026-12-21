import { z } from 'zod';

import { isHttpUrl, keepSourced, normaliseUrl } from '../core/guardrails';

/**
 * Vedaa's Research Card: the source spec's card (docs/agents/source-spec.md,
 * Phase 2), snake_case. Unknown values are null or omitted. Two additions:
 * `signals[].stale` (set by postProcessCard, never trusted from the model) and
 * an optional `field_suggestions[].quote` (the snippet that backs the value,
 * stored as the suggestion's evidence quote).
 */

export const SIGNAL_TYPES = ['expansion', 'hiring', 'leadership_change', 'funding', 'regulatory', 'incident', 'tech', 'news'] as const;
export const FIRST_TOUCH_CHANNELS = ['email', 'call', 'whatsapp', 'linkedin'] as const;
export const CARD_FIELDS = ['industry', 'size_band', 'product_fit', 'icp_score', 'company_industry', 'company_domain', 'contact_designation'] as const;
export type CardField = (typeof CARD_FIELDS)[number];

const score = z.number().int().min(0).max(100);
const confidence = z.number().min(0).max(1);
const maybe = z.string().nullable();

export const ResearchCardSchema = z.object({
  company: z.object({
    name: z.string(),
    domain: maybe,
    summary: maybe,
    industry: maybe,
    sub_industry: maybe,
    size_band: maybe,
    revenue_band: maybe.optional(),
    hq: maybe,
    locations: z.array(z.string()),
    ownership: maybe.optional(),
  }),
  person: z
    .object({
      name: maybe,
      title: maybe,
      function: maybe,
      seniority: maybe,
      likely_priorities: z.array(z.string()),
    })
    .nullable()
    .optional(),
  signals: z.array(
    z.object({
      type: z.enum(SIGNAL_TYPES),
      summary: z.string(),
      date: maybe.optional(),
      source_url: z.string(),
      stale: z.boolean().optional(),
    }),
  ),
  pain_hypotheses: z.array(z.object({ pain: z.string(), why_we_think_so: z.string(), linked_signal_idx: z.array(z.number().int()) })),
  offer_fit: z.array(z.object({ offer_key: z.string(), fit_score: score, rationale: z.string() })),
  icp_score: score,
  icp_reasons: z.array(z.string()),
  personalisation_hooks: z.array(z.object({ hook: z.string(), source_url: z.string() })).max(3),
  recommended_first_touch: z.object({ channel: z.enum(FIRST_TOUCH_CHANNELS), angle: z.string() }),
  field_suggestions: z.array(
    z.object({
      field: z.enum(CARD_FIELDS),
      current_value: z.union([z.string(), z.number()]).nullable(),
      suggested_value: z.union([z.string(), z.number()]),
      source_url: z.string(),
      quote: maybe.optional(),
      confidence: confidence.nullable().optional(),
    }),
  ),
  open_questions: z.array(z.string()),
  confidence,
});

export type ResearchCard = z.infer<typeof ResearchCardSchema>;

const DATE = /^(\d{4})-(\d{2})-(\d{2})/;

/** True when a YYYY-MM-DD date is more than 12 months before `now`. Unparsable dates are not stale. */
function olderThan12Months(date: string | null | undefined, now: Date): boolean {
  const m = date ? DATE.exec(date.trim()) : null;
  if (!m) return false;
  const at = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  if (Number.isNaN(at)) return false;
  const cutoff = new Date(now.getTime());
  cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
  return at < cutoff.getTime();
}

/**
 * Deterministic guardrails on a parsed card. Drops signals, hooks and field
 * suggestions whose source_url is not one of the gathered sources, marks
 * signals older than 12 months stale, drops offer_fit entries whose offer_key
 * is not a known offering, and re-indexes `linked_signal_idx` onto the kept
 * signals. Returns a new card; the input is not modified.
 */
export function postProcessCard(
  card: ResearchCard,
  opts: { allowedUrls: Set<string>; offeringIds: Set<string>; now: Date },
): { card: ResearchCard; dropped: Record<string, number> } {
  const dropped: Record<string, number> = {};
  // Only provider-supplied strings are ever stored: each kept source_url is replaced by
  // the allowed URL it matched (first one wins for equal normalised forms).
  const canonical = new Map<string, string>();
  for (const u of opts.allowedUrls) {
    if (!isHttpUrl(u)) continue;
    const k = normaliseUrl(u);
    if (!canonical.has(k)) canonical.set(k, u);
  }
  const canon = <T extends { source_url: string }>(item: T): T => ({ ...item, source_url: canonical.get(normaliseUrl(item.source_url)) ?? item.source_url });

  const indexed = card.signals.map((s, i) => ({ s, i, source_url: s.source_url }));
  const kept = keepSourced(indexed, opts.allowedUrls);
  dropped.signals = kept.dropped;
  const remap = new Map(kept.kept.map((k, newIdx) => [k.i, newIdx]));
  // `stale` is ours to set: whatever the model sent is replaced.
  const signals = kept.kept.map(({ s }) => {
    const out = canon({ type: s.type, summary: s.summary, ...(s.date !== undefined && { date: s.date }), source_url: s.source_url });
    return olderThan12Months(s.date, opts.now) ? { ...out, stale: true } : out;
  });

  const pain_hypotheses = card.pain_hypotheses.map((p) => ({
    ...p,
    linked_signal_idx: [...new Set(p.linked_signal_idx.map((i) => remap.get(i)).filter((i): i is number => i !== undefined))],
  }));

  const hooks = keepSourced(card.personalisation_hooks, opts.allowedUrls);
  dropped.personalisation_hooks = hooks.dropped;

  const fields = keepSourced(card.field_suggestions, opts.allowedUrls);
  dropped.field_suggestions = fields.dropped;

  const offer_fit = card.offer_fit.filter((o) => opts.offeringIds.has(o.offer_key));
  dropped.offer_fit = card.offer_fit.length - offer_fit.length;

  return {
    card: { ...card, signals, pain_hypotheses, offer_fit, personalisation_hooks: hooks.kept.map(canon), field_suggestions: fields.kept.map(canon) },
    dropped,
  };
}
