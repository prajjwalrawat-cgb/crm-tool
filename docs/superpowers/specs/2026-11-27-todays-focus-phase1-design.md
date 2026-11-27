# Today's Focus — Phase 1 design (rule-based reminders + daily panel)

Source requirement: [docs/todays-focus/source-spec.md](../../todays-focus/source-spec.md) (Phase 1 + definitions). Phases 2–4
get their own designs later. Step 0 inventory findings are folded in below.

## Intent

Sales reps (the prompt calls them SPOCs) lose warm and slipping deals because nothing tells them each morning which
deals need them today. Today's Focus gives every rep one short list, per day, of the deals that need an action — with
the reason, the key facts, and one-click actions — shown on their first visit of the day, reachable all day from the
header, and sent as a morning email. Managers see their team's list.

Success for Phase 1: the prompt's Phase 1 VERIFY list passes; a rep opening Saleinx at 10 am sees exactly the deals that
need them, nothing they already handled, and the list stays correct during the day as they work.

## Goals / non-goals / anti-goals

Goals
- Five reminder types (below), generated per rep, tenant-configurable thresholds.
- Panel on first visit of the tenant-local day; header button with count; snooze / done / dismiss; inline actions.
- Morning email per rep + manager rollup email.
- Manager "My team" view.

Non-goals (later phases)
- Health score changes, priority ranking, baselines, worklist mode, noise caps (Phase 2).
- Email/calendar auto-capture (Phase 3 — shares the calendar connection with Field Meetings PR 2).
- WhatsApp / Teams delivery (Phase 4).

Anti-goals
- A list that fills with noise (every new lead, deals already handled) — reps would stop opening it.
- Counting a field edit as "activity" (today's `getStaleDeals` uses `deals.updated_at`; Today's Focus must not).
- "Today" computed in UTC (existing helpers use DB `CURRENT_DATE`); all date logic uses the tenant timezone.
- A second, parallel notion of deal health or next step.

## Constraints from the codebase (Step 0)

- Deals: `deals` with `stage` enum (lead…negotiation open, `hold`, won, lost), `probability` (null → stage default via
  `resolveStageProbabilities()`), `amount_minor`/`currency`, `expected_close_date`, `owner_id` (text), `next_step` (free
  text, no date), soft delete. Leads are deals at stage `lead`.
- Tasks: `tasks` (`type`, `status` todo/in_progress/completed/cancelled, `due_date` DATE, `assigned_user_id`,
  `entity_type`/`entity_id`). Field Meetings: `meetings` (`deal_id`, `start_at`, `status`).
- Activity: `activity_logs` (`call_logged`, `meeting_logged`, `email_sent`, `email_synced` with `metadata.direction`,
  …), `notes`, `calls` (`direction`), `email_messages` (`direction`). No `last_activity_at` column.
- Quotes: `quotes.status` draft/sent/superseded, `sent_at`; no reply state.
- Hierarchy/scope: `memberships.reports_to_user_id`, `scopeUsers()`; tenant tz via `getTenantTz()`.
- Digests: hourly `report-digests-hourly` with `localWeekdayHour`, `claimDigest`/`report_digest_runs`,
  `report_digest_mutes`, `digest-render.ts`, `getEmailProvider()` — the pattern to copy.
- Sessions last 7 days, so sign-in is not daily → "first visit of the day", not "first login".
- Inngest budget: DB-only per-tenant work inside one step via `eachTenant`; network work (email sends) per tenant.
- Migrations: hand-written idempotent SQL + `scripts/apply-NNNN.ts` + build chain; next free number is **0083** (0082 is prospect sources).
- Header: `header.tsx` (NotificationBell etc.); dashboard layout already loads per-request data in `Promise.all`.

## Approaches considered

- A. Reminders saved by a morning job only (prompt as written) — simple, but stale all day.
- B. Computed live on every read — always fresh, but heavy per load, email and panel can disagree, no stable rows for
  history.
- **C. Saved by the morning job, plus a per-user refresh when that user's panel/count loads (chosen by the user).** One
  source of truth for panel, count, email and history; never a day out of date.

## Decisions

### Which deals
Open deals owned by someone: stage in qualified / proposal / negotiation, not deleted, `owner_id` set. **Leads
(`stage='lead'`) excluded by default** (user left this to my call: the lead queue already chases them); a tenant
setting `include_leads` turns them on. `hold` and closed deals never get reminders. A reminder belongs to the deal's
owner (`user_id = owner_id`); if the owner changes, the old owner's open reminders for that deal are resolved and the
new owner's are generated at the next refresh.

### Shared "last real activity" helper (my call)
One helper (`src/lib/focus/activity.ts`) returns per deal: last real activity at, last outbound at, last inbound at.
Real activity = `call_logged`, `meeting_logged` (includes Field Meetings check-out), `email_sent`, `email_synced`,
completed tasks on the deal, notes on the deal. Uses occurrence time where recorded (`metadata.occurredAt` for logged
calls/meetings). Field edits and stage changes are NOT activity. Reusable by Phase 2.

### Reminder types and default rules (all thresholds tenant-configurable)
"Today" = the tenant-local date.
| Type | Fires when | Default |
|---|---|---|
| `overdue_followup` | the deal has an open task (todo/in_progress) with `due_date < today` | — |
| `closing_soon` | `expected_close_date` between today and today + N days, or already passed (labelled "Close date passed") | N = 7 |
| `warm_stale` | deal is warm and last real activity older than N days (or none ever and deal older than N days) | N = 7 |
| `quote_unanswered` | the deal's latest quote is `sent`, `sent_at` older than N days, and no inbound email, inbound call or meeting on the deal since `sent_at` | N = 5 |
| `no_next_step` | no open task with `due_date >= today` on the deal and no upcoming (not cancelled) Field Meeting; deal created more than N days ago | grace N = 2 (my call, to avoid noise on brand-new deals) |

Warm = stage in the tenant's warm stage set (default proposal, negotiation) OR effective probability ≥ 40 and < 80
(defaults from the prompt; effective probability = `deals.probability` ?? stage default). Non-warm stale deals (the
prompt's 14-day rule) are not a separate Phase 1 type — the prompt's type list has five types — they enter Phase 2's
ranking (my call; noted for the user).

### Reminder lifecycle (my calls where the prompt is silent)
Statuses: `open`, `snoozed`, `done`, `dismissed`, plus **`resolved`** (added: the condition cleared by itself — needed to
tell "the system closed it" from "the rep closed it").
- Generation (morning job and per-user refresh) evaluates every rule for the user's deals:
  - condition true and no reminder for (user, deal, type) in `open`/`snoozed` → create `open`, unless a `dismissed`
    one for the same episode exists (below) or a `done` one is younger than 3 days.
  - condition false and a reminder is `open`/`snoozed` → `resolved`, `resolved_at = now`.
  - snoozed with `snoozed_until <= now` and condition still true → back to `open`.
- **Done** = "I've handled it": hidden; if the condition still holds 3 days later it comes back (prevents done-without-
  action from silencing a deal forever).
- **Dismiss (with reason)** = "not relevant": hidden until the condition clears (an episode ends when the reminder would
  have been `resolved`); a later new occurrence creates a new reminder. Reasons (prompt Phase 2.7 list, used now):
  Not relevant / Already handled / Wrong data / Waiting on client.
- **Snooze** 1 day / 3 days / 1 week → hidden until tenant-local 00:00 of that day.
- Unique: one `open`/`snoozed` reminder per (tenant, user, deal, type) — partial unique index.

### Data (migration 0083)
- `user_reminders` (id, tenant_id, user_id, deal_id, type, due_at, status, snoozed_until, dismiss_reason, details jsonb
  — e.g. task id, close date, days stale, quote id —, created_at, resolved_at, updated_at). Indexes: (tenant_id,
  user_id, status), (tenant_id, deal_id); partial unique above.
- `reminder_settings` (tenant_id PK): `include_leads` false, `warm_stages` text[] {proposal,negotiation},
  `warm_prob_min` 40, `warm_prob_max` 80, `warm_stale_days` 7, `closing_soon_days` 7, `quote_unanswered_days` 5,
  `no_next_step_grace_days` 2, `digest_time` '08:30', `digest_enabled` true, `manager_rollup_enabled` true,
  `quiet_start`/`quiet_end` (stored now, enforced in Phase 4), `channels` text[] {in_app,email}. CHECKs on ranges.
  Missing row = defaults.
- `focus_events` (id, tenant_id, user_id, reminder_id nullable, event shown|opened|actioned|snoozed|dismissed|done,
  dismiss_reason, created_at).
- `user_focus_state` (tenant_id, user_id PK pair; `panel_last_shown_on` date, `last_refreshed_at`) — my call: small
  table instead of deriving "shown today" from events.
- All tables: tenant_id + RLS (same DO-loop pattern), as Field Meetings.

### Generation
- `src/lib/focus/rules.ts`: pure functions per type over plain data (testable without DB).
- `src/lib/focus/generate.ts`: `generateForTenant(tenantId, opts)` and `refreshForUser(tenantId, userId)` — load the
  needed deals/tasks/quotes/meetings/activity for the scope in batched queries (no N+1), run rules, apply the lifecycle
  diff in one write transaction.
- Inngest cron `focus-daily` every 30 minutes (`*/30 * * * *`, UTC): for each tenant whose tenant-local time has just
  passed `digest_time` (claim-once per tenant per local date, like `claimDigest`), run `generateForTenant` (DB-only,
  inside one step via `eachTenant`), then send emails in a separate step per tenant. Added to the Inngest budget
  selftest.
- Per-user refresh: when the panel or the header count loads, if `last_refreshed_at` is older than 5 minutes, run
  `refreshForUser` first (my call: throttle keeps dashboard loads cheap).
- Inline actions trigger an immediate `refreshForUser` for that user.

### API / server actions
`GET /api/focus/today?view=mine|team` → reminders ranked for Phase 1 by type order (overdue_followup, closing_soon,
warm_stale, quote_unanswered, no_next_step) then deal value desc; each row: deal (name, value, stage, link), company,
days since last real activity, next step (nearest open task title + date, else `deals.next_step` text), reminder
details. `POST /api/focus/reminders/:id/snooze {until: '1d'|'3d'|'1w'}`, `/done`, `/dismiss {reason}`. Only the
reminder's own user can act on it; the team view is read-only.

### First visit of the day
In the dashboard layout: if the user has ≥1 open reminder and `panel_last_shown_on` ≠ tenant-local today → open the
panel automatically and set `panel_last_shown_on` (record `shown`). Later visits that day don't auto-open.

### UI
- Header: a "Focus" button with the count of the user's open reminders, beside the notification bell.
- Side panel "Today's Focus": grouped by type with headers and counts; each row shows deal, company, value, stage, days
  since last activity, next step, and the reason ("No activity for 12 days", "Close date in 3 days", "Task 'Send revised
  quote' overdue by 2 days", "Quote sent 6 days ago, no reply", "No next step planned").
  Actions: Log call / note (existing deal actions), Set next step (creates a follow-up task with a due date on the deal;
  optionally updates the deal's next-step text), Snooze (1d / 3d / 1w), Done, Dismiss (reason picker), Open deal.
  Empty state: "You're clear for today."
- Managers/admins: "Mine / My team" toggle (team = `scopeUsers` scope), read-only, with the rep's name per row.
- Sales home: a "Today's Focus" card at the top (count by type + Open). Existing home widgets unchanged (my call).

### Emails
- Rep email at `digest_time` if they have ≥1 open reminder: grouped list with deal links, rendered like the existing
  digest (HTML + text), sent via `getEmailProvider()`; idempotent with the `report_digest_runs` claim pattern
  (digest_key `focus`); mutable via a new mute kind in the existing Settings → Digests page.
- Manager rollup (owner/admin/manager with reports): reps ranked by stale warm deals, and value at risk = sum of amounts
  of the team's deals with ≥1 open reminder (tenant currency; other currencies counted, not summed).

### Settings
Settings → Today's Focus (owner/admin): all `reminder_settings` fields; saving takes effect at the next refresh (no
deploy).

### Tests, seed
- Pure tests per rule (boundaries, tenant-local dates, warm definition, quote reply detection inputs).
- DB tests: each type fires; activity clears warm_stale; snooze hides then returns; done returns after 3 days if
  unresolved; dismiss holds until cleared; rerun creates no duplicates; scoping (rep can't read another rep's; manager
  sees team); thresholds change results; owner change moves reminders; first-visit-of-day once; digest email renders
  with correct links (console provider).
- Seed `pnpm seed:focus`: one tenant, manager + 2 reps, 20 deals covering every type and the non-firing cases; refuses
  non-test DB; no AI calls.

## Left to the builder
File layout inside `src/lib/focus/`, query shapes, component structure, exact copy beyond what's above, email styling.

## Builder-check resolutions (my calls unless marked)

- **Who gets reminders:** `deals.owner_id` is the same text user id as `memberships.user_id`. Any active member who owns
  deals gets reminders, including managers/admins/owners. Deals whose owner has no active membership in the tenant get
  no reminders and no emails (Phase 2's manager view can surface unowned/orphaned deals).
- **Owner changes:** handled inside generation — refresh/generation for a user also scans that user's existing
  `open`/`snoozed` reminders and resolves those whose deal is no longer theirs (or no longer qualifies). No change to the
  existing owner-change code.
- **Team view freshness:** shows each rep's reminders as of the morning job or that rep's last refresh, with an
  "updated HH:MM" label per rep. Opening the team view does not refresh every rep (cost scales with team size).
- **What clears what:** real activity (helper above) clears `warm_stale` — this is the VERIFY "logging an activity
  auto-clears the stale reminder". A logged call does NOT clear `no_next_step` (only a planned future task or Field
  Meeting does). `overdue_followup` clears when the task is completed/cancelled or re-dated. `closing_soon` clears when
  the close date moves out of range or the deal closes. `quote_unanswered` clears on any inbound signal since `sent_at`.
- **Inbound sources (authoritative):** `email_messages.direction = 'inbound'` on the deal (Gmail sync), `calls.direction
  = 'inbound'` linked to the deal, any `meeting_logged` / checked-out Field Meeting on the deal since `sent_at`. Without
  Gmail sync this can over-fire; the reason text says "No reply recorded since the quote was sent" (honest about
  capture), and Phase 3 auto-capture improves it.
- **Idempotency:** `report_digest_runs.digest_key` is free text (no CHECK/enum), so it's reused for emails:
  `focus_rep` and `focus_manager` keyed by recipient + tenant-local date. Generation uses a separate claim
  (`focus_generate`, recipient = a fixed system id, period = local date) so a failed email never blocks generation and a
  retried generation never re-sends emails.
- **Missed window:** if the job didn't run at `digest_time` (outage, time set late), it catches up at the next run on the
  same tenant-local date; it never runs twice per date (the claim). After local midnight the missed day is skipped.
- **Set next step:** asks for what + when; the date must be today or later (default tomorrow). Saving creates a
  follow-up task on the deal assigned to the deal owner and updates the deal's next-step text to match, so the two
  notions stay consistent.

## Panel layout — decided by the user (2026-11-27): one row per deal (option A)

- The panel, the header count, the Sales-home card and the morning email show **one row per deal**, with all of that
  deal's open reasons listed on the row (e.g. "No activity for 10 days · No next step planned · Close date in 3 days").
  This replaces "Group by type" in the UI section above.
- Rows are ordered by the deal's most urgent open reason (type order: overdue_followup, closing_soon, warm_stale,
  quote_unanswered, no_next_step), then deal value desc.
- Header count = number of distinct deals with ≥1 open reminder.
- Snooze / Done / Dismiss act on the whole deal: they apply to all of that deal's currently open reminders. Storage and
  lifecycle stay per (deal, type), so a reason that still holds later comes back on its own per the lifecycle rules.
- Dismiss reason applies to every reminder it closes. `focus_events` records one event per reminder affected.
- The manager team view uses the same per-deal rows, with the rep's name.

## Quote replies without Gmail sync — "Client replied" (user-approved direction, 2026-11-27)

Without Gmail sync Saleinx cannot see client emails, so `quote_unanswered` would keep firing after a reply by email or
WhatsApp. Add to Phase 1:
- `quotes.reply_recorded_at timestamptz` + `reply_recorded_by text` + `reply_note text` (nullable; in migration 0083).
- A "Client replied" action on the `quote_unanswered` reason in the Focus panel and on the quote (deal quotes list /
  quote page): sets those columns on the deal's latest sent quote (optional short note), records one deal activity
  (`automation_note` with `metadata.kind = 'quote_reply_recorded'`, shown as "Quote reply recorded") and refreshes the
  user's reminders.
- The rule treats `reply_recorded_at >= sent_at` as an answer, alongside inbound email / inbound call / meeting.
- "Quote reply recorded" counts as real activity for `warm_stale`.
- A new sent revision of the quote starts a new wait (its own `sent_at`, reply fields empty).
