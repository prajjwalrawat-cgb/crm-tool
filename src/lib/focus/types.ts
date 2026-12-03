import type { ReminderStatus, ReminderType } from '@/db/schema/enums';

export type { ReminderStatus, ReminderType };

/** camelCase of the reminder_settings row. */
export type FocusSettings = {
  includeLeads: boolean;
  warmStages: string[];
  warmProbMin: number;
  warmProbMax: number;
  warmStaleDays: number;
  closingSoonDays: number;
  quoteUnansweredDays: number;
  noNextStepGraceDays: number;
  digestTime: string;
  digestEnabled: boolean;
  managerRollupEnabled: boolean;
  quietStart: string | null;
  quietEnd: string | null;
  channels: string[];
};

export const FOCUS_DEFAULTS: FocusSettings = {
  includeLeads: false,
  warmStages: ['proposal', 'negotiation'],
  warmProbMin: 40,
  warmProbMax: 80,
  warmStaleDays: 7,
  closingSoonDays: 7,
  quoteUnansweredDays: 5,
  noNextStepGraceDays: 2,
  digestTime: '08:30',
  digestEnabled: true,
  managerRollupEnabled: true,
  quietStart: null,
  quietEnd: null,
  channels: ['in_app', 'email'],
};

/** Urgency order, most urgent first. */
export const TYPE_ORDER: ReminderType[] = [
  'overdue_followup',
  'closing_soon',
  'warm_stale',
  'quote_unanswered',
  'no_next_step',
];

export type DealFacts = {
  dealId: string;
  ownerId: string;
  stage: string;
  probability: number | null;
  stageDefaultProbability: number;
  amountMinor: number | null;
  currency: string | null;
  createdAt: Date;
  /** YYYY-MM-DD */
  expectedCloseDate: string | null;
  lastActivityAt: Date | null;
  openTasks: Array<{ id: string; title: string; dueDate: string | null }>;
  hasUpcomingMeeting: boolean;
  latestQuote: {
    id: string;
    status: string;
    sentAt: Date | null;
    replyRecordedAt: Date | null;
    /** inbound email/call/meeting since sentAt */
    inboundSince: boolean;
  } | null;
};

export type FiredReminder = {
  dealId: string;
  type: ReminderType;
  details: Record<string, unknown>;
};
