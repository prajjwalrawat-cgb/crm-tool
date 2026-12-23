This is a [Next.js](https://nextjs.org) project bootstrapped with [`create-next-app`](https://nextjs.org/docs/app/api-reference/cli/create-next-app).

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.

## Prospect Board

The Prospect Board is a staging area for companies that are not leads yet. A prospect moves through five stages: `dump`, `researching`, `qualified`, `ready`, `parked`. A `ready` prospect is promoted to a lead.

| Page | Route |
| --- | --- |
| Board | `/dashboard/prospects` |
| Quick Dump (paste text, CSV or image) | `/dashboard/prospects/import` |
| Report (funnel, source quality) | `/dashboard/reports/prospect-board` |
| Settings | `/dashboard/settings/prospects` |

### Permissions

| Permission | Roles |
| --- | --- |
| `manageProspects`, `claimProspects`, `promoteProspects` | owner, admin, manager, member |
| `manageProspectClaims`, `bulkParkProspects`, `viewProspectReports` | owner, admin, manager |

Settings can be changed by owner and admin only.

### Who sees which prospects

A prospect belongs to the person who added it and to the holder of its live claim. Being unclaimed does not make it visible to anyone else.

| Role | Sees |
| --- | --- |
| member, viewer | their own (viewers are read-only) |
| manager, owner, admin | all |

- The rule is in `src/lib/prospects/visibility.ts` (SQL) and `canSeeProspect` in `rules.ts` (one row). It covers the board, direct links and every action, and duplicate warnings. A hidden prospect answers "Prospect not found."
- Releasing, reassigning or promoting over another person's live claim still follows the manager's reporting line.
- Prospects added through Ask Mira belong to the person who asked.
- Duplicate warnings ignore hidden prospects, so two reps can each add the same company.
- An @mention in a prospect comment notifies only people who can see the prospect (`prospectViewers`). The comment still shows the name.

### Promote rules

- A strong match blocks the promote: same company name, domain, email, phone, or an open lead for the company.
- A similar name only warns.
- The user must pick a match for each kind that has a strong match, or link to the open lead.
- "Create anyway" is for managers, owner and admin.
- The lead goes to the claimer if their claim is still active and they can still claim; otherwise your distribution rules decide; if routing fails it waits in the unassigned queue for retry. A claim-owned lead is kept out of the SLA watchdog.
- A promoted prospect is read-only. Its pending AI suggestions are superseded.

### Claims and settings

A claim lasts 14 days by default. Defaults in `src/lib/prospects/settings.ts`:

| Setting | Default |
| --- | --- |
| Claim length | 14 days (valid range 1–90) |
| Claim expiry | on |
| Auto-park after | 45 days (valid range 7–365) |
| Auto-park | on |
| AI enrichment | off |

### Background jobs

Both are Inngest functions, registered in `src/app/api/inngest/route.ts`.

| Id | Trigger | Does |
| --- | --- | --- |
| `prospects-daily-maintenance` | cron `30 20 * * *` UTC (02:00 IST) | auto-park stale prospects, expire claims |
| `prospect-enrich` | event `crm/prospect.created` | AI enrichment |

### AI

| Use | Env var | Default |
| --- | --- | --- |
| Quick Dump parsing | `PROSPECT_PARSE_MODEL` | `claude-opus-5-5` |
| Enrichment | `PROSPECT_ENRICH_MODEL` | `claude-haiku-5-5` |

- Both need `ANTHROPIC_API_KEY`. Without it, parsing and enrichment are skipped.
- Enrichment also needs the AI suggestions setting and the prospect enrichment setting on. Both are off by default.
- Haiku does not support server-side fallback, so the code leaves it out for Haiku models.
- Cost: about ₹0.03 per prospect on Haiku 5.5 (about 2,200 input and 290 output tokens per call, at $0.10 and $0.50 per MTok).

### Storage

Create a **private** Supabase bucket named `prospect-imports`, or set `SUPABASE_PROSPECT_IMPORTS_BUCKET`. Never make it public. Quick Dump images are stored there and read with signed URLs.

### Limits

| Input | Limit |
| --- | --- |
| Pasted text | 60,000 characters |
| CSV | 4 MB |
| Image | 5 MB (downscaled in the browser) |
| Rows per import | 500 |

### Hosting

`maxDuration = 300` is set on `/dashboard/prospects` (this also covers its server actions, such as bulk promote) and on `/api/prospects/import`. Your Vercel plan must allow 300 seconds.

### Migration

`drizzle/0079_prospect_board.sql` runs from `scripts/apply-0079.ts`, which is in the `pnpm build` chain. It is safe to replay. The widened CHECK constraints on `ai_suggestions` and `lead_sources` only rewrite when the constraint lacks this migration's value. Any later migration that widens them must keep that guard, or a deploy will re-narrow them.

### Seed data

```
pnpm seed:prospects -- --tenant <slug-or-id> [--reset]
```

It adds 30 prospects, 2 promoted leads and 3 fixed AI suggestions. It never calls Claude. It refuses to run unless `DATABASE_URL` contains `:15434` (the local test DB) or `SEED_ALLOW_REMOTE=1` is set.

### Tests

Run with the API key blanked, for example `ANTHROPIC_API_KEY= pnpm selftest:prospect-import`. Scripts: `selftest:prospects-db`, `selftest:prospect-import`, `selftest:prospect-enrich`, `selftest:prospect-report-db`. The pure test is `tsx scripts/selftest-prospects.ts`. The DB tests need a test database, never production.

### Known limits

- There is no prospect delete yet.
- The `pnpm selftest` chain stops at the existing `selftest-forecast` failure, so the prospect tests at the end of the chain do not run there. Run them one by one.

## Field meetings

Planned and walk-in customer visits, browser check-in against a site, risk flags (no check-in, tight travel, overlap, missing notes) and a manager day board. Design notes: `docs/field-meetings/ARCHITECTURE.md`.

### Environment

| Variable | Used for | Status |
|---|---|---|
| `MAPS_API_KEY` | Google Maps Platform. Geocoding API (company and meeting addresses) is used now. Routes API (travel-gap drive times with traffic) is also used when the key is set; PR 2 uses it for map routes too. | Optional. Without it addresses stay "Not located yet" (never guessed coordinates), drive times are straight-line estimates and are marked as estimates. Manual site pins work either way. |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | Google Calendar sync | PR 2, not read yet |
| `MS_GRAPH_CLIENT_ID`, `MS_GRAPH_CLIENT_SECRET`, `MS_GRAPH_TENANT` | Outlook calendar sync | PR 2, not read yet |
| `ASKMIRA_*` (base URL, service token, webhook secret) | Ask Mira location provider. Stored per workspace in `tenant_field_settings`, not env. | PR 3, not read yet |

Enable the Geocoding API and the Routes API on the key and restrict the key to those APIs (no application restriction: Vercel has no fixed IPs; the key is only used server-side).

### Settings and permissions

- Settings, Field meetings (owner and admin): check-in radius, no-check-in grace, notes-due hours, tracking hours.
- Company form: the address block is open to anyone who can edit the company. The site pin and per-company check-in radius need `pinFieldSites` (owner, admin, manager).

### Seed data

```
pnpm seed:field [--reset]
```

Creates two workspaces, `field-askmira` and `field-solo`, each with a manager and three reps (password `Test@12345`, for example `mgr@field-solo.test`, `rep1@field-solo.test`), three pinned sites in Noida, Gurugram and Okhla, and three meetings per rep for today, then runs the risk scan so the board shows an overlap (rep 1), a travel gap (rep 2) and a missed check-in (rep 3). Meeting times are relative to when it runs, so use `--reset` to refresh them. It never calls Google or Claude, and refuses to run unless `DATABASE_URL` contains `:15434` or `SEED_ALLOW_REMOTE=1` is set.

### Tests

`pnpm selftest:field` (pure) and `pnpm selftest:field-db` (needs the test database, never production).

## Today's Focus

A daily list of the deals that need each rep: overdue follow-ups, closing soon, warm deals gone quiet, unanswered quotes and deals with no next step. Shown in a header panel and a morning email, rule-based (no AI). Design notes: `docs/todays-focus/ARCHITECTURE.md`.

- Settings: Settings, Today's Focus (owner and admin). Each person can mute the email under Settings, Digests.
- "Client replied" on the latest sent quote (deal page, Quotes card) stops the unanswered-quote reminder.
- Seed: `pnpm seed:focus [--reset]` creates the `focus-demo` workspace (`mgr@`, `rep1@`, `rep2@focus-demo.test`, password `Test@12345`) and prints each rep's list. Local test DB only.
- No new environment variables. Migrations `0083` and `0084` run in the build chain.
- Tests: `pnpm selftest:focus` and `pnpm selftest:focus-db` (test database, never production).

## AI Teammates

Vedaa is the first AI teammate: a research agent that builds a sourced research card for a prospect, company or deal and proposes field updates. Everything is off by default. Design: `docs/superpowers/specs/2026-12-07-ai-teammates-design.md`. Deviations from the original spec: `docs/agents/01-plan.md`.

- What it does: reads the company website, runs a few web searches, adds internal data and (optionally) enrichment, then saves a research card with sources, confidence, offer fit and suggested field changes. The card shows in a research panel on the prospect, company and deal pages.
- Turn it on: Settings, AI Teammates (owner and admin). Both the AI Teammates switch and the workspace AI setting must be on. Needs `ANTHROPIC_API_KEY`. Re-research is a button on the panel (needs permission to manage prospects).
- Cost cap: one daily cap per workspace across all agents (default `AGENT_DAILY_COST_CAP_USD=5`, editable in settings). Web searches are counted at $10 per 1,000. Over the cap, runs are skipped and logged, not retried.
- Privacy: web search and enrichment receive only the company name, its domain and, when relevant, a person's name and title. No emails, phone numbers, notes or call content leave the system for research. The website fetch refuses private and malformed hosts.
- Review: nothing is written to a record without review. Field suggestions go into the AI suggestions queue. The one exception is the opt-in "fill empty fields" setting, which only fills fields that are blank. `full_auto` mode is refused unless `AGENTS_FULL_AUTO` is set.
- Environment: `AGENT_MODEL_REASONING` (default `claude-sonnet-5-5`), `AGENT_MODEL_FAST` (default `claude-haiku-5-5`), `AGENT_DAILY_COST_CAP_USD`, `AGENTS_FULL_AUTO`, `APOLLO_API_KEY` (optional enrichment). See `.env.example`.
- Migration `0085` runs in the build chain and is inert until a workspace turns agents on.
- Tests: `pnpm selftest:ai-teammates` (pure) and `pnpm selftest:ai-teammates-db` (test database, never production). No test calls Claude.

### Diyaa (sales assistant)

Diyaa drafts emails into the AI suggestions queue. She drafts a follow-up after a call is summarised, a reply when a client answers, and a nudge for deals that have gone idle. Optionally she writes a first touch to a researched prospect. She also sorts incoming replies, keeps a do-not-email list, and adds a one-click unsubscribe link to first-touch emails. Everything is off by default.

- Nothing is sent without approval: only the deal owner can send a draft (managers can review and edit). The email goes out in the owner's name with their Reply-To.
- Turn it on: Settings, AI Teammates. The workspace AI setting, the Diyaa switch, the skill (follow-up drafts, outreach drafts) and the trigger (call transcribed, email received, deal idle, lead created) must all be on. First touch also needs its own switch.
- Triggers: a call summary, a new inbound reply, a daily idle check (up to 50 drafts per workspace per day), and a finished Vedaa research card on a prospect.
- Reply sorting: each reply is labelled (interested, meeting request, not now, objection, wrong person, out of office, unsubscribe, other). An unsubscribe reply adds the address to the do-not-email list. Interested and meeting-request replies get a reply draft and a "hot reply" reminder in Today's Focus.
- Cost: shares the workspace daily cap with Vedaa. Drafts use Sonnet, sorting uses Haiku. Over the cap, runs are skipped and logged.
- Privacy: the full reply body is read only when the rep has Gmail connected; otherwise Diyaa works from the stored snippet. The body is fetched when the run happens (capped at 8,000 characters), used for the label and the reply draft's prompt, and never stored, only the label.
- Environment: `UNSUBSCRIBE_SECRET` (signs unsubscribe links). First-touch drafts are refused without it. See `.env.example`.
- Migration `0086` runs in the build chain and is inert until a workspace turns Diyaa on.
- Tests: `pnpm selftest:diyaa` (pure) and `pnpm selftest:diyaa-db` (test database, never production). No test calls Claude, Gmail or a real mail provider.

## Learn More

To learn more about Next.js, take a look at the following resources:

- [Next.js Documentation](https://nextjs.org/docs) - learn about Next.js features and API.
- [Learn Next.js](https://nextjs.org/learn) - an interactive Next.js tutorial.

You can check out [the Next.js GitHub repository](https://github.com/vercel/next.js) - your feedback and contributions are welcome!

## Deploy on Vercel

The easiest way to deploy your Next.js app is to use the [Vercel Platform](https://vercel.com/new?utm_medium=default-template&filter=next.js&utm_source=create-next-app&utm_campaign=create-next-app-readme) from the creators of Next.js.

Check out our [Next.js deployment documentation](https://nextjs.org/docs/app/building-your-application/deploying) for more details.
