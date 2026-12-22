import 'server-only';

import { sql } from 'drizzle-orm';

import { tenantTransaction } from '@/lib/db-context';

/**
 * Rule-based guardrails for agent output: sourced claims only, banned claims, word limits and
 * hook reuse across contacts at one company. No model calls here.
 */

export type OfferClaims = { offerKey: string; approved: string[]; banned: string[] };

/** True only for a parseable http: or https: URL. */
export function isHttpUrl(u: string | null | undefined): boolean {
  try {
    const p = new URL((u ?? '').trim()).protocol;
    return p === 'http:' || p === 'https:';
  } catch {
    return false;
  }
}

/**
 * Lowercase scheme/host, drop hash and utm_* params, drop one trailing slash, http == https.
 * Any other scheme (javascript:, data:, ftp: ...) normalises to '' so it can never match.
 */
export function normaliseUrl(u: string): string {
  const raw = (u ?? '').trim();
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (key.toLowerCase().startsWith('utm_')) url.searchParams.delete(key);
    }
    let path = url.pathname;
    if (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1);
    const search = url.searchParams.toString();
    return `https://${url.host.toLowerCase()}${path}${search ? `?${search}` : ''}`;
  } catch {
    return raw.toLowerCase();
  }
}

/**
 * Keep only items whose source_url is an http(s) URL in the allowed set (both sides
 * normalised). Kept items still carry the caller's string: callers that store it should
 * swap in the allowed (provider) URL, see postProcessCard.
 */
export function keepSourced<T extends { source_url?: string | null }>(
  items: T[],
  allowedUrls: Set<string>,
): { kept: T[]; dropped: number } {
  const allowed = new Set([...allowedUrls].filter(isHttpUrl).map(normaliseUrl));
  const kept: T[] = [];
  for (const item of items) {
    const url = item.source_url;
    if (url && isHttpUrl(url) && allowed.has(normaliseUrl(url))) kept.push(item);
  }
  return { kept, dropped: items.length - kept.length };
}

/** First banned phrase found (case-insensitive substring), else null. */
export function bannedClaimHit(text: string, offers: OfferClaims[]): string | null {
  const hay = text.toLowerCase();
  for (const offer of offers) {
    for (const phrase of offer.banned) {
      const p = phrase.trim().toLowerCase();
      if (p && hay.includes(p)) return p;
    }
  }
  return null;
}

export function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

export const WORD_LIMITS = { outreach: 120, followup: 150, reply: 150, whatsapp: 60 } as const;

export function withinLimit(kind: keyof typeof WORD_LIMITS, text: string): boolean {
  return wordCount(text) <= WORD_LIMITS[kind];
}

/**
 * True if another recipient at the same company got a draft with this hook in the last N days.
 * With a contactId, "another recipient" is another contact. With a null contactId (an address that
 * is not a CRM contact) it is another recipient email (compared lower-cased). With a null
 * companyId, the scope is the same prospectId instead; with neither, nothing can match.
 */
export async function hookReusedRecently(
  tenantId: string,
  companyId: string | null,
  contactId: string | null,
  hook: string,
  days = 30,
  opts: { recipientEmail?: string | null; prospectId?: string | null } = {},
): Promise<boolean> {
  const h = (hook ?? '').trim().toLowerCase();
  if (!h) return false;
  const email = (opts.recipientEmail ?? '').trim().toLowerCase();
  const scope = companyId
    ? sql`payload->>'companyId' = ${companyId}`
    : opts.prospectId
      ? sql`payload->>'prospectId' = ${opts.prospectId}`
      : null;
  if (!scope) return false;
  const other = contactId
    ? sql`payload->>'contactId' <> ${contactId}`
    : email
      ? sql`lower(trim(payload->'to'->>'email')) <> ${email}`
      : null;
  if (!other) return false;
  return tenantTransaction(async (tx) => {
    const rows = (await tx.execute(sql`
      SELECT 1 FROM ai_suggestions
      WHERE tenant_id = ${tenantId}
        AND suggestion_type IN ('email_draft', 'whatsapp_draft')
        AND ${scope}
        AND ${other}
        AND lower(trim(payload->>'hook')) = ${h}
        AND created_at > now() - make_interval(days => ${days})
      LIMIT 1
    `)) as unknown as unknown[];
    return rows.length > 0;
  });
}
