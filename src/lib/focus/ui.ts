/**
 * Pure, client-safe helpers for the Today's Focus panel, header button and
 * Sales-home card. No DB, no `server-only`; self-tested in selftest-focus.
 */

import { addDays, localDay } from '@/lib/reports/manager/time';

import type { DealRow } from './rows';
import { SNOOZE_DAYS, type SnoozeUntil } from './constants';
import { TYPE_ORDER, type ReminderType } from './types';

export const SNOOZE_LABELS: Record<SnoozeUntil, string> = { '1d': '1 day', '3d': '3 days', '1w': '1 week' };
export const SNOOZE_OPTIONS = (Object.keys(SNOOZE_DAYS) as SnoozeUntil[]).map((until) => ({
  until,
  label: SNOOZE_LABELS[until],
}));

/** Short per-type label (Sales-home card counts, team summaries). */
export const REASON_TYPE_LABELS: Record<ReminderType, string> = {
  hot_reply: 'Hot reply',
  overdue_followup: 'Overdue follow-up',
  closing_soon: 'Closing soon',
  warm_stale: 'Gone quiet',
  quote_unanswered: 'Quote awaiting reply',
  no_next_step: 'No next step',
};

/** Set next step date input: min = tenant-local today, default = tomorrow. */
export function nextStepDateBounds(now: Date, tz: string): { min: string; defaultDate: string } {
  const today = localDay(now, tz);
  return { min: today, defaultDate: addDays(today, 1) };
}

/** Tenant-local today (Log call date default / max). */
export const tenantToday = (now: Date, tz: string): string => localDay(now, tz);

/** 'HH:MM' (24h) in the tenant timezone, or null for a missing / bad value. */
export function formatHm(at: Date | string | null | undefined, tz: string): string | null {
  if (at === null || at === undefined) return null;
  const d = at instanceof Date ? at : new Date(at);
  if (Number.isNaN(d.getTime())) return null;
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: tz,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(d);
    const h = parts.find((p) => p.type === 'hour')?.value ?? '00';
    const m = parts.find((p) => p.type === 'minute')?.value ?? '00';
    return `${h}:${m}`;
  } catch {
    return null;
  }
}

export function lastActivityLabel(days: number | null): string {
  if (days === null) return 'No activity yet';
  if (days <= 0) return 'Last activity: today';
  return `Last activity: ${days} ${days === 1 ? 'day' : 'days'} ago`;
}

export function nextStepLabel(step: string | null): string {
  return step && step.trim() ? `Next step: ${step.trim()}` : 'No next step';
}

/** Rows per top (most urgent) reason type, in urgency order, zero counts left out. */
export function countByTopType(rows: Pick<DealRow, 'topType'>[]): Array<{ type: ReminderType; count: number }> {
  const n = new Map<ReminderType, number>();
  for (const r of rows) n.set(r.topType, (n.get(r.topType) ?? 0) + 1);
  return TYPE_ORDER.filter((t) => (n.get(t) ?? 0) > 0).map((t) => ({ type: t, count: n.get(t)! }));
}

/** The quote id on a row's quote_unanswered reason (for "Client replied"), else null. */
export function quoteIdOf(row: Pick<DealRow, 'reasons'>): string | null {
  const r = row.reasons.find((x) => x.type === 'quote_unanswered');
  const id = r?.details?.id;
  return typeof id === 'string' && id ? id : null;
}

/** Header badge text: hidden at 0, capped at 99+. */
export function badgeText(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count > 99 ? '99+' : String(Math.floor(count));
}
