import type { LlmUsage } from '../llm';

/** The only data that may leave the CRM toward web research. No contact details, notes or transcripts. */
export type ResearchSubject = {
  readonly companyName: string;
  readonly domain: string | null;
  readonly personName?: string | null;
  readonly personTitle?: string | null;
};

export type ResearchSource = {
  url: string;
  title: string | null;
  text: string;
  fetchedAt: string;
  kind: 'website' | 'search' | 'enrichment';
};

export interface ResearchProvider {
  readonly id: string;
  gather(subject: ResearchSubject, opts: { signal?: AbortSignal }): Promise<{ sources: ResearchSource[]; usage?: Partial<LlmUsage>; note?: string }>;
}

const MAX_LEN = 200;
const EMAIL = /\S+@\S+/;
const PHONE = /^[+()\-.\s\d]{7,}$/;

const clean = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const t = v.trim().slice(0, MAX_LEN).trim();
  return t || null;
};
const looksLikeContact = (s: string) => EMAIL.test(s) || (PHONE.test(s) && (s.match(/\d/g)?.length ?? 0) >= 7);

/** Copies only the four allowed keys; drops contact-detail lookalikes. */
export function toResearchSubject(input: Record<string, unknown>): ResearchSubject {
  const domain = clean(input.domain);
  const personName = clean(input.personName);
  const personTitle = clean(input.personTitle);
  return {
    companyName: clean(input.companyName) ?? '',
    domain: domain && !looksLikeContact(domain) ? domain : null,
    personName: personName && !looksLikeContact(personName) ? personName : null,
    personTitle: personTitle && !looksLikeContact(personTitle) ? personTitle : null,
  };
}
