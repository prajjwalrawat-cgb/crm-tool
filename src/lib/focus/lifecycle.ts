import type { UserReminder } from '@/db/schema/focus';

import type { FiredReminder } from './types';

const DAY_MS = 86_400_000;
const DONE_COMEBACK_DAYS = 3;

export type ExistingReminder = Pick<
  UserReminder,
  'id' | 'dealId' | 'type' | 'status' | 'snoozedUntil' | 'updatedAt' | 'resolvedAt' | 'createdAt'
> & { details?: Record<string, unknown> };

export type ReminderDiff = {
  create: FiredReminder[];
  resolve: string[];
  reopen: string[];
  updateDetails: Array<{ id: string; details: Record<string, unknown> }>;
};

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(',')}]`;
  if (v && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v ?? null);
}

export function diffReminders(
  existing: ExistingReminder[],
  fired: FiredReminder[],
  now: Date,
): ReminderDiff {
  const out: ReminderDiff = { create: [], resolve: [], reopen: [], updateDetails: [] };
  const key = (dealId: string, type: string) => `${dealId}|${type}`;

  const firedMap = new Map<string, FiredReminder>();
  for (const f of fired) {
    const k = key(f.dealId, f.type);
    if (!firedMap.has(k)) firedMap.set(k, f);
  }

  const byKey = new Map<string, ExistingReminder[]>();
  for (const e of existing) {
    const k = key(e.dealId, e.type);
    const list = byKey.get(k);
    if (list) list.push(e);
    else byKey.set(k, [e]);
  }

  const changed = (e: ExistingReminder, f: FiredReminder) =>
    e.details === undefined || stable(e.details) !== stable(f.details);

  for (const [k, rows] of byKey) {
    const f = firedMap.get(k);
    if (f) continue;
    // Condition cleared: close live and dismissed rows (ends the episode).
    for (const r of rows) {
      if (r.status === 'open' || r.status === 'snoozed' || r.status === 'dismissed') {
        out.resolve.push(r.id);
      }
    }
  }

  for (const [k, f] of firedMap) {
    const rows = byKey.get(k) ?? [];
    const open = rows.find((r) => r.status === 'open');
    const snoozed = rows.find((r) => r.status === 'snoozed');
    if (open) {
      if (changed(open, f)) out.updateDetails.push({ id: open.id, details: f.details });
      continue;
    }
    if (snoozed) {
      if (snoozed.snoozedUntil && snoozed.snoozedUntil.getTime() <= now.getTime()) {
        out.reopen.push(snoozed.id);
        if (changed(snoozed, f)) out.updateDetails.push({ id: snoozed.id, details: f.details });
      }
      continue;
    }
    if (rows.some((r) => r.status === 'dismissed')) continue;
    const lastDone = rows
      .filter((r) => r.status === 'done')
      .reduce<number | null>((m, r) => {
        const t = r.updatedAt.getTime();
        return m === null || t > m ? t : m;
      }, null);
    if (lastDone !== null && now.getTime() < lastDone + DONE_COMEBACK_DAYS * DAY_MS) continue;
    out.create.push({ dealId: f.dealId, type: f.type, details: f.details });
  }

  return out;
}
