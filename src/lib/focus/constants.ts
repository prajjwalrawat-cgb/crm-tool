/**
 * Today's Focus constants and error type. Pure and client-safe (no DB, no
 * `server-only`): the panel UI and the pure route helpers import these, and
 * service.ts / quotes.ts re-export them for existing callers.
 */

export type FocusErrorCode = 'forbidden' | 'not_found' | 'validation';

export class FocusError extends Error {
  readonly code: FocusErrorCode;
  constructor(code: FocusErrorCode, message: string) {
    super(message);
    this.name = 'FocusError';
    this.code = code;
  }
}

export const DISMISS_REASONS = ['not_relevant', 'already_handled', 'wrong_data', 'waiting_on_client'] as const;
export type DismissReason = (typeof DISMISS_REASONS)[number];
export const DISMISS_REASON_LABELS: Record<DismissReason, string> = {
  not_relevant: 'Not relevant',
  already_handled: 'Already handled',
  wrong_data: 'Wrong data',
  waiting_on_client: 'Waiting on client',
};

export const SNOOZE_DAYS = { '1d': 1, '3d': 3, '1w': 7 } as const;
export type SnoozeUntil = keyof typeof SNOOZE_DAYS;

export const NEXT_STEP_MAX = 200;
export const QUOTE_REPLY_NOTE_MAX = 500;
