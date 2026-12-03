import { z, ZodError } from 'zod';

import {
  DISMISS_REASONS,
  FocusError,
  NEXT_STEP_MAX,
  QUOTE_REPLY_NOTE_MAX,
  SNOOZE_DAYS,
  type FocusErrorCode,
  type SnoozeUntil,
} from '@/lib/focus/constants';

/**
 * Pure HTTP helpers for the focus routes: error mapping and body parsing.
 * No auth / DB imports so they can be self-tested without a session.
 */

export const NO_STORE = { 'Cache-Control': 'no-store' } as const;

export const jsonResponse = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: NO_STORE });

export const errorBody = (message: string, status: number): Response => jsonResponse({ error: message }, status);

export const FOCUS_ERROR_STATUS: Record<FocusErrorCode, number> = {
  forbidden: 403,
  not_found: 404,
  validation: 400,
};

let reportUnexpected: (err: unknown) => void = () => {};
export function setFocusErrorReporter(fn: (err: unknown) => void): void {
  reportUnexpected = fn;
}

export function focusErrorResponse(err: unknown): Response {
  if (err instanceof FocusError) {
    return jsonResponse({ error: err.message, code: err.code }, FOCUS_ERROR_STATUS[err.code] ?? 400);
  }
  if (err instanceof ZodError) {
    return jsonResponse(
      {
        error: 'Some fields are invalid.',
        code: 'validation',
        issues: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      },
      400,
    );
  }
  reportUnexpected(err);
  return jsonResponse({ error: 'Something went wrong.' }, 500);
}

const snoozeKeys = Object.keys(SNOOZE_DAYS) as [SnoozeUntil, ...SnoozeUntil[]];

const actionSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('snooze'), until: z.enum(snoozeKeys) }),
  z.object({ kind: z.literal('done') }),
  z.object({ kind: z.literal('dismiss'), reason: z.enum(DISMISS_REASONS) }),
]);
const nextStepSchema = z.object({
  text: z.string().max(NEXT_STEP_MAX * 4),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'dueDate must be YYYY-MM-DD'),
});
const replySchema = z.object({ note: z.string().max(QUOTE_REPLY_NOTE_MAX * 4).optional() });

export const parseActionBody = (json: unknown) => actionSchema.parse(json);
// Length limits are enforced (with friendly copy) by the service; zod only bounds the payload.
export const parseNextStepBody = (json: unknown) => nextStepSchema.parse(json);
export const parseReplyBody = (json: unknown) => replySchema.parse(json ?? {});

/** ?view=mine|team; anything else (or missing) is 'mine'. */
export function parseView(q: URLSearchParams): 'mine' | 'team' {
  return q.get('view') === 'team' ? 'team' : 'mine';
}

/** Reads a JSON body; empty body is `{}`; malformed is a validation error. */
export async function readJson(req: Request): Promise<unknown> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new FocusError('validation', 'Send a JSON body.');
  }
}
