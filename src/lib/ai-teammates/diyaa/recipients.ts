import 'server-only';

import { and, asc, eq, isNull, sql } from 'drizzle-orm';

import { calls, contacts, dealContacts, deals, emailMessages, prospects } from '@/db/schema';
import type { tenantTransaction } from '@/lib/db-context';

import { normaliseEmail } from './suppressions';
import type { DraftKind } from './schema';

type Tx = Parameters<Parameters<typeof tenantTransaction>[0]>[0];

export type RecipientRequest = { tenantId: string; kind: DraftKind; entityType: 'deal' | 'prospect'; entityId: string; sourceRef: string | null };

export type Recipient = {
  email: string;
  name: string | null;
  contactId: string | null;
  companyId: string | null;
  prospectId: string | null;
  dealId: string | null;
  ownerId: string | null;
  /** reply only: the inbound email's subject, for "Re: ...". */
  replySubject?: string | null;
};

export type RecipientSkip = { skip: 'no_recipient' | 'deal_closed' | 'not_found' };

const CLOSED_STAGES = new Set(['won', 'lost']);

/** A deal Diyaa may act on: not won, lost or deleted. */
export const dealIsOpen = (d: { stage: string; deletedAt: Date | null }) => !d.deletedAt && !CLOSED_STAGES.has(d.stage);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fullName = (first: string | null, last: string | null) => [first, last].filter((x) => x && x.trim()).join(' ').trim() || null;
const usableEmail = (e: string | null | undefined) => {
  const n = normaliseEmail(e ?? '');
  return n.includes('@') ? n : null;
};

/**
 * Who a Diyaa draft goes to, and the record it hangs off. Deal kinds skip a
 * closed (won, lost or deleted) deal. Call inside a tenant transaction.
 */
export async function resolveRecipient(tx: Tx, req: RecipientRequest): Promise<Recipient | RecipientSkip> {
  if (req.kind === 'first_touch') return req.entityType === 'prospect' ? prospectRecipient(tx, req) : { skip: 'not_found' };
  if (req.entityType !== 'deal') return { skip: 'not_found' };

  const [deal] = await tx
    .select({ id: deals.id, stage: deals.stage, deletedAt: deals.deletedAt, companyId: deals.companyId, ownerId: deals.ownerId })
    .from(deals)
    .where(and(eq(deals.tenantId, req.tenantId), eq(deals.id, req.entityId)))
    .limit(1);
  if (!deal) return { skip: 'not_found' };
  if (!dealIsOpen(deal)) return { skip: 'deal_closed' };
  const base = { companyId: deal.companyId, prospectId: null, dealId: deal.id, ownerId: deal.ownerId };

  if (req.kind === 'reply') {
    if (!req.sourceRef || !UUID.test(req.sourceRef)) return { skip: 'not_found' };
    const [mail] = await tx
      .select({ sender: emailMessages.sender, subject: emailMessages.subject })
      .from(emailMessages)
      .where(and(eq(emailMessages.tenantId, req.tenantId), eq(emailMessages.id, req.sourceRef), eq(emailMessages.direction, 'inbound')))
      .limit(1);
    if (!mail) return { skip: 'not_found' };
    const email = usableEmail(mail.sender);
    if (!email) return { skip: 'no_recipient' };
    const [c] = await tx
      .select({ id: contacts.id, first: contacts.firstName, last: contacts.lastName })
      .from(contacts)
      .where(and(eq(contacts.tenantId, req.tenantId), isNull(contacts.deletedAt), sql`lower(btrim(${contacts.email})) = ${email}`))
      .orderBy(asc(contacts.createdAt))
      .limit(1);
    return { ...base, email, name: c ? fullName(c.first, c.last) : null, contactId: c?.id ?? null, replySubject: mail.subject };
  }

  if (req.kind === 'post_call' && req.sourceRef && UUID.test(req.sourceRef)) {
    const [c] = await tx
      .select({ id: contacts.id, email: contacts.email, first: contacts.firstName, last: contacts.lastName })
      .from(calls)
      .innerJoin(contacts, and(eq(contacts.id, calls.contactId), eq(contacts.tenantId, calls.tenantId), isNull(contacts.deletedAt)))
      .where(and(eq(calls.tenantId, req.tenantId), eq(calls.id, req.sourceRef)))
      .limit(1);
    const email = usableEmail(c?.email);
    if (c && email) return { ...base, email, name: fullName(c.first, c.last), contactId: c.id };
  }

  // post_call fallback and idle: the deal's primary contact.
  const [p] = await tx
    .select({ id: contacts.id, email: contacts.email, first: contacts.firstName, last: contacts.lastName })
    .from(dealContacts)
    .innerJoin(contacts, and(eq(contacts.id, dealContacts.contactId), eq(contacts.tenantId, dealContacts.tenantId), isNull(contacts.deletedAt)))
    .where(and(eq(dealContacts.tenantId, req.tenantId), eq(dealContacts.dealId, deal.id), eq(dealContacts.isPrimary, true)))
    .limit(1);
  const email = usableEmail(p?.email);
  if (!p || !email) return { skip: 'no_recipient' };
  return { ...base, email, name: fullName(p.first, p.last), contactId: p.id };
}

async function prospectRecipient(tx: Tx, req: RecipientRequest): Promise<Recipient | RecipientSkip> {
  // Owner matches the review queue's ownerExpr: the live claimer, else the creator.
  const [p] = await tx
    .select({
      id: prospects.id,
      email: prospects.contactEmail,
      name: prospects.contactName,
      ownerId: sql<string | null>`COALESCE(CASE WHEN ${prospects.claimExpiresAt} IS NULL OR ${prospects.claimExpiresAt} > now() THEN ${prospects.claimedBy} END, ${prospects.createdBy})`,
    })
    .from(prospects)
    .where(and(eq(prospects.tenantId, req.tenantId), eq(prospects.id, req.entityId), isNull(prospects.deletedAt)))
    .limit(1);
  if (!p) return { skip: 'not_found' };
  const email = usableEmail(p.email);
  if (!email) return { skip: 'no_recipient' };
  return { email, name: p.name?.trim() || null, contactId: null, companyId: null, prospectId: p.id, dealId: null, ownerId: p.ownerId };
}
