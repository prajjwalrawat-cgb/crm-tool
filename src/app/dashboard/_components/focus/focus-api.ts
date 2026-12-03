/**
 * Browser-side caller for /api/focus/*. Never throws: a dropped connection
 * comes back as `{ ok: false, offline: true }` so the panel can offer a retry.
 */

import type { DealRow } from '@/lib/focus/rows';

/** FocusList over JSON (dates as ISO strings). */
export type FocusListDto = {
  rows: DealRow[];
  count: number;
  refreshedAt: string | null;
  perRepRefreshedAt?: Record<string, string | null>;
};

export type FocusApiError = { ok: false; status: number; offline: boolean; error: string; code?: string };
export type FocusApiResult<T> = { ok: true; data: T } | FocusApiError;

const OFFLINE = 'No connection. Check your network and try again.';

export async function focusApi<T = unknown>(
  path: string,
  init: { method?: 'POST' | 'GET'; body?: unknown } = {},
): Promise<FocusApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(`/api/focus${path}`, {
      method: init.method ?? 'POST',
      headers: init.body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
      cache: 'no-store',
    });
  } catch {
    return { ok: false, status: 0, offline: true, error: OFFLINE };
  }
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // Non-JSON (proxy error page, redirect to sign-in, etc.)
  }
  if (res.ok) return { ok: true, data: json as T };
  return {
    ok: false,
    status: res.status,
    offline: false,
    error:
      typeof json.error === 'string'
        ? json.error
        : res.status >= 500
          ? 'Something went wrong. Try again.'
          : `Request failed (${res.status}).`,
    code: typeof json.code === 'string' ? json.code : undefined,
  };
}

/* ------------------------------------------------------------------ */
/* Window events: the Sales-home card opens the panel and hears counts */
/* ------------------------------------------------------------------ */

export const FOCUS_OPEN_EVENT = 'crm:focus-open';
export const FOCUS_UPDATED_EVENT = 'crm:focus-updated';

export type FocusUpdatedDetail = { rows: Array<Pick<DealRow, 'topType'>>; count: number };

export function openFocusPanel(): void {
  window.dispatchEvent(new CustomEvent(FOCUS_OPEN_EVENT));
}

export function announceFocusUpdate(detail: FocusUpdatedDetail): void {
  window.dispatchEvent(new CustomEvent<FocusUpdatedDetail>(FOCUS_UPDATED_EVENT, { detail }));
}
