import 'server-only';

import { and, asc, eq } from 'drizzle-orm';

import { offerings, users } from '@/db/schema';
import type { ReplyLabel } from '@/db/schema/diyaa';
import { tenantTransaction } from '@/lib/db-context';
import { getOrgSettings } from '@/lib/org-settings/queries';

import { buildContext } from '../core/context-builder';
import { isHttpUrl, type OfferClaims } from '../core/guardrails';
import { cardForDeal, latestCard } from '../vedaa/queries';
import type { Recipient } from './recipients';
import type { DraftKind } from './schema';

/**
 * Everything one Diyaa draft call sees: CRM events, the Vedaa research card,
 * the offer library and the sender's name, assembled into the user turn and
 * the cacheable offer-library block, plus the citation allow-lists checkDraft
 * needs. Data blocks are tagged; any of our tag names inside the data is
 * neutralised so it cannot close or fake-open a block (as in vedaa/research.ts).
 * The recipient's email address is never put in the prompt.
 */

const SOURCE_LIST_CAP = 20;

export type DraftContext = {
  user: string;
  offerBlock: string;
  allowedEventIds: Set<string>;
  allowedUrls: Set<string>;
  offers: OfferClaims[];
  /** YYYY-MM-DD in the workspace's timezone. */
  today: string;
};

const TAGS = 'draft|subject|classification|inbound_email|events|research|offer_library';
/** The fetched reply body is capped here again, whatever the caller passed. */
const INBOUND_BODY_CAP = 8_000;
const neutralise = (s: string) =>
  s.replace(new RegExp(`<\\s*\\/\\s*(${TAGS})`, 'gi'), '<\\/$1').replace(new RegExp(`<\\s*(${TAGS})`, 'gi'), '<\\$1');
const show = (v: unknown) => (v == null || v === '' ? 'unknown' : neutralise(String(v)));

/** Approved claims are stored as {claim, proof, source} (or plain strings in old rows). */
const claimText = (c: unknown): string =>
  typeof c === 'string' ? c : c && typeof c === 'object' && typeof (c as { claim?: unknown }).claim === 'string' ? (c as { claim: string }).claim : '';

type OfferRow = { id: string; name: string; oneLiner: string | null; approvedClaims: unknown[]; bannedClaims: string[] };

function offerBlock(rows: OfferRow[]): string {
  if (!rows.length) return '<offer_library>\n(no offerings: about_us must be an empty list)\n</offer_library>';
  const lines = rows.map((o) => {
    const approved = o.approvedClaims.map(claimText).filter(Boolean);
    return [
      `- name: ${neutralise(o.name)}`,
      `  one_liner: ${show(o.oneLiner)}`,
      `  approved_claims: ${approved.length ? neutralise(approved.join('; ')) : 'none'}`,
      `  banned_claims (never say these): ${o.bannedClaims.length ? neutralise(o.bannedClaims.join('; ')) : 'none'}`,
    ].join('\n');
  });
  return `Offer library (about_us items must be copied from approved_claims):\n<offer_library>\n${lines.join('\n')}\n</offer_library>`;
}

type CardShape = {
  company?: { name?: unknown; summary?: unknown };
  signals?: Array<{ summary?: unknown; source_url?: unknown; stale?: unknown }>;
  personalisation_hooks?: Array<{ hook?: unknown; source_url?: unknown }>;
};

/** The research block and the URLs a claim may cite (card sources and hook URLs, http(s) only). */
function researchBlock(row: { card: unknown; sources: unknown[] } | null): { text: string; urls: Set<string> } {
  const urls = new Set<string>();
  if (!row) return { text: '(no research card)', urls };
  const card = (row.card ?? {}) as CardShape;
  const str = (v: unknown) => (typeof v === 'string' ? v : '');
  const lines: string[] = [];
  if (str(card.company?.summary)) lines.push(`company summary: ${neutralise(str(card.company?.summary))}`);
  const signals = (card.signals ?? []).filter((x) => !x.stale && isHttpUrl(str(x.source_url)));
  if (signals.length) lines.push('signals:', ...signals.map((x) => `- ${neutralise(str(x.summary))}\n  url: ${neutralise(str(x.source_url))}`));
  const hooks = (card.personalisation_hooks ?? []).filter((h) => isHttpUrl(str(h.source_url)));
  for (const h of hooks) urls.add(str(h.source_url));
  if (hooks.length) lines.push('personalisation hooks:', ...hooks.map((h) => `- ${neutralise(str(h.hook))}\n  url: ${neutralise(str(h.source_url))}`));
  const sources = (Array.isArray(row.sources) ? row.sources : [])
    .map((x) => (x ?? {}) as { url?: unknown; title?: unknown })
    .filter((x) => isHttpUrl(str(x.url)))
    .slice(0, SOURCE_LIST_CAP);
  for (const x of sources) urls.add(str(x.url));
  if (sources.length) lines.push('sources:', ...sources.map((x) => `- ${show(str(x.title) || null)}\n  url: ${neutralise(str(x.url))}`));
  // A signal URL is one of the card's sources (Vedaa keeps only those), so it is citable too.
  for (const x of signals) if (sources.some((y) => str(y.url) === str(x.source_url))) urls.add(str(x.source_url));
  return { text: lines.length ? lines.join('\n') : '(the research card has no usable facts)', urls };
}

function localDate(at: Date, tz: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  } catch {
    return at.toISOString().slice(0, 10);
  }
}

export async function loadDraftContext(args: {
  tenantId: string;
  kind: DraftKind;
  entityType: 'deal' | 'prospect';
  entityId: string;
  sourceRef: string | null;
  recipient: Recipient;
  classification?: { label: ReplyLabel; confidence: number };
  /** The reply's full text, fetched at run time and held in memory only: user prompt, never stored. */
  inboundBody?: string;
  now: Date;
}): Promise<DraftContext> {
  const { tenantId, kind, entityType, entityId, recipient: r } = args;
  const [context, card, offers, owner, org] = await Promise.all([
    buildContext(tenantId, { type: entityType, id: entityId }),
    entityType === 'deal' ? cardForDeal(tenantId, entityId) : latestCard(tenantId, 'prospect', entityId),
    tenantTransaction((tx) =>
      tx
        .select({ id: offerings.id, name: offerings.name, oneLiner: offerings.oneLiner, approvedClaims: offerings.approvedClaims, bannedClaims: offerings.bannedClaims })
        .from(offerings)
        .where(and(eq(offerings.tenantId, tenantId), eq(offerings.active, true)))
        .orderBy(asc(offerings.name), asc(offerings.id)),
    ),
    r.ownerId
      ? tenantTransaction((tx) => tx.select({ first: users.firstName, last: users.lastName }).from(users).where(eq(users.id, r.ownerId!)).limit(1))
      : Promise.resolve([]),
    getOrgSettings(tenantId),
  ]);
  const today = localDate(args.now, org.timezone);
  const senderName = [owner[0]?.first, owner[0]?.last].filter(Boolean).join(' ').trim() || null;
  const research = researchBlock(card);

  const draft = [`kind: ${kind}`, `today: ${today}`, `sender (the salesperson you write as): ${show(senderName)}`].join('\n');
  const subject = [
    `record type: ${entityType}`,
    `recipient name: ${show(r.name)}`,
    ...(kind === 'reply' && args.sourceRef ? [`replying to event: email:${neutralise(args.sourceRef)}`] : []),
  ].join('\n');
  const events = context.events.length ? context.events.map((e) => `[${e.eventId}] ${e.at.slice(0, 10)} ${neutralise(e.text)}`).join('\n') : '(nothing in the CRM yet)';
  const blocks = [`<draft>\n${draft}\n</draft>`, `<subject>\n${subject}\n</subject>`];
  if (args.classification) blocks.push(`<classification>\nlabel: ${args.classification.label}\nconfidence: ${args.classification.confidence.toFixed(2)}\n</classification>`);
  const inbound = kind === 'reply' ? args.inboundBody?.trim().slice(0, INBOUND_BODY_CAP) : undefined;
  if (inbound) blocks.push(`<inbound_email>\n${neutralise(inbound)}\n</inbound_email>`);
  blocks.push(`<events>\n${events}\n</events>`, `<research>\n${research.text}\n</research>`, 'Write the email draft, following your rules.');

  return {
    user: blocks.join('\n\n'),
    offerBlock: offerBlock(offers),
    allowedEventIds: new Set(context.events.map((e) => e.eventId)),
    allowedUrls: research.urls,
    offers: offers.map((o) => ({ offerKey: o.id, approved: o.approvedClaims.map(claimText).filter(Boolean), banned: o.bannedClaims })),
    today,
  };
}
