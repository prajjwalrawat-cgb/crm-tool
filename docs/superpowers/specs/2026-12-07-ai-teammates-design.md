# AI Teammates — Vedaa (research) & Diyaa (sales assistant) — design

Date: 2026-12-07. Branch `feat/ai-teammates`. Source spec: the user's prompt, copied verbatim to `docs/agents/source-spec.md` (called "the spec" below). Wherever this doc says "as in the spec", that file is authoritative: the Research Card schema, the `agent_runs` and `meeting_briefs` columns, the brief contents and the Phase 5 test list. Audit of the current code: `docs/agents/00-audit.md`. Read both first. This doc records how the spec is adapted to Saleinx as it is, and which calls were made.

## Intent

Give each workspace two named AI teammates that do the prep work reps skip.

- **Vedaa** researches a company or person from the web and from what Saleinx already knows. The result is a sourced Research Card plus field suggestions.
- **Diyaa** drafts follow-ups and replies, writes meeting briefs, and proposes deal updates. She works from the whole Saleinx timeline: calls with transcripts, emails, notes, meetings and deal history.

What sets this apart from Agentforce, Breeze or Apollo is that every output visibly uses that timeline: it cites event ids and quotes. **Agents propose, people approve.** In v1 nothing reaches a customer or a CRM record without an accepted suggestion. The one exception is an opt-in Vedaa auto-fill, which only fills empty fields at confidence ≥ 0.8.

## Goals / non-goals / anti-goals

Goals (v1, approach A, chosen by the user 2026-12-07):
1. A shared agent foundation: runs, cost, caps, guardrails, context builder, prompt files, and the queue extension.
2. Vedaa: research cards for prospects, companies and leads, plus field suggestions and a research panel.
3. Diyaa: email drafts (post-call, reply, post-meeting, idle deal, first touch), reply classification, meeting briefs, and an upgraded deal-update extractor.
4. Settings → AI Teammates, review-queue upgrades, an activity feed, the admin agents page, selftests, and eval fixtures with a script.

Non-goals for v1 (keep the code shaped so each can be added later):
- **WhatsApp**, in any form: there is no provider in Saleinx. `whatsapp_draft` and `whatsapp_received` exist as enum values only, with nothing producing them.
- Sending from the rep's own mailbox. Gmail is read-only, and an approved email goes out through the existing workspace sender.
- Email sequences and outreach campaigns. "Active outreach campaign" for a first touch becomes a per-workspace switch, explained below.
- `full_auto` autonomy. It exists as a hidden enum value behind `agents_full_auto`, and nothing reads it.
- Apollo enrichment. Only the interface and a stub adapter, off unless `APOLLO_API_KEY` is set.

Anti-goals (a failure even if it "works"):
- Any customer-facing send or record write without a human accept, apart from the auto-fill exception.
- An unsourced claim about a prospect, or a claim about us that isn't in the approved claims.
- Phone numbers, emails, notes or timeline text sent to web search or enrichment.
- Real Claude spend on local or test data (standing user rule). Selftests stub Claude. Evals and live checks run only with the user's OK, on a preview or production.
- A second review queue. Agents extend `ai_suggestions` and `/dashboard/suggestions`.
- Cross-tenant reads, or a rep seeing agent output for records they can't see. Prospect visibility (PR #35) applies.

## Constraints

- Next.js 16 App Router. Read `node_modules/next/dist/docs/` before writing routes, actions or config (`AGENTS.md`).
- Drizzle schema plus hand-written idempotent SQL migrations `drizzle/0085_*.sql` and later, each with a `scripts/apply-NNNN.ts` added to the `build` chain. There are **no down migrations** (the project convention). "Up and down" from the spec becomes "replays cleanly twice", verified on the test DB.
- Every new table is a tenant table: `tenant_id`, ENABLE + FORCE RLS, the four standard policies, granted to `app_user` (pattern of 0077).
- Tests are `scripts/selftest-*.ts` run with tsx and added to `pnpm selftest`. DB selftests use only `crm-test-pg` (:15434).
- Anthropic SDK 0.94 is already installed. Facts checked 2026-12-07:
  - Models come from env: `AGENT_MODEL_REASONING` (default `claude-sonnet-5-5`) and `AGENT_MODEL_FAST` (default `claude-haiku-5-5`). The spec names both.
  - Web tools are `web_search_20260318` and `web_fetch_20260318`. Errors come back as result blocks, not exceptions.
  - Sonnet 5.5 rejects a forced `tool_choice`, so use `auto` plus `strict: true`, or `output_config.format`.
  - Send `fallbacks: "default"` with the `server-side-fallback-2026-07-01` beta on Sonnet; Haiku has none.
  - Prices: Sonnet 5.5 $2/$10 per MTok, cache read $0.10. Haiku 5.5 $0.10/$0.50.
- All new feature switches default **off**, so the migrations are inert in production until a workspace turns agents on.

## Approaches considered

- **A. Build on what exists (chosen).** Extend `ai_suggestions`, the call/email extractor, prospect enrichment, `offerings`, Today's Focus and the existing email sender. Skip WhatsApp, rep-mailbox sending and sequences. This gives the most value soonest with nothing duplicated, but the channels stay limited for now.
- **B. The full spec now.** Add a WhatsApp provider, Gmail send scope (Google verification), and sequences. This needs the user's accounts and roughly twice the work. Rejected for v1.
- **Rejected:** a separate agent service or a new suggestions table. The spec forbids duplicating the queue, and the app is one Next.js deployment.

## Design

### Where code lives

`src/lib/ai-teammates/` (`src/lib/agents/` is already taken by the older rule-based learning loop):
- `core/`: llm.ts, cost.ts, context-builder.ts, guardrails.ts, suggestions.ts, runs.ts, prompts.ts, and `tools/` for the research providers.
- `vedaa/`: schema.ts, research.ts, prompts/*.md.
- `diyaa/`: schemas.ts, drafts.ts, classify.ts, briefs.ts, deal-updates.ts, prompts/*.md.

Inngest functions go in `src/lib/inngest/workflows/ai-teammates.ts`, registered in `workflows/index.ts`. Handlers are exported separately from `createFunction`, the existing selftest pattern.

### Data model (migration 0085, plus 0086 for Focus)

- **`agent_settings`** (one row per tenant + agent_key `vedaa`|`diyaa`) replaces the spec's `agents` table, because display name and avatar are fixed in code. Columns: enabled, plus a `settings` jsonb validated by zod:
  - per-skill enabled and autonomy (`draft_only` | `approve_then_send` | hidden `full_auto`);
  - trigger toggles, `idle_days` (default 7), and `daily_cost_cap_usd` (overrides env `AGENT_DAILY_COST_CAP_USD`);
  - Vedaa `autofill_empty_fields` (default off);
  - Diyaa `first_touch_enabled` (default off; stands in for "active outreach campaign").
- **`agent_runs`**, as in the spec, plus `prompt_version`, `skip_reason` and `cost_usd numeric`. `idempotency_key` is unique per tenant: `${agent}:${skill}:${entityId}:${contentHash}`. The table is the claim, so a second identical trigger finds the row and is skipped. Index on (tenant_id, created_at).
- **`research_cards`**: entity_type `prospect` | `company` | `contact`, entity_id, version, the card jsonb, icp_score, confidence, sources, stale_after, created_by_run_id. Leads are deals, so a lead's card is its company's card, with an optional contact card. Unique on (tenant, entity_type, entity_id, version).
- **`meeting_briefs`**, as in the spec (meeting_id references `meetings`), plus `activity_fingerprint`, used to decide whether the T-2h refresh is needed.
- **Offer library = extend `offerings`** instead of adding `offer_library`. The workspace already lists its products there, and enrichment's `product_fit` already points at them. Add: one_liner, target_personas text[], pain_points text[], approved_claims jsonb [{claim, proof, source}], case_studies jsonb, banned_claims text[], tone_rules text. `offer_key` is the offering id.
- **Extend `ai_suggestions`**, adding these columns:
  - agent_key (null for the existing extractor rows), suggestion_type (`field_update` default, `stage_change`, `next_step`, `email_draft`, `whatsapp_draft`, `task`, `contact_create`);
  - payload jsonb (the draft or the diff), evidence jsonb [{event_id, event_type, quote, source_url}], edited_payload jsonb, review_reason_code text, agent_run_id.

  Changes to existing constraints:
  - Widen the entity_type, field and source_type CHECKs: add `company` and `meeting` entities, field values `competitor`, `lost_reason`, `deal_contact_role` and `contact_create`, and source `agent`.
  - Make `field` and `evidence_quote` nullable, with a CHECK that `field_update` rows still have both. A `field_update` from Vedaa puts its source URL in `evidence` and a short quote or snippet in `evidence_quote`.

  Existing rows and code keep working unchanged.
- **Feedback corpus**: the spec's `agent_feedback` is covered by the decision columns already on `ai_suggestions` (decided_by, applied_value vs suggested_value, decision_note) plus the new `review_reason_code` and `edited_payload`. No separate table. The eval export is a query.
- **`email_suppressions`**: tenant, email (normalised), reason (`unsubscribe` | `manual`), source_suggestion_or_event, created_at. Unique on (tenant, email). Diyaa never drafts to, and the send path refuses, a suppressed address.
- **0086**: add reminder type `meeting_brief` to the `reminder_type` enum, which is how a brief gets pinned in Today's Focus. It's a separate small migration because enum additions can't run inside the same transaction as their use.

### Core services

- **llm.ts**: `callStructured({ model, system, cacheable, user, schema(zod), tools? })`.
  - Structured output via `output_config.format`, or a strict tool where server tools are also used. Parse with zod; on failure, retry once with the zod errors fed back.
  - `cache_control` on the stable system prompt and the offer-library block.
  - Records tokens (input, output, cache_read), cost and latency into `agent_runs` and `recordAiInvocation`.
  - The Claude client is injected, so selftests stub it.
- **cost.ts**: the spend today per tenant (sum of `agent_runs.cost_usd`, UTC day) against the cap. Over the cap, the run is `skipped`, `skip_reason='cost_cap'`, and Claude is not called.
- **context-builder.ts**: builds a timeline for a deal, company or contact. It reads deal and stage history, calls (summary, plus the transcript when it fits), email messages, notes, meetings and outcomes, tasks and quotes. Newest first, within a token budget. Each event is `{event_id: "<type>:<uuid>", type, at, text}`. Transcripts over the budget use the stored call summary first; Haiku summarises only when there is none. It reads only inside the tenant context.
- **guardrails.ts**: rule checks first, then a Haiku pass. The rules:
  - Every prospect claim cites a `source_url` from this run's sources, or an `event_id` from the context given. Unsourced claims are stripped, and a draft left empty or incoherent is rejected.
  - A claim about us must match `approved_claims`. Any `banned_claims` hit is a hard fail.
  - Word limits: outreach ≤120, follow-up and reply ≤150, WhatsApp ≤60 (kept for later).
  - No names, numbers or dates absent from the context.
  - A hook isn't reused for another contact at the same company within 30 days, checked against stored payloads.
- **suggestions.ts**: `createSuggestion()`, a thin wrapper over the existing `persistSuggestions` with the new columns. It is the only write path for agents.
- **tools/**: `ResearchProvider` with `AnthropicWebSearchProvider` (server web search plus web fetch, `max_uses` capped), `WebsiteFetchProvider` (our own fetch: robots.txt, 10s timeout, 200KB cap, HTML to text, http/https only, no private IPs), and `EnrichmentProvider` with an Apollo stub. Every provider takes a **`ResearchSubject` type with only {companyName, domain, personName?, personTitle?}**, so PII can't be passed by construction. A selftest asserts on the outgoing payload.
- **prompts**: `.md` files under `prompts/`, with the version in front matter. Loaded through a small loader. Bundling them on Vercel (`outputFileTracingIncludes`, or importing them as text) is left to the builder: check the Next 16 docs and pick one. `prompt_version` is logged on each run.

### Inngest conventions

- One function per skill, `concurrency: { key: 'event.data.tenantId', limit: 5 }`, `retries: 3`, and `step.run` around each LLM or tool call.
- Timeline-driven triggers (email received, call transcribed) use Inngest `debounce` keyed per deal, 10 minutes.
- Idempotency comes from the `agent_runs` claim, as above, not only from Inngest.
- New events: `ai/vedaa.research_requested`, `ai/vedaa.card_ready`, `ai/diyaa.*`, `crm/meeting.created|rescheduled|completed`. The field meetings code emits the meeting events where meetings are created, updated or completed; that's a small hook into PR 1 code. Existing events (`crm/prospect.created`, `crm/lead.created`, `crm/lead.import_requested`, `crm/call.summarized`, `crm/email.thread_summarized`) are reused.

### Vedaa

- **Triggers**: `crm/prospect.created`; `crm/lead.created` (researches the lead's company, if it has no fresh card); prospect and lead CSV imports (fan-out, at most 200 per batch, throttled per tenant); the manual "Ask Vedaa to research" button; and a daily `scheduled_refresh` for companies on open deals whose card is older than 30 days.
- **Flow**: website fetch (home, about, products, careers, news pages) plus 3–5 web searches → optional enrichment → one Sonnet call that produces the Research Card (the spec's zod schema, with `offer_fit[].offer_key` = offering id, checked against the list) → guardrails.
  - Signals without a source_url are dropped; signals older than 12 months are marked stale.
  - Saleinx's own data (industry, existing deals) is included as internal context. That context goes to Claude, never to the search tools.
- **Overlap with existing prospect enrichment**: when Vedaa is on for a workspace, the old `enrichProspect` yields, because Vedaa's field_suggestions cover industry, size_band, product_fit and icp_score. This avoids duplicate suggestions.
- **Field suggestions** go to the queue as `field_update`. With auto-fill on, a suggestion is applied directly only when the field is empty and confidence ≥ 0.8. It is applied through the same applier as an accept, under a system actor, with an activity log entry "Vedaa filled X from <source>". The suggestion row is stored as accepted by `agent:vedaa`, for the audit.
- When the card is done, Vedaa emits `ai/vedaa.card_ready`.
- **UI**: a "Vedaa's research" panel on the prospect drawer, the company page and the deal page (for a lead, the company's card). It shows sources, the ICP score with reasons, offer-fit bars, hooks, open questions, the generated time and a Re-research button. Visibility follows the entity.

### Diyaa

- **Drafts**: `email_draft` suggestions, each with {channel, to (contact id), subject, body, reasoning, cited_event_ids, cited_source_urls, cta, next_step: {text, date}, confidence}. Every draft proposes exactly one dated next step. Triggers:
  - `crm/call.summarized` → post-call follow-up;
  - `crm/email.thread_summarized` with an inbound last message → classify, then maybe a reply;
  - `crm/meeting.completed` → recap and next steps;
  - daily `deal_idle` (no activity for N days);
  - `ai/vedaa.card_ready` → first touch, only when `first_touch_enabled` is on and the lead has a contact email.

  Inputs: the context builder, the research card, the offerings block and the rep's tone settings. The signature is the user's name and designation from their profile.
- **Approve**: "Approve & send" uses the existing `sendEmailAction` path and workspace sender, recorded through `send-integration`. "Edit & approve" stores `edited_payload`. A suppressed recipient blocks the send. Autonomy `draft_only` means approve only copies the draft into an email draft for the rep; there is no send.
- **Reply classification** (Haiku, on inbound email): one of interested, meeting_request, not_now, wrong_person, objection, unsubscribe, ooo.
  - unsubscribe → add to `email_suppressions`, supersede pending drafts to that address, no draft. There are no sequences to stop yet; the suppression is what later sequences will check.
  - ooo → no reply draft; a `task` suggestion to follow up the day after the parsed return date, or 7 days if none is found.
  - interested or meeting_request → a reply draft, plus a high-priority Focus row for the deal (reuse the reminder machinery, with `details.reason='hot_reply'`).
- **Meeting briefs**: on meeting created or rescheduled, the function sleeps until T-24h (`step.sleepUntil`), generates a brief, then sleeps to T-2h and regenerates only if the deal's activity fingerprint changed. A reschedule or cancel cancels the waiting run (`cancelOn`). There is also a manual "Brief me".
  - Contents: the spec's list.
  - Shown on the meeting card in Field (My day / Today) and pinned as a `meeting_brief` Focus reminder.
  - The optional short version (≤8 lines with a deep link) goes by email via the existing Focus email path. WhatsApp is out.
- **Deal-update suggestions**: extend the existing extractor (`src/lib/ai/suggestions/extract.ts`) rather than writing a new one. It gets meeting outcomes as a source, the new fields (`competitor`, `lost_reason`, `deal_contact_role`, `contact_create`), the context builder's event ids in `evidence`, and a rule that a stage move backwards needs a quote giving the reason (enforced in validate.ts).
  - Budget status isn't a deal field, so it goes into `next_step` and the evidence, not a new column. My call; add a field later if wanted.
  - The PR 3 overlap: tasks from meeting notes. Whichever lands second dedupes against the other, matching on same deal + similar title + due date.

### Settings, queue, feed, admin

- **Settings → AI Teammates** (`/dashboard/settings/ai-teammates`, admin): agent and skill toggles, autonomy (`full_auto` hidden unless `agents_full_auto`), triggers, idle days, cost cap, auto-fill and first touch. The offer library editor extends `/dashboard/settings/offerings` with the new columns.
- **Review queue** (`/dashboard/suggestions`): filters by agent, skill, confidence and entity; agent avatars; an evidence drawer with quotes, links and timeline deep links; draft preview and editing; bulk approve only for suggestions with confidence ≥ 0.8; and reject with a reason code (wrong_fact, wrong_tone, not_relevant, duplicate, other).
- **Activity feed**: `activity_logs` entries with actor `agent:vedaa` / `agent:diyaa`, for example "Vedaa researched Jindal Stainless (4 signals, ICP 82)".
- **Admin**: `/dashboard/ops/agents`, admin only. The app has no `/admin` area; Ops is where AI stats live today. It shows the runs table, failures, the accept/edit/reject rate per agent and skill, and cost per day.

### Tests and evals

- Selftests with a stubbed Claude (`ANTHROPIC_API_KEY` blanked) cover everything in the spec's Phase 5 list. They run on `crm-test-pg`: zod retry, guardrails, idempotency, cost cap, suppression, the PII payload, tenant isolation (tenant A's context builder and runs can't see tenant B), and the stubbed integration flow from lead → card → draft → approve (mocked send) → "interested" reply → reply draft + Focus row.
- `evals/agents/` fixtures: 15 leads, 10 transcripts and 10 replies. `pnpm eval:agents` runs them against the real API and writes `evals/agents/report.md`. **It is built but not run without the user's OK.** The script refuses to run unless `AGENT_EVAL_CONFIRM=yes`. Same for "Vedaa on 3 real domains": run on a preview with the user's go-ahead.

### Decided by the user (2026-12-07)

- **Who sends.** Only the deal owner can "Approve & send" a Diyaa email. It goes out under the owner's name and signature, read from their profile. Managers and admins can view, edit and reject a draft, but not send it. `email_messages` records the owner as the sender, and the suggestion's `decided_by` records them as the approver.
- **Unsubscribe on first touch.** First-touch emails carry a one-click unsubscribe:
  - a footer link to a public, unauthenticated page with a signed token (tenant + email, HMAC, no expiry, single purpose);
  - `List-Unsubscribe` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click` headers.

  Clicking adds the address to `email_suppressions` (reason `unsubscribe`). Follow-ups and replies inside an existing conversation carry no link. The public route gets its own security review: rate limiting, no data shown beyond a confirmation, and tokens that can't be enumerated. It ships in PR 2.

### Calls settled after the builder check (marked as my calls; the user can override)

- **Replies to Diyaa's emails.** Approved sends set `Reply-To` to the sending rep's email address. Reply classification runs on what Gmail sync ingests, so it covers reps who have Gmail connected. For a rep without Gmail, a reply still reaches them; Saleinx just doesn't see it. The settings page says so.
- **Cost cap.** One cap per **workspace** across both agents, stored on the Diyaa/Vedaa settings page as a single workspace value (not per agent). Default `AGENT_DAILY_COST_CAP_USD=5`. Web search uses count at $10 per 1,000 searches, added to `cost_usd`. Before each LLM call the run checks spend so far plus a pre-estimate of that call.
- **PRs, in order**, each merged before the next starts:
  1. Foundation + Vedaa + settings (0085).
  2. Diyaa drafts, reply classification and suppressions, plus queue upgrades.
  3. Meeting briefs + Focus (0086). This one starts after `feat/field-map` (PR 2a) merges, since it touches the same Field meeting code.
  4. Deal-update upgrade + admin agents page + evals.
- **Focus rows.** 0086 adds two reminder types, `meeting_brief` and `hot_reply`. A meeting with no deal gets its brief on the Field meeting card only, because Focus rows require a deal.

### Rollout

- Migrations are inert in production (everything defaults off).
- The PR is merged before any workspace turns agents on.
- The first live run is on a Vercel preview with the user present.

## Left to the builder

- How prompts are bundled.
- Exact Inngest step names.
- UI layout within the existing component library.
- How each trigger finds its "contact email".
- The prompt wording.
- Thresholds not fixed above (`web_search` max_uses, token budgets).
