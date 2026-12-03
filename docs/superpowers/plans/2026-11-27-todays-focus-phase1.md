# Today's Focus — Phase 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give each rep a per-deal daily reminder list (5 rule types) with a first-visit-of-the-day panel, header count,
snooze/done/dismiss, inline actions, morning email, manager team view and rollup email.

**Architecture:** Pure rule + lifecycle functions in `src/lib/focus/` (no DB); a generation layer that batch-loads one
scope's data, runs the rules and applies a lifecycle diff to `user_reminders` in one write transaction; a tenant-local
morning cron plus a throttled per-user refresh on read; thin API routes and server actions over a service layer.

**Tech Stack:** Next.js 16 (read `node_modules/next/dist/docs/` before routes/pages/actions), Drizzle 0.45 + postgres-js,
Inngest 4, zod 4, Tailwind. Tests: `scripts/selftest-*.ts` with tsx.

**Spec:** `docs/superpowers/specs/2026-11-27-todays-focus-phase1-design.md` (read ALL of it incl. the appended sections
"Builder-check resolutions", "Panel layout — one row per deal", "Quote replies without Gmail sync"). Source prompt:
`docs/todays-focus/source-spec.md`.

## Global Constraints

- Tenant isolation: every new table has `tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE` + RLS
  ENABLE/FORCE + 4 policies + GRANT to app_user (copy the DO-loop from `drizzle/0081_field_meetings.sql`); every query
  runs in `tenantTransaction` inside tenant/system context and filters `tenant_id` explicitly.
- Never open a second `tenantTransaction` (or `getOrgSettings`/`scopeUsers`, which open their own) while a tx callback
  runs — compute scope/settings first (pool max 10 deadlock lesson).
- "Today" is the tenant-local date: tz from `getTenantTz(tenantId)` (`src/lib/reports/manager/rollup.ts`), dates via
  `localDay`, `addDays`, `dayStartUtc` (`src/lib/reports/manager/time.ts`). Never DB `CURRENT_DATE` in new code.
- Defaults (verbatim): include_leads false; warm_stages {proposal,negotiation}; warm_prob_min 40, warm_prob_max 80
  (min inclusive, max exclusive); warm_stale_days 7; closing_soon_days 7; quote_unanswered_days 5;
  no_next_step_grace_days 2; digest_time '08:30'; done reappears after 3 days; refresh throttle 5 minutes; snooze
  options 1d / 3d / 1w; dismiss reasons: Not relevant, Already handled, Wrong data, Waiting on client.
- Type order (most urgent first): overdue_followup, closing_soon, warm_stale, quote_unanswered, no_next_step.
- Eligible deals: stage in qualified/proposal/negotiation (+ lead when include_leads), not deleted, owner has an active
  membership in the tenant. `hold`, won, lost never.
- Real activity = activity_logs `call_logged`, `meeting_logged`, `email_sent`, `email_synced`, automation_note with
  metadata.kind 'quote_reply_recorded'; completed tasks on the deal; notes on the deal. Use `metadata.occurredAt` when
  present. Field edits / stage changes are NOT activity.
- Migration: `drizzle/0083_todays_focus.sql` + `scripts/apply-0083.ts` (copy apply-0082) + append to `build` chain.
- Inngest: new cron `focus-daily` `*/30 * * * *`; DB-only work for all tenants in one `step.run` via `eachTenant`;
  emails in a step per tenant; add to `scripts/selftest-inngest-budget.ts`; register in workflows/index.ts AND
  src/app/api/inngest/route.ts.
- Tests: pure `scripts/selftest-focus.ts` (`pnpm selftest:focus`), DB `scripts/selftest-focus-db.ts`
  (`pnpm selftest:focus-db`, test DB `.env.local` 127.0.0.1:15434 only — never `.env`); both appended to `pnpm selftest`.
  Blank `ANTHROPIC_API_KEY` and `MAPS_API_KEY` in DB tests and the seed. Typecheck:
  `NODE_OPTIONS=--max-old-space-size=8192 pnpm tsc --noEmit -p .`.
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Tenant-local day boundaries:** a task due 2026-11-27 is overdue on 2026-11-28 IST from 00:00 IST (18:30 UTC on
   the 27th), not at UTC midnight. → Task 2 pure test `overdue uses tenant-local today` and Task 3 DB test.
2. **Deal with several reasons and one action:** snoozing a deal with 3 open reasons hides all 3; when the snooze ends
   only the reasons that still hold return. → Task 4 DB test `snooze per deal returns only still-true reasons`.
3. **Owner change mid-day:** reassigning a deal removes it from the old owner's list on their next refresh and adds it
   to the new owner's. → Task 3 DB test `owner change moves reminders`.
4. **Multi-currency team rollup:** value at risk sums tenant-currency deals only and counts others. → Task 5 test
   `rollup value at risk tenant currency only`.
5. **A new quote revision after "Client replied":** sending revision 2 starts a new wait; the old reply doesn't silence
   it. → Task 2 pure test `quote reply applies only to its own sent quote`.

---

### Task 1: Migration 0083 + Drizzle schema

**Files:** Create `drizzle/0083_todays_focus.sql`, `scripts/apply-0083.ts`, `src/db/schema/focus.ts`; modify
`src/db/schema/index.ts`, `src/db/schema/quotes.ts`, `package.json` (build chain).

**Interfaces — Produces:** tables `user_reminders`, `reminder_settings`, `focus_events`, `user_focus_state` (Drizzle
`userReminders`, `reminderSettings`, `focusEvents`, `userFocusState`; types `UserReminder`, `ReminderSettingsRow`);
enums `reminder_type` (overdue_followup, closing_soon, warm_stale, quote_unanswered, no_next_step), `reminder_status`
(open, snoozed, done, dismissed, resolved), `focus_event` (shown, opened, actioned, snoozed, dismissed, done); quotes
columns `reply_recorded_at timestamptz`, `reply_recorded_by text`, `reply_note text`.

- [ ] **Step 1:** Write SQL per the design's Data section: user_reminders (id uuid pk, tenant_id, user_id text,
  deal_id uuid FK deals ON DELETE CASCADE, type, due_at timestamptz, status default 'open', snoozed_until timestamptz,
  dismiss_reason text, details jsonb default '{}', created_at, updated_at, resolved_at); indexes (tenant_id, user_id,
  status), (tenant_id, deal_id); partial UNIQUE (tenant_id, user_id, deal_id, type) WHERE status IN
  ('open','snoozed'). reminder_settings (tenant_id PK + every field with the defaults above; `warm_stages text[]`,
  `digest_time time`, `digest_enabled bool true`, `manager_rollup_enabled bool true`, `quiet_start time`,
  `quiet_end time`, `channels text[] {in_app,email}`; CHECKs: warm_prob 0..100 and min<max, days 1..90, grace 0..30).
  focus_events (id, tenant_id, user_id, reminder_id uuid nullable FK ON DELETE SET NULL, deal_id uuid nullable, event,
  dismiss_reason, created_at; index (tenant_id, user_id, created_at)). user_focus_state (tenant_id, user_id text, PK
  both, panel_last_shown_on date, last_refreshed_at timestamptz). quotes: 3 columns ADD COLUMN IF NOT EXISTS. RLS loop
  over the 4 new tables. Idempotent throughout (guarded enums, IF NOT EXISTS, named constraints added only if missing).
- [ ] **Step 2:** Mirror in Drizzle.
- [ ] **Step 3:** Confirm `.env.local` has `:15434`; `pnpm tsx scripts/apply-0083.ts` twice → all ok / already exists.
- [ ] **Step 4:** RLS check as app_user (tenant A can't read/insert tenant B rows in all 4 tables); typecheck.
- [ ] **Step 5:** Commit `feat(focus): migration 0083 and schema`.

---

### Task 2: Pure core — rules, warmth, lifecycle, per-deal rows

**Files:** Create `src/lib/focus/types.ts`, `src/lib/focus/rules.ts`, `src/lib/focus/lifecycle.ts`,
`src/lib/focus/rows.ts`, `src/lib/focus/settings-schema.ts`, `scripts/selftest-focus.ts`; modify `package.json`.

**Interfaces — Produces:**
- `types.ts`: `ReminderType`, `ReminderStatus` (as enums above), `FocusSettings` (camelCase of reminder_settings),
  `FOCUS_DEFAULTS: FocusSettings`, `TYPE_ORDER: ReminderType[]`, `DealFacts = { dealId; ownerId; stage; probability:
  number|null; stageDefaultProbability: number; amountMinor: number|null; currency: string|null; createdAt: Date;
  expectedCloseDate: string|null /*YYYY-MM-DD*/; lastActivityAt: Date|null; openTasks: Array<{ id; title; dueDate:
  string|null }>; hasUpcomingMeeting: boolean; latestQuote: { id; status; sentAt: Date|null; replyRecordedAt:
  Date|null; inboundSince: boolean /* inbound email/call/meeting since sentAt */ } | null }`.
- `rules.ts`: `isWarm(d: DealFacts, s: FocusSettings): boolean`; `evaluateDeal(d: DealFacts, s: FocusSettings, today:
  string /*tenant-local YYYY-MM-DD*/, now: Date): Array<{ type: ReminderType; details: Record<string, unknown> }>`
  (details: task {id,title,dueDate,daysOverdue}, closeDate + daysUntil (negative = passed), daysSinceActivity,
  quote {id,sentAt,daysWaiting}).
- `lifecycle.ts`: `diffReminders(existing: Array<Pick<UserReminder,'id'|'dealId'|'type'|'status'|'snoozedUntil'|
  'updatedAt'|'resolvedAt'|'createdAt'>>, fired: Array<{dealId; type; details}>, now: Date): { create: Array<{dealId;
  type; details}>; resolve: string[]; reopen: string[]; updateDetails: Array<{id; details}> }` implementing the design's
  lifecycle (done comes back after 3 days if still firing; dismissed holds until the condition clears — a dismissed
  reminder whose condition is no longer firing gets `resolve`d so a later occurrence creates a new one; snoozed past
  `snoozedUntil` and still firing → reopen; open/snoozed not firing → resolve).
- `rows.ts`: `toDealRows(reminders: Array<{dealId; type; details; status}>, deals: Map<string, DealSummary>): DealRow[]`
  where `DealRow = { dealId; name; companyName: string|null; amountMinor; currency; stage; ownerId; ownerName?;
  reasons: Array<{type; text; details}>; topType: ReminderType; lastActivityDays: number|null; nextStep: string|null }`,
  ordered by TYPE_ORDER of topType then amount desc. `reasonText(type, details): string` with exact copy:
  overdue_followup → `Task "{title}" overdue by {n} day(s)`; closing_soon → `Close date in {n} day(s)` / `Close date
  today` / `Close date passed {n} day(s) ago`; warm_stale → `No activity for {n} days` (none ever: `No activity yet`);
  quote_unanswered → `No reply recorded since the quote was sent {n} days ago`; no_next_step → `No next step planned`.
- `settings-schema.ts`: zod `focusSettingsPatch` matching the DB CHECKs.

- [ ] **Step 1: failing tests** in `scripts/selftest-focus.ts` (pattern of scripts/selftest-field.ts):
  `warm by stage`, `warm by probability 40 yes / 80 no / null uses stage default`; each type fires and doesn't at its
  boundary (overdue: due yesterday yes, today no; closing_soon: today+7 yes, today+8 no, passed yes; warm_stale: 7 days
  yes, 6 no, never-touched deal older than 7 days yes; quote: 5 days yes, 4 no, replyRecordedAt after sentAt no,
  inboundSince no, status superseded no; no_next_step: future task no, task due today no-fire, upcoming meeting no,
  deal created 1 day ago no); `overdue uses tenant-local today`; `quote reply applies only to its own sent quote`;
  lifecycle: create new, no duplicate for open, resolve when cleared, snoozed returns after snoozedUntil only if still
  firing, done returns after 3 days not before, dismissed stays hidden while firing and resolves when cleared then a new
  occurrence creates; rows: one row per deal with all reasons, ordering by top type then amount, reason copy exact.
- [ ] **Step 2:** run → FAIL. **Step 3:** implement. **Step 4:** run → PASS. **Step 5:** commit
  `feat(focus): pure rules, lifecycle and per-deal rows`.

---

### Task 3: Activity helper, settings, generation (tenant + per-user)

**Files:** Create `src/lib/focus/activity.ts`, `src/lib/focus/settings.ts`, `src/lib/focus/load.ts`,
`src/lib/focus/generate.ts`, `scripts/selftest-focus-db.ts`; modify `package.json`.

**Interfaces — Consumes:** Task 2. **Produces:**
- `activity.ts`: `loadActivity(tx, tenantId, dealIds: string[]): Promise<Map<dealId, { lastActivityAt: Date|null;
  lastInboundAt: Date|null }>>` (batched, real-activity definition above; inbound = email_messages.direction 'inbound'
  for the deal, calls.direction 'inbound' with lead_id = deal, meeting_logged, checked-out Field Meetings).
- `settings.ts`: `getFocusSettings(tx, tenantId): Promise<FocusSettings>` (defaults when no row),
  `saveFocusSettings(tx, tenantId, patch)`.
- `load.ts`: `loadDealFacts(tx, tenantId, opts: { ownerIds: string[] | null; includeLeads: boolean }, now, tz):
  Promise<DealFacts[]>` — batched queries, no per-deal loops.
- `generate.ts`: `generateForTenant(tenantId: string, deps?: { now?: () => Date }): Promise<{ users: number; created:
  number; resolved: number; reopened: number }>` and `refreshForUser(tenantId: string, userId: string, deps?: { now?;
  force?: boolean }): Promise<boolean /* ran */>` (throttle: skip if user_focus_state.last_refreshed_at < 5 min ago unless
  force). Both: read phase (settings, tz, active memberships, facts, existing reminders for the users incl. reminders on
  deals they no longer own) → pure evaluate + diff → one write tx; set last_refreshed_at.
- [ ] **Step 1: failing DB tests** (throwaway tenant; fixed `now`): each of the 5 types created from crafted data;
  re-run creates no duplicates; logging a call (`call_logged` row) then refresh resolves warm_stale; completing the task
  resolves overdue_followup; owner change moves reminders; deal on hold / lost / lead (default) gets none, lead with
  include_leads gets them; deal owned by a user without active membership gets none; thresholds change results
  (warm_stale_days 3); cross-tenant isolation; refresh throttle (second call within 5 min returns false; force true runs).
- [ ] **Step 2–4:** fail → implement → pass (`pnpm selftest:focus-db`, `pnpm selftest:focus`, typecheck).
- [ ] **Step 5:** commit `feat(focus): activity helper, settings and reminder generation`.

---

### Task 4: Focus service — list, actions, first visit, Client replied, Set next step

**Files:** Create `src/lib/focus/service.ts`, `src/lib/focus/quotes.ts`; tests in `scripts/selftest-focus-db.ts`.

**Interfaces — Consumes:** Tasks 2–3; `scopeUsers` (src/lib/reports/manager/scope.ts); `recordActivity`;
`createTaskAction` pattern / task insert; `queueDealScoreRecompute`. **Produces** (actor = `{ tenantId; userId; role }`):
- `listToday(actor, view: 'mine'|'team'): Promise<{ rows: DealRow[]; count: number; refreshedAt: Date|null;
  perRepRefreshedAt?: Record<string, Date|null> }>` — 'mine' runs `refreshForUser` first (throttled); 'team' requires
  manager/admin/owner, uses scopeUsers, read-only, no refresh.
- `countOpenDeals(actor): Promise<number>` (refreshes throttled first).
- `actOnDeal(actor, dealId, action: { kind: 'snooze'; until: '1d'|'3d'|'1w' } | { kind: 'done' } | { kind: 'dismiss';
  reason: DismissReason }): Promise<void>` — applies to all of that user's open reminders on the deal; snooze until
  tenant-local 00:00 of today+1/+3/+7; writes one focus_event per reminder; only the reminder owner may act (else
  FocusError 'forbidden').
- `recordQuoteReply(actor, quoteId, note?: string): Promise<void>` (`quotes.ts`) — latest sent quote of a deal the actor
  can see; sets reply fields; records `automation_note` metadata `{kind:'quote_reply_recorded', quoteId, note}` on the
  deal; force-refreshes the deal owner.
- `setNextStep(actor, dealId, { text: string; dueDate: string /*YYYY-MM-DD, >= tenant today*/ }): Promise<void>` —
  creates a `followup` task on the deal assigned to the deal owner and updates `deals.next_step` to `text`; refresh.
- `markPanelShown(actor): Promise<boolean /* true if this is the first show today */>` and `shouldAutoOpen(actor):
  Promise<boolean>` (≥1 open deal row and panel_last_shown_on ≠ tenant-local today).
- `FocusError extends Error { code: 'forbidden'|'not_found'|'validation' }`.
- [ ] **Step 1: failing tests:** `snooze per deal returns only still-true reasons`; done hides then returns after 3
  days if still true; dismiss records reason on every affected reminder and holds while firing; rep cannot act on
  another rep's deal (forbidden) and `listToday(team)` as member → forbidden; manager team view shows team reps only;
  recordQuoteReply clears quote_unanswered and counts as activity; a new sent revision fires again; setNextStep with a
  past date → validation, valid → task created, deals.next_step updated, no_next_step resolved; shouldAutoOpen true
  once then false after markPanelShown on the same local day, true again next day.
- [ ] **Step 2–4:** fail → implement → pass. **Step 5:** commit `feat(focus): service actions and first-visit state`.

---

### Task 5: Morning cron and emails

**Files:** Create `src/lib/focus/daily.ts`, `src/lib/focus/email-render.ts`, `src/lib/inngest/workflows/focus.ts`;
modify `src/lib/inngest/workflows/index.ts`, `src/app/api/inngest/route.ts`, `scripts/selftest-inngest-budget.ts`,
`src/lib/reports/manager/digest.ts` (`setMute`/`listMutes` accept `'focus'`).

**Interfaces — Consumes:** Tasks 3–4; `claimDigest(tenantId, digestKey, recipient, period)`; `getEmailProvider()`;
`escapeHtml`. **Produces:** `dueTenants(now): Promise<string[]>` (tenants whose local time ≥ digest_time today and no
`focus_generate` claim for the local date); `runFocusDaily(tenantId, deps?)`: claim `focus_generate` (recipient
'system', period local date) → `generateForTenant`; `sendFocusEmails(tenantId, deps?)`: per rep with ≥1 open deal row
and not muted ('focus' or 'all') claim `focus_rep` → send; per manager/admin/owner with reps in scope and
`manager_rollup_enabled` claim `focus_manager` → send rollup. `renderFocusEmail(rows, ctx): { subject; html; text }`,
`renderFocusRollup(data, ctx)`. Inngest function `focusDaily` id `focus-daily`, cron `*/30 * * * *`,
`concurrency: { limit: 1 }`, one `step.run('generate')` with `eachTenant`, then `step.run('email-'+tenantId)` per due
tenant.
- [ ] **Step 1: failing tests:** pure render — subject `Today's Focus: {n} deal(s) need you`, each deal links to
  `{APP_URL}/dashboard/deals/{id}`, HTML-escaped names; rollup ranks reps by stale warm deals; `rollup value at risk
  tenant currency only`. DB: dueTenants respects tenant-local digest_time and catches up later the same local day, not
  after local midnight; generate claim prevents a second run the same day; emails send once per recipient per day
  (console/fake provider captures); muted 'focus' skips the rep email; budget guard passes.
- [ ] **Step 2–4:** fail → implement → pass. **Step 5:** commit `feat(focus): morning cron and emails`.

---

### Task 6: API routes, header button, panel, first-visit auto-open, Sales home card

**Files:** Create `src/app/api/focus/today/route.ts`, `src/app/api/focus/deals/[dealId]/route.ts` (POST action),
`src/app/api/focus/quotes/[quoteId]/reply/route.ts`, `src/app/api/focus/deals/[dealId]/next-step/route.ts`,
`src/app/dashboard/_components/focus/focus-button.tsx`, `focus-panel.tsx`, `focus-row.tsx`, `next-step-dialog.tsx`,
`src/app/dashboard/_components/home/focus-card.tsx`; modify `header.tsx`, `src/app/dashboard/layout.tsx`,
`sales-home.tsx` (and manager/admin homes only if they show the rep's own list — keep to the button there).

**Interfaces — Consumes:** Task 4 service; existing Log call (`logDealActivityAction`) and note (`createNoteAction`)
actions. **Produces:** UI per the design (one row per deal; reasons listed; actions Log call / note, Set next step,
Snooze 1d/3d/1w, Done, Dismiss with reason picker, Client replied on quote reasons, Open deal; empty state "You're clear
for today."; Mine / My team toggle for manager/admin/owner, read-only team rows with rep name and "updated HH:MM").
Routes use the existing session pattern (see src/app/api/field/_lib/actor.ts) and map FocusError codes to 403/404/400.
- [ ] **Step 1:** pure tests in selftest-focus for any extracted helpers (snooze label/date, error mapping).
- [ ] **Step 2:** build; layout calls `shouldAutoOpen` and passes `autoOpen` to the header button; opening calls
  `markPanelShown`. Count comes from `countOpenDeals` (one call per layout render).
- [ ] **Step 3:** verify: typecheck, eslint touched files, `pnpm selftest:focus`; if a dev server is running on :3123
  (don't start/stop one owned by the user), curl `/api/focus/today` → 307/401 and the dashboard → 307.
- [ ] **Step 4:** commit `feat(focus): panel, header button and API`.

---

### Task 7: Settings page, quote "Client replied", digest mute, seed, docs

**Files:** Create `src/app/dashboard/settings/focus/page.tsx` + `actions.ts`, `scripts/seed-focus.ts`,
`docs/todays-focus/ARCHITECTURE.md`; modify `settings-nav.tsx` (adminOnly item "Today's Focus"), the deal page quotes
list/quote view (add "Client replied" on the latest sent quote without a recorded reply), digest prefs
(`src/app/dashboard/settings/digests/_components/digest-prefs.tsx`: "Today's Focus email" toggle), README, `package.json`
(`seed:focus`).

- [ ] **Step 1:** settings page (all reminder_settings fields; warm stages as checkboxes; validation errors shown;
  owner/admin only, enforced server-side).
- [ ] **Step 2:** Client replied on quotes (owner of the deal or manager in scope); digest mute toggle.
- [ ] **Step 3:** seed: refuses unless DATABASE_URL has `:15434`; one tenant `focus-demo` with manager + 2 reps
  (password `Test@12345`, reports_to manager), 20 deals covering every type, the non-firing cases (hold, lost, lead,
  future task, recent activity) and one deal with 3 reasons; runs `generateForTenant`; prints logins and each rep's rows.
- [ ] **Step 4:** ARCHITECTURE.md (rules, lifecycle, refresh model, cron/claims, emails, settings) + README env/settings
  note; full verification: selftest:focus, selftest:focus-db, budget guard, typecheck, eslint, `pnpm seed:focus` twice.
- [ ] **Step 5:** commit `feat(focus): settings, quote replies, seed and docs`.
