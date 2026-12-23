import { TYPE_ORDER, type ReminderType } from './types';

export type DealSummary = {
  dealId: string;
  name: string;
  companyName: string | null;
  amountMinor: number | null;
  currency: string | null;
  stage: string;
  ownerId: string;
  ownerName?: string;
  lastActivityDays: number | null;
  nextStep: string | null;
};

export type DealRow = {
  dealId: string;
  name: string;
  companyName: string | null;
  amountMinor: number | null;
  currency: string | null;
  stage: string;
  ownerId: string;
  ownerName?: string;
  reasons: Array<{ type: ReminderType; text: string; details: Record<string, unknown> }>;
  topType: ReminderType;
  lastActivityDays: number | null;
  nextStep: string | null;
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
const num = (v: unknown) => (typeof v === 'number' ? v : Number(v ?? 0));

export function reasonText(type: ReminderType, details: Record<string, unknown>): string {
  switch (type) {
    case 'hot_reply': {
      const label = details.label === 'meeting_request' ? 'asked for a meeting' : 'interested';
      const at = typeof details.at === 'string' ? Date.parse(details.at) : NaN;
      const days = Number.isFinite(at) ? Math.max(0, Math.floor((Date.now() - at) / 86_400_000)) : null;
      return days === null ? `Replied: ${label}` : `Replied ${days === 0 ? 'today' : `${days}d ago`}: ${label}`;
    }
    case 'overdue_followup':
      return `Task "${String(details.title ?? '')}" overdue by ${plural(num(details.daysOverdue), 'day')}`;
    case 'closing_soon': {
      const n = num(details.daysUntil);
      if (n === 0) return 'Close date today';
      if (n > 0) return `Close date in ${plural(n, 'day')}`;
      return `Close date passed ${plural(-n, 'day')} ago`;
    }
    case 'warm_stale':
      return details.daysSinceActivity == null
        ? 'No activity yet'
        : `No activity for ${plural(num(details.daysSinceActivity), 'day')}`;
    case 'quote_unanswered':
      return `No reply recorded since the quote was sent ${plural(num(details.daysWaiting), 'day')} ago`;
    case 'no_next_step':
      return 'No next step planned';
  }
}

export function toDealRows(
  reminders: Array<{
    dealId: string;
    type: ReminderType;
    details: Record<string, unknown>;
    status: string;
  }>,
  deals: Map<string, DealSummary>,
): DealRow[] {
  const byDeal = new Map<string, typeof reminders>();
  for (const r of reminders) {
    if (r.status !== 'open' || !deals.has(r.dealId)) continue;
    const list = byDeal.get(r.dealId);
    if (list) list.push(r);
    else byDeal.set(r.dealId, [r]);
  }

  const rows: DealRow[] = [];
  for (const [dealId, list] of byDeal) {
    const d = deals.get(dealId)!;
    const sorted = [...list].sort(
      (a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type),
    );
    rows.push({
      dealId,
      name: d.name,
      companyName: d.companyName,
      amountMinor: d.amountMinor,
      currency: d.currency,
      stage: d.stage,
      ownerId: d.ownerId,
      ownerName: d.ownerName,
      reasons: sorted.map((r) => ({
        type: r.type,
        text: reasonText(r.type, r.details),
        details: r.details,
      })),
      topType: sorted[0].type,
      lastActivityDays: d.lastActivityDays,
      nextStep: d.nextStep,
    });
  }

  const cmp = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  // Deterministic: urgency, value desc, then deal name, then id.
  return rows.sort(
    (a, b) =>
      TYPE_ORDER.indexOf(a.topType) - TYPE_ORDER.indexOf(b.topType) ||
      (b.amountMinor ?? 0) - (a.amountMinor ?? 0) ||
      cmp(a.name, b.name) ||
      cmp(a.dealId, b.dealId),
  );
}
