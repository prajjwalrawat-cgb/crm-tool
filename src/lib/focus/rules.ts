import type { DealFacts, FocusSettings, ReminderType } from './types';

const DAY_MS = 86_400_000;

function utcDay(ymd: string): number {
  const [y, m, d] = ymd.split('-').map(Number);
  return Date.UTC(y, m - 1, d);
}

/** Whole days from a to b (YYYY-MM-DD strings); positive when b is later. */
export function dayDiff(a: string, b: string): number {
  return Math.round((utcDay(b) - utcDay(a)) / DAY_MS);
}

export function isWarm(d: DealFacts, s: FocusSettings): boolean {
  if (s.warmStages.includes(d.stage)) return true;
  const p = d.probability ?? d.stageDefaultProbability;
  return p >= s.warmProbMin && p < s.warmProbMax;
}

export function evaluateDeal(
  d: DealFacts,
  s: FocusSettings,
  today: string,
  now: Date,
): Array<{ type: ReminderType; details: Record<string, unknown> }> {
  const out: Array<{ type: ReminderType; details: Record<string, unknown> }> = [];
  const nowMs = now.getTime();

  // overdue_followup: most overdue open task
  const overdue = d.openTasks
    .filter((t) => t.dueDate !== null && t.dueDate < today)
    .sort((a, b) => (a.dueDate! < b.dueDate! ? -1 : 1))[0];
  if (overdue) {
    out.push({
      type: 'overdue_followup',
      details: {
        id: overdue.id,
        title: overdue.title,
        dueDate: overdue.dueDate,
        daysOverdue: dayDiff(overdue.dueDate!, today),
      },
    });
  }

  // closing_soon
  if (d.expectedCloseDate) {
    const daysUntil = dayDiff(today, d.expectedCloseDate);
    if (daysUntil <= s.closingSoonDays) {
      out.push({
        type: 'closing_soon',
        details: { closeDate: d.expectedCloseDate, daysUntil },
      });
    }
  }

  // warm_stale
  if (isWarm(d, s)) {
    if (d.lastActivityAt) {
      const days = Math.floor((nowMs - d.lastActivityAt.getTime()) / DAY_MS);
      if (days >= s.warmStaleDays) {
        out.push({ type: 'warm_stale', details: { daysSinceActivity: days } });
      }
    } else if (nowMs - d.createdAt.getTime() > s.warmStaleDays * DAY_MS) {
      out.push({ type: 'warm_stale', details: { daysSinceActivity: null } });
    }
  }

  // quote_unanswered
  const q = d.latestQuote;
  if (q && q.status === 'sent' && q.sentAt) {
    const answered =
      q.inboundSince ||
      (q.replyRecordedAt !== null && q.replyRecordedAt.getTime() >= q.sentAt.getTime());
    const daysWaiting = Math.floor((nowMs - q.sentAt.getTime()) / DAY_MS);
    if (!answered && daysWaiting >= s.quoteUnansweredDays) {
      out.push({
        type: 'quote_unanswered',
        details: { id: q.id, sentAt: q.sentAt.toISOString(), daysWaiting },
      });
    }
  }

  // no_next_step
  const hasNext = d.openTasks.some((t) => t.dueDate !== null && t.dueDate >= today);
  if (
    !hasNext &&
    !d.hasUpcomingMeeting &&
    d.createdAt.getTime() < nowMs - s.noNextStepGraceDays * DAY_MS
  ) {
    out.push({ type: 'no_next_step', details: {} });
  }

  // hot_reply: most urgent, always first
  if (d.hotReply) {
    out.unshift({
      type: 'hot_reply',
      details: { emailId: d.hotReply.emailId, label: d.hotReply.label, at: d.hotReply.at.toISOString() },
    });
  }

  return out;
}
