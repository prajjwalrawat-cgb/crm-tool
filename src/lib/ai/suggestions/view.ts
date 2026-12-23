import type { AgentKey } from '@/db/schema/ai-teammates';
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
export function toSuggestionView(r: {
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
}): SuggestionView {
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
