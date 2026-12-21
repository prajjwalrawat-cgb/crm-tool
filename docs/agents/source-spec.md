# Claude Code Prompt — Saleinx AI Agents: Vedaa (Research) & Diyaa (Sales Assistant)

> Paste everything below this line into Claude Code at the root of the Saleinx repo.

---

You are working in the **Saleinx** CRM codebase (Node.js/TypeScript backend, React frontend, PostgreSQL, Inngest for background jobs, Anthropic Claude API for AI). Build two named AI agents that work as "teammates" inside Saleinx:

- **Vedaa**: lead research and enrichment.
- **Diyaa**: outreach and follow-up drafts, meeting briefs, and deal-update suggestions.

Hard rule for both agents: **they propose, people approve.** In v1 nothing an agent produces is sent to a customer or written to a CRM record without going through the existing AI Suggestions accept/reject review queue. The one exception is an opt-in per-tenant "auto-fill empty fields" setting for Vedaa.

Competitive context, to set the bar: Salesforce Agentforce SDR, HubSpot Breeze prospecting agent, Dreamteam AI CRM, Apollo AI. Our edge is that the agents read **the whole Saleinx timeline**: Exotel call transcripts, WhatsApp, email, notes, deal history, and field meetings. Every output must show that it used that context.

---

## Phase 0 — Audit before building (do not skip)

Read the codebase and write `docs/agents/00-audit.md` covering:

- ORM/query layer, migration tool, and multi-tenancy model (tenant_id column? schema-per-tenant?).
- Existing entities and table names: leads, contacts, accounts/companies, deals, activities/timeline, calls + transcripts, WhatsApp messages, emails, notes, field meetings, Today's Focus, users/roles.
- The **AI Suggestions review queue**: schema, API routes, UI components, and accept/reject handlers. Agents must **extend** it, not duplicate it.
- The existing Claude API client wrapper (if any), env/config conventions, Inngest client and function registration, logging, feature flags, and the test framework.
- Existing outbound channels: email sending (Gmail/M365 OAuth?), WhatsApp provider, Exotel.

Then write `docs/agents/01-plan.md`: the list of files to create or modify, migrations, and any deviation from this spec with your reason. Proceed after writing the plan. Stop and ask only if something here directly contradicts the existing architecture.

---

## Phase 1 — Shared agent foundation

### Data model (migrations, tenant-scoped, with indexes on tenant_id + FK columns)

- `agents`: id, tenant_id, key (`vedaa` | `diyaa`), display_name, avatar_url, enabled, settings JSONB (autonomy, triggers, caps), created_at.
- `agent_runs`: id, tenant_id, agent_key, skill (`research`, `enrich`, `outreach_draft`, `followup_draft`, `meeting_brief`, `deal_update`), trigger (`manual`, `lead_created`, `csv_import`, `call_transcribed`, `email_received`, `whatsapp_received`, `meeting_scheduled`, `meeting_completed`, `deal_idle`, `scheduled_refresh`), entity_type, entity_id, idempotency_key (unique), status (`queued`, `running`, `succeeded`, `failed`, `skipped`), model, input_tokens, output_tokens, cache_read_tokens, cost_usd, latency_ms, error, created_at, finished_at.
- `research_cards`: id, tenant_id, entity_type (`lead` | `account` | `contact`), entity_id, version, card JSONB (schema below), icp_score, confidence, sources JSONB, stale_after, created_by_run_id.
- `meeting_briefs`: id, tenant_id, meeting_id, deal_id, brief JSONB, version, generated_for (`T-24h` | `T-2h` | `manual`), created_by_run_id.
- `offer_library`: id, tenant_id, offer_key (e.g. `safeops360`, `outsystems_services`, `it_staffing`), name, one_liner, target_personas[], pain_points[], **approved_claims** JSONB [{claim, proof, source}], case_studies JSONB, **banned_claims** text[], tone_rules text, active.
- **Extend** the existing AI suggestions table (add columns, do not replace it): agent_key, suggestion_type (`field_update`, `stage_change`, `next_step`, `email_draft`, `whatsapp_draft`, `task`), target_entity_type, target_entity_id, payload JSONB (diff or draft), evidence JSONB [{event_id, event_type, quote, source_url}], confidence (0–1), edited_payload JSONB, review_reason text, agent_run_id.
- `agent_feedback`: suggestion_id, user_id, verdict (`accepted`, `edited`, `rejected`), reason_code, free_text. This is the eval corpus.

### Core services (`src/agents/core/`)

- `llm.ts`: Claude client wrapper. Models come from env: `AGENT_MODEL_REASONING` (default `claude-sonnet-5-5`) and `AGENT_MODEL_FAST` (default `claude-haiku-5-5`, used for classification and guardrails). Requirements:
  - Structured output via tool-use and a JSON schema, validated with **zod**. On a validation failure, retry once with the validation errors fed back.
  - **Prompt caching** on the stable system prompt and offer library block.
  - Record tokens and cost to `agent_runs`.
  - A per-tenant daily cost cap (`AGENT_DAILY_COST_CAP_USD`). When the cap is hit, the run is `skipped` with reason `cost_cap`.
- `context-builder.ts`: assembles the deal/lead timeline into a compact, token-budgeted context. Order is newest first. Transcripts are summarised when they run past the budget. Every event carries its `event_id` so agents can cite it.
- `guardrails.ts`: a second pass using the fast model plus rule checks:
  - Every factual claim about the prospect must map to a source URL or a timeline `event_id`. Unsourced claims are removed or the draft is rejected.
  - Every claim about *our* company must exist in `offer_library.approved_claims`. Anything in `banned_claims` means a hard fail.
  - Length limits: outreach ≤ 120 words, follow-up ≤ 150, WhatsApp ≤ 60.
  - No invented names, numbers, dates or meetings.
  - Personalisation hooks are not reused across contacts at the same account within 30 days.
- `suggestions.ts`: one function, `createSuggestion()`, used by every agent to push into the review queue.
- `tools/`: a `ResearchProvider` interface with implementations:
  - `AnthropicWebSearchProvider`: Anthropic server-side web search tool. Check the current tool type string and its parameters on docs.claude.com before coding.
  - `WebsiteFetchProvider`: server-side fetch plus HTML-to-text with robots.txt respected, a 10s timeout, and a 200KB cap.
  - `EnrichmentProvider` stub with an Apollo adapter, disabled unless `APOLLO_API_KEY` is set.
  - **Never** send phone numbers, personal emails or internal notes to external search or enrichment providers. Send only company name, domain, and the person's name plus title.

### Inngest conventions

- One Inngest function per skill, with `concurrency: { key: event.data.tenantId, limit: 5 }`. Use the idempotency key `${agent}:${skill}:${entityId}:${contentHash}`, 3 retries with exponential backoff, and `step.run` around each LLM or tool call.
- Debounce timeline-driven triggers (e.g. several WhatsApp messages in a row) by 10 minutes per deal.

---

## Phase 2 — Vedaa (lead research & enrichment)

**Triggers:** `lead/created`, `lead/csv_imported` (fan-out, max 200 per batch, throttled), a manual "Ask Vedaa to research" button, and `scheduled_refresh` for cards older than 30 days on open deals.

**Flow:**

- Fetch the company website (home, about, products, careers, news/press pages) and run 3–5 targeted web searches: company plus recent news, expansions/plants/projects, leadership changes, tech stack/hiring signals, and regulatory or safety incidents if the account is industrial.
- Optional enrichment provider for firmographics.
- Produce a **Research Card** (zod schema in `src/agents/vedaa/schema.ts`):

```ts
{
  company: { name, domain, summary, industry, sub_industry, size_band, revenue_band?, hq, locations: string[], ownership?: string },
  person?: { name, title, function, seniority, likely_priorities: string[] },
  signals: [{ type: 'expansion'|'hiring'|'leadership_change'|'funding'|'regulatory'|'incident'|'tech'|'news', summary, date?, source_url }],
  pain_hypotheses: [{ pain, why_we_think_so, linked_signal_idx: number[] }],
  offer_fit: [{ offer_key, fit_score: 0-100, rationale }],   // from offer_library only
  icp_score: 0-100, icp_reasons: string[],
  personalisation_hooks: [{ hook, source_url }],              // max 3, each must be sourced
  recommended_first_touch: { channel: 'email'|'call'|'whatsapp'|'linkedin', angle },
  field_suggestions: [{ field, current_value, suggested_value, source_url, confidence }],
  open_questions: string[],
  confidence: 0-1
}
```

- Signals without a `source_url` are discarded. Dates older than 12 months are flagged as stale.
- `field_suggestions` become `field_update` suggestions in the review queue. If the tenant has turned on `vedaa.autofill_empty_fields`, they are applied directly **only** when the CRM field is empty and confidence ≥ 0.8, with an activity log entry "Vedaa filled X from <source>".
- When a card is complete, emit `vedaa/card.ready`. Diyaa listens for this event to draft a first touch if the lead is in an active outreach campaign.

**UI:** a "Vedaa's research" panel on the lead/account page. It shows the card with clickable sources, the ICP score with reasons, an offer-fit bar, hooks, a "Re-research" button, and the time the card was generated.

---

## Phase 3 — Diyaa (sales assistant)

### Outreach & follow-up drafts
- **Triggers:**
  - `vedaa/card.ready` (first-touch outreach, campaign leads only).
  - `call/transcribed` (post-call follow-up).
  - `email/received` and `whatsapp/received` (reply draft).
  - `meeting/completed` (recap + next steps).
  - `deal/idle` (no activity for N days, tenant-configurable, default 7).
- **Inputs:** the timeline context, the research card, the offer library, and the rep's signature and tone settings.
- **Output:** a draft with channel, subject, body, `reasoning` (one line), `cited_event_ids`, `cited_source_urls`, `cta` and `confidence`. It always proposes **one** clear next step with a specific date or time.
- **Reply classification** uses the fast model, on inbound email and WhatsApp: `interested`, `meeting_request`, `not_now`, `wrong_person`, `objection`, `unsubscribe`, `ooo`.
  - `unsubscribe`: add to the suppression list and stop all sequences. No draft is written.
  - `ooo`: reschedule the follow-up to after the return date.
  - `interested` / `meeting_request`: draft a reply and add the deal to Today's Focus as high priority.
- Drafts go to the review queue as `email_draft` / `whatsapp_draft`. Approving one sends it through the existing channel integration. "Edit & approve" stores both versions for evals.

### Meeting briefs
- **Triggers:** a field meeting or calendar meeting is created, which schedules a brief at **T-24h** and a refresh at **T-2h** (only if there is new activity). There is also a manual "Brief me" button.
- **Brief contents (zod schema):**
  - Attendees with role and stance, where known.
  - Account snapshot from the Vedaa card.
  - Deal stage, value, age and history.
  - The last 3 interactions summarised, with event links.
  - Open objections and questions.
  - Competitor mentions.
  - The proof points to use, from the offer library.
  - A recommended agenda.
  - 3 talk tracks.
  - Risks.
  - "What a win looks like today".
- **Delivery:** shown on the meeting card and the Saleinx field meetings day board, and pinned in Today's Focus. Optionally pushed to the rep by WhatsApp or email as a short version (≤ 8 lines) with a deep link.

### Deal-update suggestions
- **Triggers:** `call/transcribed`, `meeting/completed`, and an inbound email/WhatsApp classified as substantive.
- Extract proposed changes as **field-level diffs**:
  - Stage, amount, close date, next step and next-step date.
  - Decision makers and their roles.
  - Budget status, competitor, and the loss-risk reason.
  - New contacts mentioned (name, role), which become contact-create suggestions.
  - Tasks the rep promised ("I'll send the proposal by Friday"), which become `task` suggestions with a due date.
- Every suggestion carries a **verbatim evidence quote** and its `event_id`. If there is no evidence, there is no suggestion.
- Never suggest moving a stage backwards without a quote that shows a reason.

---

## Phase 4 — Settings, UI, observability

- **Settings → AI Teammates:**
  - Enable or disable each agent and each skill.
  - Autonomy per skill (`draft_only` | `approve_then_send`). Also add a `full_auto` enum value that is **hidden and disabled** behind feature flag `agents_full_auto`.
  - Trigger toggles, the idle-days threshold, the daily cost cap, Vedaa's auto-fill toggle, and an offer library editor (CRUD for offers, approved claims, banned claims, case studies).
- **Review queue upgrades:**
  - Filter by agent, skill, confidence and entity.
  - Agent avatar on each card.
  - Evidence drawer (quotes, sources, timeline links).
  - Edit before approve.
  - Bulk approve (only for suggestions with confidence ≥ 0.8).
  - Reject with a reason code (`wrong_fact`, `wrong_tone`, `not_relevant`, `duplicate`, `other`).
- **Activity feed:** entries such as "Vedaa researched Jindal Stainless (4 signals, ICP 82)" and "Diyaa drafted a follow-up after your call with …".
- **Admin page `/admin/agents`:**
  - Runs table with status, tokens, cost and latency.
  - Failure reasons.
  - Accept/edit/reject rate per agent and skill (the core quality metric).
  - Cost per tenant per day.

---

## Phase 5 — Tests & evals

- Unit tests with a mocked Claude client covering:
  - zod validation and the retry on bad JSON.
  - The guardrails: an unsourced claim is stripped, a banned claim is a hard fail, length limits hold.
  - Idempotency (the same trigger twice gives one run).
  - The cost-cap skip.
  - The suppression list blocks drafts.
  - PII never reaches the research providers (assert on the outbound payload).
- **Eval fixtures** in `evals/agents/`:
  - 15 sample leads (Indian manufacturing/EPC/BFSI mix) with expected ICP bands.
  - 10 labelled call transcripts with expected deal-update diffs.
  - 10 inbound replies with expected classifications.
- Add an `npm run eval:agents` script that runs them against the real API, scores precision/recall on deal updates and classification accuracy, and writes `evals/agents/report.md`.
- Integration test: a lead is created, Vedaa's card is ready, Diyaa's first-touch draft lands in the queue, it is approved, the send is mocked, the inbound reply "interested" arrives, it is classified, a reply draft is created, and the deal appears in Today's Focus.

---

## Constraints

- TypeScript strict mode, no `any` in agent code. All LLM I/O goes through zod schemas.
- All prompts are stored as versioned files in `src/agents/<agent>/prompts/*.md` (not inline strings), and `prompt_version` is logged on every run.
- Every query is tenant-scoped. Add a test that tenant A's agent can never read tenant B's timeline.
- Nothing sends to a customer without an approved suggestion in v1.
- Respect the existing code style, folder structure and component library. Do not introduce a new ORM or state library.
- Secrets only from env. Update `.env.example` with every new variable.

---

## Verification checklist (complete and report on each item at the end)

- [ ] `docs/agents/00-audit.md` and `01-plan.md` written; deviations explained.
- [ ] Migrations run clean up and down; the existing AI suggestions table is extended, not duplicated.
- [ ] Vedaa produces a valid card for 3 real test domains; every signal and hook has a working source URL.
- [ ] Vedaa field suggestions appear in the review queue; auto-fill only touches empty fields at ≥ 0.8 confidence.
- [ ] Diyaa post-call follow-up cites transcript `event_id`s and proposes one dated next step.
- [ ] A meeting brief is generated at T-24h, refreshed at T-2h only when there is new activity, and visible on the meeting card and in Today's Focus.
- [ ] Deal-update suggestions all carry verbatim evidence quotes; no stage regression without one.
- [ ] Reply classifier: an unsubscribe hits the suppression list and stops all sequences; an OOO reschedules.
- [ ] Guardrails strip unsourced and banned claims (tests green).
- [ ] Idempotency, per-tenant concurrency, debounce and cost cap verified.
- [ ] No PII in research provider payloads (test green).
- [ ] Tenant isolation test green.
- [ ] `/admin/agents` shows runs, cost, and accept/edit/reject rates.
- [ ] `npm run eval:agents` runs and writes a report; include the scores in your final summary.
- [ ] `.env.example` updated; README section "AI Teammates" added.

When finished, give me: the files changed, migrations added, the eval scores, known gaps, and the 3 most valuable next improvements.
