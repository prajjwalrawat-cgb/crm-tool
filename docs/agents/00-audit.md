# AI Teammates (Vedaa & Diyaa) — Phase 0 audit

Date: 2026-12-07. Branch `feat/ai-teammates` (from `main`). Source spec: `Saleinx-Agents-Vedaa-Diyaa-ClaudeCode-Prompt.md`.

## Stack (differs from the spec's assumptions)

| Spec assumes | Saleinx actually has |
|---|---|
| Node/TS backend + React frontend | One **Next.js 16** app (App Router, server actions). `AGENTS.md`: read `node_modules/next/dist/docs/` before writing Next code. |
| An ORM + migration tool with up/down | **Drizzle** schema (`src/db/schema/*.ts`), but migrations are **hand-written idempotent SQL** (`drizzle/NNNN_*.sql`), replayed on every deploy by `scripts/apply-NNNN.ts` in the `build` script. There are **no down migrations**. Latest is 0084. |
| A test framework | **No test framework.** Tests are `scripts/selftest-*.ts` run with `tsx` (`pnpm selftest`). DB selftests run against the Docker test DB (`crm-test-pg`, :15434). |
| Multi-tenancy model to discover | `tenant_id uuid` on every tenant table, **ENABLE + FORCE RLS** with four policies on `current_setting('app.tenant_id')`, `app_user` role. Code enters context with `runWithTenantContext` / `runWithSystemContext` / `tenantTransaction` (`src/lib/db-context.ts`). |
| Feature flags | Per-workspace booleans in `organization_settings` (e.g. `ai_suggestions_enabled`, `ai_enabled`) plus env flags (`AI_FEATURES_ENABLED`). |

## Entities

- **Leads are not a table.** A lead is a `deals` row in stage `lead` (stages: lead, qualified, proposal, negotiation, hold, won, lost). Lead capture (`lead_ingest_events`, `lead_assignments`, `crm/lead.created`, `crm/lead.import_requested`) creates deals.
- **Prospects** (`prospects`, Prospect Board, 0079/0082) are the pre-lead stage, with CSV import and `crm/prospect.created`. This is where most "research a company" work lands today.
- `companies`, `contacts`, `deals`, `deal_contacts`, `notes`, `tasks`, `activity_logs`, `deal_stage_history`.
- Calls: `calls` (Exotel/telephony, 0073) with `transcript`, `transcript_segments`, `summary` (0076). Events `crm/call.transcribed` and `crm/call.summarized`.
- Email: `email_messages`, `communication_threads/events/participants`, Gmail sync (`gmail_connections`, **readonly scope**). Event `crm/email.thread_summarized`.
- **WhatsApp: none.** There is no WhatsApp provider, table or webhook anywhere in the code.
- Field meetings: `meetings`, `meeting_checkins`, `meeting_outcomes`, `calendar_connections` (0081).
- Today's Focus: `user_reminders` (one row per deal, typed reminder, `details` jsonb), `reminder_settings`, `focus_events` (0083/0084).
- Offerings: `offerings` (0066), the workspace's products. Prospect enrichment uses it for `product_fit`.
- Users/roles: `users`, `memberships` (admin / manager / rep), reporting lines.

## AI Suggestions review queue (0077, extended in 0079)

- Table `ai_suggestions`: **one row per proposed field change**. Columns: entity_type (deal, contact, lead, prospect), field (a fixed list: stage, amount, close_date, next_step, contact_*, follow_up_task, industry, size_band, product_fit, icp_score), current_value_at_suggestion, suggested_value (jsonb), **evidence_quote (required, ≤500 chars)**, source_type (call, email, enrichment), source_id, confidence, status (pending, accepted, rejected, superseded, stale), model, decided_by/at, decision_note, applied_value (edit-and-accept), live_value_at_decision. CHECK constraints pin the enums. Unique on (tenant, source, entity, field).
- `ai_suggestion_sources` is the idempotency claim per processed source (running, done, failed, skipped).
- Code: `src/lib/ai/suggestions/` (extract.ts = Claude extractor, validate.ts = verbatim-quote and value checks plus injection filtering, service.ts = claim/persist/accept/reject, appliers.ts = applies through the same server actions as a manual edit). UI: `/dashboard/suggestions`, `settings/ai-suggestions`, and the deal page card.
- Accept applies through normal RBAC and stage gates. Edit-and-accept already stores both values (suggested_value vs applied_value).

**Implication:** the spec's Diyaa "deal-update suggestions" (call/email → stage/amount/close date/next step/task with a verbatim quote) **already exist** in this shape. Vedaa's "enrich" already exists for prospects (industry, size band, product fit, ICP, with no web access).

## AI clients and cost

- Anthropic SDK 0.94 used directly in several places (suggestions extractor, prospect enrichment, prospect import parsing, manager narrative). Each has its own pattern; there is no shared wrapper. Known quirks noted in code: Sonnet 5.5 rejects a forced `tool_choice`; refusal fallback via the beta header; Haiku has no fallback.
- OpenAI (`src/lib/ai/openai.ts`, `complete.ts`, `embed.ts`) for the older copilot, summaries and embeddings, behind `AI_ENABLED` + mock mode.
- `ai_invocations` records every call (tokens, latency, status, metadata); `recordAiInvocation()`. `src/lib/intelligence/budget.ts` has a per-tenant daily **token** limit (`AI_TENANT_DAILY_TOKEN_LIMIT`), not USD.
- Older "agent learning" scaffolding exists in `src/lib/agents/` (observations, patterns, feedback, scoring boost) and tables `agent_observations`, `agent_patterns`, `agent_recommendation_feedback`. It is rule-based and has no LLM agents. The name `src/lib/agents` is taken.

## Inngest

- `src/lib/inngest/client.ts` (typed `eventType(...)`), `events.ts` (`WorkflowEvents`), and `workflows/*.ts` registered in `workflows/index.ts`. There is a local dispatcher (`local-dispatcher.ts`, `local-step.ts`) so handlers run in-process in dev and tests. `run-tracker.ts` and `workflow_runs` table. Handlers are exported separately from `createFunction` so selftests can call them with fake steps.
- Concurrency today is keyed per source (`event.data.callId`), with `retries: 3`.

## Outbound channels

- Email send: `src/lib/email/sender.ts` with providers nodemailer (SMTP), resend and console, from the **workspace sender**, not the rep's own mailbox. Gmail OAuth is **read-only**, so Saleinx cannot send as the rep through Gmail. No Microsoft 365.
- WhatsApp: none.
- Telephony: Exotel click-to-call and campaigns, plus a DNC list (`dnc_numbers`). There is **no email suppression list** and **no outreach sequences or campaigns for email** (call campaigns only).

## Project constraints from earlier decisions

- **No real Claude calls on local or test data** (user decision 2026-11-22). Selftests stub Claude. Scripts that could reach Claude blank `ANTHROPIC_API_KEY`. Live AI checks happen on a Vercel preview or production, after asking.
- The `.env` DB is **production**. The build chain applies migrations to whatever DB the build targets, so new migrations reach prod on deploy.
- Rep visibility: reps see only their own prospects (PR #35). Agents' reads must respect that when shown to users.
