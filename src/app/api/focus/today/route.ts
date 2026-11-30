import { type NextRequest } from 'next/server';

import { withFocusActor } from '@/app/api/focus/_lib/actor';
import { parseView } from '@/app/api/focus/_lib/http';
import { listToday } from '@/lib/focus/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/focus/today?view=mine|team → FocusList (dates ISO). 'mine'
 * refreshes the caller first (throttled); 'team' is owner/admin/manager only
 * (403 otherwise) and read-only.
 */
export function GET(req: NextRequest): Promise<Response> {
  return withFocusActor((actor) => listToday(actor, parseView(req.nextUrl.searchParams)));
}
