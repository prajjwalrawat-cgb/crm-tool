import { withFocusActor } from '@/app/api/focus/_lib/actor';
import { markPanelShown } from '@/lib/focus/service';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/focus/shown → { first } (true only on the first show of the tenant-local day). */
export function POST(): Promise<Response> {
  return withFocusActor(async (actor) => ({ first: await markPanelShown(actor) }));
}
