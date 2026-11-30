# Today's Focus: architecture (Phase 1)

Rule-based daily reminders for every deal owner. No AI, no new env vars. Design: `docs/superpowers/specs/2026-11-27-todays-focus-phase1-design.md`. Source prompt: `docs/todays-focus/source-spec.md`.

Code lives in `src/lib/focus/`, the panel in `src/app/dashboard/_components/focus/`, the HTTP API in `src/app/api/focus/`, the morning job in `src/lib/inngest/workflows/focus.ts`.

## Rules and defaults

`evaluateDeal` (`rules.ts`) is pure: deal facts + settings + tenant-local "today" in, fired reminders out. A deal is eligible when it is not deleted, has an owner and is in `qualified`, `proposal` or `negotiation` (plus `lead` when `include_leads`). Hold, Won and Lost never get reminders.

| Type | Fires when | Default |
|---|---|---|
| `overdue_followup` | An open task on the deal has a due date before today. Details carry the most overdue task. | none |
| `closing_soon` | `expected_close_date` is within N days of today, or already past. | 7 days |
| `warm_stale` | The deal is warm and its last real activity is at least N days old (or it has none and is older than N days). | 7 days |
| `quote_unanswered` | The latest sent quote is at least N days old with no reply (see below). | 5 days |
| `no_next_step` | No open task due today or later, no upcoming meeting, and the deal is older than the grace period. | 2 days grace |

Warm = stage in `warm_stages` (default `proposal`, `negotiation`), or probability (the deal's, else its stage default) in `[warm_prob_min, warm_prob_max)` (default 40 to below 80).

A quote counts as answered when a reply was recorded by hand (`quotes.reply_recorded_at` at or after `sent_at`), or an inbound email, inbound call, logged meeting or checked-out Field Meeting on the deal happened since it was sent. The latest quote per deal is the latest non-superseded one, preferring a sent quote over a later draft.

### Real activity (`activity.ts`)

"Last real activity" is the newest of: `activity_logs` `call_logged`, `meeting_logged`, `email_sent`, `email_synced`, the "Quote reply recorded" note; completed tasks on the deal; notes on the deal; checked-out Field Meetings. An activity row is timed at `metadata.occurredAt` when valid (a bare date is tenant-local noon), never later than its `created_at`. Field edits and stage changes are not activity. One batched query serves every deal.

## Lifecycle

One row per (user, deal, type) episode in `user_reminders`; at most one live (open or snoozed) row per key (partial unique index). Statuses: `open`, `snoozed`, `done`, `dismissed`, `resolved`. `lifecycle.ts` diffs the stored rows against what fired:

- Condition fires, nothing stored: create `open`.
- Condition stops firing: open, snoozed and dismissed rows become `resolved` (this ends the episode).
- Snoozed (1 day, 3 days, 1 week): reopens once `snoozed_until` has passed and the condition still holds.
- Done: the row stays done; the same reminder can come back after 3 days if the condition still holds.
- Dismissed (with a reason: not relevant, already handled, wrong data, waiting on client): stays dismissed, so the reminder is held until the condition clears and later fires again as a new episode.
- Details that change while a row is open or reopened (days overdue, days waiting) are updated in place.

Acting on a deal (Snooze, Done, Dismiss) applies to all of the actor's own open reminders on that deal and writes one `focus_events` row per reminder. It never touches anyone else's rows.

## Refresh model (`generate.ts`, `service.ts`)

- Morning job: Inngest `focus-daily`, cron `*/30 * * * *`. A tenant is due when its local time (organization time zone) is at or past `digest_time` and it has no `focus_generate` claim for the local date, so a late or failed run catches up the same day. `runFocusDaily` generates for every active member (idempotent), then takes the claim in `report_digest_runs`; a failed generation is retried at the next tick. Tenants are generated in one step; each tenant that generated gets its own email step.
- Page loads: `headerState` (once per dashboard request) runs a per-user throttled refresh: skipped when the user was refreshed under 5 minutes ago (`user_focus_state.last_refreshed_at`), then one query returns the open-deal count, `panel_last_shown_on` and the time zone. The morning email links to `/dashboard?focus=1`, which opens the panel (even if already shown today) and then drops the param. The Sales-home card re-reads `GET /api/focus/today?view=mine` once on mount so it matches the header badge (layout and page render in parallel). `autoOpen` is true when there is at least one open deal and the panel has not been shown on the tenant-local date.
- After logging a call or adding a note from the panel: `refreshAfterActivity`, throttled at a 2 second floor so repeats coalesce. There is no client-callable forced refresh.
- After "Client replied": a forced refresh of the deal owner's reminders, after the write commits, plus a deal re-score.
- Setting a next step creates a task and refreshes the owner.

## UI: one row per deal

`rows.ts` folds a user's open reminders into one row per deal: reasons sorted by urgency (`overdue_followup`, `closing_soon`, `warm_stale`, `quote_unanswered`, `no_next_step`), the top reason drives the row. Row shows deal, company, amount in its own currency, stage, last activity and next step. Inline actions: Log call, Add note, Set next step, Snooze, Done, Dismiss. The header button shows the open-deal count and opens the panel once a day. Managers, admins and owners get a read-only team view over their report scope; viewers can act on their own rows only.

## Emails, mutes, claims (`daily.ts`, `email-render.ts`)

- After generating, `sendFocusEmails` sends each owner one email listing their deals (nothing when they have none), and each owner/admin/manager a team roll-up (stale warm deals and open deals per rep) when `manager_rollup_enabled`.
- Sent only when `digest_enabled` and the `email` channel is on. The console provider only logs.
- Per-user mute: Settings, Digests, "Today's Focus email" writes `report_digest_mutes` with `digest = 'focus'`; `'all'` mutes it too.
- Claims: each send takes a `report_digest_runs` claim (`focus_rep` or `focus_manager`, recipient, local date) immediately before sending, so a retry never double-sends. A failure in one tenant is isolated and reported; the rest still send.

## Settings

Settings, Today's Focus (`/dashboard/settings/focus`, owner and admin, `manageFocusSettings`, checked on the page and in the action): include leads, warm stages, warm probability range, warm stale days, closing soon days, quote unanswered days, no-next-step grace days, morning time (on the hour or half hour only, because the cron runs every 30 minutes; sent within a few minutes of it), morning email on/off, manager roll-up on/off. Stored one row per tenant in `reminder_settings`; no row means the defaults in `types.ts`. Validation is one zod schema (`settings-schema.ts`) mirroring the DB CHECK constraints; errors are shown per field and nothing is saved when any field is invalid. Changes apply at the next refresh. Quiet hours and channels exist in the schema but are not editable (later phase).

"Client replied": on the deal page, Quotes card, the latest sent quote with no reply shows a button with an optional note (500 characters max); afterwards it reads "Reply recorded {date} · {note}". Same rule as editing the deal: `manageDeals` and `manageQuotes`, deal in the workspace, quote is the latest sent one with no reply; no owner or report-scope requirement, so a teammate can record it and the deal owner's reminders are refreshed (`recordQuoteReply`, `quotes.ts`). A new sent revision starts with empty reply fields.

## Migrations

- `0083_todays_focus.sql`: enums `reminder_type`, `reminder_status`, `focus_event`; tables `user_reminders`, `reminder_settings`, `focus_events`, `user_focus_state` (tenant tables, RLS enabled and forced, standard four policies); `quotes.reply_recorded_at`, `reply_recorded_by`, `reply_note`.
- `0084_digest_mute_focus.sql`: widens the `report_digest_mutes.digest` check to allow `'focus'`.

Both are idempotent and run in the build chain (`scripts/apply-0083.ts`, `apply-0084.ts`).

## Seed and tests

```
pnpm seed:focus [--reset]      # tenant focus-demo; test DB only (:15434)
pnpm selftest:focus            # pure rules, lifecycle, rows, email rendering
pnpm selftest:focus-db         # service, generator, claims, API against the test DB
pnpm tsx --require ./scripts/_shim-server-only.cjs scripts/selftest-inngest-budget.ts
```

The seed creates `mgr@`, `rep1@`, `rep2@focus-demo.test` (password `Test@12345`) and 20 deals: every reminder type, a deal with four reasons, a deal with five, deals in USD and EUR, and the controls that must stay silent (hold, lost, won, lead, healthy deals, a quote answered by hand, a quote only 2 days old). It blanks the AI and Maps keys, refuses anything but the local test DB (or `SEED_ALLOW_REMOTE=1`), and `--reset` removes only that tenant and those three users. Without `--reset` it leaves existing rows alone and just regenerates.
