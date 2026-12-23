import { bannedClaimHit, normaliseUrl, withinLimit, type OfferClaims } from '../core/guardrails';
import type { DraftKind, DraftOutput } from './schema';

export type CheckDraftContext = {
  kind: DraftKind;
  allowedEventIds: Set<string>;
  allowedUrls: Set<string>;
  offers: OfferClaims[];
  /** YYYY-MM-DD in the workspace's day. */
  today: string;
};

export type CheckDraftResult = { ok: true } | { ok: false; hard: boolean; errors: string[] };

const LIMIT_KIND = { first_touch: 'outreach', post_call: 'followup', idle: 'followup', reply: 'reply' } as const;

/**
 * Deterministic checks on a generated draft. A banned claim is hard (no retry, the caller skips);
 * every other failure is soft (the caller regenerates once with these errors).
 */
export function checkDraft(out: DraftOutput, ctx: CheckDraftContext): CheckDraftResult {
  const banned = bannedClaimHit(`${out.subject}\n${out.body}\n${out.about_us.join('\n')}`, ctx.offers);
  if (banned) return { ok: false, hard: true, errors: [`banned claim: "${banned}"`] };

  const errors: string[] = [];
  const allowedUrls = new Set([...ctx.allowedUrls].map(normaliseUrl).filter(Boolean));
  out.claims.forEach((c, i) => {
    if (!c.event_id && !c.source_url) errors.push(`claim ${i + 1} has no event_id or source_url`);
    if (c.event_id && !ctx.allowedEventIds.has(c.event_id)) errors.push(`claim ${i + 1} cites unknown event_id "${c.event_id}"`);
    if (c.source_url && !allowedUrls.has(normaliseUrl(c.source_url))) errors.push(`claim ${i + 1} cites a source_url that was not provided`);
  });

  const approved = ctx.offers.flatMap((o) => o.approved.map((a) => a.trim().toLowerCase()).filter(Boolean));
  for (const item of out.about_us) {
    const t = item.trim().toLowerCase();
    if (!t || !approved.some((a) => a.includes(t) || t.includes(a))) errors.push(`about_us item is not an approved claim: "${item}"`);
  }

  if (!withinLimit(LIMIT_KIND[ctx.kind], out.body)) errors.push(`body is over the word limit for a ${ctx.kind} email`);
  if (out.next_step.date < ctx.today) errors.push(`next_step.date ${out.next_step.date} is before today (${ctx.today})`);

  return errors.length ? { ok: false, hard: false, errors } : { ok: true };
}
