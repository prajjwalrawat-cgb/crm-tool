import 'server-only';

import { sql, type SQL } from 'drizzle-orm';

import { tenantTransaction } from '@/lib/db-context';

/**
 * Token-budgeted, citable timeline context for the AI teammates. Reads the
 * records tied to a deal / company / contact / prospect, turns each into a
 * short `TimelineEvent` (id `<type>:<uuid>`, newest first) and trims the list to
 * a token budget. No contact email or phone is ever added to `text`: only the
 * content the record itself holds (subjects, bodies, summaries).
 *
 * All reads go through tenantTransaction (RLS) AND carry an explicit
 * `tenant_id = tenantId` predicate.
 */

export type TimelineEventType =
  | 'deal'
  | 'stage_change'
  | 'call'
  | 'email'
  | 'note'
  | 'meeting'
  | 'meeting_outcome'
  | 'task'
  | 'quote'
  | 'prospect';

export type TimelineEvent = { eventId: string; type: TimelineEventType; at: string; text: string };

export type ContextTarget = { type: 'deal' | 'company' | 'contact' | 'prospect'; id: string };

const DEFAULT_TOKEN_BUDGET = 12_000;
const MAX_DEALS = 10;
const PER_SOURCE_LIMIT = 200;
const BODY_CAP = 1_500;
const TRANSCRIPT_CAP = 6_000;
const TRANSCRIPT_FALLBACK = 1_500;
/** Separates a call's summary from its (droppable) transcript. */
const TRANSCRIPT_MARK = '\n[transcript] ';

const estTokens = (s: string) => Math.ceil(s.length / 4);
const cap = (s: string | null | undefined, n: number) => (s ?? '').trim().slice(0, n);

/**
 * Keep the newest events whose texts fit the budget (tokens = ceil(chars/4)).
 * A call that does not fit whole is tried again without its transcript. Stops
 * at the first event that still does not fit, so the result is always the
 * newest contiguous run. Expects events newest first.
 */
export function fitToBudget(
  events: TimelineEvent[],
  tokenBudget: number,
): { events: TimelineEvent[]; truncated: boolean } {
  const out: TimelineEvent[] = [];
  let used = 0;
  for (let i = 0; i < events.length; i++) {
    let ev = events[i]!;
    let cost = estTokens(ev.text);
    if (used + cost > tokenBudget && ev.type === 'call') {
      const at = ev.text.indexOf(TRANSCRIPT_MARK);
      if (at > 0) {
        ev = { ...ev, text: ev.text.slice(0, at) };
        cost = estTokens(ev.text);
      }
    }
    if (used + cost > tokenBudget) return { events: out, truncated: true };
    out.push(ev);
    used += cost;
  }
  return { events: out, truncated: false };
}

type Row = Record<string, unknown>;

function inList(col: SQL, ids: string[]): SQL {
  if (ids.length === 0) return sql`FALSE`;
  return sql`${col} IN (${sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )})`;
}

const iso = (v: unknown): string => new Date(v as string | Date).toISOString();
const str = (v: unknown): string => (v == null ? '' : String(v));

export async function buildContext(
  tenantId: string,
  target: ContextTarget,
  opts: { tokenBudget?: number } = {},
): Promise<{ events: TimelineEvent[]; truncated: boolean }> {
  const budget = opts.tokenBudget ?? DEFAULT_TOKEN_BUDGET;

  const events = await tenantTransaction(async (tx) => {
    const q = async (query: SQL): Promise<Row[]> => (await tx.execute(query)) as unknown as Row[];
    const out: TimelineEvent[] = [];

    if (target.type === 'prospect') {
      const rows = await q(sql`
        SELECT id, company_name, industry, size_band, city, state, stage, source_tag, notes,
               contact_designation, created_at
        FROM prospects
        WHERE tenant_id = ${tenantId}::uuid AND id = ${target.id}::uuid AND deleted_at IS NULL`);
      const p = rows[0];
      if (!p) return out;
      const facts = [
        `Prospect ${str(p.company_name)}`,
        p.industry ? `industry ${str(p.industry)}` : '',
        p.size_band ? `size ${str(p.size_band)}` : '',
        [p.city, p.state].filter(Boolean).join(', '),
        `stage ${str(p.stage)}`,
        `source ${str(p.source_tag)}`,
      ].filter(Boolean);
      out.push({
        eventId: `prospect:${str(p.id)}`,
        type: 'prospect',
        at: iso(p.created_at),
        text: `${facts.join('; ')}.${p.notes ? ` Notes: ${cap(str(p.notes), BODY_CAP)}` : ''}`,
      });
      const hist = await q(sql`
        SELECT id, from_stage, to_stage, changed_at
        FROM prospect_stage_history
        WHERE tenant_id = ${tenantId}::uuid AND prospect_id = ${target.id}::uuid
        ORDER BY changed_at DESC LIMIT ${PER_SOURCE_LIMIT}`);
      for (const h of hist) {
        out.push({
          eventId: `stage_change:${str(h.id)}`,
          type: 'stage_change',
          at: iso(h.changed_at),
          text: h.from_stage ? `Prospect stage ${str(h.from_stage)} -> ${str(h.to_stage)}` : `Prospect entered stage ${str(h.to_stage)}`,
        });
      }
      return out;
    }

    // Resolve the deals in scope.
    let deals: Row[];
    const dealCols = sql`id, name, description, stage, amount_minor, expected_close_date, closed_at, lost_reason, created_at`;
    if (target.type === 'deal') {
      deals = await q(sql`SELECT ${dealCols} FROM deals
        WHERE tenant_id = ${tenantId}::uuid AND id = ${target.id}::uuid AND deleted_at IS NULL`);
    } else if (target.type === 'company') {
      deals = await q(sql`SELECT ${dealCols} FROM deals
        WHERE tenant_id = ${tenantId}::uuid AND company_id = ${target.id}::uuid AND deleted_at IS NULL
        ORDER BY (closed_at IS NULL) DESC, created_at DESC LIMIT ${MAX_DEALS}`);
    } else {
      deals = await q(sql`SELECT ${dealCols} FROM deals
        WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL
          AND (contact_id = ${target.id}::uuid
               OR id IN (SELECT deal_id FROM deal_contacts
                         WHERE tenant_id = ${tenantId}::uuid AND contact_id = ${target.id}::uuid))
        ORDER BY (closed_at IS NULL) DESC, created_at DESC LIMIT ${MAX_DEALS}`);
    }
    if (target.type === 'deal' && deals.length === 0) return out;

    const dealIds = deals.map((d) => str(d.id));
    const dealName = new Map(deals.map((d) => [str(d.id), str(d.name)]));
    const multi = dealIds.length > 1;
    const tag = (dealId: unknown) => (multi && dealName.has(str(dealId)) ? `[Deal ${dealName.get(str(dealId))}] ` : '');

    // Entity links for notes / emails / tasks / meetings.
    const companyIds = target.type === 'company' ? [target.id] : [];
    const contactIds = target.type === 'contact' ? [target.id] : [];
    const entityMatch = (typeCol: SQL, idCol: SQL): SQL =>
      sql`(${sql`(${typeCol} = 'deal' AND ${inList(idCol, dealIds)})`}
        OR ${sql`(${typeCol} = 'company' AND ${inList(idCol, companyIds)})`}
        OR ${sql`(${typeCol} = 'contact' AND ${inList(idCol, contactIds)})`})`;

    for (const d of deals) {
      const bits = [
        `Deal "${str(d.name)}" at stage ${str(d.stage)}`,
        `amount ${(Number(d.amount_minor) / 100).toFixed(2)}`,
        d.expected_close_date ? `expected close ${str(d.expected_close_date)}` : '',
        d.closed_at ? `closed ${iso(d.closed_at).slice(0, 10)}` : '',
        d.lost_reason ? `lost reason: ${cap(str(d.lost_reason), 300)}` : '',
      ].filter(Boolean);
      out.push({
        eventId: `deal:${str(d.id)}`,
        type: 'deal',
        at: iso(d.created_at),
        text: `${bits.join('; ')}.${d.description ? ` ${cap(str(d.description), BODY_CAP)}` : ''}`,
      });
    }

    if (dealIds.length > 0) {
      for (const h of await q(sql`
        SELECT id, deal_id, stage, entered_at FROM deal_stage_history
        WHERE tenant_id = ${tenantId}::uuid AND ${inList(sql`deal_id`, dealIds)}
        ORDER BY entered_at DESC LIMIT ${PER_SOURCE_LIMIT}`)) {
        out.push({
          eventId: `stage_change:${str(h.id)}`,
          type: 'stage_change',
          at: iso(h.entered_at),
          text: `${tag(h.deal_id)}Moved to stage ${str(h.stage)}`,
        });
      }
      for (const qu of await q(sql`
        SELECT id, deal_id, quote_number, revision, status, total_minor, currency, sent_at, reply_note, created_at
        FROM quotes
        WHERE tenant_id = ${tenantId}::uuid AND ${inList(sql`deal_id`, dealIds)}
        ORDER BY created_at DESC LIMIT ${PER_SOURCE_LIMIT}`)) {
        out.push({
          eventId: `quote:${str(qu.id)}`,
          type: 'quote',
          at: iso(qu.sent_at ?? qu.created_at),
          text: `${tag(qu.deal_id)}Quote ${str(qu.quote_number)} rev ${str(qu.revision)} is ${str(qu.status)}; total ${(Number(qu.total_minor) / 100).toFixed(2)} ${str(qu.currency)}.${qu.reply_note ? ` Reply note: ${cap(str(qu.reply_note), 500)}` : ''}`,
        });
      }
    }

    // Calls: linked to a deal (lead_id) or, for a contact target, the contact.
    const callMatch = sql`(${inList(sql`lead_id`, dealIds)} OR ${inList(sql`contact_id`, contactIds)})`;
    for (const c of await q(sql`
      SELECT id, lead_id, direction, disposition, duration_sec, notes, transcript,
             ai_summary->>'summary' AS summary, coalesce(started_at, created_at) AS at
      FROM calls
      WHERE tenant_id = ${tenantId}::uuid AND ${callMatch}
      ORDER BY coalesce(started_at, created_at) DESC LIMIT ${PER_SOURCE_LIMIT}`)) {
      const head = `${tag(c.lead_id)}${str(c.direction)} call${c.disposition ? ` (${str(c.disposition)})` : ''}${c.duration_sec ? `, ${str(c.duration_sec)}s` : ''}`;
      const summary = cap(str(c.summary), BODY_CAP);
      const transcript = str(c.transcript).trim();
      let text: string;
      if (summary) {
        text = `${head}. Summary: ${summary}${transcript ? `${TRANSCRIPT_MARK}${transcript.slice(0, TRANSCRIPT_CAP)}` : ''}`;
      } else if (transcript) {
        text = `${head}. Transcript: ${transcript.slice(0, TRANSCRIPT_FALLBACK)}`;
      } else {
        text = `${head}.${c.notes ? ` Notes: ${cap(str(c.notes), BODY_CAP)}` : ''}`;
      }
      out.push({ eventId: `call:${str(c.id)}`, type: 'call', at: iso(c.at), text });
    }

    for (const e of await q(sql`
      SELECT id, direction, subject, text_body, entity_type, entity_id, coalesce(sent_at, created_at) AS at
      FROM email_messages
      WHERE tenant_id = ${tenantId}::uuid AND ${entityMatch(sql`entity_type`, sql`entity_id`)}
      ORDER BY coalesce(sent_at, created_at) DESC LIMIT ${PER_SOURCE_LIMIT}`)) {
      out.push({
        eventId: `email:${str(e.id)}`,
        type: 'email',
        at: iso(e.at),
        text: `${tag(e.entity_type === 'deal' ? e.entity_id : null)}${str(e.direction)} email "${str(e.subject)}": ${cap(str(e.text_body), BODY_CAP)}`,
      });
    }

    for (const n of await q(sql`
      SELECT id, body, entity_type, entity_id, created_at FROM notes
      WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL
        AND ${entityMatch(sql`entity_type`, sql`entity_id`)}
      ORDER BY created_at DESC LIMIT ${PER_SOURCE_LIMIT}`)) {
      out.push({
        eventId: `note:${str(n.id)}`,
        type: 'note',
        at: iso(n.created_at),
        text: `${tag(n.entity_type === 'deal' ? n.entity_id : null)}Note: ${cap(str(n.body), BODY_CAP)}`,
      });
    }

    for (const t of await q(sql`
      SELECT id, title, description, status, priority, due_date, completed_at, entity_type, entity_id, created_at
      FROM tasks
      WHERE tenant_id = ${tenantId}::uuid AND deleted_at IS NULL
        AND ${entityMatch(sql`entity_type`, sql`entity_id`)}
      ORDER BY created_at DESC LIMIT ${PER_SOURCE_LIMIT}`)) {
      out.push({
        eventId: `task:${str(t.id)}`,
        type: 'task',
        at: iso(t.completed_at ?? t.created_at),
        text: `${tag(t.entity_type === 'deal' ? t.entity_id : null)}Task "${str(t.title)}" is ${str(t.status)} (${str(t.priority)} priority${t.due_date ? `, due ${str(t.due_date)}` : ''}).${t.description ? ` ${cap(str(t.description), 500)}` : ''}`,
      });
    }

    const meetingMatch = sql`(${inList(sql`m.deal_id`, dealIds)} OR ${inList(sql`m.company_id`, companyIds)} OR ${inList(sql`m.contact_id`, contactIds)})`;
    for (const m of await q(sql`
      SELECT m.id, m.deal_id, m.title, m.type, m.status, m.start_at, m.notes,
             o.id AS outcome_id, o.summary, o.mom_text, o.sentiment, o.created_at AS outcome_at
      FROM meetings m
      LEFT JOIN meeting_outcomes o ON o.meeting_id = m.id AND o.tenant_id = m.tenant_id
      WHERE m.tenant_id = ${tenantId}::uuid AND ${meetingMatch}
      ORDER BY m.start_at DESC LIMIT ${PER_SOURCE_LIMIT}`)) {
      out.push({
        eventId: `meeting:${str(m.id)}`,
        type: 'meeting',
        at: iso(m.start_at),
        text: `${tag(m.deal_id)}Meeting "${str(m.title)}" (${str(m.type)}, ${str(m.status)}).${m.notes ? ` Notes: ${cap(str(m.notes), 500)}` : ''}`,
      });
      if (m.outcome_id) {
        const body = cap(str(m.summary) || str(m.mom_text), BODY_CAP);
        out.push({
          eventId: `meeting_outcome:${str(m.outcome_id)}`,
          type: 'meeting_outcome',
          at: iso(m.outcome_at),
          text: `${tag(m.deal_id)}Outcome of meeting "${str(m.title)}"${m.sentiment ? ` (sentiment ${str(m.sentiment)})` : ''}: ${body}`,
        });
      }
    }

    return out;
  });

  events.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.eventId < b.eventId ? -1 : 1));
  return fitToBudget(events, budget);
}
