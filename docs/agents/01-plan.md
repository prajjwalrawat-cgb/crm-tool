# AI Teammates: plan and deviations (PR 1)

- Design: `docs/superpowers/specs/2026-12-07-ai-teammates-design.md`
- Source spec: `docs/agents/source-spec.md`. Code audit: `docs/agents/00-audit.md`.
- PR 1 scope: shared agent foundation, Vedaa (research agent) and Settings, AI Teammates. Diyaa (drafts, replies, briefs) follows in PRs 2 to 4.
- Implementation plan and task ledger: `.superpowers/sdd/2026-12-07-ai-teammates-pr1-foundation-vedaa/`.

## Deviations from the source spec

| Deviation | Reason |
| --- | --- |
| Build on what exists (extend `ai_suggestions`, enrichment, `offerings`, Today's Focus, the existing email sender) instead of new parallel tables and services | The spec forbids duplicating the suggestion queue, and the app is one Next.js deployment. Approach A in the design. |
| No WhatsApp provider, rep-mailbox sending (Gmail send scope) or sequences | They need the user's accounts and Google verification, roughly twice the work. Deferred past v1. |
| One cost cap per workspace across both agents (default `AGENT_DAILY_COST_CAP_USD=5`), with web search counted at $10 per 1,000 uses | Simpler to explain and enforce than per-agent caps. `dailyCostCapUsd` is an optional settings field (0.5 to 500). |
| Replies to Diyaa's emails set `Reply-To` to the rep; reply classification covers reps with Gmail connected | Saleinx cannot see replies for reps without Gmail. The settings page says so. |
| Migration numbering: PR 1 uses only `0085`. Suppressions and unsubscribe are `0086` (PR 2). Focus reminder types and `meeting_briefs` are `0087` (PR 3) | Keeps each PR's DDL with the feature that needs it. |
| No Haiku transcript summarising in PR 1 | Nothing in Vedaa reads transcripts. The context builder uses the stored call summary and Haiku summarising arrives with Diyaa. |
| Budget status is not a new deal field; it goes into `next_step` and evidence | A new column wasn't justified yet. |
| Meetings with no deal get their brief on the Field meeting card only (PR 3) | Focus rows require a deal. |

## Rulings made while building PR 1

- Settings gain an optional `dailyCostCapUsd`. Saving `full_auto` is refused server-side unless `AGENTS_FULL_AUTO` is set. The settings patch schema is strict so a partial save cannot reset unrelated fields.
- Haiku 5.5 cache reads are priced at 10% of input, as for the other models.
- Agent spend is recorded in `ai_invocations` with kind `agent`, so it stays separable in Ops.
- Vedaa's field suggestions apply to the research target only (prospect, company or contact fields); anything else is dropped and counted. Auto-fill runs only when the opt-in setting is on and the agent is active, and never overwrites a non-empty field.
- Manual re-research folds the request minute into the idempotency key, so a repeated click in the same minute is a single run and a later one runs again. Duplicate events yield one card.
- Re-research needs the manage-prospects permission; viewers are read-only. Offer-library claims stay admin and owner only.
- Old cards can still name an offering that has since been deactivated.
- The suggestions queue shows only field updates until PR 2 renders drafts.
- Companies with open deals but no card are researched on lead creation, not by the scheduled job.
- The AI Teammates Inngest functions are registered in the existing route handler.
