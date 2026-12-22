# AI Teammates PR 2 — Diyaa email drafts, reply sorting, do-not-email list — design

Date: 2026-12-22. Branch `feat/diyaa-drafts`. Parent design: `docs/superpowers/specs/2026-12-07-ai-teammates-design.md` (called "the parent" below). PR 1 (foundation + Vedaa + settings) is merged as PR #39. This doc covers only PR 2. Where it says "as in the parent", the parent is authoritative. Where they differ, this doc wins and says why.

## Intent

Reps skip follow-ups, or send them late and generic. Diyaa writes the follow-up for them, grounded in what actually happened on the deal: the call, the email thread, the deal history. She cites it, and the deal owner reviews, edits and sends in one click. She also reads incoming replies and sorts them, so an "interested" reply jumps to the top of Today's Focus, an out-of-office becomes a dated follow-up task, and an unsubscribe is honoured permanently.

**Agents propose, people approve.** No email reaches a customer without the deal owner approving it.

## Goals

1. **Diyaa email drafts**, as `email_draft` suggestions in the existing AI Suggestions queue:
   - post-call follow-up;
   - reply to an inbound email;
   - nudge on an idle deal;
   - first touch to a new lead, behind its existing off switch.
2. **Reply sorting** of inbound email (Haiku), with the actions in the parent.
3. **Do-not-email list** (`email_suppressions`):
   - a one-click unsubscribe link and headers on first-touch emails;
   - "unsubscribe" replies are added automatically;
   - Diyaa never drafts to a listed address, and the Diyaa send path refuses one.
4. **Sending as the rep (approach A).** Approved emails go out through the existing workspace sender with:
   - the deal owner's name as the display name;
   - `Reply-To` set to the owner's email;
   - the owner recorded as the sender.
5. **Review queue upgrades:**
   - filters by agent, type, confidence and entity;
   - a draft preview with the cited calls and emails;
   - edit before approve;
   - reject with a reason code;
   - bulk approve for high-confidence field changes.
6. **Settings → AI Teammates:** the Diyaa section goes live, with skills, triggers, idle days, first touch and autonomy.

## Non-goals (PR 2)

- **Post-meeting recap drafts and meeting briefs: PR 3.** They need "meeting completed / created" events from the Field meetings code, which `feat/field-map` is still changing. This moves the parent's `crm/meeting.completed` draft trigger out of PR 2.
- **The deal-update extractor upgrade, the admin agents page and the evals: PR 4**, as in the parent.
- **A sending domain per workspace (approach B) and sending from the rep's own mailbox (approach C).** Both were considered and not chosen.
- **WhatsApp, sequences, and `full_auto`**, as in the parent.

## Anti-goals

- Any email to a customer without the deal owner's approval.
- An email to an address on the do-not-email list from any Diyaa path.
- A draft that states a fact about the deal or prospect it can't cite: an event id from the timeline, or a source URL from a research card.
- A claim about us that isn't an approved claim; any banned claim.
- An unsubscribe page that leaks data, can be enumerated, or lets a link scanner unsubscribe someone without a click.
- Real Claude spend on local or test data (standing rule): selftests stub Claude.

## Constraints

- **Stack:** Next.js 16 App Router. Read `node_modules/next/dist/docs/` before writing the public unsubscribe route, server actions or config (`AGENTS.md`).
- **Migration:** **0086** (`drizzle/0086_*.sql` + `scripts/apply-0086.ts`, appended to the `build` chain). It must be idempotent, with no down migration.
  - **PR 3's migration becomes 0087.** That covers the `meeting_brief` reminder type and `meeting_briefs`.
  - **Enum additions** go in their own statement, so they never run inside the same transaction that uses the new value.
- **New tables are tenant tables:** RLS forced, the four policies, and the 0077 pattern.
- **Reuse PR 1:**
  - `callStructured` (llm.ts), `claimRun` / `finishRun` (runs.ts) and the cost cap (cost.ts);
  - `buildContext` (context-builder.ts) and the guardrails (guardrails.ts: sourced claims, approved and banned claims, word limits, hook reuse — drafts must write `contactId` and `companyId` into `payload`);
  - `createSuggestion` (core/suggestions.ts), `agentActive` / settings (settings.ts), and versioned prompt files.
- **The workspace cost cap is shared with Vedaa** (one cap per workspace).
- **Tests:** tsx selftests on `crm-test-pg` (:15434) only, with Claude stubbed.

## Approaches (for how emails leave)

- **A. Shared app sender, rep's name, replies to the rep (chosen by the user 2026-12-22).**
  - `From: "<Owner name>" <address from EMAIL_FROM>`, `Reply-To: <owner's email>`.
  - Cheapest, and it works today. Cold first emails from one shared address can hurt delivery for every workspace, so first touch stays behind its off switch (default off).
- **B. A verified sending domain per workspace.** Best for delivery, but DNS setup per customer and about a week more work. Not chosen.
- **C. The rep sends from their own mailbox.** "Approve" opens the draft in Gmail or Outlook. No delivery risk, but Saleinx can't confirm the send. Not chosen.

## Design

### Data (migration 0086)

- **`email_suppressions`:**
  - columns: `id`, `tenant_id`, `email` (lower-cased and trimmed), `reason` (`unsubscribe` | `manual`), `source` (`link` | `one_click` | `reply` | `manual`), `source_ref` (the suggestion or email id, nullable), `created_by` (user id or `agent:diyaa`, nullable for link clicks) and `created_at`;
  - unique on (tenant_id, email);
  - inserting an address that's already listed is a no-op.
- **`reminder_type` enum:** add `hot_reply`. It's how an interested reply gets pinned on Today's Focus. The parent put this in PR 3's migration; it moves here because PR 2 uses it.
- **`agent_runs.skill` CHECK:** already allows `outreach_draft` and `followup_draft`. Add `classify_reply` (guarded, as in 0085's pattern).
- **No new columns on `ai_suggestions`:** 0085 already added `suggestion_type`, `payload`, `evidence`, `edited_payload`, `review_reason_code` and `agent_run_id`.

### Sending (approach A)

- **Providers:** extend `EmailMessageToSend` (`src/lib/email/providers/types.ts`) with optional `replyTo?: string` and `headers?: Record<string, string>`, and implement both in the nodemailer, Resend and console providers. The console provider logs them.
- **From:** build it from `EMAIL_FROM`. Keep its address, and replace the display name with the deal owner's name (from their profile), quoted safely.
- **The approve-and-send path:**
  - writes `email_messages` exactly as `sendEmailAction` does: a queued row with an idempotency key, then `deliverEmail`;
  - sets `actorUserId` to the owner, `entityType='deal'` and `entityId` to the deal (or the prospect or contact, for first touch);
  - the idempotency key is `diyaa:<suggestionId>`, so a double click sends once.
- **Signature:** the owner's full name and the workspace name, appended in code, not by the model. `users` has no designation column, and PR 2 doesn't add one.
- **Diyaa sends never go through `sendEmailAction` as-is.** A Diyaa-specific server action (`sendDiyaaDraftAction`) handles both autonomy modes. It:
  - checks the actor is the owner;
  - locks the recipient to the draft's recipient;
  - hard-blocks a listed address;
  - adds the display name and Reply-To;
  - adds the unsubscribe footer and headers for a first touch.

  It reuses the same insert-then-`deliverEmail` code. Manual emails through the existing compose dialog are unchanged: still `EMAIL_FROM`, no Reply-To, plus the new do-not-email warning.
- **Who can send:**
  - **Approve & send** is shown and allowed only to the deal owner (decided by the user 2026-12-07).
  - Managers and admins can view, edit and reject.
  - For a first touch on a prospect, "owner" means the prospect's creator or current claimer.

### Drafts

- **Payload,** as in the parent:
  - `{channel:'email', to:{contactId, email, name}, contactId, companyId, subject, body, reasoning, cited_event_ids, cited_source_urls, cta, next_step:{text, date}, confidence, kind}`;
  - `kind` is one of `post_call`, `reply`, `idle`, `first_touch`;
  - every draft proposes exactly one dated next step.
- **Pipeline:**
  1. Claim the run (`diyaa:<skill>:<entityId>:<contentHash>`).
  2. Check the cost cap.
  3. Build the context, plus Vedaa's card if one exists, the offerings block, and the owner's name and designation.
  4. Make one Sonnet call, using the zod schema and a versioned prompt file.
  5. Run the guardrails:
     - The model returns `body` plus `claims: [{text, event_id?, source_url?}]`, one per factual statement about the deal, contact or prospect. Each claim must cite an `event_id` from the context it was given, or a `source_url` from the research card.
     - If any claim is uncited or cites something it wasn't given, regenerate once with the errors fed back. If it fails again, skip the run with reason `unsourced_claims`. The body is never edited sentence by sentence.
     - A banned claim is a hard fail. Claims about us must match approved claims.
     - Word limits: follow-up and reply ≤150, first touch ≤120.
     - Hooks aren't reused within 30 days.
  6. Re-check the do-not-email list.
  7. Call `createSuggestion` (`suggestion_type 'email_draft'`, `agent_key 'diyaa'`).
- **Triggers** (each has its own toggle in Diyaa's settings, and needs workspace AI and Diyaa on):
  - **Post-call:** `crm/call.summarized`.
    - Recipient: the call's contact if it has an email, else the deal's primary contact.
    - Debounced 10 minutes per deal.
  - **Reply:** a new event, `crm/email.inbound_received` (`{tenantId, emailId, entityType, entityId, needsReview}`). Gmail ingest (`src/lib/email/gmail/ingest.ts`) sends it for every newly created inbound email. `crm/email.thread_summarized` is not used, because it only fires when someone opens a thread.
    - Classify first (below); draft only for `interested`, `meeting_request`, `objection`, `not_now` and `wrong_person`. For wrong_person, the draft asks who the right person is.
    - Recipient: the inbound sender.
    - The subject is "Re: <original subject>". There are no `In-Reply-To` / `References` threading headers in PR 2: ingest doesn't store the RFC Message-ID.
    - Debounced 10 minutes per deal.
  - **Idle deal:** a daily cron, per tenant step, for open deals with no activity for `idleDays` days (Diyaa setting, default 7).
    - At most one idle draft per deal per idle stretch: the content hash includes the last activity time.
    - At most 50 per tenant per day.
  - **First touch:** `ai/vedaa.card_ready` with `entityType 'prospect'` only. Company cards (from `crm/lead.created`) never trigger a first touch: a lead already has a rep working it.
    - Only when `firstTouchEnabled` is on (default off), and the prospect has `contact_email`.
    - Recipient: `prospects.contact_email`. `contactId` is null, and the payload carries `prospectId` instead. The hook-reuse check matches on recipient email when there's no contact id.
    - Owner: the prospect's creator or current claimer.
    - Adds the unsubscribe link and headers.
- **Skip rules** (each recorded as a skipped run with a reason):
  - no recipient email;
  - the recipient is on the do-not-email list;
  - a pending Diyaa draft already exists for the same deal and recipient (a newer trigger supersedes the older pending draft instead of stacking);
  - the deal is closed;
  - the cost cap is reached.

### Reply sorting

- **Model:** Haiku, on every `crm/email.inbound_received`.
- **What Diyaa reads (decided by the user 2026-12-22):**
  - At run time, fetch the full message body from Gmail through the connection that ingested it (`gmail_connections`, the rep's account). Give it to Claude for that run only. **Never store it**: ingest's rule that only the ≤200-character snippet is stored stays as it is.
  - Cap the fetched text (quoted history stripped where easy, then about 8,000 characters).
  - If the fetch fails (token revoked, message gone), fall back to the snippet and record `body_source: 'snippet'` on the run.
  - Prior messages in the thread come from the context builder, as stored snippets and summaries.
- **Which replies get acted on:**
  - Fully, only when ingest attached the email to exactly one open deal (`entityType 'deal'`, `needsReview` false).
  - Otherwise (attached to a contact, or a guessed deal with `needsReview`), still classify. `unsubscribe` is still honoured, because the do-not-email list is per address. All other labels are only recorded on the run: no draft and no Focus row.
- **Labels:** `interested`, `meeting_request`, `not_now`, `wrong_person`, `objection`, `unsubscribe`, `ooo`, plus `other`, which means no action. Each label carries a confidence; below 0.6, treat it as `other`.
- **Actions:**
  - `unsubscribe`:
    - add the sender to the do-not-email list (`source 'reply'`, `created_by 'agent:diyaa'`);
    - supersede every pending Diyaa draft to that address;
    - no draft.
  - `ooo`: no reply draft. Create a `task` suggestion to follow up the day after the parsed return date, or 7 days later if none is found.
  - `interested` or `meeting_request`:
    - a reply draft;
    - the run records the label. The `hot_reply` Focus rule (below) then fires for the deal owner on the next Focus refresh, which is triggered right away.
- **`hot_reply` is a real Focus rule**, not an inserted row. Focus resolves any reminder its rules don't fire again (`lifecycle.ts` `diffReminders`), so an inserted row would close at once.
  - It fires when the deal has an inbound email classified `interested` or `meeting_request` in the last 7 days, and no outbound email on the deal since then.
  - It resolves when the owner sends any email on the deal, the Diyaa reply draft is rejected, or 7 days pass.
  - It's added to `rules.ts` `evaluateDeal`, and goes first in `TYPE_ORDER`, ahead of `overdue_followup`.
  - Classification results are read from `agent_runs` (`skill 'classify_reply'`, label in the run's output), or from a small `email_classifications` table if reading run output proves awkward (builder's choice).
  - `not_now`, `objection`, `wrong_person`: a reply draft.
  - `other`: nothing.
- **Where the label is stored:** on the run, and in the draft's `payload.classification`.
- **Coverage:** only replies Gmail sync ingests, which means reps with Gmail connected. The settings page says so.

### Unsubscribe (first touch only)

- **Token:**
  - base64url of `{t: tenantId, e: email}`, plus an HMAC-SHA256 signature using a new env var, `UNSUBSCRIBE_SECRET`;
  - single purpose and no expiry;
  - compared in constant time;
  - a missing secret means first-touch drafts are refused, with skip reason `no_unsubscribe_secret`.
- **Footer link** to a public, unauthenticated page:
  - **GET** shows "Unsubscribe <masked email> from emails from <workspace name>?" and a button. It must not unsubscribe on GET, because link scanners follow links.
  - **The button POSTs**, and the address is added to the list (`source 'link'`).
  - The page shows only a confirmation, never other data.
- **Headers:** `List-Unsubscribe: <https://…/unsubscribe/<token>>` and `List-Unsubscribe-Post: List-Unsubscribe=One-Click`. The one-click POST goes to the same route, which adds the address with `source 'one_click'` and returns 200.
- **Abuse limits:** rate limited per IP. A bad or tampered token gets the same generic page as an unknown one.
- **Review:** the route gets its own security review in the task review.
- **Scope:** follow-ups and replies inside an existing conversation carry no link or headers.

### Do-not-email enforcement

- **Diyaa:** never drafts to a listed address. Approve & send re-checks right before sending and refuses with a clear message.
- **Manual compose:** a rep's own one-to-one email through the existing compose dialog shows a warning ("This person unsubscribed on <date>"), but isn't blocked. My call: unsubscribes come from Diyaa's outreach, and blocking a rep's personal reply is a product decision for later.
- **Settings:** admins can view and remove entries, and add one manually, in Settings → AI Teammates (a small list).

### Approve flow and autonomy

- **The queue card for a draft** shows:
  - recipient, subject, body and the next step;
  - Diyaa's one-line reasoning;
  - the classification for replies;
  - the citations, each a link to the call, email or deal event.
- **Edit:** the owner can edit the subject, body and next-step date. The edit is stored in `edited_payload`, and the original is kept for evals.
- **Autonomy, per skill:**
  - `draft_only` (the default): **Approve** opens an editable send dialog pre-filled with the draft. The recipient is locked, and the subject and body are editable. The owner clicks Send themselves, which goes through `sendDiyaaDraftAction`. When the email is sent, the suggestion is marked accepted. In this mode Diyaa never sends without the owner pressing Send on the final text.
  - `approve_then_send`: **Approve & send** sends directly, as above.
  - `full_auto` stays hidden and refused, as in PR 1.
- **On send:**
  - the suggestion is accepted with `decided_by` = the owner;
  - an activity log entry is written ("Diyaa drafted, <owner> sent: <subject>").
- **The draft's next step** lives in the email body and the payload. It is not written to the deal on send:
  - `deals.next_step` is plain text with no date;
  - the existing call extractor (0077) already proposes `next_step` and `follow_up_task` suggestions from the same call, and those stay the way the deal record is updated.
  - Diyaa's post-call draft and those suggestions sit side by side in the queue.
- **Reject:** asks for a reason code (`wrong_fact`, `wrong_tone`, `not_relevant`, `duplicate`, `other`) and an optional note.

### Review queue upgrades

- **Show drafts and tasks.** PR 1 restricted `listSuggestions` and `countMyPending` to `field_update`. Widen them to `email_draft` and `task`. Every code path that assumes a `field` must branch on `suggestion_type`.
- **Filters:** agent (All / Vedaa / Diyaa / Not agents), type (field change / email draft / task), minimum confidence, and entity type.
- **Bulk approve:**
  - only for `field_update` rows with confidence ≥ 0.8;
  - never for email drafts (my call: every customer email gets an individual look);
  - capped at 50 per click.
- **Evidence drawer:** quotes, source links and timeline links for any agent row.

### Settings → AI Teammates (Diyaa section goes live)

- **Switches:** enable Diyaa; skills `followup_draft` (post-call, reply, idle) and `outreach_draft` (first touch), each with autonomy.
- **Triggers:** post-call, inbound reply, idle deal, first touch.
- **Values:** idle days (1–60), and first touch on or off, with a warning about cold email and delivery.
- **Notes:** "Replies are read only for reps with Gmail connected."
- **Do-not-email list:** view, add and remove.
- **Like Vedaa in PR 1:** switching Diyaa on ticks its follow-up skill, and a warning shows when Diyaa is on with no skill.

### Activity and feed

`activity_logs` entries with actor `agent:diyaa`: "Diyaa drafted a follow-up after your call with <contact>", "Diyaa marked <email> as unsubscribed", "Diyaa flagged a hot reply from <contact>".

### Tests (selftests, Claude stubbed)

- **Drafts:** each trigger produces one draft with cited event ids and one dated next step. The same trigger twice gives one run. A newer trigger supersedes the older pending draft. A closed deal, no recipient, or the cost cap means skip.
- **Guardrails on drafts:** an unsourced claim is stripped; a banned claim is a hard fail; word limits hold.
- **Do-not-email list:**
  - a listed address gets no draft;
  - approve & send refuses a listed address;
  - an unsubscribe reply lists the sender and supersedes pending drafts.
- **Reply sorting:**
  - each label maps to its action; OOO gives a task with the right date; interested gives a draft plus a `hot_reply` Focus row that survives a Focus refresh and resolves after an outbound email;
  - the full body is fetched through a stubbed Gmail client and never written to the DB (assert no row holds it);
  - a failed fetch falls back to the snippet;
  - an ambiguous (`needsReview` or contact-only) reply produces no draft, but an unsubscribe in it still lists the address.
- **Unsubscribe route:**
  - a valid token's POST lists the address;
  - GET doesn't list it;
  - a tampered token gets the generic page;
  - one-click POST works;
  - the rate limit holds;
  - no data shows beyond the masked email.
- **Sending:**
  - From uses the owner's name with the `EMAIL_FROM` address, and Reply-To is the owner;
  - the headers pass through to the provider (console provider);
  - only the deal owner can approve & send;
  - a double click sends once.
- **Queue:** drafts and tasks are listed and counted; bulk approve skips drafts and anything below 0.8.
- **Isolation:** tenant A's drafts, list entries and tokens never touch tenant B.
- **Integration (stubbed):** call summarized → draft → owner approves & sends (console provider) → an inbound "interested" reply → classified → reply draft + Focus row.

## Decided by the user

- **2026-12-22:**
  - approach A (shared app sender, the rep's name, replies to the rep);
  - post-meeting recaps move to PR 3;
  - reply sorting and reply drafts read the **full email body, fetched from Gmail at run time and never stored**. Only the snippet stays in the database.
- **2026-12-07 (still binding):**
  - only the deal owner can approve & send;
  - first-touch emails carry a one-click unsubscribe link with List-Unsubscribe headers;
  - Reply-To is the rep;
  - the cost cap is $5 a day per workspace;
  - the PRs land in order.

## My calls (the user can override)

- **First touch default:** stays off.
- **Reply drafts:** written for not_now, objection and wrong_person too, not only interested.
- **Bulk approve:** never applies to email drafts.
- **Manual compose:** warns on a listed address, doesn't block.
- **Skill autonomy default:** `draft_only`, so Approve opens the pre-filled compose dialog. Owners switch to `approve_then_send` per skill.
- **Classification:** below 0.6 confidence it is treated as `other` (no action).
- **Idle-deal cap:** 50 drafts per tenant per day.
- **First-touch "owner":** the prospect's creator or current claimer.
- **Reply trigger:** a new `crm/email.inbound_received` event from Gmail ingest, not the open-the-thread summary event.
- **`hot_reply`:** a real Focus rule (7-day window, resolves on any outbound email, a rejected draft or a time-out), first in Focus order.
- **Diyaa sends:** a dedicated action with the recipient locked, owner only, a hard block on listed addresses, and the unsubscribe footer for first touch. Manual compose keeps today's behaviour plus a warning.
- **First touch:** prospects only, never leads or company cards.
- **Ambiguous replies:** a reply not tied to exactly one open deal gets no draft and no Focus row; an unsubscribe in it is still honoured.
- **Signature and next step:** the signature is name + workspace, with no designation column. The draft's next step isn't written to the deal; the existing next-step suggestions handle that.
- **Unsourced claims:** the model lists its claims with citations. An uncited claim means one retry, then the draft is skipped. Sentences are never cut out.
- **Threading:** no `In-Reply-To` headers in PR 2. The subject is "Re: …".

## Left to the builder

Prompt wording, Inngest step names, UI layout within the existing components, the rate-limit mechanism for the public route (reuse an existing one if the app has it), how the return date is parsed from out-of-office text, and token budgets.
