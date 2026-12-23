# AI Teammates PR 2 — Diyaa drafts, reply sorting, do-not-email list — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Diyaa drafts cited follow-up / reply / idle / first-touch emails into the review queue, sorts inbound replies, keeps a do-not-email list with a safe one-click unsubscribe, and sends approved drafts under the deal owner's name.

**Architecture:** New code lives in `src/lib/ai-teammates/diyaa/` and reuses PR 1's core (`callStructured`, `claimRun`/`finishRun`, `checkCap`, `buildContext`, guardrails, `createSuggestion`, `agentActive`). Inngest functions in a new `src/lib/inngest/workflows/diyaa.ts` fan triggers into one debounced draft function. Sending reuses the email_messages insert-then-`deliverEmail` path; per-message From / Reply-To / headers ride in `email_messages.metadata.outbound` so retries keep them.

**Tech Stack:** Next.js 16.2 App Router (read `node_modules/next/dist/docs/` before routes, server actions, middleware), Drizzle + hand-written idempotent SQL, Postgres RLS, Inngest 4 (+ local dispatcher), @anthropic-ai/sdk 0.94, zod 4, tsx selftests.

**Spec:** `docs/superpowers/specs/2026-12-22-ai-teammates-pr2-diyaa-design.md` (parent: `docs/superpowers/specs/2026-12-07-ai-teammates-design.md`).

## Global Constraints

- Work only in the worktree `C:\Users\CGB India\Desktop\CRM\crm-tool-diyaa` on branch `feat/diyaa-drafts`. Run `npx pnpm@10 install` once before Task 1. Use `npx pnpm@10` / `npx tsx`, never global pnpm.
- Tests run ONLY against `postgres://postgres:crmtest@127.0.0.1:15434/crm_test`. `.env` is PRODUCTION: never run selftests, seeds, `pnpm build` or `next build` against it. DB selftests refuse to run unless `DATABASE_URL` contains `:15434/crm_test` (copy the guard from `scripts/selftest-ai-teammates-db.ts`).
- No real Claude calls: every selftest sets `process.env.ANTHROPIC_API_KEY = ''` and passes a stub `create` (`LlmCreate`). No real Gmail calls: body fetch is injected.
- Never copy secret values out of `.env` / `.env.local`. Never remove `EMAIL_PROVIDER=console` or the SUPABASE stub from `.env.local`.
- Migration is **0086**: `drizzle/0086_diyaa.sql` + `scripts/apply-0086.ts`, appended to the `build` chain after `apply-0085.ts`. Idempotent, no down migration. Enum additions in their own statement. Widened CHECKs use 0085's guarded `DO $$` pattern (marker value `'classify_reply'`).
- New tables are tenant tables: `ENABLE` + `FORCE ROW LEVEL SECURITY` and the four policies, copied from 0085's `agent_runs` block.
- Agent gating: an action runs only when `organization_settings.ai_enabled` AND Diyaa `enabled` AND the skill AND the trigger are on (`agentActive(tenantId, 'diyaa', skill, trigger)`). Everything defaults off.
- Skills: `followup_draft` covers post_call, reply, idle; `outreach_draft` covers first_touch; `classify_reply` (new) is gated by `agentActive(tenantId,'diyaa','followup_draft','email_received')`, never shown in settings.
- Triggers recorded on runs: post_call → `call_transcribed`, reply + classification → `email_received`, idle → `deal_idle`, first_touch → `lead_created` (plus `firstTouchEnabled`).
- Models: drafts `reasoningModel()` (Sonnet), classification `fastModel()` (Haiku). The workspace cost cap (`checkCap`) is shared with Vedaa.
- Word limits (`WORD_LIMITS`): follow-up and reply ≤150, first touch ≤120. Hook reuse window 30 days.
- Classification below confidence **0.6** is treated as `other`. Fetched body capped at **8,000** characters and NEVER stored.
- Idle cap **50** drafts per tenant per day; bulk approve cap **50** per click, only `field_update` with confidence ≥ **0.8**, never `email_draft`.
- Draft idempotency key for runs: `idempotencyKey('diyaa', skill, entityId, contentHash([...]))`; send idempotency key: `diyaa:<suggestionId>`.
- Actor strings: `DIYAA_ACTOR` (`'agent:diyaa'`).
- Reject reason codes: `REVIEW_REASON_CODES` (`wrong_fact`, `wrong_tone`, `not_relevant`, `duplicate`, `other`).
- Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Commit by path. No push, no merge.

## Rulings made while planning (spec silent or contradictory)

- **Unsourced claims:** the spec's Tests line says "stripped"; its decisions say "one retry, then skip `unsourced_claims`". The plan follows the decision.
- **Classification storage:** a small `email_classifications` table (agent_runs has no output column). One row per inbound email.
- **Per-message sender fields:** stored in `email_messages.metadata.outbound = { from, replyTo, headers }` (no new columns); `deliverEmail` reads them, so a retry keeps them.
- **OOO follow-up:** written as a `field_update` with field `follow_up_task` (the existing 0077 shape and applier), not a new `task` type. The queue is widened to `email_draft`; no producer writes `task` in PR 2.
- **10-minute debounce:** triggers send `ai/diyaa.draft_requested`; the `diyaa-draft` Inngest function has `debounce: { key: 'event.data.entityId + "-" + event.data.kind', period: '10m' }`. The local dispatcher ignores debounce; idempotency + supersede covers it locally.
- **hot_reply eligibility:** follows Focus's own deal eligibility (`FOCUS_STAGES`, + `lead` when the user includes leads).
- **Unsubscribe routes:** GET page `src/app/unsubscribe/[token]/page.tsx`; POST endpoint `src/app/api/public/unsubscribe/[token]/route.ts` (form POST and RFC 8058 one-click). `List-Unsubscribe` points at the API URL.

## Review Focus

1. **Header injection through the owner's display name** (a name with `"`, `\r\n`, `<`): From must stay one well-formed header, so `buildFromHeader` strips CR/LF and escapes quotes. Test in Task 3.
2. **Email case and whitespace** (`" Bob@X.com "` vs `bob@x.com`): suppression lookups, inserts and the send-time re-check must all normalise. Test in Task 2 and Task 6.
3. **Double send from a fast double click or two tabs, including after the first send failed:** one `email_messages` row per suggestion; the suggestion is accepted only when the send succeeded. Test in Task 6.
4. **An inbound reply that ingest attached to a contact, or to a guessed deal (`needsReview`), saying "unsubscribe":** the address is listed, and there's no draft and no Focus row. Test in Task 7.
5. **A tampered, truncated or other-tenant unsubscribe token, and link scanners that GET:** a generic page, nothing listed, no data leaked. Test in Task 13.

---

### Task 1: Migration 0086 + schema

**Files:**
- Create: `drizzle/0086_diyaa.sql`, `scripts/apply-0086.ts` (copy `apply-0085.ts`, change the file name)
- Create: `src/db/schema/diyaa.ts`; Modify: `src/db/schema/index.ts` (export it)
- Modify: `src/db/schema/ai-teammates.ts` (`AGENT_SKILLS` += `'classify_reply'`)
- Modify: `src/db/schema/activity-logs.ts` (`ACTIVITY_ACTIONS` += `'agent_drafted'`, `'agent_email_sent'`, `'agent_unsubscribed'`, `'agent_hot_reply'`)
- Modify: `package.json` (append `&& tsx scripts/apply-0086.ts` after `apply-0085.ts` in `build`; add `selftest:diyaa` and `selftest:diyaa-db` scripts in the same style as `selftest:ai-teammates(-db)`)
- Test: `scripts/selftest-diyaa-db.ts` (new; harness and guard copied from `selftest-ai-teammates-db.ts`)

**Interfaces:**
- Produces: the `emailSuppressions` table (`id uuid pk`, `tenantId`, `email text`, `reason 'unsubscribe'|'manual'`, `source 'link'|'one_click'|'reply'|'manual'`, `sourceRef text null`, `createdBy text null`, `createdAt`), unique `(tenant_id, email)`, with CHECKs on reason and source; and the `emailClassifications` table (`id`, `tenantId`, `emailId uuid` unique per tenant, `entityType text`, `entityId uuid`, `label text`, `confidence real`, `bodySource 'gmail'|'snippet'`, `runId uuid null`, `createdAt`), with a CHECK on label in `interested, meeting_request, not_now, wrong_person, objection, unsubscribe, ooo, other` and an index `(tenant_id, entity_id, created_at)`. Exported types `EmailSuppression`, `EmailClassification`, plus `SUPPRESSION_REASONS`, `SUPPRESSION_SOURCES`, `REPLY_LABELS` and `type ReplyLabel`.
- SQL only (TS enum change waits for Task 8): `ALTER TYPE reminder_type ADD VALUE IF NOT EXISTS 'hot_reply';` in its own statement.

- [ ] **Step 1:** Write `selftest-diyaa-db.ts` checks:
  - `0086 replays twice cleanly` (run the apply script twice);
  - `agent_runs accepts skill classify_reply`;
  - `reminder_type has hot_reply`;
  - `email_suppressions unique per tenant` (the second insert of the same tenant+email conflicts; a different tenant succeeds);
  - `RLS isolates email_suppressions and email_classifications` (in tenant B's context, tenant A's rows are invisible), following the RLS check style in `selftest-ai-teammates-db.ts`.
- [ ] **Step 2:** Run `DATABASE_URL=postgres://postgres:crmtest@127.0.0.1:15434/crm_test npx tsx --require ./scripts/_shim-server-only.cjs scripts/selftest-diyaa-db.ts`. Expected: FAIL (tables missing).
- [ ] **Step 3:** Write the SQL and schema:
  - SQL statement order: the enum value first, its own statement; then the tables, RLS and policies; then the guarded `agent_runs_skill_check` rewrite (marker `'classify_reply'`, full list = 0085's list + `classify_reply`).
  - Run `apply-0086.ts` against the test DB.
- [ ] **Step 4:** Re-run the selftest. Expected: all PASS. Then run `npx tsc --noEmit -p .` and expect no new errors.
- [ ] **Step 5:** Commit `feat(diyaa): migration 0086 — suppressions, reply classifications, hot_reply, classify_reply`.

### Task 2: Do-not-email list + unsubscribe token

**Files:**
- Create: `src/lib/ai-teammates/diyaa/suppressions.ts`, `src/lib/ai-teammates/diyaa/unsubscribe-token.ts`
- Modify: `.env.example` (`UNSUBSCRIBE_SECRET=` with a one-line comment: "HMAC key for unsubscribe links; first-touch drafts are refused without it")
- Test: `scripts/selftest-diyaa.ts` (new, no DB) and `scripts/selftest-diyaa-db.ts`

**Interfaces:**
- Produces (suppressions.ts, all tenant-scoped, run inside `tenantTransaction` unless a `tx` is passed):
  - `normaliseEmail(e: string): string` (trim + lower-case);
  - `isSuppressed(tenantId: string, email: string, tx?: Tx): Promise<{ suppressed: boolean; since: Date | null }>`;
  - `suppressedAmong(tenantId: string, emails: string[]): Promise<Map<string, Date>>`;
  - `addSuppression(input: { tenantId: string; email: string; reason: 'unsubscribe' | 'manual'; source: 'link' | 'one_click' | 'reply' | 'manual'; sourceRef?: string | null; createdBy?: string | null }, tx?: Tx): Promise<{ added: boolean }>` (`ON CONFLICT DO NOTHING`; when added, it also calls `supersedePendingDraftsTo`);
  - `removeSuppression(tenantId: string, id: string): Promise<boolean>`;
  - `listSuppressions(tenantId: string, limit = 500): Promise<EmailSuppression[]>`;
  - `supersedePendingDraftsTo(tx: Tx, tenantId: string, email: string): Promise<number>` (sets status `superseded` on pending `email_draft` rows where `lower(payload->'to'->>'email') = email`).
- Produces (unsubscribe-token.ts):
  - `signUnsubscribeToken(p: { tenantId: string; email: string }): string | null` (null when `UNSUBSCRIBE_SECRET` is unset or blank). The format is `base64url(JSON{t,e})` + `.` + `base64url(HMAC-SHA256(secret, payloadPart))`.
  - `verifyUnsubscribeToken(token: string): { tenantId: string; email: string } | null`. It uses `timingSafeEqual` with a length check first, returns null on any malformed input, and returns a normalised email.
  - `maskEmail(e: string): string`: `"jane.doe@acme.com"` becomes `"j•••@acme.com"`.
  - `unsubscribeUrl(token: string): string`: the app base URL from the existing env helper used for absolute links, plus `/api/public/unsubscribe/<token>`.
  - `unsubscribePageUrl(token: string): string`: the same base URL, plus `/unsubscribe/<token>`.

- [ ] **Step 1:** Write unit checks in `selftest-diyaa.ts`:
  - `sign→verify round-trips and normalises " Bob@X.com " to "bob@x.com"`;
  - `a flipped byte in sig or payload → null`;
  - `token signed with another secret → null`;
  - `missing secret → sign returns null`;
  - `garbage strings ("", ".", "a.b.c", 5000 chars) → null`;
  - `maskEmail("jane.doe@acme.com") === "j•••@acme.com"`.
- [ ] **Step 2:** Write DB checks:
  - `addSuppression twice → added true then false`;
  - `isSuppressed matches case-insensitively`;
  - `adding supersedes a pending email_draft to that address and leaves other addresses pending`;
  - `tenant B never sees tenant A's entry`.
- [ ] **Step 3:** Run both suites and confirm they fail.
- [ ] **Step 4:** Implement both files.
- [ ] **Step 5:** Run both suites and confirm they pass.
- [ ] **Step 6:** Commit `feat(diyaa): do-not-email list and signed unsubscribe tokens`.

### Task 3: Email transport — From name, Reply-To, headers

**Files:**
- Modify: `src/lib/email/providers/types.ts` (`EmailMessageToSend` += `replyTo?: string; headers?: Record<string, string>`)
- Modify: `src/lib/email/providers/{nodemailer-provider,resend-provider,console-provider}.ts`
- Modify: `src/lib/email/sender.ts` (`deliverEmail` reads `row.metadata.outbound`)
- Create: `src/lib/email/from.ts`
- Test: `scripts/selftest-diyaa.ts`, `scripts/selftest-diyaa-db.ts`

**Interfaces:**
- Produces:
  - `buildFromHeader(displayName: string | null, emailFrom: string): string`. It keeps the address of `emailFrom` (which may already be `Name <addr>` or a bare `addr`), strips CR/LF and control characters from the name, and escapes `\` and `"`. It returns `"Name" <addr>`, or the bare address when the name is empty.
  - `type OutboundMeta = { from?: string; replyTo?: string; headers?: Record<string, string> }`.
  - `deliverEmail(tenantId, emailId)` keeps its signature. When `row.metadata.outbound` exists it sends `from = outbound.from ?? sender`, `replyTo` and `headers`, and writes the `sender` column from `outbound.from`.
- Nodemailer: `replyTo`, `headers`. Resend: `reply_to`, `headers`. Console: logs both.

- [ ] **Step 1:** Write unit checks:
  - `buildFromHeader('Asha Rao', 'Saleinx <noreply@saleinx.com>') === '"Asha Rao" <noreply@saleinx.com>'`;
  - `buildFromHeader('Evil"\r\nBcc: x@y', 'noreply@s.com')` contains no `\r` or `\n`, and its quote is escaped;
  - `buildFromHeader('', 'noreply@s.com') === 'noreply@s.com'`.
- [ ] **Step 2:** Write the DB check `deliverEmail passes metadata.outbound through`:
  - insert a queued row with `metadata.outbound = {from, replyTo, headers:{'List-Unsubscribe':'<https://x>'}}`;
  - stub the provider via the existing factory test seam (if there is none, add `setEmailProviderForTest(p | null)` to `factory.ts`);
  - assert that the provider received `from`, `replyTo` and `headers`, and that the row's `sender` equals `from`.
- [ ] **Step 3:** Run both and confirm they fail.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run both and confirm they pass. Also run the existing email selftests (`grep -l deliverEmail scripts/selftest-*.ts`) and confirm they still pass.
- [ ] **Step 6:** Commit `feat(email): per-message from name, reply-to and headers`.

### Task 4: Draft schema, prompt and draft guardrails

**Files:**
- Create: `src/lib/ai-teammates/diyaa/schema.ts`, `src/lib/ai-teammates/diyaa/check-draft.ts`, `src/lib/ai-teammates/diyaa/prompts/draft.v1.md`, `src/lib/ai-teammates/diyaa/prompts/classify.v1.md`
- Modify: `src/lib/ai-teammates/core/guardrails.ts` (`hookReusedRecently` accepts `contactId: string | null` and an optional `recipientEmail`. With a null contactId it matches other drafts by `payload->'to'->>'email' <> recipientEmail` within the same `companyId`, or the same `prospectId` when companyId is null.)
- Test: `scripts/selftest-diyaa.ts`

**Interfaces:**
- Produces (schema.ts):
  - `DRAFT_KINDS = ['post_call','reply','idle','first_touch'] as const`, `type DraftKind`;
  - `DraftOutputSchema` (zod) `{ subject: string(1..150), body: string, claims: Array<{ text: string; event_id?: string; source_url?: string }>, about_us: string[], hook: string | null, cta: string, next_step: { text: string; date: 'YYYY-MM-DD' }, reasoning: string(≤300), confidence: number 0..1 }`;
  - `ClassifyOutputSchema` `{ label: ReplyLabel, confidence: number 0..1, return_date: 'YYYY-MM-DD' | null, reasoning: string(≤200) }`;
  - `type DraftPayload = { channel: 'email'; kind: DraftKind; to: { contactId: string | null; email: string; name: string | null }; contactId: string | null; companyId: string | null; prospectId: string | null; dealId: string | null; subject; body; reasoning; cited_event_ids: string[]; cited_source_urls: string[]; cta; next_step; confidence; hook: string | null; classification?: { label: ReplyLabel; confidence: number }; inReplyToEmailId?: string }`.
- Produces (check-draft.ts): `checkDraft(out: DraftOutput, ctx: { kind: DraftKind; allowedEventIds: Set<string>; allowedUrls: Set<string>; offers: OfferClaims[]; today: string }): { ok: true } | { ok: false; hard: boolean; errors: string[] }`.
  - **hard = true** (no retry): a banned claim in the body or `about_us`, via `bannedClaimHit`.
  - **soft** (one regeneration):
    - a claim with neither `event_id` nor `source_url`;
    - an `event_id` not in `allowedEventIds`;
    - a `source_url` (normalised with `normaliseUrl`) not in `allowedUrls`;
    - an `about_us` item that doesn't match an approved claim (case-insensitive containment either way);
    - over the word limit (`withinLimit('outreach' | 'followup' | 'reply', body)`, first_touch → `outreach`);
    - a `next_step.date` before `today`.
- Prompt files: the system prompt states the rules above. It also says the model must not write a greeting signature (the code appends one), and must return exactly one dated next step. Versioning follows PR 1's `loadPrompt` / vedaa prompts.

- [ ] **Step 1:** Write unit checks:
  - `checkDraft accepts a fully cited draft`;
  - `uncited claim → soft error`;
  - `event id not given → soft`;
  - `banned claim → hard`;
  - `about_us not approved → soft`;
  - `121-word first_touch → soft, 150-word followup ok, 151 → soft`;
  - `past next_step date → soft`;
  - `DraftOutputSchema rejects a missing next_step`.
- [ ] **Step 2:** Run and confirm they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run and confirm they pass. Run `selftest:ai-teammates` and confirm it still passes (hookReusedRecently callers).
- [ ] **Step 5:** Commit `feat(diyaa): draft schema, prompts and draft guardrails`.

### Task 5: Draft pipeline

**Files:**
- Create: `src/lib/ai-teammates/diyaa/recipients.ts`, `src/lib/ai-teammates/diyaa/draft.ts`
- Test: `scripts/selftest-diyaa-db.ts`

**Interfaces:**
- Consumes: Task 2 `isSuppressed`, `signUnsubscribeToken`; Task 4 schemas and `checkDraft`; PR 1 `claimRun`, `finishRun`, `checkCap`, `buildContext`, `callStructured`, `createSuggestion`, `agentActive`, `getAgentSettings`, `loadPrompt`, `hookReusedRecently`; the Vedaa card loader in `vedaa/panel.ts` or `vedaa/queries.ts` (whichever exports the latest card for an entity).
- Produces:
  - `type DraftRequest = { tenantId: string; kind: DraftKind; entityType: 'deal' | 'prospect'; entityId: string; sourceRef: string | null }`. The sourceRef is the callId, inbound emailId, or cardId.
  - `type DraftDeps = { create?: LlmCreate; now?: () => Date }`.
  - `runDiyaaDraft(req: DraftRequest & { classification?: { label: ReplyLabel; confidence: number }; deps?: DraftDeps }): Promise<{ status: 'succeeded' | 'skipped' | 'failed'; runId?: string; suggestionId?: string; reason?: string; retryable?: boolean }>`.
  - recipients.ts:
    - `resolveRecipient(tx, req): Promise<{ email: string; name: string | null; contactId: string | null; companyId: string | null; prospectId: string | null; dealId: string | null; ownerId: string | null } | { skip: 'no_recipient' | 'deal_closed' | 'not_found' }>`;
    - post_call: the call's `contactId` if it has an email, else the deal's `deal_contacts.is_primary` contact;
    - reply: the inbound email's `sender`;
    - idle: the primary contact;
    - first_touch: `prospects.contact_email`, with owner = live claimer (claim not expired) else `created_by`, matching the queue's `ownerExpr`.
  - Skip reasons (exact strings): `ai_off`, `no_recipient`, `suppressed`, `deal_closed`, `cost_cap`, `unsourced_claims`, `banned_claim`, `hook_reused`, `no_unsubscribe_secret`, `first_touch_off`, `not_found`.
- **Algorithm** (the order matters):
  1. Gate. post_call, reply and idle use `agentActive(tenantId,'diyaa','followup_draft', trigger)`. first_touch uses `outreach_draft` + `lead_created`, plus `firstTouchEnabled`, plus `signUnsubscribeToken` must be non-null.
  2. Resolve the recipient, then check the suppression list.
  3. `claimRun` with key `idempotencyKey('diyaa', skill, entityId, contentHash([kind, sourceRef, recipient.email]))`. For idle, the sourceRef is the deal's last activity ISO time.
  4. `checkCap`.
  5. `buildContext` + Vedaa card (its `personalisation_hooks` URLs and source URLs go into `allowedUrls`) + offerings (approved/banned → `OfferClaims[]`) + the owner's name.
  6. `callStructured` (Sonnet), then `checkDraft`. On a soft failure, call once more with the errors appended to the user message; a second failure skips with `unsourced_claims`. A hard failure skips with `banned_claim`.
  7. `hookReusedRecently` → skip `hook_reused`.
  8. Re-check suppression.
  9. In one `tenantTransaction`:
     - supersede older pending Diyaa `email_draft` rows for the same entity and recipient email;
     - `createSuggestion` (type `email_draft`, agent `diyaa`, entity = deal or prospect, payload `DraftPayload`, evidence = one item per claim `{event_id | source_url, quote: claim.text}`, confidence);
     - `recordActivity` action `agent_drafted`, actor null, metadata `{ actor: DIYAA_ACTOR, kind, suggestionId }`.
  10. `finishRun` with usage and promptVersion.

- [ ] **Step 1:** Write DB checks with a stub `create` that returns a cited draft (seed a deal with an owner, a primary contact with an email, and a call):
  - `post_call creates one email_draft with cited_event_ids ⊆ context ids and one dated next_step`;
  - `same request twice → one run, one suggestion`;
  - `a newer reply request supersedes the older pending draft`;
  - `closed deal → skipped deal_closed`;
  - `contact without email and no primary → no_recipient`;
  - `suppressed recipient → skipped suppressed, no LLM call` (the stub counts calls);
  - `cap reached (dailyCostCapUsd 0.5 + seeded spend) → cost_cap`;
  - `stub returns an uncited claim twice → skipped unsourced_claims after exactly 2 calls`;
  - `uncited then cited → succeeded after 2 calls`;
  - `banned claim → banned_claim after 1 call`;
  - `first_touch with firstTouchEnabled false → first_touch_off`;
  - `first_touch without UNSUBSCRIBE_SECRET → no_unsubscribe_secret`;
  - `first_touch on a prospect → entity prospect, contactId null, prospectId set`;
  - `Diyaa disabled → ai_off and no run row`.
- [ ] **Step 2:** Run and confirm they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run and confirm they pass.
- [ ] **Step 5:** Commit `feat(diyaa): cited draft pipeline with recipients and skip rules`.

### Task 6: Approve & send

**Files:**
- Create: `src/lib/ai-teammates/diyaa/send.ts`
- Modify: `src/app/dashboard/suggestions/actions.ts` (add `sendDiyaaDraftAction`, `saveDraftEditsAction`)
- Modify: `src/lib/ai/suggestions/service.ts` (export `suggestionOwnerId(tenantId: string, suggestionId: string): Promise<string | null>` using the existing `ownerExpr` + `FROM_JOINS`)
- Test: `scripts/selftest-diyaa-db.ts`

**Interfaces:**
- Consumes: Task 2, Task 3 (`buildFromHeader`, `OutboundMeta`), `deliverEmail`, `attachOutboundMessageToThread` (as `sendEmailAction` uses it), `recordActivity`.
- Produces:
  - `sendDiyaaDraftCore(input: { tenantId: string; userId: string; suggestionId: string; edits?: { subject?: string; body?: string; nextStepDate?: string } }): Promise<{ ok: true; emailId: string } | { ok: false; code: 'not_found' | 'not_owner' | 'suppressed' | 'not_pending' | 'invalid' | 'send_failed'; message: string }>`.
  - `saveDraftEditsCore(input: { tenantId; userId; suggestionId; edits }): Promise<{ ok: true } | { ok: false; message: string }>`. Owner, manager or admin in scope; it writes `edited_payload`, keeps `payload`, and doesn't send.
  - Server actions with the same names minus `Core`, resolving the tenant and user the way the existing suggestion actions do.
- **Rules:**
  - The row must be `email_draft`, `agent_key 'diyaa'`, `pending`, and the caller must be `suggestionOwnerId`. Otherwise `not_owner` (managers and admins included).
  - The recipient always comes from `payload.to.email`. `edits` can't change it, and the action takes no recipient argument.
  - Validate edits: subject 1..150, body 1..10,000, date `YYYY-MM-DD`.
  - Re-check `isSuppressed` and refuse with message `"<email> is on the do-not-email list (since <date>)."`
  - **Body** = edited or original body + `\n\n` + the owner's full name (`first_name last_name`, falling back to email) + `\n` + the workspace name (`tenants.name`). For a first touch, also add `\n\n—\nDon't want these emails? Unsubscribe: <unsubscribePageUrl(token)>`.
  - **Outbound meta:** `from: buildFromHeader(ownerName, getSenderIdentity())`, `replyTo: owner email`. For a first touch, add the headers `List-Unsubscribe: <${unsubscribeUrl(token)}>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`.
  - **Insert:** `email_messages` with `actorUserId` = owner, `entityType` = `deal` (or `prospect`), `idempotencyKey` = `diyaa:<suggestionId>`, `metadata.outbound` and `metadata.diyaaSuggestionId`. On the duplicate-key error, reuse the existing row (as `sendEmailAction` does). If the existing row already `sent`, return ok. If it's still `queued`, deliver it.
  - **After delivery:** on success, update the suggestion to `accepted`, setting `decided_by`, `decided_at` and `edited_payload` (when edited), only while it's `pending`. Then `recordActivity` `agent_email_sent`, metadata `{ actor: DIYAA_ACTOR, sentBy: userId, subject, suggestionId }`, the summary text "Diyaa drafted, <owner> sent: <subject>". On failure, the suggestion stays pending and the result is `send_failed`.
  - Thread attach, as in `sendEmailAction`, in a try/catch.

- [ ] **Step 1:** Write DB checks (console provider; stub provider seam from Task 3):
  - `owner send → provider got From '"<Owner>" <EMAIL_FROM addr>' and replyTo owner email, suggestion accepted`;
  - `manager → not_owner, nothing queued`;
  - `two concurrent sends (Promise.all) → one email_messages row, provider called once`;
  - `provider rejects → send_failed, suggestion still pending; a second send retries the same row`;
  - `suppressed (stored as "Bob@X.com", recipient "bob@x.com ") → suppressed`;
  - `edits change subject/body, recipient unchanged, edited_payload stored and payload untouched`;
  - `first_touch → List-Unsubscribe and List-Unsubscribe-Post headers + footer link; follow-up → none`;
  - `body ends with owner name + workspace name`.
- [ ] **Step 2:** Run and confirm they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run and confirm they pass.
- [ ] **Step 5:** Commit `feat(diyaa): owner-only approve and send with locked recipient`.

### Task 7: Reply sorting

**Files:**
- Modify: `src/lib/email/gmail/client.ts` (add `getMessageBodyText`)
- Create: `src/lib/ai-teammates/diyaa/classify.ts`
- Test: `scripts/selftest-diyaa.ts` (body parsing), `scripts/selftest-diyaa-db.ts`

**Interfaces:**
- Produces:
  - `getMessageBodyText(accessToken: string, id: string): Promise<string>`. It fetches `format=full`, takes the first `text/plain` part (falling back to stripped `text/html`), decodes base64url, strips quoted history (lines starting with `>`, and everything from an `On … wrote:` line), and caps the result at 8,000 characters. It never logs the body.
  - `type ClassifyDeps = { create?: LlmCreate; fetchBody?: (tenantId: string, actorUserId: string, providerMessageId: string) => Promise<string> }`. The default is `getConnection(tenantId, actorUserId)` → `getAccessToken` → `getMessageBodyText`.
  - `runClassifyReply(input: { tenantId: string; emailId: string; entityType: 'deal' | 'contact'; entityId: string; needsReview: boolean; deps?: ClassifyDeps & { draft?: DraftDeps } }): Promise<{ status: 'succeeded' | 'skipped' | 'failed'; label?: ReplyLabel; action?: 'suppressed' | 'ooo_task' | 'draft' | 'none'; reason?: string }>`.
- **Algorithm:**
  1. Gate (`followup_draft` + `email_received`).
  2. Load the inbound email; skip `not_inbound` unless `direction = 'inbound'`.
  3. `claimRun` with skill `classify_reply`, key `idempotencyKey('diyaa','classify_reply', emailId, contentHash([emailId]))`.
  4. `checkCap`.
  5. Fetch the body; on any error use the stored snippet, `bodySource = 'snippet'`.
  6. Make a Haiku `callStructured` with `ClassifyOutputSchema`. Confidence < 0.6 → label `other`.
  7. Upsert `email_classifications`.
  8. Act on the label:
     - `unsubscribe` → `addSuppression({source:'reply', reason:'unsubscribe', createdBy: DIYAA_ACTOR, sourceRef: emailId})` + `recordActivity` `agent_unsubscribed`. This always happens, even for an ambiguous reply.
     - The remaining actions apply only when `entityType === 'deal' && !needsReview` and the deal is open:
       - `ooo` → `createSuggestion` field_update `follow_up_task` with value `{ title: 'Follow up with <name> (back from out-of-office)', dueDate: return_date + 1 day, or today + 7 }` in the existing `FollowUpTaskValue` shape, and evidence `[{ event_id: 'email:<id>', quote: snippet }]`;
       - `interested`, `meeting_request`, `not_now`, `objection`, `wrong_person` → `runDiyaaDraft({ kind:'reply', entityType:'deal', entityId, sourceRef: emailId, classification })`;
       - for interested or meeting_request, also `refreshForUser(tenantId, ownerId)` and `recordActivity` `agent_hot_reply`.
  9. `finishRun`.
- **Privacy:** the body exists only in local variables and the LLM request. No DB write, log, error message or run row may contain it. Errors are recorded as `fetch_failed: <error class>` only.

- [ ] **Step 1:** Write unit checks for `getMessageBodyText` with a stubbed fetch, using a fixture Gmail payload (multipart, base64url):
  - `plain part extracted`;
  - `quoted ">" lines and "On … wrote:" tail removed`;
  - `9,000-char body capped to 8,000`.
- [ ] **Step 2:** Write DB checks with stub create and stub fetchBody:
  - for each label, the mapped action: unsubscribe → listed + pending drafts to that address superseded; ooo with `return_date '2026-12-29'` → follow_up_task due `2026-12-30`; ooo with no date → today+7; interested → reply draft with `payload.classification.label = 'interested'`; other → nothing; `confidence 0.5 interested → other, nothing`;
  - `fetchBody returns "SECRET-BODY-123" → no row in email_messages, email_classifications, agent_runs, ai_suggestions or activity_logs contains it` (search `::text` of each table);
  - `fetchBody throws → snippet used, body_source 'snippet'`;
  - `needsReview interested → classified, no draft`;
  - `contact-only unsubscribe → still listed`;
  - `the same email twice → one run`.
- [ ] **Step 3:** Run and confirm they fail.
- [ ] **Step 4:** Implement.
- [ ] **Step 5:** Run and confirm they pass.
- [ ] **Step 6:** Commit `feat(diyaa): reply sorting with run-time body fetch`.

### Task 8: hot_reply Focus rule

**Files:**
- Modify: `src/db/schema/enums.ts` (`reminderType` += `'hot_reply'`)
- Modify: `src/lib/focus/types.ts` (`DealFacts.hotReply: { emailId: string; at: Date; label: 'interested' | 'meeting_request' } | null`; `TYPE_ORDER` starts with `'hot_reply'`)
- Modify: `src/lib/focus/load.ts` (one batched query for the eligible deal ids)
- Modify: `src/lib/focus/rules.ts` (`evaluateDeal` pushes `hot_reply` first)
- Modify: every `Record<ReminderType, …>` / switch that TypeScript flags (`src/lib/focus/ui.ts` label "Hot reply", `src/app/dashboard/_components/focus/focus-row.tsx` icon `Flame` from lucide-react, `src/lib/focus/rows.ts`, and any email digest renderer)
- Test: the existing Focus DB selftest (`grep -l evaluateDeal scripts/selftest-*`) plus `scripts/selftest-diyaa-db.ts`

**Interfaces:**
- **Fact query:** the latest `email_classifications` row per deal with a label in (`interested`, `meeting_request`), `created_at > now - 7 days`, and the classified email's `sent_at` as `at`, where:
  - there's NO `email_messages` row on the deal with `direction = 'outbound'` and `created_at > at`;
  - there's NO `ai_suggestions` row with `agent_key = 'diyaa'`, `status = 'rejected'`, `payload->>'inReplyToEmailId' = emailId`.

  The draft pipeline must set `payload.inReplyToEmailId` for reply drafts; add it in Task 5's reply path if it's missing.
- **Rule:** `if (d.hotReply) out.unshift({ type: 'hot_reply', details: { emailId, label, at: at.toISOString() } })`.

- [ ] **Step 1:** Write the checks:
  - `evaluateDeal with hotReply → first entry hot_reply` (unit);
  - DB: `an interested classification → hot_reply row after generateForTenant`;
  - `the row survives a second generateForTenant`;
  - `an outbound email after it → resolved on the next refresh`;
  - `the reply draft rejected → resolved`;
  - `a classification 8 days old → no row`;
  - `TYPE_ORDER[0] === 'hot_reply'`.
- [ ] **Step 2:** Run and confirm they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run and confirm they pass. Re-run the full Focus DB selftest and expect it to pass.
- [ ] **Step 5:** Commit `feat(focus): hot_reply rule for interested replies`.

### Task 9: Triggers and Inngest wiring

**Files:**
- Modify: `src/lib/inngest/events.ts` (add `'crm/email.inbound_received': { tenantId; emailId; entityType: 'deal' | 'contact'; entityId; needsReview: boolean }` and `'ai/diyaa.draft_requested': DraftRequest`)
- Modify: `src/lib/email/gmail/ingest.ts`. After the transaction returns `created` with `direction === 'inbound'`, send `crm/email.inbound_received` through `sendWorkflowEvent`. Wrap it in try/catch with `captureError`, so a send failure never fails ingest.
- Create: `src/lib/inngest/workflows/diyaa.ts`
- Modify: `src/lib/inngest/workflows/index.ts` (register the local handlers and add the functions to the exported list)
- Test: `scripts/selftest-diyaa-db.ts`

**Interfaces:**
- Produces, in diyaa.ts, each with an exported `…Handler(args: { event; step: LocalStepAPI })` and `setDiyaaDepsForTest(deps: { draft?: DraftDeps; classify?: ClassifyDeps; send?: (name, data) => Promise<void> } | null)`, all inside `runWithSystemContext`:
  - `diyaaOnCallSummarized` (`crm/call.summarized`). It loads the call. With no `leadId` (deal) it's a noop. Otherwise it sends `ai/diyaa.draft_requested {kind:'post_call', entityType:'deal', entityId: leadId, sourceRef: callId}`.
  - `diyaaOnInboundReceived` (`crm/email.inbound_received`) → `runClassifyReply`, with concurrency `{ key: 'event.data.tenantId', limit: 5 }`.
  - `diyaaDraft` (`ai/diyaa.draft_requested`) → `runDiyaaDraft`, with:
    - `debounce: { key: 'event.data.entityId + "-" + event.data.kind', period: '10m' }`;
    - concurrency 5 per tenant;
    - throttle `{ key: 'event.data.tenantId', limit: 200, period: '1h' }`;
    - retries 3. A retryable failure throws inside the step, as `vedaaResearchHandler` does.
  - `diyaaOnCardReady` (`ai/vedaa.card_ready`). It's a noop unless `entityType === 'prospect'`. Otherwise it sends a draft request `{kind:'first_touch', entityType:'prospect', entityId, sourceRef: cardId}`.
  - `diyaaIdleDaily`, a cron at `'30 3 * * *'` (09:00 IST), via `eachTenant`. For tenants where `agentActive(…,'followup_draft','deal_idle')` is on:
    - select open deals (not won or lost, not deleted, owner set) whose last activity (max of the activity sources the Focus loader uses) is older than `idleDays`, oldest first, limit 50;
    - send a draft request for each, with `kind: 'idle'` and `sourceRef` = the last activity ISO.
- The `crm/email.inbound_received` event is sent only for newly created inbound rows (never duplicates, never outbound).

- [ ] **Step 1:** Write the checks:
  - `ingest of a new inbound message sends inbound_received once; re-ingest sends nothing; outbound sends nothing` (stub the sender via the existing seam in `send.ts` or the test hook of `ingest.ts`; add `setIngestSendForTest` if neither exists);
  - `call.summarized for a call with a deal → one draft_requested post_call`;
  - `card_ready for company → noop; for prospect → first_touch request`;
  - `idle cron: 60 idle deals → 50 requests; a deal with activity yesterday → none; Diyaa idle trigger off → none`;
  - `diyaaDraft handler runs runDiyaaDraft and throws on a retryable failure`.
- [ ] **Step 2:** Run and confirm they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run and confirm they pass. Run `selftest-inngest-budget` (the existing budget suite) and expect it to pass. If the budget counts functions, update its expected list.
- [ ] **Step 5:** Commit `feat(diyaa): triggers and inngest functions`.

### Task 10: Review queue service

**Files:**
- Modify: `src/lib/ai/suggestions/service.ts`, `src/lib/ai/suggestions/view.ts`, `src/app/dashboard/suggestions/actions.ts`
- Test: `scripts/selftest-ai-suggestions-db.ts` (extend) and `scripts/selftest-diyaa-db.ts`

**Interfaces:**
- `listSuggestions` args += `types?: Array<'field_update' | 'email_draft'>` (default both), `minConfidence?: number`, `entityTypes?: SuggestionEntityType[]`, and `agentKey` gains `'diyaa'`. The SQL `suggestion_type = 'field_update'` becomes `IN (…)`.
- `SuggestionRow` becomes a union:
  - `FieldSuggestionRow`: today's shape, plus `suggestionType: 'field_update'`;
  - `DraftSuggestionRow`: `{ suggestionType: 'email_draft'; field: null; payload: DraftPayload; editedPayload: Partial<DraftPayload> | null; evidence: Evidence[]; ownerId; dealId; entityName; … }`.

  Every consumer narrows on `suggestionType`: `decideSuggestion`, `withOfferingLabels`, `toSuggestionView`, the deal suggestions card, and metrics.
- `countMyPending` counts `field_update` + `email_draft`.
- `decideSuggestion`:
  - `accept` / `edit` on an `email_draft` → `{ ok:false, message:'Send drafts with Approve & send.' }`;
  - `reject` takes `reasonCode?: ReviewReasonCode`, written to `review_reason_code`. Required for agent rows: a missing code returns `'Pick a reason.'`.
- `bulkDecideSuggestions(ids, action)`:
  - `accept` only takes rows that are `field_update` with `confidence >= 0.8`, and skips the rest into `failed` with message `'Not eligible for bulk approve'`;
  - more than 50 ids → `{ accepted:0, rejected:0, failed:[{id:'*', message:'At most 50 at a time.'}] }`;
  - bulk reject keeps today's behaviour but needs a `reasonCode` argument for agent rows.

- [ ] **Step 1:** Write the checks:
  - `list returns email_draft rows with payload`;
  - `type filter email_draft only`;
  - `minConfidence 0.8 hides 0.7`;
  - `agent diyaa filter`;
  - `countMyPending counts a draft`;
  - `accept on a draft refused`;
  - `reject with reasonCode stores it; agent row without code refused`;
  - `bulk accept: a 0.9 field_update accepted, a 0.7 one skipped, a draft skipped`;
  - `51 ids refused`;
  - the existing ai-suggestions DB checks still pass.
- [ ] **Step 2:** Run and confirm they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run both suites and expect them to pass. Run `npx tsc --noEmit -p .` and expect no new errors.
- [ ] **Step 5:** Commit `feat(ai-suggestions): queue lists diyaa drafts; reason codes; bulk approve limits`.

### Task 11: Review queue UI

**Files:**
- Modify: `src/app/dashboard/suggestions/page.tsx` (filters), `src/app/dashboard/suggestions/_components/{suggestion-queue,suggestion-item}.tsx`
- Create: `src/app/dashboard/suggestions/_components/{draft-item,draft-send-dialog,reject-dialog,evidence-drawer}.tsx`

**Interfaces:**
- Consumes: Task 6 actions, Task 10 list args, `AGENT_DISPLAY`, `getAgentSettings(tenantId,'diyaa')` for the autonomy of the draft's skill (`first_touch` → `outreach_draft`, else `followup_draft`).
- **Filters:** URL params, `agent` (`vedaa` | `diyaa` | `none`), `type` (`field_update` | `email_draft`), `minConf` (`0.6` | `0.8`) and `entity` (`deal` | `contact` | `prospect` | `company`), as links in the existing tab style.
- **Draft card** shows:
  - recipient, subject, body (`edited_payload` wins), next step text + date, reasoning, and a classification chip for replies;
  - citations: `email:<id>` / `call:<id>` / `deal:<id>` event ids become links to the deal page timeline, and URLs become external links. Reuse `evidenceSources` for the URLs.
- **Buttons:**
  - the owner sees Approve (`draft_only`, which opens `draft-send-dialog`: recipient read-only, subject, body and next-step date editable, Send → `sendDiyaaDraftAction(id, edits)`) or Approve & send (`approve_then_send`, a direct send with a confirm);
  - everyone in scope sees Edit (the same dialog in save mode → `saveDraftEditsAction`) and Reject (`reject-dialog`: reason radio from `REVIEW_REASON_CODES`, optional note).
- Bulk approve is shown only when the selection contains eligible field rows. The button label reads "Approve high-confidence (n)".
- The evidence drawer opens from any agent row, listing quotes, source links and timeline links.

- [ ] **Step 1:** Check the app's existing component-test convention: `grep -l "renderToStaticMarkup\|@testing-library" scripts src -r`. If it has one, add render checks: `draft card shows recipient and Approve for owner`; `non-owner sees no Approve`; `reject dialog lists 5 reasons`. If there's none, skip to Step 2 and rely on Step 4.
- [ ] **Step 2:** Implement.
- [ ] **Step 3:** Run `npx tsc --noEmit -p .` and expect no new errors. Run `npx pnpm@10 lint` on the changed files and expect it to be clean.
- [ ] **Step 4:** Manual check on the dev server with `.env.local` (test DB, console email):
  - seed one draft via `runDiyaaDraft` with a stub create, using a scratch script in the session scratchpad that isn't committed;
  - open `/dashboard/suggestions?agent=diyaa`;
  - edit, send, and confirm the console log shows the From, Reply-To and headers;
  - reject with a reason.

  Record what you saw in the report.
- [ ] **Step 5:** Commit `feat(ai-suggestions): draft cards, send dialog, reject reasons, filters`.

### Task 12: Settings (Diyaa live), do-not-email management, compose warning

**Files:**
- Modify: `src/lib/ai-teammates/settings-actions.ts`. `saveAiTeammatesSettingsCore` takes `agent: 'vedaa' | 'diyaa'`, and the patch schema rejects `classify_reply` in `skills`.
- Modify: `src/app/dashboard/settings/ai-teammates/{page,actions}.tsx|ts`, `_components/ai-teammates-form.tsx`
- Create: `src/app/dashboard/settings/ai-teammates/_components/do-not-email-list.tsx`
- Modify: `src/app/dashboard/_components/compose-email-drawer.tsx` + `src/app/dashboard/email/actions.ts` (add `suppressionWarningsAction(emails: string[]): Promise<Array<{ email: string; since: string }>>`)
- Test: `scripts/selftest-ai-teammates-db.ts` (extend) and `scripts/selftest-diyaa-db.ts`

**Interfaces:**
- Admin-only actions (`isWorkspaceAdmin`): `addSuppressionAction(email)` (validated email → `addSuppression({reason:'manual', source:'manual', createdBy: userId})`), `removeSuppressionAction(id)`.
- Diyaa form section:
  - an Enable switch. Switching it on ticks `followup_draft`, like Vedaa's Research auto-tick, and a warning shows when Diyaa is on with neither skill enabled;
  - skills `followup_draft` and `outreach_draft`, each with an autonomy select (`draft_only`, `approve_then_send`; `full_auto` hidden);
  - triggers `call_transcribed` ("After a call"), `email_received` ("Inbound reply"), `deal_idle` ("Idle deal");
  - idle days input 1–60;
  - a first-touch toggle with the warning "First emails go from the shared Saleinx address. Cold email can hurt delivery for every workspace; keep this off unless you need it.";
  - the note "Replies are read only for reps with Gmail connected.";
  - the do-not-email list (admins see the full address, date added, source, a Remove button, and an Add field).
- Compose drawer: when the To list changes (debounced), it calls `suppressionWarningsAction` and shows "This person unsubscribed on <date>." for each hit. It never blocks Send.

- [ ] **Step 1:** Write the checks:
  - `saving diyaa settings persists idleDays and skills`;
  - `classify_reply in skills patch → invalid`;
  - `non-admin save → forbidden`;
  - `addSuppressionAction non-admin → forbidden`;
  - `suppressionWarningsAction returns the listed address with its date`.
- [ ] **Step 2:** Run and confirm they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run and confirm they pass. Run tsc and confirm no new errors.
- [ ] **Step 5:** Commit `feat(ai-teammates): Diyaa settings live, do-not-email list, compose warning`.

### Task 13: Public unsubscribe page and endpoint

**Files:**
- Read first: `node_modules/next/dist/docs/` on route handlers, dynamic params (`params` is a Promise) and forms.
- Create: `src/app/unsubscribe/[token]/page.tsx`, `src/app/unsubscribe/done/page.tsx`, `src/app/api/public/unsubscribe/[token]/route.ts`, `src/lib/ai-teammates/diyaa/unsubscribe.ts`
- Modify: `src/middleware.ts` (add `/unsubscribe` to `PUBLIC_PATHS`; `/api/public/` is already public)
- Test: `scripts/selftest-diyaa-db.ts` (call the core and the route handler's `POST` directly with `Request` objects)

**Interfaces:**
- Produces:
  - `unsubscribeCore(token: string, source: 'link' | 'one_click'): Promise<{ ok: boolean }>`. It verifies the token, then `runWithSystemContext(tenantId, () => addSuppression({reason:'unsubscribe', source, sourceRef: null, createdBy: null}))`. A bad token → `{ ok:false }`.
  - `unsubscribePreview(token): Promise<{ maskedEmail: string; workspaceName: string } | null>`.
- **Page GET:**
  - rate limit `rateLimitHit('unsub:' + clientIpBucket(headers), 30, 60)`;
  - a valid token shows "Unsubscribe <masked> from emails from <workspace>?" and a `<form method="post" action="/api/public/unsubscribe/<token>">` with `<input type="hidden" name="confirm" value="1">` and a button;
  - an invalid or over-limit request shows the generic copy "This link is invalid or has expired." with status 200 and no other data;
  - it never writes.
- **Route POST:**
  - rate limit (same bucket, 429 when over);
  - read the form body. `List-Unsubscribe=One-Click` → source `one_click`, respond `200` plain "OK". `confirm=1` → source `link`, respond `303` to `/unsubscribe/done`. Anything else → 400;
  - a bad token → the same response shape as a success (200 for one-click, 303 for link), so tokens can't be probed;
  - no GET handler (405).
- Add `export const dynamic = 'force-dynamic'` where needed. No caching.

- [ ] **Step 1:** Write the checks:
  - `valid token POST confirm=1 → listed with source link, 303 /unsubscribe/done`;
  - `POST List-Unsubscribe=One-Click → listed with source one_click, 200`;
  - `unsubscribePreview never writes` (count rows before and after);
  - `tampered token → nothing listed, same status as success`;
  - `other tenant's secret-signed token → null`;
  - `31st request in a minute from one IP → 429`;
  - `preview returns only the masked email and workspace name` (assert the object keys);
  - `GET on the route → 405`.
- [ ] **Step 2:** Run and confirm they fail.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run and confirm they pass. Then do a manual check on the dev server: open the page link from a first-touch send's console log, confirm it, and see `/unsubscribe/done`.
- [ ] **Step 5:** Commit `feat(diyaa): public unsubscribe page and one-click endpoint`.
- The task reviewer for this task does a security review: token handling, enumeration, CSRF (the POST is idempotent and harmless), rate limit, data exposure and caching.

### Task 14: End-to-end check, docs, selftest chain

**Files:**
- Modify: `scripts/selftest-diyaa-db.ts` (integration block)
- Modify: `package.json` (add `selftest:diyaa` and `selftest:diyaa-db` to the `selftest` chain next to the ai-teammates suites)
- Modify: `README.md` (the AI Teammates section gets Diyaa: what it does, the triggers, the cost note, `UNSUBSCRIBE_SECRET`, Gmail-only reply reading), `.env.example` (confirm `UNSUBSCRIBE_SECRET`)

- [ ] **Step 1:** Write an integration check with everything stubbed and the console provider. The chain:
  1. Enable AI, Diyaa and followup_draft with all triggers.
  2. `diyaaOnCallSummarizedHandler` → `diyaaDraftHandler` creates a draft.
  3. The owner calls `sendDiyaaDraftCore`, and the email is sent with the owner's From and Reply-To.
  4. Simulated ingest of an inbound reply → `diyaaOnInboundReceivedHandler` with the stub classifying `interested`.
  5. The result: a reply draft exists, and `generateForTenant` gives the owner a `hot_reply` row.
  6. A second send resolves the row on refresh.
- [ ] **Step 2:** Run it and expect a PASS (every part already exists). If it fails, fix the owning task's code in this task and say so in the report.
- [ ] **Step 3:** Run every relevant suite and expect all of them to pass:
  - `selftest:diyaa`, `selftest:diyaa-db`, `selftest:ai-teammates`, `selftest:ai-teammates-db`, `selftest:ai-suggestions`, `selftest:ai-suggestions-db`, the Focus DB suite, the inngest budget suite and the prospects DB suite, all with the test `DATABASE_URL`;
  - `npx tsc --noEmit -p .` with no new errors.
- [ ] **Step 4:** Update the README and `.env.example`.
- [ ] **Step 5:** Commit `test(diyaa): end-to-end draft → send → reply → hot reply; docs`.
