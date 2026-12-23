import type { AgentKey } from '@/db/schema/ai-teammates';
import type { ReviewReasonCode } from '@/db/schema/ai-suggestions';
import type { ReplyLabel } from '@/db/schema/diyaa';
import type { FollowUpValue, SuggestionEntityType, SuggestionField, SuggestionSourceType, SuggestionValue } from '@/db/schema/ai-suggestions';

// Type-only: erased at build, so this client-safe module does not pull in the server-only writer.
import type { Evidence } from '@/lib/ai-teammates/core/suggestions';
// Value import only from the import-free display module (client bundles).
import { AGENT_DISPLAY, isDisplayAgentKey } from '@/lib/ai-teammates/core/display';

export type { Evidence };

export const FIELD_LABELS: Record<SuggestionField, string> = {
  stage: 'Stage',
  amount: 'Amount',
  close_date: 'Close date',
  next_step: 'Next step',
  contact_name: 'Contact name',
  contact_email: 'Contact email',
  contact_phone: 'Contact phone',
  contact_designation: 'Designation',
  follow_up_task: 'Follow-up task',
  industry: 'Industry',
  size_band: 'Company size',
  product_fit: 'Product fit',
  icp_score: 'ICP score',
  company_industry: 'Company industry',
  company_domain: 'Company website',
  competitor: 'Competitor',
  lost_reason: 'Lost reason',
  deal_contact_role: 'Contact role on deal',
  contact_create: 'New contact',
};

/** Client-safe view of a suggestion. Built on the server, rendered by SuggestionItem. */
export type SuggestionView = {
  id: string;
  field: SuggestionField;
  fieldLabel: string;
  entityType: SuggestionEntityType;
  entityId: string;
  entityName: string | null;
  entityHref: string | null;
  current: SuggestionValue;
  suggested: SuggestionValue;
  /** The legacy single quote (call / email / enrichment suggestions). */
  quote: string;
  /** Agent that wrote the row (Vedaa, Diyaa), or null for the call / email / enrichment pipeline. */
  agent: { key: AgentKey; name: string; avatar: string } | null;
  /** Structured evidence; Vedaa rows carry `source_url`. */
  evidence: Evidence[];
  /** Where citations link to; see evidenceCitations. */
  citations: CitationCtx;
  confidence: number;
  sourceType: SuggestionSourceType;
  sourceHref: string | null;
  createdAt: string;
  model: string;
  /** product_fit: offering id -> name, resolved on the server. */
  valueLabels: Record<string, string> | null;
  /** product_fit: the tenant's active offerings, for Edit. */
  options: Array<{ value: string; label: string }> | null;
};

/** Below this, an item is collapsed by default. */
export const LOW_CONFIDENCE = 0.6;

function toAgent(key: string | null | undefined): SuggestionView['agent'] {
  if (!key || !isDisplayAgentKey(key)) return null;
  const d = AGENT_DISPLAY[key];
  return { key, name: d.name, avatar: d.avatar };
}

function toEvidence(v: unknown): Evidence[] {
  return Array.isArray(v) ? v.filter((e): e is Evidence => typeof e === 'object' && e !== null && !Array.isArray(e)) : [];
}

/** "Source: <host>" links for evidence. Only http(s) URLs: evidence comes from the web. */
export function evidenceSources(evidence: Evidence[]): Array<{ href: string; host: string }> {
  const out: Array<{ href: string; host: string }> = [];
  for (const e of evidence) {
    if (typeof e.source_url !== 'string') continue;
    try {
      const u = new URL(e.source_url);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      if (!out.some((o) => o.href === u.href)) out.push({ href: u.href, host: u.hostname.replace(/^www\./, '') });
    } catch {
      /* not a URL: skip */
    }
  }
  return out;
}

/** The first supporting quote in the evidence (agent rows), or null. */
export function evidenceQuote(evidence: Evidence[]): string | null {
  for (const e of evidence) {
    if (typeof e.quote === 'string' && e.quote.trim()) return e.quote.trim();
  }
  return null;
}

/** Field rows only: narrow a SuggestionRow with isFieldRow first (drafts have no field). */
export function toSuggestionView(
  r: {
    id: string;
    suggestionType?: 'field_update';
    field: SuggestionField;
    entityType: SuggestionEntityType;
    entityId: string;
    entityName: string | null;
    dealId: string | null;
    currentValueAtSuggestion: SuggestionValue;
    suggestedValue: SuggestionValue;
    evidenceQuote: string;
    agentKey?: string | null;
    evidence?: unknown[] | null;
    confidence: number;
    sourceType: SuggestionSourceType;
    sourceId: string;
    createdAt: Date;
    model: string;
    valueLabels?: Record<string, string> | null;
    options?: Array<{ value: string; label: string }> | null;
  },
  threads?: Record<string, string>,
): SuggestionView {
  const entityHref =
    r.entityType === 'contact'
      ? `/dashboard/contacts/${r.entityId}`
      : r.entityType === 'prospect'
        ? `/dashboard/prospects?p=${r.entityId}`
        : r.entityType === 'company'
          ? `/dashboard/companies/${r.entityId}`
          : `/dashboard/deals/${r.entityId}`;
  let sourceHref: string | null = null;
  if (r.sourceType === 'call') sourceHref = r.dealId ? `/dashboard/deals/${r.dealId}#call-${r.sourceId}` : null;
  else if (r.sourceType === 'email') sourceHref = `/dashboard/communications/${r.sourceId.split(':')[0]}`;
  return {
    id: r.id,
    field: r.field,
    fieldLabel: FIELD_LABELS[r.field],
    entityType: r.entityType,
    entityId: r.entityId,
    entityName: r.entityName,
    entityHref,
    current: r.currentValueAtSuggestion,
    suggested: r.suggestedValue,
    quote: r.evidenceQuote,
    agent: toAgent(r.agentKey),
    evidence: toEvidence(r.evidence),
    citations: { fallbackHref: r.dealId ? `/dashboard/deals/${r.dealId}` : entityHref, threads: threads ?? {} },
    confidence: r.confidence,
    sourceType: r.sourceType,
    sourceHref,
    createdAt: r.createdAt.toISOString(),
    model: r.model,
    valueLabels: r.valueLabels ?? null,
    options: r.options ?? null,
  };
}

const STAGE_LABEL: Record<string, string> = {
  lead: 'Lead',
  qualified: 'Qualified',
  proposal: 'Proposal',
  negotiation: 'Negotiation',
  hold: 'Hold',
  won: 'Won',
  lost: 'Lost',
};

export function formatSuggestionValue(field: SuggestionField, v: SuggestionValue, labels?: Record<string, string> | null): string {
  if (v == null || v === '') return '—';
  if (field === 'icp_score') return `${String(v)} / 100`;
  if (field === 'product_fit') return labels?.[String(v)] ?? 'Unknown offering';
  if (field === 'follow_up_task' && typeof v === 'object') {
    const f = v as FollowUpValue;
    return `${f.title} (due ${f.due_date})`;
  }
  if (field === 'amount' && typeof v === 'number') return v.toLocaleString('en-IN');
  if (field === 'stage' && typeof v === 'string') return STAGE_LABEL[v] ?? v;
  return String(v);
}

/** Reject reasons, in the order the dialog lists them. Typed against ReviewReasonCode so a new code must be labelled here. */
const REASON_LABELS: Record<ReviewReasonCode, string> = {
  wrong_fact: 'Wrong fact',
  wrong_tone: 'Wrong tone',
  not_relevant: 'Not relevant',
  duplicate: 'Duplicate',
  other: 'Other',
};
export const REASON_OPTIONS = (Object.entries(REASON_LABELS) as Array<[ReviewReasonCode, string]>).map(([code, label]) => ({ code, label }));

export const REPLY_LABEL_TEXT: Record<ReplyLabel, string> = {
  interested: 'Interested',
  meeting_request: 'Meeting request',
  not_now: 'Not now',
  wrong_person: 'Wrong person',
  objection: 'Objection',
  unsubscribe: 'Unsubscribe',
  ooo: 'Out of office',
  other: 'Other',
};

export type Citation = { label: string; href: string; external: boolean };

/** Cited email ids in evidence (`email:<id>`), for the server to resolve to threads. */
export function citedEmailIds(evidence: unknown[] | null | undefined): string[] {
  const ids = new Set<string>();
  for (const e of toEvidence(evidence)) if (typeof e.event_id === 'string' && e.event_id.startsWith('email:')) ids.add(e.event_id.slice(6));
  return [...ids];
}

/**
 * Links for evidence. `email:<id>` / `call:<id>` / `deal:<id>` event ids go to
 * the app; URLs open externally (http(s) only). Anything unrecognised is skipped.
 */
export type CitationCtx = {
  /** The page to fall back to when a cited item has no page of its own (the deal, else the record). */
  fallbackHref: string | null;
  /** email_messages.id -> thread id, resolved on the server. */
  threads: Record<string, string>;
};

export function evidenceCitations(evidence: Evidence[], ctx: CitationCtx): Citation[] {
  const out: Citation[] = [];
  const add = (c: Citation) => {
    if (!out.some((o) => o.href === c.href)) out.push(c);
  };
  for (const e of evidence) {
    if (typeof e.event_id !== 'string') continue;
    const [kind, ...rest] = e.event_id.split(':');
    const ref = rest.join(':');
    if (!ref) continue;
    if (kind === 'email') {
      const thread = Object.hasOwn(ctx.threads, ref) ? ctx.threads[ref] : null;
      const href = thread ? `/dashboard/communications/${thread}` : ctx.fallbackHref;
      if (href) add({ label: 'Email', href, external: false });
    } else if (kind === 'call') {
      if (ctx.fallbackHref) add({ label: 'Call', href: ctx.fallbackHref, external: false });
    } else if (kind === 'deal') {
      add({ label: 'Deal timeline', href: `/dashboard/deals/${encodeURIComponent(ref)}`, external: false });
    }
  }
  for (const w of evidenceSources(evidence)) add({ label: w.host, href: w.href, external: true });
  return out;
}

/** Client-safe view of a Diyaa email draft. The payload is cast, not validated, so every field is read defensively. */
export type DraftView = {
  id: string;
  agent: NonNullable<SuggestionView['agent']>;
  kind: string;
  entityName: string | null;
  entityHref: string | null;
  citations: CitationCtx;
  toEmail: string;
  toName: string | null;
  subject: string;
  body: string;
  nextStepText: string;
  nextStepDate: string;
  reasoning: string;
  classification: { label: ReplyLabel; confidence: number } | null;
  evidence: Evidence[];
  confidence: number;
  createdAt: string;
  /** True when the viewer owns the record: only then may the draft be sent. */
  isOwner: boolean;
  /** Autonomy of the draft's skill (first_touch: outreach_draft, else followup_draft). */
  autonomy: 'draft_only' | 'approve_then_send' | 'full_auto';
};

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export function toDraftView(
  r: {
    id: string;
    entityType: SuggestionEntityType;
    entityId: string;
    entityName: string | null;
    dealId: string | null;
    ownerId: string | null;
    agentKey: string | null;
    payload: unknown;
    editedPayload: unknown;
    evidence: unknown[] | null;
    confidence: number;
    createdAt: Date;
  },
  ctx: { viewerId: string; autonomy: DraftView['autonomy']; threads: Record<string, string> },
): DraftView {
  const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
  const p = obj(r.payload);
  const e = obj(r.editedPayload);
  // edited_payload wins, field by field.
  const pick = <T>(k: string, read: (v: unknown) => T): T => (k in e && e[k] != null ? read(e[k]) : read(p[k]));
  const to = obj(p.to);
  const next = obj(pick('next_step', obj));
  const cls = obj(p.classification);
  const agent = toAgent(r.agentKey) ?? {
    key: 'diyaa' as const,
    name: AGENT_DISPLAY.diyaa.name,
    avatar: AGENT_DISPLAY.diyaa.avatar,
  };
  const entityHref =
    r.entityType === 'contact'
      ? `/dashboard/contacts/${r.entityId}`
      : r.entityType === 'prospect'
        ? `/dashboard/prospects?p=${r.entityId}`
        : r.entityType === 'company'
          ? `/dashboard/companies/${r.entityId}`
          : `/dashboard/deals/${r.entityId}`;
  return {
    id: r.id,
    agent,
    kind: str(p.kind),
    entityName: r.entityName,
    entityHref,
    citations: { fallbackHref: r.dealId ? `/dashboard/deals/${r.dealId}` : entityHref, threads: ctx.threads },
    toEmail: str(to.email),
    toName: str(to.name) || null,
    subject: pick('subject', str),
    body: pick('body', str),
    nextStepText: str(next.text),
    nextStepDate: str(next.date),
    reasoning: str(p.reasoning),
    classification:
      typeof cls.label === 'string' && cls.label in REPLY_LABEL_TEXT
        ? {
            label: cls.label as ReplyLabel,
            confidence: typeof cls.confidence === 'number' ? cls.confidence : 0,
          }
        : null,
    evidence: toEvidence(r.evidence),
    confidence: Number.isFinite(r.confidence) ? r.confidence : 0,
    createdAt: r.createdAt.toISOString(),
    isOwner: r.ownerId != null && r.ownerId === ctx.viewerId,
    autonomy: ctx.autonomy,
  };
}
