import 'server-only';

import { sql, type SQL } from 'drizzle-orm';

import type { DbExecutor } from '@/lib/db-context';

/**
 * The shared "last real activity" helper (Today's Focus spec). Reusable by
 * Phase 2.
 *
 * Real activity on a deal:
 *   - activity_logs `call_logged`, `meeting_logged` (includes Field Meeting
 *     check-out), `email_sent`, `email_synced`, and the "Quote reply recorded"
 *     note (`automation_note` with metadata.kind = 'quote_reply_recorded');
 *     timed at metadata.occurredAt when it is a valid date/timestamp (a bare
 *     date = tenant-local noon), never later than the row's created_at;
 *   - completed tasks on the deal (completed_at);
 *   - notes on the deal (created_at);
 *   - checked-out Field Meetings on the deal (checked_out_at).
 * Field edits and stage changes are NOT activity.
 *
 * Inbound (client-side) signals, used for quote replies:
 *   - email_messages direction 'inbound' on the deal (Gmail sync);
 *   - calls direction 'inbound' with lead_id = the deal;
 *   - `meeting_logged` on the deal, and checked-out Field Meetings.
 */
export type DealActivity = { lastActivityAt: Date | null; lastInboundAt: Date | null };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `ids` as ONE bound array parameter (`$n::uuid[]` / `$n::text[]`), so any
 * number of ids costs a single bind parameter. Every id is validated first, so
 * the array literal can only ever hold canonical UUIDs.
 */
export function uuidArrayParam(ids: string[], as: 'uuid' | 'text' = 'uuid'): SQL {
  for (const id of ids) {
    if (!UUID_RE.test(id)) throw new Error(`not a uuid: ${JSON.stringify(id)}`);
  }
  const literal = `{${ids.join(',')}}`;
  return as === 'uuid' ? sql`${literal}::uuid[]` : sql`${literal}::text[]`;
}

const OCC = sql.raw(`(al.metadata->>'occurredAt')`);

/**
 * `metadata->>'occurredAt'` as timestamptz, or NULL when it is missing or not
 * a valid ISO date/timestamp. Nested CASEs guarantee the cast only runs on a
 * string that cannot fail it: the regex bounds every field, and the date part
 * is round-tripped through overflow-safe arithmetic (catches 2026-02-30).
 *
 * A date-only value ('YYYY-MM-DD', what the deal page and Ask Mira write) is
 * read as tenant-local noon; a timestamp without an offset as tenant-local
 * time; a timestamp with Z / an offset as given.
 */
function occurredAt(tz: string): SQL {
  return sql`
  CASE WHEN ${OCC} ~ ${sql.raw(
    `'^[12][0-9]{3}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])([T ]([01][0-9]|2[0-3]):[0-5][0-9](:[0-5][0-9]([.][0-9]{1,6})?)?(Z|[+-](0[0-9]|1[0-4])(:?[0-5][0-9])?)?)?$'`,
  )}
  THEN CASE WHEN to_char(
      (substr(${OCC}, 1, 8) || '01')::date + (substr(${OCC}, 9, 2)::int - 1),
      'YYYY-MM-DD') = substr(${OCC}, 1, 10)
    THEN CASE
      WHEN length(${OCC}) = 10 THEN ((${OCC})::date + time '12:00') AT TIME ZONE ${tz}
      WHEN substr(${OCC}, 11) ~ '(Z|[+-][0-9]{2}(:?[0-9]{2})?)$' THEN (${OCC})::timestamptz
      ELSE (${OCC})::timestamp AT TIME ZONE ${tz}
    END END
  END`;
}

const toDate = (v: Date | string | null): Date | null => (v === null ? null : v instanceof Date ? v : new Date(v));

/** Batched: one query for all `dealIds`. Deals with no rows are absent from the map. */
export async function loadActivity(
  tx: DbExecutor,
  tenantId: string,
  dealIds: string[],
  /** Tenant timezone: date-only / offset-less occurredAt values are tenant-local. */
  tz: string,
): Promise<Map<string, DealActivity>> {
  const out = new Map<string, DealActivity>();
  if (dealIds.length === 0) return out;
  const ids = uuidArrayParam(dealIds);
  const textIds = uuidArrayParam(dealIds, 'text');

  const rows = (await tx.execute(sql`
    WITH src AS (
      SELECT al.entity_id AS deal_id,
             LEAST(COALESCE(${occurredAt(tz)}, al.created_at), al.created_at) AS at,
             (al.action = 'meeting_logged') AS inbound,
             true AS real
      FROM activity_logs al
      WHERE al.tenant_id = ${tenantId}::uuid
        AND al.entity_type = 'deal'
        AND al.entity_id = ANY(${textIds})
        AND (al.action IN ('call_logged', 'meeting_logged', 'email_sent', 'email_synced')
             OR (al.action = 'automation_note' AND al.metadata->>'kind' = 'quote_reply_recorded'))
      UNION ALL
      SELECT t.entity_id::text, t.completed_at, false, true
      FROM tasks t
      WHERE t.tenant_id = ${tenantId}::uuid AND t.entity_type = 'deal' AND t.entity_id = ANY(${ids})
        AND t.status = 'completed' AND t.completed_at IS NOT NULL AND t.deleted_at IS NULL
      UNION ALL
      SELECT n.entity_id::text, n.created_at, false, true
      FROM notes n
      WHERE n.tenant_id = ${tenantId}::uuid AND n.entity_type = 'deal' AND n.entity_id = ANY(${ids})
        AND n.deleted_at IS NULL
      UNION ALL
      SELECT m.deal_id::text, m.checked_out_at, true, true
      FROM meetings m
      WHERE m.tenant_id = ${tenantId}::uuid AND m.deal_id = ANY(${ids}) AND m.checked_out_at IS NOT NULL
      UNION ALL
      SELECT e.entity_id::text, COALESCE(e.sent_at, e.created_at), true, false
      FROM email_messages e
      WHERE e.tenant_id = ${tenantId}::uuid AND e.entity_type = 'deal' AND e.entity_id = ANY(${ids})
        AND e.direction = 'inbound'
      UNION ALL
      SELECT c.lead_id::text, COALESCE(c.started_at, c.created_at), true, false
      FROM calls c
      WHERE c.tenant_id = ${tenantId}::uuid AND c.lead_id = ANY(${ids}) AND c.direction = 'inbound'
    )
    SELECT deal_id,
           max(at) FILTER (WHERE real) AS last_activity_at,
           max(at) FILTER (WHERE inbound) AS last_inbound_at
    FROM src
    GROUP BY deal_id
  `)) as unknown as Array<{
    deal_id: string;
    last_activity_at: Date | string | null;
    last_inbound_at: Date | string | null;
  }>;

  for (const r of rows) {
    out.set(r.deal_id, { lastActivityAt: toDate(r.last_activity_at), lastInboundAt: toDate(r.last_inbound_at) });
  }
  return out;
}
