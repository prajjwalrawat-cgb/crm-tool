# Saleinx: "Today's Focus" — source build prompt

Transcribed from the consolidated Claude Code prompt supplied by the user (2026-11-25). The design and per-phase plans
built from it live under `docs/superpowers/`.

## TASK

Build "Today's Focus" for Saleinx: a ranked, explainable daily worklist that reminds sales SPOCs about warm and at-risk
deals on login, benchmarked against Salesforce (Pipeline Inspection, Sales Workspace), HubSpot (Sales Workspace, task
queues), Dynamics 365 (sales accelerator work list) and Pipedrive (Sales Assistant).

Stack: Node.js/TypeScript, React, PostgreSQL, Inngest. Multi-tenant. Work in the phases below, in order. After each
phase, stop and report: what was built, assumptions made, and pass/fail on that phase's VERIFY list.

## STEP 0: Inspect before coding (no code yet)

Report the existing schema and code for: deals/opportunities, stages and stage history, close-date and amount history,
activities/tasks/notes, contacts and accounts, users/roles/teams, tenant settings, the auth/login flow, email/calendar
integrations, notification/email sender, and any Inngest jobs. Reuse existing tables and naming; do not create parallel
ones. List every data gap that blocks a signal below (for example no close-date history, no inbound-email capture). Give
the gap list and a proposed fix for each before starting Phase 1.

## DEFINITIONS (tenant-configurable defaults)

- Warm deal: open, and stage in a tenant-configured "warm" set OR probability >= 40% and < 80%. If Saleinx already has
  a warm flag or score, use it instead.
- Overdue follow-up: next-step date < today.
- No next step: open deal with no future-dated task.
- Closing soon: expected close date within 7 days (Phase 2 replaces this with a stage-adjusted timeline).
- Stale: no logged activity in N days (defaults: 7 for warm, 14 for others; Phase 2 replaces fixed N with segment
  baselines).

## PHASE 1: Rule-based reminders + login panel

Data
- user_reminders (id, tenant_id, user_id, deal_id, type [warm_stale | closing_soon | overdue_followup | no_next_step |
  quote_unanswered], due_at, status [open | snoozed | done | dismissed], snoozed_until, dismiss_reason, created_at,
  resolved_at). Unique on (user_id, deal_id, type) for open items.
- reminder_settings per tenant: thresholds, warm-stage set, digest time, timezone, quiet hours, enabled channels.
- focus_events (id, tenant_id, user_id, reminder_id, event [shown | opened | actioned | snoozed | dismissed],
  dismiss_reason, created_at).

Backend
- Inngest cron (default 08:30 in the tenant's timezone) generates and refreshes reminders per SPOC. Idempotent. Batch
  per tenant; no N+1.
- Auto-resolve a reminder when its condition clears (activity logged, next step added, deal closed).
- API: GET /reminders/today (ranked list with deal value, last activity, days stale, next step);
  POST /reminders/:id/snooze {until}; POST /reminders/:id/done; POST /reminders/:id/dismiss {reason}.
- Login hook: on successful login, return a flag if the user has open reminders and has not seen the panel today (once
  per day).
- Email digest to each SPOC from the same job, plus a manager rollup (SPOCs with the most stale warm deals, value at
  risk).

Frontend
- "Today's Focus" modal/side panel on the first login of the day, plus a persistent header bell with a count.
- Group by type. Each row: deal, account, value, stage, days since last activity, next step.
- Inline actions: Log call/note, Set next step, Snooze (1d / 3d / 1w), Mark done, Dismiss (with reason). Deep link to
  the deal.
- Empty state: "You're clear for today."
- Roles: SPOC sees own deals; manager sees team via a toggle.

Constraints
- Tenant isolation on every query. Index on (tenant_id, user_id, status).
- Migration, seed data (20 deals covering every reminder type), unit tests per rule.

VERIFY (Phase 1)
- [ ] Login shows the panel once per day, not on every login
- [ ] Each of the 5 reminder types fires from seed data
- [ ] Logging an activity auto-clears the stale reminder
- [ ] Snooze hides the item until the date, then it returns
- [ ] A SPOC cannot see another SPOC's reminders; a manager sees the team
- [ ] Cron re-run creates no duplicates
- [ ] Tenant thresholds change results without a code change
- [ ] Digest email renders and links to the right deals

## PHASE 2: Deal health score, priority ranking, explainability

Replace type-based ordering with a ranked, explained list. Deterministic and rules-based (no ML in this phase).

2.1 Deal health score (0-100) in deal_health (deal_id, tenant_id, score, band [healthy | watch | at_risk], drivers
jsonb, confidence [normal | low], computed_at). Signals with tenant-configurable weights: buyer silence (time since last
inbound reply or meeting); rep silence (time since last outbound activity); stage aging vs the tenant's own history for
that stage; close-date pushes (count in last 60 days, and whether the date is now in the past); amount changes (% drop);
next step missing or overdue; stakeholder coverage (contacts engaged vs contacts on the deal). Store the top 3 drivers as
human-readable strings (e.g. "No buyer reply in 12 days", "In Proposal 2.4x longer than median", "Close date pushed 3
times").

2.2 Priority score: priority = f(deal value, probability, urgency, risk = 100 - health, overdue flag). Tenant-tunable
weights. Each row shows a short "why this is ranked here" line. Cap the panel at top 10 with "view all".

2.3 Relative thresholds: per-tenant, per-segment (deal-size band and pipeline) baselines from closed deals: p50 and p75
for total cycle length, days between activities, days in each stage, in deal_baselines (tenant_id, segment, metric, p50,
p75, sample_size, computed_at), recomputed weekly via Inngest. Score silence and urgency as a ratio to the segment
baseline. If sample_size < 20, fall back to tenant defaults and show "using default thresholds". Measure close urgency
against the deal's stage-adjusted timeline, not a flat 7 days.

2.4 Worklist mode: "Start my day" opens the top item full screen with Next / Skip / Snooze; drivers, last 3 activities,
a suggested action (call | email | update close date | add stakeholder | close out) and a one-click action. Completing an
item loads the next. Session resumes after refresh. Track completion rate per session.

2.5 Noise controls: max 10 items per day per SPOC; a third snooze of the same deal flags it to the manager; suppress
deals with a future-dated next step; dedupe against items already worked today.

2.6 Manager view: value at risk by band; deals with 2+ close-date pushes; SPOCs with the most untouched at_risk deals;
week-over-week pipeline change (added, advanced, slipped, lost) with drill-down; coverage ratio vs target when targets
exist. Team totals must equal the sum of SPOC views.

2.7 Learning loop: log every panel action in focus_events; dismiss reasons Not relevant | Already handled | Wrong data |
Waiting on client; weekly admin report of reminder types and signals with >60% dismissal.

Constraints: batch per tenant; idempotent recompute; migration; seed data with 30 deals across all bands; unit tests for
every signal and the ranking function.

VERIFY (Phase 2): drivers for 5 sample deals match the data; 10-day silence ranks above 2-day silence; higher value
outranks lower at equal risk; stage aging uses the tenant's own median; same 5-day silence scores worse in a fast
segment; segment with <20 closed deals falls back and says so; three close-date pushes lower the score and appear as a
driver; worklist advances and resumes after refresh; future-dated next step suppresses; manager totals equal sum of SPOC
views; dismissal reasons stored and reported weekly; changing a weight changes ranking without a deploy; tenant A's
baselines never use tenant B's data.

## PHASE 3: Automatic activity capture

Extend or build connectors for Microsoft 365 (Graph) and Google Workspace (Gmail and Calendar). Per-user OAuth,
read-only scopes, explicit opt-in with a stored consent record. Match emails and meetings to deals via contact emails
and account domains. Store metadata only (sender, recipients, timestamp, subject, direction) plus a link; storing bodies
is a tenant setting, off by default. Write matched items into the existing activities table with source = 'auto_email'
| 'auto_calendar'. Unmatched items go to a per-rep "assign to deal?" list. Per-SPOC "mailbox connected" state; when not
connected, scores are confidence = low and the UI says "activity data may be incomplete". Quick-log widget (Called /
Emailed / Met / No answer) as fallback. Incremental sync with delta tokens; idempotent; encrypted tokens; tenant
isolation.

VERIFY (Phase 3): inbound reply auto-logs and clears buyer silence; only matched deals get auto activity; disconnecting
stops sync and marks low confidence; no bodies stored while setting off; re-sync creates no duplicates; quick-log
entries appear and update signals; tokens encrypted and never logged.

## PHASE 4: Multi-channel delivery (WhatsApp, then Microsoft Teams)

NotificationChannel interface: send(user, payload), parseInboundAction(req), healthCheck(). Adapters: InAppChannel,
EmailChannel (refactor existing sender), WhatsAppChannel, TeamsChannel. The digest job calls a dispatcher. Tables:
user_channel_prefs, channel_credentials (encrypted), notification_log. Dispatcher rules: never send without recorded
opt-in; quiet hours and tenant timezone; one consolidated message per SPOC per run (top 3, total count, deep link); retry
with backoff via Inngest; fall back to email; dedupe key = run + user + channel; per-provider rate limits.

WhatsApp: provider-agnostic, Meta Cloud API first; utility templates in a code registry (saleinx_daily_focus,
saleinx_deal_overdue, saleinx_manager_rollup) with a script that prints them for Meta submission; quick-reply buttons
(Snooze 1d, Mark done, Open deal); webhook with signature verification mapping buttons to snooze/done, delivery/read
status into notification_log, STOP/opt-out handling; opt-in with OTP phone verification.

Teams: multi-tenant Azure Bot, personal-scope manifest, conversation reference on install; Adaptive Card with
Action.Execute (Snooze, Done, Open deal) updating the card in place; admin onboarding page (consent link, install
status, test message); optional manager rollup to a channel via a Workflows webhook.

Admin/user UI for channels, credentials, quiet hours, type→channel routing, linking, test message. Secrets encrypted
and never logged; webhook signatures mandatory; tenant isolation; mock providers for tests and local dev.

VERIFY (Phase 4): no message without opt-in; STOP disables immediately; quiet hours defer; WhatsApp Snooze 1d updates
and confirms; Teams Done resolves and updates the card; provider failure falls back to email and logs; re-run sends no
duplicates; tenant A can't touch tenant B's channel data; delivery/read status in notification_log; manager rollup only
to the configured destination.

## FINAL CHECK

Full suite and every VERIFY list as one pass/fail table; top-10 ranking for the seed tenant matches a hand computation
for at least 5 deals; list signals that couldn't be built for missing data. Do not start Phase 4 until Phases 1–3 pass.

## OUT OF SCOPE FOR NOW

Predictive ML scoring (revisit at ~200 closed deals); autonomous agent actions on deals; S&OP (Cadence) signals in the
health score.
